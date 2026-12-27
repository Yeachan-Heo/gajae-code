import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerCustomApi } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { Terminal } from "@xterm/headless";
import type { FileSink } from "bun";
import { initTheme } from "../src/modes/theme/theme";
import { getBrokerIdentityKey } from "../src/sdk/broker/identity";
import { SpawnAuthorityStore } from "../src/sdk/broker/spawn-authority";
import { getSecureLocalAuthority } from "../src/sdk/secure-local-authority";
import { type SpawnRelationV1, spawnRelationId } from "../src/sdk/subsession-relation";
import { SessionManager } from "../src/session/session-manager";
import { claimSessionOwner, SessionOwnershipTestHooks } from "../src/session/session-ownership";
import { createFixtureBrokerEnvironment } from "./helpers/fixture-broker-cleanup";
import { type ProductionSdkHost, startProductionSdkHost } from "./helpers/sdk-production-host";

const python = Bun.which("python3");
const enabled = python !== null && process.platform !== "win32";

class PtyProcess {
	readonly terminal: Terminal;
	readonly process: Bun.Subprocess<"pipe", "pipe", "pipe">;
	#raw = "";
	#stderr = "";
	#stdin: FileSink;

	constructor(cols: number, rows: number, args: string[], options: { cwd: string; env: Record<string, string> }) {
		this.terminal = new Terminal({ cols, rows, allowProposedApi: true });
		const proxy = path.resolve(import.meta.dirname, "fixtures/pty_proxy.py");
		this.process = Bun.spawn([python!, proxy, String(cols), String(rows), ...args], {
			cwd: options.cwd,
			env: options.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		this.#stdin = this.process.stdin;
		void this.#readStdout();
		void this.#readStderr();
	}

	async #readStdout(): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of this.process.stdout) {
			this.#raw += decoder.decode(chunk, { stream: true });
			this.terminal.write(chunk);
		}
	}

	async #readStderr(): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of this.process.stderr) {
			this.#stderr += decoder.decode(chunk, { stream: true });
		}
	}

	raw(): string {
		return this.#raw;
	}

	stderr(): string {
		return this.#stderr;
	}

	screen(): string {
		const buffer = this.terminal.buffer.active;
		const lines: string[] = [];
		for (let y = 0; y < this.terminal.rows; y += 1)
			lines.push(buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? "");
		return lines.join("\n");
	}

	async write(data: string): Promise<void> {
		this.#stdin.write(`${JSON.stringify({ op: "write", data })}\n`);
		await this.#stdin.flush();
	}

	async resize(cols: number, rows: number): Promise<void> {
		this.terminal.resize(cols, rows);
		this.#stdin.write(`${JSON.stringify({ op: "resize", cols, rows })}\n`);
		await this.#stdin.flush();
	}

	async waitForScreen(marker: string | ((screen: string) => boolean), timeoutMs = 10_000): Promise<string> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const screen = this.screen();
			const matched = typeof marker === "string" ? screen.includes(marker) : marker(screen);
			if (matched) return screen;
			await Bun.sleep(25);
		}
		throw new Error(
			`Timed out waiting for PTY screen ${JSON.stringify(marker)}.\nSCREEN:\n${this.screen()}\nRAW TAIL:\n${JSON.stringify(this.#raw.slice(-1200))}\nSTDERR:\n${this.#stderr}`,
		);
	}

	async waitForExit(timeoutMs = 5_000): Promise<number> {
		const result = await Promise.race([this.process.exited, Bun.sleep(timeoutMs).then(() => "timeout" as const)]);
		if (result === "timeout") {
			throw new Error(`PTY process did not exit.\nSCREEN:\n${this.screen()}\nSTDERR:\n${this.#stderr}`);
		}
		return result;
	}

	async close(): Promise<void> {
		if (this.process.exitCode === null) {
			try {
				this.#stdin.write(`${JSON.stringify({ op: "close" })}\n`);
				await this.#stdin.flush();
			} catch {}
			const exited = await Promise.race([this.process.exited.then(() => true), Bun.sleep(1500).then(() => false)]);
			if (!exited) this.process.kill();
			await this.process.exited.catch(() => {});
		}
		this.terminal.dispose();
	}
}

type SessionOwnerRow = { sessionId?: string; holder?: { pid?: number; surface?: string } };

async function sessionOwners(cli: string, env: Record<string, string>, cwd: string): Promise<SessionOwnerRow[]> {
	const child = Bun.spawn([process.execPath, cli, "session", "owners", "--json"], {
		cwd,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = await new Response(child.stdout).text();
	const stderr = await new Response(child.stderr).text();
	const exitCode = await child.exited;
	if (exitCode !== 0) throw new Error(`gjc session owners failed: ${stderr}${stdout}`);
	return (JSON.parse(stdout) as { owners?: SessionOwnerRow[] }).owners ?? [];
}

function attachEnv(_root: string, agentDir: string): Record<string, string> {
	const fixtureEnv = createFixtureBrokerEnvironment(agentDir, agentDir);
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(fixtureEnv)) {
		if (value !== undefined) env[key] = String(value);
	}
	env.TERM = "xterm-256color";
	env.GJC_TUI_NO_ANIMATION = "1";
	return env;
}

function installDeterministicProvider(host: ProductionSdkHost): { calls: () => number } {
	let calls = 0;
	const mock = createMockModel({
		handler: async () => {
			calls += 1;
			return { content: [`deterministic pty response ${calls}`] };
		},
	});
	registerCustomApi("attach-pty-fixture", mock.stream, "attach-pty-fixture");
	const session = host.session as unknown as {
		model?: Record<string, unknown>;
		agent: { streamFn: unknown };
	};
	if (!session.model) throw new Error("Host session has no model to pin to the deterministic provider");
	Object.defineProperty(session.model, "api", { value: "attach-pty-fixture", configurable: true });
	session.agent.streamFn = mock.stream;
	return { calls: () => calls };
}

function seedTranscript(host: ProductionSdkHost, count: number): void {
	const manager = (host.session as unknown as { sessionManager: { appendMessage: (entry: unknown) => void } })
		.sessionManager;
	for (let index = 0; index < count; index += 1) {
		const text = `PTY scroll entry ${String(index).padStart(2, "0")} — 한글 CJK width check ${"x".repeat(24)}`;
		manager.appendMessage({
			role: index % 2 === 0 ? "user" : "assistant",
			content: index % 2 === 0 ? text : [{ type: "text", text }],
			timestamp: index + 1,
		});
	}
}

async function enrollHostedChild(root: string, sessionId: string): Promise<void> {
	const agentDir = path.join(root, ".gjc", "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	fs.mkdirSync(stateRoot, { recursive: true });
	const canonicalRoot = fs.realpathSync(root);
	const canonicalStateRoot = fs.realpathSync(stateRoot);
	const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
	await store.open();
	const lifecycleIdentity = `attach-pty-hosted-child:${sessionId}`;
	const parentSessionId = "attach-pty-parent";
	const joined = await store.claimOrJoin(lifecycleIdentity, "a".repeat(64), "b".repeat(64), parentSessionId);
	if (joined.kind !== "owner") throw new Error(`Fixture hosted-child claim was not owned: ${joined.kind}`);
	const now = Date.now();
	const relation: SpawnRelationV1 = {
		version: 1,
		relationId: spawnRelationId(lifecycleIdentity),
		parentSessionId,
		rootSessionId: parentSessionId,
		childSessionId: sessionId,
		createdAt: now,
		workspace: { cwd: canonicalRoot, worktreeRoot: null },
	};
	const started = await store.persistTransition(lifecycleIdentity, {
		claimId: joined.claim.claimId,
		from: "prepared",
		to: "substrate_starting",
		childId: sessionId,
		launchCwd: canonicalRoot,
	});
	await store.persistTransition(lifecycleIdentity, {
		claimId: started.claim.claimId,
		from: "substrate_starting",
		to: "authority_active",
		childId: sessionId,
		authority: {
			version: 1,
			authorityId: "attach-pty-authority",
			claimId: started.claim.claimId,
			childId: sessionId,
			ownerSessionId: parentSessionId,
			ownerKind: "parent",
			ownerEndpointGeneration: 1,
			ownerPid: process.pid,
			ownerIncarnation: `attach-pty-parent-${process.pid}`,
			ownerCwd: canonicalRoot,
			ownerStateRoot: canonicalStateRoot,
			lifecycleIdentity,
			substrateKind: "headless",
			providerIdentity: "attach-pty-fixture",
			pid: process.pid,
			processIncarnation: `attach-pty-child-${process.pid}`,
			endpointCwd: canonicalRoot,
			endpointStateRoot: canonicalStateRoot,
			endpointStateRootIdentity: canonicalStateRoot,
			closeState: "active",
			relation,
			createdAt: now,
			updatedAt: now,
		},
	});
}

beforeAll(() => initTheme());

describe.skipIf(!enabled)("gjc attach two-PTY integration", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length) {
			const cleanup = cleanups.pop()!;
			await cleanup().catch(() => {});
		}
	});

	async function setup() {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-attach-pty-"));
		const agentDir = path.join(root, ".gjc", "agent");
		const priorOpenAiKey = process.env.OPENAI_API_KEY;
		process.env.OPENAI_API_KEY = "fixture-key";
		await getSecureLocalAuthority(agentDir);
		const sessionManager = SessionManager.inMemory(root);
		const enrolledSessionId = sessionManager.getSessionId();
		await enrollHostedChild(root, enrolledSessionId);
		const host = await startProductionSdkHost(root, {
			sessionManager,
			sessionWiredNotificationsHost: true,
		});
		expect(host.sessionId).toBe(enrolledSessionId);
		const provider = installDeterministicProvider(host);
		seedTranscript(host, 30);
		const env = attachEnv(root, agentDir);
		const cli = path.resolve(import.meta.dirname, "../src/cli.ts");
		const packageDir = path.resolve(import.meta.dirname, "..");
		const spawnAttach = (
			cols: number,
			rows: number,
			options: { agentDir?: string; env?: Record<string, string> } = {},
		) =>
			new PtyProcess(
				cols,
				rows,
				[
					process.execPath,
					cli,
					"attach",
					host.sessionId,
					...(options.agentDir ? ["--agent-dir", options.agentDir] : []),
				],
				{ cwd: packageDir, env: options.env ?? env },
			);
		cleanups.push(async () => {
			await host.stop().catch(() => {});
			if (priorOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = priorOpenAiKey;
			fs.rmSync(root, { recursive: true, force: true });
		});
		return { root, host, provider, spawnAttach, env, packageDir, cli, agentDir };
	}

	test("two simultaneous terminals view one child; scrolling, resize, Ctrl+S draft preservation, detach, and continued prompt on the other terminal", async () => {
		const { root, host, provider, spawnAttach, env, packageDir, cli, agentDir } = await setup();
		const priorHomeOverride = SessionOwnershipTestHooks.homeOverride;
		SessionOwnershipTestHooks.homeOverride = env.HOME ?? root;
		const claimResult = await claimSessionOwner(host.sessionId, { surface: "terminal" });
		expect(claimResult.status).toBe("claimed");
		if (claimResult.status !== "claimed") throw new Error("Fixture writer claim was not acquired");
		cleanups.push(async () => {
			claimResult.claim.release();
			SessionOwnershipTestHooks.homeOverride = priorHomeOverride;
		});
		const ownersBefore = (await sessionOwners(cli, env, packageDir)).filter(
			owner => owner.sessionId === host.sessionId,
		);
		expect(ownersBefore.length).toBeGreaterThan(0);
		expect(ownersBefore[0]?.holder?.pid).toBe(process.pid);
		const first = spawnAttach(120, 36);
		const callerDefaultAgentDir = path.join(root, "caller-default", "agent");
		const callerDefaultEnv = {
			...env,
			GJC_AGENT_DIR: callerDefaultAgentDir,
			GJC_CODING_AGENT_DIR: callerDefaultAgentDir,
			PI_CODING_AGENT_DIR: callerDefaultAgentDir,
		};
		// The second caller's default agent directory differs from the hosted broker;
		// --agent-dir must target the explicit broker directory.
		const second = spawnAttach(120, 36, { agentDir, env: callerDefaultEnv });
		cleanups.push(() => first.close());
		cleanups.push(() => second.close());

		const target = "Target:";
		const sessionMarker = host.sessionId;
		for (const terminal of [first, second]) {
			const screen = await terminal.waitForScreen(
				value =>
					value.includes(target) &&
					value.includes(sessionMarker) &&
					value.includes("Mode: READ-ONLY") &&
					value.includes("[connected]") &&
					value.includes("parent-owned") &&
					value.includes("PTY scroll entry 29"),
				10_000,
			);
			expect(screen).toContain("p:pending(0)");
			expect(screen).toContain("c:toggle");
			expect(screen).toContain("X:close");
		}

		// Both terminals are attached at once and follow the tail. Attaching is observer-only:
		// the single-writer claim's holder stays exactly as it was before either view opened.
		expect(first.screen()).toContain("PTY scroll entry 29");
		expect(second.screen()).toContain("PTY scroll entry 29");
		const ownerIdentity = (rows: SessionOwnerRow[]) =>
			rows.map(row => ({ sessionId: row.sessionId, holder: row.holder }));
		const ownersAttached = (await sessionOwners(cli, env, packageDir)).filter(
			owner => owner.sessionId === host.sessionId,
		);
		expect(ownerIdentity(ownersAttached)).toEqual(ownerIdentity(ownersBefore));

		// Scrolling to the beginning and back to follow the tail.
		await first.write("g");
		expect(await first.waitForScreen(value => value.includes("PTY scroll entry 00"))).not.toContain(
			"PTY scroll entry 29",
		);
		await first.write("G");
		await first.waitForScreen(value => value.includes("PTY scroll entry 29"));

		// Resize from wide to narrow and back without losing the target/detail state.
		await first.resize(80, 24);
		await first.waitForScreen(
			value => value.includes("Target:") && value.includes("roster") && value.includes("PTY scroll entry 29"),
		);
		expect(first.terminal.cols).toBe(80);
		expect(first.terminal.rows).toBe(24);
		await first.resize(160, 48);
		await first.waitForScreen(
			value => value.includes("Target:") && value.includes("Sessions [1]") && value.includes("PTY scroll entry 29"),
		);

		// Control mode, focused composer, and Ctrl+S back-out preserve the draft without detaching.
		await first.write("c");
		await first.waitForScreen(value => value.includes("Mode: CONTROL"));
		await first.write("i");
		await first.waitForScreen(value => value.includes("Prompt") && value.includes("GJC"));
		await first.write("pty draft 한글");
		await first.waitForScreen(value => value.includes("pty draft 한글"));
		await first.write("\x13"); // Ctrl+S leaves composer, does not detach
		await first.waitForScreen(value => value.includes("Mode: CONTROL") && !value.includes("Prompt"));
		expect(first.process.exitCode).toBeNull();
		await first.write("i");
		await first.waitForScreen(value => value.includes("pty draft 한글"));
		await first.write("\x1b"); // leave composer
		await first.waitForScreen(value => !value.includes("Prompt"));
		await first.write("\x1b"); // detail -> roster
		const roster = await first.waitForScreen(
			value => value.includes("Sessions [1]") && value.includes("Enter:focus"),
		);
		expect(roster).toContain("Target:");
		expect(first.process.exitCode).toBeNull();

		// A pending workflow gate appears in both attached views and is answered exactly once from the second terminal.
		const gate = host.triggerGate({
			gate_id: "pty-gate",
			stage: "ralplan",
			kind: "approval",
			schema: { type: "object", properties: { decision: { enum: ["approve"] } } },
			schema_hash: "pty-hash",
			context: { title: "Approve the PTY gate?" },
			created_at: new Date().toISOString(),
			required: true,
			options: [{ value: { decision: "approve" }, label: "Approve" }],
		} as never);
		expect(gate.registered).toBe(true);
		if (!gate.registered) throw new Error(gate.reason);
		await first.waitForScreen(value => value.includes("p:pending(1)"), 8_000);
		await second.waitForScreen(value => value.includes("p:pending(1)"), 8_000);
		await second.write("p");
		await second.waitForScreen(value => value.includes("[WORKFLOW GATE]") && value.includes("Approve the PTY gate?"));
		await second.write("c");
		await second.waitForScreen(value => value.includes("CONTROL"));
		await second.write("\r");
		await second.waitForScreen(value => value.includes("Approve"));
		await second.write("\r");
		await second.waitForScreen(value => !value.includes("Pending interactions"));
		await expect(Promise.race([gate.result, Bun.sleep(2_000).then(() => "timeout")])).resolves.toEqual({
			decision: "approve",
		});
		await second.waitForScreen(value => value.includes("p:pending(0)"), 8_000);

		// Prompt from the second terminal runs on the deterministic provider and is visible live.
		await second.write("i");
		await second.waitForScreen(value => value.includes("Prompt") && value.includes("GJC"));
		await second.write("deterministic prompt from pty");
		await second.waitForScreen(value => value.includes("deterministic prompt from pty"));
		await second.write("\r");
		const promptScreen = await second.waitForScreen(
			value => value.includes("deterministic pty response 1") || value.includes("deterministic pty response"),
			10_000,
		);
		expect(promptScreen).toContain("deterministic pty response");
		expect(provider.calls()).toBe(1);

		// First terminal is on the roster; Escape there detaches only, leaving the child and second terminal alive.
		await first.waitForScreen(value => value.includes("Sessions [1]") && value.includes("Enter:focus"));
		await first.write("\x1b");
		expect(await first.waitForExit()).toBe(0);
		expect(second.process.exitCode).toBeNull();
		const ownersAfterDetach = (await sessionOwners(cli, env, packageDir)).filter(
			owner => owner.sessionId === host.sessionId,
		);
		expect(ownerIdentity(ownersAfterDetach)).toEqual(ownerIdentity(ownersBefore));
		const secondAfterDetach = second.screen();
		expect(secondAfterDetach).toContain("Target:");

		// The second terminal still has the same live child and can ask the deterministic provider again.
		await second.write("i");
		await second.waitForScreen(value => value.includes("Prompt") && value.includes("GJC"));
		await second.write("second prompt after detach");
		await second.waitForScreen(value => value.includes("second prompt after detach"));
		await second.write("\r");
		await second.waitForScreen(value => value.includes("deterministic pty response 2"), 10_000);
		expect(provider.calls()).toBe(2);

		// Detach the second terminal through Ctrl+C; the hosted child remains running.
		await second.write("\x03");
		expect(await second.waitForExit()).toBe(0);
		expect(host.session.isStreaming).toBe(false);
	}, 30_000);
});
