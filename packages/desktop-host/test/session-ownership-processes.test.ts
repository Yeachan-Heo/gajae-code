import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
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
	createAgentSession,
	probeSessionOwners,
} from "@gajae-code/coding-agent/sdk";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import type { Subprocess } from "bun";
import { DesktopHost } from "../src/host";
import {
	type DesktopFrame,
	type DesktopProject,
	type DesktopRequest,
	type DesktopSession,
	parseRequest,
} from "../src/protocol";

/**
 * The app and a real second gjc process on one session, through the kernel claim both take under
 * the same home: whichever holds the session writes it, and the other is refused before it writes.
 */
const supported = process.platform === "linux" || process.platform === "darwin";
const peerScript = path.join(import.meta.dir, "fixtures", "ownership-peer.ts");
/** The ownership modules' code-only test slot; the test preload fills it with an isolated home. */
const ownershipSlot = (globalThis as unknown as Record<symbol, { homeOverride?: string }>)[
	Symbol.for("gajae-code.session-ownership.test-hooks.v1")
] as { homeOverride?: string };

let environment: NodeJS.ProcessEnv;
let previousAgentDir: string;
let preloadHome: string | undefined;
let home: string;
const cleanups: Array<() => Promise<void>> = [];
const peers: Subprocess<"pipe", "pipe", "pipe">[] = [];

beforeEach(async () => {
	environment = { ...process.env };
	previousAgentDir = getAgentDir();
	process.env.GJC_DESKTOP_ISOLATED = "1";
	process.env.GJC_NO_TITLE = "1";
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
	// The app (this process) and the peer claim under one home, as an app and a terminal of one user do.
	home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-owners-")));
	preloadHome = ownershipSlot.homeOverride;
	ownershipSlot.homeOverride = home;
});

afterEach(async () => {
	try {
		while (cleanups.length) await cleanups.pop()?.();
	} finally {
		for (const peer of peers.splice(0)) {
			peer.kill("SIGKILL");
			await peer.exited;
		}
		ownershipSlot.homeOverride = preloadHome;
		vi.restoreAllMocks();
		for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
		Object.assign(process.env, environment);
		setAgentDir(previousAgentDir);
		await fs.rm(home, { recursive: true, force: true });
	}
});

/** A real second process, with `HOME` at the shared temp home and no gjc or XDG overrides. */
async function startPeer(variables: Record<string, string>) {
	const env: Record<string, string | undefined> = { ...process.env, HOME: home, ...variables };
	for (const key of Object.keys(env))
		if (key.startsWith("XDG_") || /^(GJC|PI)_(CONFIG|CODING_AGENT)_DIR$/.test(key)) delete env[key];
	const peer = Bun.spawn([process.execPath, peerScript], {
		cwd: import.meta.dir,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	peers.push(peer);
	const reader = peer.stdout.getReader();
	let buffered = "";
	const nextLine = async (): Promise<Record<string, unknown>> => {
		while (!buffered.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`peer exited early: ${await new Response(peer.stderr).text()}`);
			buffered += new TextDecoder().decode(value);
		}
		const index = buffered.indexOf("\n");
		const line = buffered.slice(0, index);
		buffered = buffered.slice(index + 1);
		return JSON.parse(line) as Record<string, unknown>;
	};
	return { peer, first: await nextLine(), nextLine };
}

async function fixture() {
	const api = `desktop-ownership-${crypto.randomUUID()}`;
	const model = createMockModel({
		provider: "desktop-ownership-fixture",
		handler: async () => ({ content: ["answer"] }),
	});
	Object.defineProperty(model, "api", { value: api });
	registerCustomApi(api, model.stream, api);
	cleanups.push(async () => unregisterCustomApis(api));
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-ownership-")));
	const dataDir = path.join(directory, "app");
	const agentDir = path.join(dataDir, "agent");
	const projectDir = path.join(directory, "project");
	await fs.mkdir(projectDir);
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	process.env.GJC_CODING_AGENT_DIR = agentDir;
	setAgentDir(agentDir);
	await setModelPresetRegistryDisabled({ agentDir, disabled: true });
	const frames: DesktopFrame[] = [];
	const created: CreateAgentSessionResult[] = [];
	const createSession = async (options: CreateAgentSessionOptions) => {
		const result = await createAgentSession({
			...options,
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
		});
		result.session.modelRegistry.authStorage.setRuntimeApiKey(model.provider, "fixture-only");
		result.session.settings.set("compaction.enabled", false);
		result.session.settings.set("retry.enabled", false);
		result.session.settings.set("async.enabled", false);
		created.push(result);
		return result;
	};
	const createHost = () => new DesktopHost({ dataDir, emit: frame => frames.push(frame), createSession });
	let host = createHost();
	await host.initialize();
	cleanups.push(async () => {
		await host.close();
		await Promise.all(created.map(result => result.session.awaitDisposeCompletion()));
		await fs.rm(directory, { recursive: true, force: true });
	});
	const call = async <T>(method: DesktopRequest["method"], params: Record<string, unknown> = {}): Promise<T> => {
		const id = crypto.randomUUID();
		await host.handle(parseRequest(JSON.stringify({ id, method, params })));
		const frame = frames.findLast(item => item.type === "response" && item.id === id);
		if (frame?.type !== "response") throw new Error(`Missing response for ${method}`);
		if (!frame.ok) throw new Error(frame.error);
		return frame.result as T;
	};
	const project = await call<DesktopProject>("project.open", { path: projectDir });
	const session = await call<DesktopSession>("session.create", { projectId: project.id });
	await call("prompt", { sessionId: session.id, text: "app turn" });
	const sdk = created.at(-1)!.session;
	const file = sdk.sessionManager.getSessionFile()!;
	return {
		call,
		model,
		agentDir,
		projectDir,
		session,
		file,
		sdkSessionId: sdk.sessionId,
		/** Ends this Host (its claims end with its sessions) and starts a fresh one on the same catalog. */
		restart: async () => {
			await host.close();
			await Promise.all(created.map(result => result.session.awaitDisposeCompletion()));
			host = createHost();
			await host.initialize();
		},
		close: () => host.close(),
	};
}

const userTexts = (session: DesktopSession) =>
	session.messages.filter(message => message.role === "user").map(message => message.text);

describe.if(supported)("the app and a terminal on one session", () => {
	test("a conversation a terminal holds is shown read-only, and nothing the app sends reaches it", async () => {
		const h = await fixture();
		await h.restart();
		const { first } = await startPeer({ PEER_MODE: "hold", PEER_SESSION_ID: h.sdkSessionId });
		expect(first).toMatchObject({ status: "claimed" });
		const before = await Bun.file(h.file).text();
		const calls = h.model.calls.length;

		const shown = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(shown.connection?.state).toBe("elsewhere");
		expect(userTexts(shown)).toEqual(["app turn"]);
		await expect(h.call("prompt", { sessionId: h.session.id, text: "not here" })).rejects.toThrow();

		expect(h.model.calls).toHaveLength(calls);
		expect(await Bun.file(h.file).text()).toBe(before);
	}, 60_000);

	test("once the terminal is killed, the claim is free and the app opens and writes the conversation", async () => {
		const h = await fixture();
		await h.restart();
		const { peer, first } = await startPeer({ PEER_MODE: "hold", PEER_SESSION_ID: h.sdkSessionId });
		expect(first).toMatchObject({ status: "claimed" });
		expect((await h.call<DesktopSession>("session.select", { sessionId: h.session.id })).connection?.state).toBe(
			"elsewhere",
		);

		peer.kill("SIGKILL");
		await peer.exited;
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toEqual({ state: "free" });

		const reopened = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(reopened.connection?.state).toBe("connected");
		await h.call("prompt", { sessionId: h.session.id, text: "after the terminal" });
		expect(await Bun.file(h.file).text()).toContain("after the terminal");
		const probe = (await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId);
		expect(probe).toMatchObject({ state: "held", self: true, holder: { surface: "app", pid: process.pid } });
	}, 60_000);

	test("a terminal resuming a conversation the app holds is refused, naming the app", async () => {
		const h = await fixture();
		const before = await Bun.file(h.file).text();
		const { first } = await startPeer({
			PEER_MODE: "open",
			PEER_FILE: h.file,
			PEER_CWD: h.projectDir,
			PEER_AGENT_DIR: h.agentDir,
		});
		expect(first).toMatchObject({
			status: "held",
			code: "session_held",
			holder: { surface: "app", pid: process.pid },
		});
		expect(await Bun.file(h.file).text()).toBe(before);
	}, 60_000);

	test("quitting the app frees its conversations for a terminal", async () => {
		const h = await fixture();
		await h.close();
		const { first } = await startPeer({
			PEER_MODE: "open",
			PEER_FILE: h.file,
			PEER_CWD: h.projectDir,
			PEER_AGENT_DIR: h.agentDir,
		});
		expect(first).toMatchObject({ status: "opened", sessionId: h.sdkSessionId });
	}, 60_000);
});
