/**
 * A remote `turn.steer` through a real SDK host and session. A steer the session admits joins the
 * running run, as before. A steer it cannot admit (no run is live) is queued as a follow-up and starts
 * a run of its own: that run is the remote client's, so it reads as remote input (`isSdkRunActive`)
 * and its terminal is published under the steer's correlation.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel, type MockResponse, registerMockApi } from "@gajae-code/ai/providers/mock";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { initializeExtensions } from "../src/modes/runtime-init";
import { createAgentSession } from "../src/sdk";
import { startFixtureBrokerWithLeaseForTest } from "../src/sdk/broker/ensure";
import { SdkClient, type SdkFrame } from "../src/sdk/client/client";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import {
	cleanupFixtureRoot,
	createFixtureBrokerEnvironment,
	createFixtureRootCleanup,
	type FixtureRootCleanup,
	registerFixtureRuntime,
	withFixtureBrokerEnvironment,
} from "./helpers/fixture-broker-cleanup";

const NOTIFICATION_ENV_KEYS = ["GJC_NOTIFY", "GJC_NOTIFICATIONS", "GJC_NOTIFICATIONS_TOKEN"] as const;

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(10);
	}
}

interface Accepted {
	ok: true;
	result: { commandId: string; turnId: string };
}

/**
 * A real session with an SDK-only host, a broker and a WebSocket client. The model answers with
 * `responses` in order; `isSdkRunActive` is recorded at every run start.
 */
async function withHost(
	responses: MockResponse[],
	body: (fixture: {
		client: SdkClient;
		session: Awaited<ReturnType<typeof createAgentSession>>["session"];
		mock: ReturnType<typeof createMockModel>;
		atRunStart: boolean[];
		atTurnStart: boolean[];
		terminal: (commandId: string) => SdkFrame | undefined;
	}) => Promise<void>,
): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-steer-run-token-"));
	const agentDir = path.join(root, "agent");
	const savedEnv = NOTIFICATION_ENV_KEYS.map(key => [key, process.env[key]] as const);
	let cleanup: FixtureRootCleanup | undefined;
	let client: SdkClient | undefined;
	const failures: unknown[] = [];
	try {
		for (const key of NOTIFICATION_ENV_KEYS) delete process.env[key];
		const started = await withFixtureBrokerEnvironment(() =>
			startFixtureBrokerWithLeaseForTest({ agentDir, env: createFixtureBrokerEnvironment(root, agentDir) }),
		);
		cleanup = createFixtureRootCleanup(root, agentDir, started.lease);
		registerMockApi();
		const mock = createMockModel({ responses });
		const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
		authStorage.setRuntimeApiKey(mock.model.provider, "test-key");
		registerFixtureRuntime(cleanup, {
			key: "auth",
			requiredOwner: "runtime",
			dispose: async () => authStorage.close(),
		});
		const sessionManager = SessionManager.create(root, path.join(root, "sessions"));
		await sessionManager.ensureOnDisk();
		const settings = await Settings.init({ cwd: root, agentDir });
		settings.set("compaction.enabled", false);
		settings.set("todo.enabled", false);
		settings.set("todo.reminders", false);
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			sessionManager,
			authStorage,
			model: mock.model,
			settings,
			hasUI: false,
			toolNames: [],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		registerFixtureRuntime(cleanup, {
			key: `session:${session.sessionId}`,
			requiredOwner: "runtime-and-broker",
			shutdown: async () => void (await session.extensionRunner?.emit({ type: "session_shutdown" })),
			dispose: () => session.dispose(),
		});
		const atRunStart: boolean[] = [];
		const atTurnStart: boolean[] = [];
		session.subscribe(event => {
			if (event.type === "agent_start") atRunStart.push(session.isSdkRunActive);
			if (event.type === "turn_start") atTurnStart.push(session.isSdkRunActive);
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		const endpointFile = Bun.file(path.join(root, ".gjc", "state", "sdk", `${session.sessionId}.json`));
		await waitFor(async () => await endpointFile.exists(), "SDK endpoint");
		const endpoint = (await endpointFile.json()) as { url: string; token: string };
		client = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 5_000, reconnectAttempts: 0 });
		const frames: SdkFrame[] = [];
		client.onFrame(frame => frames.push(frame));
		await client.request({ type: "event_replay", sinceSeq: 0 });
		// The SDK-only host wraps terminals in an event envelope.
		const terminal = (commandId: string) =>
			frames
				.map(frame => (frame.type === "event" ? (frame.payload as SdkFrame | undefined) : frame))
				.find(
					frame =>
						(frame?.type === "agent_end" || frame?.type === "agent_failed") && frame.commandId === commandId,
				);
		await body({ client, session, mock, atRunStart, atTurnStart, terminal });
	} catch (error) {
		failures.push(error);
	} finally {
		for (const release of [
			() => client?.close(),
			() => (cleanup ? cleanupFixtureRoot(cleanup) : fs.rm(root, { recursive: true, force: true })),
			() => resetSettingsForTest(),
		]) {
			try {
				await release();
			} catch (error) {
				failures.push(error);
			}
		}
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, "steer run-token fixture failed");
}

test("a remote steer with no run to join starts a remote run, and its terminal carries the steer's correlation", async () => {
	await withHost(
		[
			{ content: ["FIRST"], stopReason: "stop" },
			{ content: ["STEER-RUN"], stopReason: "stop" },
		],
		async ({ client, session, mock, atRunStart, terminal }) => {
			// A finished remote prompt leaves the conversation ready to continue.
			const prompt = (await client.control("turn.prompt", { text: "remote prompt" })) as Accepted;
			await waitFor(() => terminal(prompt.result.commandId) !== undefined, "the prompt's terminal");
			await session.waitForIdle();
			// No run is live, so the session cannot admit the steer: it is queued as a follow-up and starts a run.
			const steer = (await client.control("turn.steer", { text: "remote steer" })) as Accepted;
			expect(steer).toMatchObject({ ok: true, result: { accepted: true } });
			await waitFor(() => mock.calls.length === 2, "the steer's run");
			await session.waitForIdle();
			// The run the steer started reads as remote input.
			expect(atRunStart).toEqual([true, true]);
			// And its terminal is published under the steer's correlation.
			await waitFor(() => terminal(steer.result.commandId) !== undefined, "the steer's terminal");
			expect(terminal(steer.result.commandId)).toMatchObject({
				type: "agent_end",
				turnId: steer.result.turnId,
				outcome: { kind: "stopped", reason: "end_turn" },
			});
		},
	);
}, 60_000);

test("a remote steer admitted into a running remote run joins it, as before", async () => {
	await withHost(
		[
			{ content: ["FIRST"], stopReason: "stop", delayMs: 1_500 },
			{ content: ["AFTER-STEER"], stopReason: "stop" },
		],
		async ({ client, session, mock, atRunStart, terminal }) => {
			const prompt = (await client.control("turn.prompt", { text: "remote prompt" })) as Accepted;
			await waitFor(() => mock.calls.length === 1, "the prompt's first model call");
			// The run is live: the steer is admitted and taken at its next turn boundary.
			const steer = (await client.control("turn.steer", { text: "remote steer" })) as Accepted;
			expect(steer).toMatchObject({ ok: true, result: { accepted: true } });
			await waitFor(() => terminal(prompt.result.commandId) !== undefined, "the prompt's terminal");
			await session.waitForIdle();
			// One run took both: the prompt's, remote from its start; the steer's text reached the model.
			expect(atRunStart).toEqual([true]);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("remote steer");
			expect(terminal(prompt.result.commandId)).toMatchObject({ type: "agent_end", turnId: prompt.result.turnId });
			// The admitted steer publishes no terminal of its own, as before.
			expect(terminal(steer.result.commandId)).toBeUndefined();
		},
	);
}, 60_000);

test("a remote steer into the embedding's own run marks it remote until it ends; the next local run is not", async () => {
	await withHost(
		[
			{ content: ["APP-FIRST"], stopReason: "stop", delayMs: 1_500 },
			{ content: ["AFTER-STEER"], stopReason: "stop" },
			{ content: ["LOCAL"], stopReason: "stop" },
		],
		async ({ client, session, mock, atRunStart, atTurnStart, terminal }) => {
			// The embedding starts its own run: it holds no SDK token.
			const own = session.prompt("app prompt");
			await waitFor(() => mock.calls.length === 1, "the app's first model call");
			// A remote client steers into it without naming a run (unfenced).
			const steer = (await client.control("turn.steer", { text: "remote steer" })) as Accepted;
			expect(steer).toMatchObject({ ok: true, result: { accepted: true } });
			await own;
			await session.waitForIdle();
			// The app's run read local at its start and remote from the turn the steer opened.
			expect(atRunStart).toEqual([false]);
			expect(atTurnStart).toEqual([false, true]);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("remote steer");
			// It stayed the app's run: the steer publishes no terminal of its own.
			expect(terminal(steer.result.commandId)).toBeUndefined();
			// The run ended; the embedding's next run is local again.
			expect(session.isSdkRunActive).toBe(false);
			await session.prompt("local prompt");
			await session.waitForIdle();
			expect(atRunStart).toEqual([false, false]);
			expect(atTurnStart).toEqual([false, true, false]);
		},
	);
}, 60_000);
