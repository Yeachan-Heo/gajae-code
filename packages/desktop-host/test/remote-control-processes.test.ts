/**
 * Remote control of conversations the desktop app holds, end to end with real processes: the
 * app's Host runs in a process of its own with remote control on, as the app runs it, and
 * publishes one SDK endpoint per held managed conversation. A real broker (a fixture lease this
 * process owns) routes `gjc sdk` and broker clients to the Host, which runs their turns in its own
 * sessions. Nothing opens a second writer, and closing one conversation remotely releases that
 * conversation alone.
 *
 * Isolation: every child gets one environment from `buildChildEnv` rooted at an owned temp
 * directory (HOME, TMPDIR, XDG dirs and the agent dir). The Host's model is an in-process mock,
 * and the broker is a fixture lease, so no child starts a detached broker; `cleanupFixtureRoots`
 * stops it. Every child this file starts is recorded and killed by its own handle.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	checkSessionHandover,
	createAgentSession,
	SessionHeldError,
} from "@gajae-code/coding-agent/sdk";
import { getAgentDir, setAgentDir, withTimeout } from "@gajae-code/utils";
import { startFixtureBrokerWithLeaseForTest } from "../../coding-agent/src/sdk/broker/ensure";
import { SdkClient } from "../../coding-agent/src/sdk/client";
import { buildChildEnv } from "../../coding-agent/test/helpers/acp-child-env";
import {
	cleanupFixtureRoots,
	createFixtureRootCleanup,
	type FixtureRootCleanup,
	registerFixtureRuntime,
	withFixtureBrokerEnvironment,
} from "../../coding-agent/test/helpers/fixture-broker-cleanup";
import { DesktopHost } from "../src/host";
import { type DesktopFrame, type DesktopProject, type DesktopSession, parseRequest } from "../src/protocol";

const cli = path.resolve(import.meta.dir, "../../coding-agent/src/cli.ts");
const peerScript = path.join(import.meta.dir, "fixtures", "app-host-peer.ts");
const supported = process.platform === "linux" || process.platform === "darwin";
const cleanupRoots: FixtureRootCleanup[] = [];
/** Every child this file starts, killed by its own handle when its test ends. */
const children = new Set<Bun.Subprocess>();

let environment: NodeJS.ProcessEnv;
let previousAgentDir: string;
beforeEach(() => {
	environment = { ...process.env };
	previousAgentDir = getAgentDir();
});
afterEach(async () => {
	try {
		for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await Promise.all([...children].map(child => child.exited));
		children.clear();
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
		Object.assign(process.env, environment);
		setAgentDir(previousAgentDir);
	}
});
afterAll(async () => {
	await cleanupFixtureRoots(cleanupRoots);
}, 120_000);

async function waitFor(check: () => Promise<boolean> | boolean, label: string, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(100);
	}
}

type Fixture = {
	root: string;
	env: Record<string, string>;
	agentDir: string;
	workspace: string;
	discovery: { url: string; token: string };
	/** The app's conversations, with the SDK session id and transcript of each. */
	conversations: Array<{ id: string; sessionId: string; file: string }>;
	/**
	 * Stops the broker and starts another for the same agent directory (a restart, or a broker
	 * that predates owner-routed close taking over); the session index carries over.
	 */
	replaceBroker(options?: { withoutOwnerClose?: boolean }): Promise<void>;
};

/** A fixture broker for `agentDir`, or one that predates owner-routed close (the broker's test seam). */
function startBroker(agentDir: string, env: Record<string, string>, withoutOwnerClose?: boolean) {
	const brokerEnv = withoutOwnerClose ? { ...env, GJC_SDK_TEST_BROKER_WITHOUT_OWNER_CLOSE: "1" } : env;
	return withFixtureBrokerEnvironment(() => startFixtureBrokerWithLeaseForTest({ agentDir, env: brokerEnv }));
}

/**
 * An owned root, a fixture broker for its agent directory, and an app catalog with `count` managed
 * conversations, each with one turn, created by a Host in this process that is then closed.
 */
async function startFixture(count: number, options: { brokerWithoutOwnerClose?: boolean } = {}): Promise<Fixture> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-remote-")));
	const env = buildChildEnv(root);
	const agentDir = env.GJC_CODING_AGENT_DIR!;
	const workspace = path.join(root, "workspace");
	for (const dir of [env.TMPDIR, env.XDG_DATA_HOME, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME])
		await fs.mkdir(dir!, { recursive: true, mode: 0o700 });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	await fs.mkdir(workspace, { recursive: true });
	await Bun.write(path.join(agentDir, "config.yml"), "session:\n  ownership:\n    mode: enforce\n");
	const started = await startBroker(agentDir, env, options.brokerWithoutOwnerClose);
	const cleanup = createFixtureRootCleanup(root, agentDir, started.lease);
	cleanupRoots.push(cleanup);
	registerFixtureRuntime(cleanup, {
		key: "children",
		requiredOwner: "runtime",
		shutdown: async () => {
			for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await Promise.all([...children].map(child => child.exited));
		},
	});
	const conversations = await createConversations(root, agentDir, workspace, count);
	const fixture: Fixture = {
		root,
		env,
		agentDir,
		workspace,
		discovery: started.discovery,
		conversations,
		replaceBroker: async replacement => {
			await cleanup.lease.close();
			const next = await startBroker(agentDir, env, replacement?.withoutOwnerClose);
			cleanup.lease = next.lease;
			fixture.discovery = next.discovery;
		},
	};
	return fixture;
}

/** The app's catalog in `root` (its agent directory `root/agent`), made by a Host in this process. */
async function createConversations(root: string, agentDir: string, workspace: string, count: number) {
	process.env.GJC_DESKTOP_ISOLATED = "1";
	process.env.GJC_NO_TITLE = "1";
	process.env.GJC_CODING_AGENT_DIR = agentDir;
	setAgentDir(agentDir);
	await setModelPresetRegistryDisabled({ agentDir, disabled: true });
	const api = `desktop-remote-${crypto.randomUUID()}`;
	const model = createMockModel({
		provider: "desktop-remote-fixture",
		handler: async () => ({ content: ["answer"] }),
	});
	Object.defineProperty(model, "api", { value: api });
	registerCustomApi(api, model.stream, api);
	const refresh = ModelRegistry.prototype.refresh;
	ModelRegistry.prototype.refresh = async () => {};
	const frames: DesktopFrame[] = [];
	const created: CreateAgentSessionResult[] = [];
	const host = new DesktopHost({
		dataDir: root,
		emit: frame => frames.push(frame),
		createSession: async (options: CreateAgentSessionOptions) => {
			const result = await createAgentSession(
				Object.assign(options, {
					extensions: [],
					model,
					systemPrompt: ["Test"],
					toolNames: [],
					skills: [],
					rules: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMcpAutoload: false,
					enableLsp: false,
					skipPythonPreflight: true,
					deferOptionalModelRefresh: true,
				} satisfies typeof options),
			);
			result.session.modelRegistry.authStorage.setRuntimeApiKey(model.provider, "fixture-only");
			result.session.settings.set("compaction.enabled", false);
			created.push(result);
			return result;
		},
	});
	const call = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
		const id = crypto.randomUUID();
		await host.handle(parseRequest(JSON.stringify({ id, method, params })));
		const frame = frames.findLast(item => item.type === "response" && item.id === id);
		if (frame?.type !== "response") throw new Error(`Missing response for ${method}`);
		if (!frame.ok) throw new Error(frame.error);
		return frame.result as T;
	};
	try {
		await host.initialize();
		const project = await call<DesktopProject>("project.open", { path: workspace });
		const conversations: Array<{ id: string; sessionId: string; file: string }> = [];
		for (let index = 0; index < count; index++) {
			const session = await call<DesktopSession>("session.create", { projectId: project.id });
			await call("session.select", { sessionId: session.id });
			await call("prompt", { sessionId: session.id, text: `app turn ${index}` });
			const sdk = created.at(-1)!.session;
			conversations.push({ id: session.id, sessionId: sdk.sessionId, file: sdk.sessionManager.getSessionFile()! });
		}
		return conversations;
	} finally {
		await host.close();
		await Promise.all(created.map(result => result.session.awaitDisposeCompletion()));
		ModelRegistry.prototype.refresh = refresh;
		unregisterCustomApis(api);
	}
}

type AppHost = {
	pid: number;
	snapshot(): Promise<Array<{ id: string; connection?: { state?: string }; userTexts: string[] }>>;
	/** Ends a turn the Host's model holds (a prompt that says `[hold]`). */
	release(): void;
	/** The app's own prompt in a conversation, as typed in the window (not awaited). */
	prompt(conversation: string, text: string): void;
	/** A turn an extension starts in the session with this SDK id (not awaited). */
	extensionTurn(sessionId: string, text: string): void;
	/** The window shows another conversation (not awaited). */
	select(conversation: string): void;
	kill(): Promise<void>;
};

/**
 * The app's Host in its own process, with remote control on, holding `conversations` (last shown).
 * With `holdMarker`, a turn whose prompt says `[hold]` writes that file and waits for `release`.
 */
async function startAppHost(
	f: Fixture,
	conversations: string[],
	releaseTimings?: { deselectGraceMs: number; sweepMs: number; backgroundIdleMs: number },
	holdMarker?: string,
	extraEnv: Record<string, string> = {},
): Promise<AppHost> {
	const child = Bun.spawn([process.execPath, peerScript], {
		cwd: import.meta.dir,
		env: {
			...f.env,
			GJC_DESKTOP_ISOLATED: "0",
			PEER_DATA_DIR: f.root,
			PEER_AGENT_DIR: f.agentDir,
			PEER_CONVERSATION: conversations.join(","),
			PEER_REMOTE_CONTROL: "1",
			...(releaseTimings ? { PEER_RELEASE_TIMINGS: JSON.stringify(releaseTimings) } : {}),
			...(holdMarker ? { PEER_HOLD_MARKER: holdMarker } : {}),
			...extraEnv,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	children.add(child);
	const reader = child.stdout.getReader();
	let buffered = "";
	const nextReport = async (): Promise<Record<string, unknown>> => {
		while (!buffered.includes("\n")) {
			const { value, done } = await withTimeout(reader.read(), 60_000, "the app Host's report");
			if (done) throw new Error(`The app Host exited: ${await new Response(child.stderr).text()}`);
			buffered += new TextDecoder().decode(value);
		}
		const line = buffered.slice(0, buffered.indexOf("\n"));
		buffered = buffered.slice(buffered.indexOf("\n") + 1);
		return JSON.parse(line) as Record<string, unknown>;
	};
	const first = await nextReport();
	if (first.status !== "selected")
		throw new Error(`The app Host could not open its conversations: ${JSON.stringify(first)}`);
	return {
		pid: child.pid,
		snapshot: async () => {
			child.stdin.write("snapshot\n");
			child.stdin.flush();
			const report = await nextReport();
			return report.sessions as Array<{ id: string; connection?: { state?: string }; userTexts: string[] }>;
		},
		release: () => {
			child.stdin.write("release\n");
			child.stdin.flush();
		},
		prompt: (conversation, text) => {
			child.stdin.write(`prompt ${conversation} ${text}\n`);
			child.stdin.flush();
		},
		extensionTurn: (sessionId, text) => {
			child.stdin.write(`extension-turn ${sessionId} ${text}\n`);
			child.stdin.flush();
		},
		select: conversation => {
			child.stdin.write(`select ${conversation}\n`);
			child.stdin.flush();
		},
		kill: async () => {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

/** One short-lived `gjc` command in the fixture environment. */
async function runGjc(f: Fixture, args: string[], timeoutMs = 90_000) {
	const child = Bun.spawn([process.execPath, cli, ...args], {
		cwd: f.workspace,
		env: f.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	children.add(child);
	const exitCode = await withTimeout(child.exited, timeoutMs, `gjc ${args.join(" ")} did not exit`);
	return {
		exitCode,
		stdout: await new Response(child.stdout).text(),
		stderr: await new Response(child.stderr).text(),
	};
}

type OwnerRow = { sessionId?: string; holder?: { pid?: number; surface?: string } };
async function owners(f: Fixture): Promise<OwnerRow[]> {
	const result = await runGjc(f, ["session", "owners", "--json"]);
	if (result.exitCode !== 0) throw new Error(`gjc session owners failed: ${result.stderr}${result.stdout}`);
	return (JSON.parse(result.stdout) as { owners?: OwnerRow[] }).owners ?? [];
}

/** One broker request over a fresh SDK client; the `result` payload, or the whole frame without one. */
async function broker(f: Fixture, operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
	const client = await SdkClient.connect(f.discovery.url, f.discovery.token);
	try {
		const response = (await client.global(operation, input, {
			idempotencyKey: `${operation}-${crypto.randomUUID()}`,
		})) as Record<string, unknown>;
		return (response.result as Record<string, unknown> | undefined) ?? response;
	} finally {
		await client.close();
	}
}

type BrokerRow = { sessionId?: unknown; pid?: unknown; live?: unknown };
async function liveRows(f: Fixture, sessionId: string): Promise<BrokerRow[]> {
	const page = await broker(f, "session.list", {});
	const rows = Array.isArray(page.sessions) ? (page.sessions as BrokerRow[]) : [];
	return rows.filter(row => row.sessionId === sessionId && row.live === true);
}

const heldBy = (rows: OwnerRow[]) =>
	Object.fromEntries(rows.map(row => [row.sessionId, `${row.holder?.surface}:${row.holder?.pid}`]));

test.if(supported)(
	"GJC_SDK_DISABLE keeps the managed writer local without publishing an endpoint",
	async () => {
		const f = await startFixture(1);
		const conversation = f.conversations[0]!;
		const app = await startAppHost(f, [conversation.id], undefined, undefined, { GJC_SDK_DISABLE: "1" });
		expect((await app.snapshot()).find(row => row.id === conversation.id)?.userTexts).toEqual(["app turn 0"]);
		expect(heldBy(await owners(f))).toEqual({ [conversation.sessionId]: `app:${app.pid}` });
		expect(await liveRows(f, conversation.sessionId)).toEqual([]);
	},
	90_000,
);

test.if(supported)(
	"a project .env ownership override does not lower the Host's mode or reach its broker",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-ownership-env-")));
		const project = path.join(root, "project");
		await fs.mkdir(project, { recursive: true });
		await Bun.write(path.join(project, ".env"), "GJC_SESSION_OWNERSHIP=off\n");
		const script = path.join(root, "check.ts");
		const environmentPolicy = path.resolve(import.meta.dir, "../src/environment-policy.ts");
		const ownershipMode = path.resolve(import.meta.dir, "../../coding-agent/src/session/session-ownership-mode.ts");
		await Bun.write(
			script,
			[
				`import { brokerLaunchEnvironment, prepareDesktopEnvironment } from ${JSON.stringify(environmentPolicy)};`,
				`import { sessionOwnershipMode } from ${JSON.stringify(ownershipMode)};`,
				"const loaded = process.env.GJC_SESSION_OWNERSHIP ?? null;",
				"const inherited = { ...process.env };",
				"const dataDir = process.env.CHECK_DATA_DIR;",
				"const agentDir = prepareDesktopEnvironment(process.env, dataDir);",
				"const broker = brokerLaunchEnvironment(inherited, process.env, agentDir);",
				"prepareDesktopEnvironment(process.env, dataDir);",
				"console.log(JSON.stringify({ loaded, prepared: process.env.GJC_SESSION_OWNERSHIP ?? null, broker: broker.GJC_SESSION_OWNERSHIP ?? null, mode: sessionOwnershipMode() }));",
				"process.exit(0);",
			].join("\n"),
		);
		try {
			const child = Bun.spawn([process.execPath, script], {
				cwd: project,
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: root,
					USERPROFILE: root,
					TMPDIR: root,
					XDG_CONFIG_HOME: path.join(root, "xdg"),
					XDG_STATE_HOME: path.join(root, "xdg"),
					XDG_DATA_HOME: path.join(root, "xdg"),
					XDG_CACHE_HOME: path.join(root, "xdg"),
					GJC_LOG_DIR: path.join(root, "logs"),
					CHECK_DATA_DIR: path.join(root, "data"),
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			children.add(child);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout.trim())).toEqual({
				loaded: "off",
				prepared: null,
				broker: null,
				mode: "enforce",
			});
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	60_000,
);

test.if(supported)(
	"a remote prompt to a conversation the app holds runs in the app's session and shows in the app, with no second writer",
	async () => {
		const f = await startFixture(1);
		const [c] = f.conversations;
		const app = await startAppHost(f, [c!.id]);
		// The Host registered the conversation's endpoint with the broker, as a terminal does.
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		const sent = await runGjc(f, [
			"sdk",
			"session",
			"send",
			c!.sessionId,
			"--text",
			"remote hello",
			"--wait",
			"--json",
		]);
		expect(sent.exitCode).toBe(0);
		expect(JSON.parse(sent.stdout)).toMatchObject({ ok: true, result: { status: "terminal_ok" } });
		// The app shows the remote turn in the conversation.
		const shown = (await app.snapshot()).find(session => session.id === c!.id);
		expect(shown?.userTexts).toEqual(["app turn 0", "remote hello"]);
		// One writer: the app holds the claim, the broker routes to the app alone, and the turn is in
		// the conversation's own transcript once.
		expect(heldBy(await owners(f))).toEqual({ [c!.sessionId]: `app:${app.pid}` });
		expect((await liveRows(f, c!.sessionId)).map(row => row.pid)).toEqual([app.pid]);
		const userTurns = (await Bun.file(c!.file).text())
			.split("\n")
			.filter(line => line.trim().length > 0)
			.map(line => JSON.parse(line) as { type?: string; message?: { role?: string } })
			.filter(entry => entry.type === "message" && entry.message?.role === "user");
		expect(userTurns.filter(entry => JSON.stringify(entry).includes('"remote hello"'))).toHaveLength(1);
		// A broker resume (as Telegram, Mobile and ACP call it) reuses the app's endpoint.
		const resumed = await broker(f, "session.resume", {
			sessionId: c!.sessionId,
			cwd: f.workspace,
			sessionPath: c!.file,
			target: { path: f.workspace },
		});
		expect(resumed).toMatchObject({ sessionId: c!.sessionId, reused: true, pid: app.pid });
		// The endpoint reports the app as the primary control surface, so ACP attaches beside it.
		const client = await attachToEndpoint(f, c!.sessionId);
		try {
			expect(JSON.stringify(await client.query("runtime.capabilities"))).toContain('"primaryControlSurface":"cli"');
		} finally {
			await client.close();
		}
	},
	180_000,
);

// These tests compare both owners after broker round trips. Keep D outside the idle
// sweep for the test budget; the short-grace cases below exercise that sweep separately.
const closeIsolation = { deselectGraceMs: 180_000, sweepMs: 1_000, backgroundIdleMs: 600_000 };

test.if(supported)(
	"a remote close of one conversation releases it alone: the app stays up and keeps the others",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		const app = await startAppHost(f, [d!.id, c!.id], closeIsolation);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		const closed = await broker(f, "session.close", { sessionId: c!.sessionId });
		expect(closed).not.toMatchObject({ ok: false });
		// The Host process is still running, C is released in the app and free, D stays held.
		expect(() => process.kill(app.pid, 0)).not.toThrow();
		await waitFor(
			async () => (await app.snapshot()).find(session => session.id === c!.id)?.connection?.state === "released",
			"the app to show the conversation released",
		);
		expect(heldBy(await owners(f))).toEqual({ [d!.sessionId]: `app:${app.pid}` });
		// D is still reachable through the app's endpoint.
		expect((await liveRows(f, d!.sessionId)).map(row => row.pid)).toEqual([app.pid]);
		expect(await liveRows(f, c!.sessionId)).toEqual([]);
	},
	180_000,
);

test.if(supported)(
	"a remote close while a turn runs: an idle-fenced one answers busy and the turn goes on; a plain one stops it and releases only that conversation",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		const marker = path.join(f.root, "held");
		const app = await startAppHost(f, [d!.id, c!.id], closeIsolation, marker);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		const send = (text: string) =>
			runGjc(f, ["sdk", "session", "send", c!.sessionId, "--text", text, "--wait", "--json"]);
		// A remote turn is running in C.
		const first = send("[hold] first");
		await waitFor(() => Bun.file(marker).exists(), "the remote turn to run");
		const fenced = await broker(f, "session.close", { sessionId: c!.sessionId, ifIdle: true }).then(
			result => result,
			(error: { code?: string }) => ({ refused: error.code }),
		);
		expect(fenced).toEqual({ refused: "busy" });
		app.release();
		expect((await first).exitCode).toBe(0);
		expect(heldBy(await owners(f))[c!.sessionId]).toBe(`app:${app.pid}`);
		// Another remote turn runs, and a plain close stops it and releases C alone.
		await fs.rm(marker);
		const second = send("[hold] second");
		await waitFor(() => Bun.file(marker).exists(), "the second remote turn to run");
		const closed = await broker(f, "session.close", { sessionId: c!.sessionId });
		expect(closed).not.toHaveProperty("error");
		await second;
		expect(() => process.kill(app.pid, 0)).not.toThrow();
		await waitFor(
			async () => (await app.snapshot()).find(session => session.id === c!.id)?.connection?.state === "released",
			"the app to show C released",
		);
		expect(heldBy(await owners(f))).toEqual({ [d!.sessionId]: `app:${app.pid}` });
	},
	180_000,
);

test.if(supported)(
	"killing the app's Host (kill -9) frees its conversation, and a later remote resume launches a host normally",
	async () => {
		const f = await startFixture(1);
		const [c] = f.conversations;
		const app = await startAppHost(f, [c!.id]);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		await app.kill();
		await waitFor(async () => (await owners(f)).length === 0, "the claim to be free");
		// The endpoint row the dead Host left behind is no longer offered as live.
		await waitFor(async () => (await liveRows(f, c!.sessionId)).length === 0, "the stale endpoint row to clear");
		const resumed = await broker(f, "session.resume", {
			sessionId: c!.sessionId,
			cwd: f.workspace,
			sessionPath: c!.file,
			target: { path: f.workspace },
		});
		expect(resumed).toMatchObject({ sessionId: c!.sessionId });
		expect(resumed.reused).not.toBe(true);
		expect(resumed.pid).not.toBe(app.pid);
		const launched = resumed.pid as number;
		try {
			// The launched host holds the conversation now, as a broker-launched host.
			await waitFor(
				async () => heldBy(await owners(f))[c!.sessionId] === `sdk-host:${launched}`,
				"the launched host's claim",
			);
		} finally {
			// This fixture only resumed the conversation. Require the endpoint to close it
			// while idle, without falling back to a process signal during cleanup.
			await broker(f, "session.close", { sessionId: c!.sessionId, ifIdle: true });
			await waitFor(() => {
				try {
					process.kill(launched, 0);
					return false;
				} catch {
					return true;
				}
			}, "the launched host to exit");
		}
	},
	180_000,
);

test.if(supported)(
	"with a broker that predates owner-routed close, the app publishes no endpoint and a remote resume answers that the app holds it",
	async () => {
		const f = await startFixture(1, { brokerWithoutOwnerClose: true });
		const [c] = f.conversations;
		const app = await startAppHost(f, [c!.id]);
		expect(heldBy(await owners(f))).toEqual({ [c!.sessionId]: `app:${app.pid}` });
		// No endpoint: a remote resume waits for one and then names the app as the holder.
		const resumed = await broker(f, "session.resume", {
			sessionId: c!.sessionId,
			cwd: f.workspace,
			sessionPath: c!.file,
			target: { path: f.workspace },
		}).then(
			result => ({ result }),
			(error: { code?: string; message?: string }) => ({ refused: error.code, message: error.message }),
		);
		expect(resumed).toMatchObject({ refused: "live_session" });
		expect(JSON.stringify(resumed)).toContain(String(app.pid));
		expect(await liveRows(f, c!.sessionId)).toEqual([]);
		// The Host is up and still holds the conversation.
		expect(() => process.kill(app.pid, 0)).not.toThrow();
		expect(heldBy(await owners(f))).toEqual({ [c!.sessionId]: `app:${app.pid}` });
	},
	180_000,
);

test.if(supported)(
	"a broker that predates owner-routed close, taking over after the app published, refuses a remote close and never signals the app",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		const app = await startAppHost(f, [d!.id, c!.id]);
		for (const conversation of [c!, d!])
			await waitFor(
				async () => (await liveRows(f, conversation.sessionId)).some(row => row.pid === app.pid),
				"the app's endpoint registrations",
			);
		// The app published to a broker that supports owner-routed close; an older one replaces it
		// and reads the same session index.
		await f.replaceBroker({ withoutOwnerClose: true });
		const closed = await broker(f, "session.close", { sessionId: c!.sessionId }).then(
			result => ({ result }),
			(error: { code?: string }) => ({ refused: error.code }),
		);
		expect(closed).toEqual({ refused: "close_refused" });
		// The Host was not signalled: it is running, and both conversations stay held by it.
		await Bun.sleep(500);
		expect(() => process.kill(app.pid, 0)).not.toThrow();
		expect(heldBy(await owners(f))).toEqual({
			[c!.sessionId]: `app:${app.pid}`,
			[d!.sessionId]: `app:${app.pid}`,
		});
		const shown = await app.snapshot();
		for (const conversation of [c!, d!])
			expect(shown.find(session => session.id === conversation.id)?.connection?.state).toBe("connected");
	},
	180_000,
);

test.if(supported)(
	"after a broker restart, a remote resume reaches the app's endpoint or answers cleanly, and never launches a second writer",
	async () => {
		const f = await startFixture(1);
		const [c] = f.conversations;
		const app = await startAppHost(f, [c!.id]);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		await f.replaceBroker();
		const resumed = await broker(f, "session.resume", {
			sessionId: c!.sessionId,
			cwd: f.workspace,
			sessionPath: c!.file,
			target: { path: f.workspace },
		}).then(
			result => ({ result }),
			(error: { code?: string }) => ({ refused: error.code }),
		);
		if ("result" in resumed) expect(resumed.result).toMatchObject({ reused: true, pid: app.pid });
		else expect(resumed).toEqual({ refused: "live_session" });
		// One writer: the app still holds the conversation, and no row names another process.
		expect(heldBy(await owners(f))).toEqual({ [c!.sessionId]: `app:${app.pid}` });
		expect((await liveRows(f, c!.sessionId)).every(row => row.pid === app.pid)).toBe(true);
		expect(() => process.kill(app.pid, 0)).not.toThrow();
	},
	180_000,
);

test.if(supported)(
	"conversations opened before the broker's late answer get their endpoints once it arrives, the shown one once deselected, with no second writer",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		// The broker answers well after the 2 s each open waits, so both conversations open without an
		// endpoint (the answer is asked for as the Host initializes, before the two opens).
		// A long grace, so the app does not let go of C (switched away from) before the answer arrives.
		const app = await startAppHost(
			f,
			[c!.id, d!.id],
			{ deselectGraceMs: 120_000, sweepMs: 100, backgroundIdleMs: 600_000 },
			undefined,
			{ PEER_OWNER_CLOSE_DELAY_MS: "10000" },
		);
		expect(await liveRows(f, c!.sessionId)).toEqual([]);
		expect(await liveRows(f, d!.sessionId)).toEqual([]);
		// Once it answers, the idle conversation the window does not show (C) is reopened with its endpoint.
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"C's late endpoint registration",
		);
		// The shown one (D) is not reopened under the user, who may be typing in it.
		await Bun.sleep(1_000);
		expect(await liveRows(f, d!.sessionId)).toEqual([]);
		// Shown no longer (the window selects C), D gets its endpoint too.
		app.select(c!.id);
		await waitFor(
			async () => (await liveRows(f, d!.sessionId)).some(row => row.pid === app.pid),
			"D's late endpoint registration once deselected",
		);
		expect(heldBy(await owners(f))).toEqual({
			[c!.sessionId]: `app:${app.pid}`,
			[d!.sessionId]: `app:${app.pid}`,
		});
		const sent = await runGjc(f, [
			"sdk",
			"session",
			"send",
			c!.sessionId,
			"--text",
			"late remote",
			"--wait",
			"--json",
		]);
		expect(sent.exitCode).toBe(0);
		expect((await app.snapshot()).find(session => session.id === c!.id)?.userTexts).toContain("late remote");
	},
	180_000,
);

test.if(supported)(
	"a terminal opening a conversation the app holds is refused naming the app, and Continue here is not offered",
	async () => {
		const f = await startFixture(1);
		const [c] = f.conversations;
		const app = await startAppHost(f, [c!.id]);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		// A real terminal resume: refused before any model call, naming the app.
		const resumed = await runGjc(f, ["-p", "--resume", c!.sessionId, "hello"]);
		expect(resumed.exitCode).not.toBe(0);
		expect(resumed.stderr).toContain("the Gajae Code app");
		// The app's row carries no lifecycle request, so the handover a terminal offers is not.
		const check = await checkSessionHandover(
			new SessionHeldError(c!.sessionId, { surface: "app", pid: app.pid }),
			f.agentDir,
		);
		expect(check.target).toBeUndefined();
		expect(heldBy(await owners(f))).toEqual({ [c!.sessionId]: `app:${app.pid}` });
	},
	180_000,
);

/** An SDK client attached straight to the endpoint the app publishes for `sessionId`. */
async function attachToEndpoint(f: Fixture, sessionId: string): Promise<SdkClient> {
	const endpoint = JSON.parse(
		await Bun.file(path.join(f.workspace, ".gjc", "state", "sdk", `${sessionId}.json`)).text(),
	) as { url: string; token: string };
	return await SdkClient.connect(endpoint.url, endpoint.token, { reconnectAttempts: 0 });
}

/**
 * Timings for the release-rule tests. Each test shows C first and switches away from it (to D) only
 * once its setup is done, so the grace starts at that select, never while the setup is still
 * running on a loaded machine. The window after a remote turn is far longer than the grace, so a
 * check made just past the grace tells the two apart with seconds of slack either way.
 */
const RELEASE = { deselectGraceMs: 4_000, sweepMs: 100, backgroundIdleMs: 20_000 };
/** Past the grace started by a select, with slack for the sweep: a conversation kept only by the grace is gone. */
const PAST_GRACE_MS = RELEASE.deselectGraceMs + 1_500;

test.if(supported)(
	"a conversation the window does not show is kept while a remote client is attached, and let go of after it leaves",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		// C is shown while a client attaches to it.
		const app = await startAppHost(f, [d!.id, c!.id], RELEASE);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		const client = await attachToEndpoint(f, c!.sessionId);
		try {
			// Switched away from, past the grace: only the attached client keeps C.
			app.select(d!.id);
			await Bun.sleep(PAST_GRACE_MS);
			expect(heldBy(await owners(f))[c!.sessionId]).toBe(`app:${app.pid}`);
		} finally {
			await client.close();
		}
		await waitFor(async () => heldBy(await owners(f))[c!.sessionId] === undefined, "the app to let go of C");
		expect(heldBy(await owners(f))).toEqual({ [d!.sessionId]: `app:${app.pid}` });
	},
	180_000,
);

test.if(supported)(
	"a remote turn keeps a conversation the window does not show for the release window after it ends",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		const app = await startAppHost(f, [d!.id, c!.id], RELEASE);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		// A remote client runs a turn in C while it is shown.
		const client = await attachToEndpoint(f, c!.sessionId);
		try {
			const sent = await runGjc(f, [
				"sdk",
				"session",
				"send",
				c!.sessionId,
				"--text",
				"remote turn",
				"--wait",
				"--json",
			]);
			expect(sent.exitCode).toBe(0);
		} finally {
			await client.close();
		}
		// Every client has left and C is switched away from: past the grace, the recent remote turn
		// still keeps it, and the app lets go of it once the window ends.
		app.select(d!.id);
		await Bun.sleep(PAST_GRACE_MS);
		expect(heldBy(await owners(f))[c!.sessionId]).toBe(`app:${app.pid}`);
		await waitFor(
			async () => heldBy(await owners(f))[c!.sessionId] === undefined,
			"the app to let go of C",
			RELEASE.backgroundIdleMs + 30_000,
		);
	},
	180_000,
);

test.if(supported)(
	"the app's own turns, including a queued one, do not count as remote use",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		const marker = path.join(f.root, "held");
		const app = await startAppHost(f, [d!.id, c!.id], RELEASE, marker);
		// The app runs a turn in C (shown), and queues another behind it.
		app.prompt(c!.id, "[hold] own turn");
		await waitFor(() => Bun.file(marker).exists(), "the app's turn to run");
		app.prompt(c!.id, "queued own turn");
		// Let the Host admit the second prompt behind the held turn before ending that turn.
		await Bun.sleep(500);
		app.release();
		await waitFor(
			async () =>
				((await app.snapshot()).find(session => session.id === c!.id)?.userTexts ?? []).includes("queued own turn"),
			"the queued turn to run",
		);
		// Switched away from: let go of after the grace, not held for the remote window.
		const switched = Date.now();
		app.select(d!.id);
		await waitFor(async () => heldBy(await owners(f))[c!.sessionId] === undefined, "the app to let go of C");
		expect(Date.now() - switched).toBeLessThan(RELEASE.backgroundIdleMs - 5_000);
	},
	180_000,
);

test.if(supported)(
	"a turn an extension starts, with no request of the app's in flight, does not count as remote use",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		const app = await startAppHost(f, [d!.id, c!.id], RELEASE);
		app.extensionTurn(c!.sessionId, "extension turn");
		await waitFor(
			async () =>
				((await app.snapshot()).find(session => session.id === c!.id)?.userTexts ?? []).includes("extension turn"),
			"the extension's turn to run",
		);
		const switched = Date.now();
		app.select(d!.id);
		await waitFor(async () => heldBy(await owners(f))[c!.sessionId] === undefined, "the app to let go of C");
		expect(Date.now() - switched).toBeLessThan(RELEASE.backgroundIdleMs - 5_000);
	},
	180_000,
);

test.if(supported)(
	"a remote message that joins a run the app started keeps the conversation for the remote window",
	async () => {
		const f = await startFixture(2);
		const [c, d] = f.conversations;
		const marker = path.join(f.root, "held");
		const app = await startAppHost(f, [d!.id, c!.id], RELEASE, marker);
		await waitFor(
			async () => (await liveRows(f, c!.sessionId)).some(row => row.pid === app.pid),
			"the app's endpoint registration",
		);
		// The app's own turn runs in C (shown); a remote client sends into it meanwhile.
		app.prompt(c!.id, "[hold] own turn");
		await waitFor(() => Bun.file(marker).exists(), "the app's turn to run");
		// Without --wait the command returns once the app's session accepted the message, still queued.
		const sent = await runGjc(f, ["sdk", "session", "send", c!.sessionId, "--text", "remote steer", "--json"]);
		expect(sent.exitCode).toBe(0);
		app.release();
		await waitFor(
			async () =>
				((await app.snapshot()).find(session => session.id === c!.id)?.userTexts ?? []).includes("remote steer"),
			"the remote message to run",
		);
		// The remote message ran in the app's run, so once switched away from the conversation is kept
		// past the grace, for the remote window.
		app.select(d!.id);
		await Bun.sleep(PAST_GRACE_MS);
		expect(heldBy(await owners(f))[c!.sessionId]).toBe(`app:${app.pid}`);
	},
	180_000,
);
