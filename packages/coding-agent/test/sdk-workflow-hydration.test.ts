import { afterAll, afterEach, beforeAll, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { runNativeStateCommand } from "@gajae-code/coding-agent/gjc-runtime/state-runtime";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { Settings } from "../src/config/settings";
import * as retirement from "../src/fresh-audit/restart-cleanup";
import { ensureWorkflowSkillActivationState } from "../src/hooks/skill-state";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import * as activeState from "../src/skill-state/active-state";
import { createAssistantMessage } from "./helpers/agent-session-setup";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. Nothing here
// uses the broker, so run in attach-only mode where registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;
let cwd: string | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	authStorage?.close();
	if (cwd) await fs.rm(cwd, { recursive: true, force: true });
	session = undefined;
	authStorage = undefined;
	cwd = undefined;
});

async function resumeSession(
	workflow?: string,
	beforeRestore?: (sessionId: string) => void | Promise<void>,
): Promise<AgentSession> {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-workflow-hydration-"));
	const manager = SessionManager.create(cwd, cwd);
	await manager.ensureOnDisk();
	manager.appendMessage({ role: "user", content: "Persist resumed fixture", timestamp: Date.now() });
	await manager.flush();
	if (workflow) await ensureWorkflowSkillActivationState({ cwd, skill: workflow, sessionId: manager.getSessionId() });
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected persisted session");
	await manager.close();
	const resumed = await SessionManager.open(sessionFile, cwd);
	expect(resumed.getSessionId()).toBe(manager.getSessionId());
	if (workflow) {
		expect(await activeState.readVisibleSkillActiveStateWithStatus(cwd, resumed.getSessionId())).toMatchObject({
			state: { active_skills: [expect.objectContaining({ skill: workflow, session_id: resumed.getSessionId() })] },
		});
	}
	authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	authStorage.setRuntimeApiKey("openai", "test-key");
	await beforeRestore?.(resumed.getSessionId());
	({ session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		sessionManager: resumed,
		authStorage,
		settings: Settings.isolated({ "mcp.discoveryMode": "mcp-only", "compaction.enabled": false }),
		model: getBundledModel("openai", "gpt-4o-mini"),
		hasUI: false,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
	}));
	return session;
}

async function ordinaryTurn(current: AgentSession): Promise<void> {
	const prompt = vi.spyOn(current.agent, "prompt").mockImplementation(async () => {
		const message = createAssistantMessage("Recorded.");
		current.agent.emitExternalEvent({ type: "turn_start" });
		current.agent.emitExternalEvent({ type: "message_end", message });
		current.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	});
	try {
		await current.prompt("Continue the current work.");
		await current.waitForIdle();
	} finally {
		prompt.mockRestore();
	}
}

for (const failure of ["rejected", "failed", "unresolved"] as const) {
	test(`ordinary SDK turn retries ${failure} resumed workflow hydration after storage recovery`, async () => {
		const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
		const current = await resumeSession("deep-interview", () => {
			if (failure === "rejected") stateRead.mockRejectedValueOnce(new Error("Transient state read failure"));
			else stateRead.mockResolvedValueOnce({ status: failure, state: null });
		});
		expect(current.getEffectiveActiveWorkflowSkillState()).toBeUndefined();
		expect(current.getActiveToolNames()).not.toContain("ask");
		expect(current.getDeepInterviewAskStage()).toBeUndefined();
		await ordinaryTurn(current);
		expect(current.getEffectiveActiveWorkflowSkillState()).toEqual({
			skill: "deep-interview",
			sessionId: current.sessionId,
		});
		expect(current.getActiveToolNames()).toContain("ask");
		expect(current.getDeepInterviewAskStage()).toBe("topology");
	}, 30_000);
}

test("confirmed empty restoration adds no hydration or terminal reads on ordinary turns", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession();
	await expect(stateRead.mock.results.at(-1)?.value).resolves.toEqual({ status: "absent", state: null });
	stateRead.mockClear();
	const terminalRefresh = vi.spyOn(current, "refreshEffectiveActiveWorkflowSkillState");
	await ordinaryTurn(current);
	expect(stateRead).not.toHaveBeenCalled();
	expect(terminalRefresh).not.toHaveBeenCalled();
}, 30_000);

test("ordinary turn does not rehydrate a known durable workflow when restart cleanup is unchanged", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession("deep-interview");
	expect(current.getEffectiveActiveWorkflowSkillState()).toEqual({
		skill: "deep-interview",
		sessionId: current.sessionId,
	});
	stateRead.mockClear();
	let readsBeforeRun = -1;
	const prompt = vi.spyOn(current.agent, "prompt").mockImplementation(async () => {
		readsBeforeRun = stateRead.mock.calls.length;
		const message = createAssistantMessage("Recorded.");
		current.agent.emitExternalEvent({ type: "turn_start" });
		current.agent.emitExternalEvent({ type: "message_end", message });
		current.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	});
	try {
		await current.prompt("Continue the current work.");
		await current.waitForIdle();
	} finally {
		prompt.mockRestore();
	}
	expect(readsBeforeRun).toBe(0);
}, 30_000);

for (const scenario of ["deactivated", "replaced"] as const) {
	test(`ordinary turn refreshes an externally ${scenario} durable workflow before agent.prompt`, async () => {
		const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
		const current = await resumeSession("deep-interview");
		const cwd = current.sessionManager.getCwd();
		const sessionId = current.sessionId;
		expect(current.getEffectiveActiveWorkflowSkillState()).toEqual({ skill: "deep-interview", sessionId });
		stateRead.mockClear();
		await activeState.syncSkillActiveState({
			cwd,
			skill: "deep-interview",
			sessionId,
			active: false,
		});
		if (scenario === "replaced") {
			await ensureWorkflowSkillActivationState({ cwd, skill: "ralplan", sessionId });
		}
		let observed: { skill: string; sessionId: string } | undefined;
		let readsAtPrompt = -1;
		const prompt = vi.spyOn(current.agent, "prompt").mockImplementation(async () => {
			observed = current.getEffectiveActiveWorkflowSkillState();
			readsAtPrompt = stateRead.mock.calls.length;
			const message = createAssistantMessage("Recorded.");
			current.agent.emitExternalEvent({ type: "turn_start" });
			current.agent.emitExternalEvent({ type: "message_end", message });
			current.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
		});
		try {
			await current.prompt("Continue the current work.");
			await current.waitForIdle();
		} finally {
			prompt.mockRestore();
		}
		expect(readsAtPrompt).toBeGreaterThan(0);
		expect(observed).toEqual(scenario === "deactivated" ? undefined : { skill: "ralplan", sessionId });
	}, 30_000);
}

test("confirmed empty hydration revalidates durable state after a same-session workflow write", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession();
	await expect(stateRead.mock.results.at(-1)?.value).resolves.toEqual({ status: "absent", state: null });
	stateRead.mockClear();
	await ordinaryTurn(current);
	expect(stateRead).not.toHaveBeenCalled();
	const written = await runNativeStateCommand(
		[
			"write",
			"--mode",
			"deep-interview",
			"--session-id",
			current.sessionId,
			"--input",
			JSON.stringify({ active: true, current_phase: "interviewing" }),
			"--json",
		],
		current.sessionManager.getCwd(),
	);
	expect(written.status, written.stderr).toBe(0);
	await ordinaryTurn(current);
	expect(stateRead).toHaveBeenCalled();
	expect(current.getEffectiveActiveWorkflowSkillState()).toEqual({
		skill: "deep-interview",
		sessionId: current.sessionId,
	});
	expect(current.getActiveToolNames()).toContain("ask");
}, 30_000);

test("failed hydration confirmed empty stops retrying and does not resurrect a cleared workflow", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession("deep-interview", () => {
		stateRead.mockRejectedValueOnce(new Error("Transient state read failure"));
	});
	await activeState.syncSkillActiveState({
		cwd: current.sessionManager.getCwd(),
		skill: "deep-interview",
		sessionId: current.sessionId,
		active: false,
	});
	stateRead.mockClear();
	await ordinaryTurn(current);
	expect(stateRead).toHaveBeenCalledTimes(1);
	expect(current.getEffectiveActiveWorkflowSkillState()).toBeUndefined();
	expect(current.getActiveToolNames()).not.toContain("ask");
	stateRead.mockClear();
	await ordinaryTurn(current);
	expect(stateRead).not.toHaveBeenCalled();
}, 30_000);

test("canonical resumed workflow is hydrated before the first ordinary turn", async () => {
	const current = await resumeSession("deep-interview");
	expect(current.getEffectiveActiveWorkflowSkillState()).toEqual({
		skill: "deep-interview",
		sessionId: current.sessionId,
	});
	expect(current.getActiveToolNames()).toContain("ask");
	expect(current.getDeepInterviewAskStage()).toBe("topology");
}, 30_000);

for (const boundary of ["abort", "new-session", "dispose"] as const) {
	test(`pending hydration cannot restore stale identity across ${boundary}`, async () => {
		const read = activeState.readVisibleSkillActiveStateWithStatus;
		const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
		const current = await resumeSession("deep-interview", () => {
			stateRead.mockRejectedValueOnce(new Error("Transient state read failure"));
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		stateRead.mockImplementationOnce(async (...args) => {
			const result = await read(...args);
			started.resolve();
			await release.promise;
			return result;
		});
		const pending = current.refreshGjcSubskillTools();
		try {
			await started.promise;
			if (boundary === "abort") await current.abort();
			else if (boundary === "new-session") await current.newSession();
			else await current.dispose();
		} finally {
			release.resolve();
			await pending;
		}
		expect(current.getEffectiveActiveWorkflowSkillState()).toBeUndefined();
		expect(current.getDeepInterviewAskStage()).toBeUndefined();
		expect(current.getActiveToolNames()).not.toContain("ask");
	}, 30_000);
}

test("cached deep-interview reconciles ask after nonexplicit active tool reset before prompt", async () => {
	const current = await resumeSession("deep-interview");
	const withoutAsk = current.getActiveToolNames().filter(name => name !== "ask");
	expect(withoutAsk.length).toBeGreaterThan(0);
	await current.setActiveToolsByName(withoutAsk, { explicit: false });
	expect(current.getActiveToolNames()).not.toContain("ask");
	const prompt = vi.spyOn(current.agent, "prompt").mockImplementation(async () => {
		expect(current.getActiveToolNames()).toContain("ask");
		const message = createAssistantMessage("Recorded.");
		current.agent.emitExternalEvent({ type: "turn_start" });
		current.agent.emitExternalEvent({ type: "message_end", message });
		current.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	});
	try {
		await current.prompt("Continue the current work.");
		await current.waitForIdle();
	} finally {
		prompt.mockRestore();
	}
}, 30_000);

test("newSession before the second restored signature settles cannot attach stale ask", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession("deep-interview", () => {
		stateRead.mockRejectedValueOnce(new Error("Transient state read failure"));
	});
	const originalSignature = activeState.computeActiveStateSignature;
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let signatureCalls = 0;
	const signature = vi.spyOn(activeState, "computeActiveStateSignature").mockImplementation(async (cwd, sessionId) => {
		const result = await originalSignature(cwd, sessionId);
		signatureCalls++;
		if (signatureCalls === 2) {
			reached.resolve();
			await release.promise;
		}
		return result;
	});
	const refresh = current.refreshGjcSubskillTools();
	try {
		await reached.promise;
		await current.newSession();
		expect(current.getActiveToolNames()).not.toContain("ask");
	} finally {
		release.resolve();
		await refresh;
		signature.mockRestore();
	}
	expect(current.getActiveToolNames()).not.toContain("ask");
	expect(current.getEffectiveActiveWorkflowSkillState()).toBeUndefined();
}, 30_000);

test("abort during changed signature probe cannot publish the replacement workflow", async () => {
	const current = await resumeSession("deep-interview");
	const cwd = current.sessionManager.getCwd();
	const sessionId = current.sessionId;
	const originalSignature = activeState.computeActiveStateSignature;
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let signatureCalls = 0;
	const signature = vi
		.spyOn(activeState, "computeActiveStateSignature")
		.mockImplementation(async (probeCwd, probeSessionId) => {
			const result = await originalSignature(probeCwd, probeSessionId);
			signatureCalls++;
			if (signatureCalls === 1) {
				reached.resolve();
				await release.promise;
			}
			return result;
		});
	await activeState.syncSkillActiveState({ cwd, skill: "deep-interview", sessionId, active: false });
	await ensureWorkflowSkillActivationState({ cwd, skill: "ralplan", sessionId });
	const continuation = current.continuePersistedHistory();
	let aborting: Promise<void> | undefined;
	try {
		await reached.promise;
		aborting = current.abort();
	} finally {
		release.resolve();
		await Promise.allSettled([continuation, aborting]);
		await current.waitForIdle();
		signature.mockRestore();
	}
	await expect(continuation).rejects.toThrow(/Prompt preflight was cancelled/);
	await expect(aborting).resolves.toBeUndefined();
	expect(current.getEffectiveActiveWorkflowSkillState()?.skill).not.toBe("ralplan");
}, 30_000);

test("abort during an ordinary prompt's changed signature probe cancels before agent.prompt", async () => {
	const current = await resumeSession("deep-interview");
	const cwd = current.sessionManager.getCwd();
	const sessionId = current.sessionId;
	const originalSignature = activeState.computeActiveStateSignature;
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let signatureCalls = 0;
	const signature = vi
		.spyOn(activeState, "computeActiveStateSignature")
		.mockImplementation(async (probeCwd, probeSessionId) => {
			const result = await originalSignature(probeCwd, probeSessionId);
			signatureCalls++;
			if (signatureCalls === 1) {
				reached.resolve();
				await release.promise;
			}
			return result;
		});
	const agentPrompt = vi.spyOn(current.agent, "prompt");
	const refresh = vi.spyOn(current, "refreshGjcSubskillTools").mockResolvedValue();
	await activeState.syncSkillActiveState({ cwd, skill: "deep-interview", sessionId, active: false });
	await ensureWorkflowSkillActivationState({ cwd, skill: "ralplan", sessionId });
	const prompting = current.prompt("Continue the current work.");
	let aborting: Promise<void> | undefined;
	try {
		await reached.promise;
		aborting = current.abort();
	} finally {
		release.resolve();
		await Promise.allSettled([prompting, aborting]);
		await current.waitForIdle();
		signature.mockRestore();
		refresh.mockRestore();
	}
	try {
		await expect(prompting).rejects.toThrow(/Prompt preflight was cancelled/);
		await expect(aborting).resolves.toBeUndefined();
		expect(agentPrompt).not.toHaveBeenCalled();
		expect(current.getEffectiveActiveWorkflowSkillState()?.skill).not.toBe("ralplan");
	} finally {
		agentPrompt.mockRestore();
	}
}, 30_000);

test("uncommitted-only restart cleanup keeps its warning without forcing workflow hydration", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession("deep-interview", async sessionId => {
		await retirement.prepareRestartCleanup({
			cwd: cwd!,
			sourceSessionId: "source-unreceipted",
			sourceArtifact: "artifact://1",
			successorSessionId: sessionId,
			seedId: "00000000-0000-4000-8000-000000000099",
			runs: [{ skill: "ralplan" }],
		});
	});
	await current.workflowGateToolRestoration;
	expect(current.getEffectiveActiveWorkflowSkillState()).toEqual({
		skill: "deep-interview",
		sessionId: current.sessionId,
	});
	expect(current.restartCleanupWarning).toContain("restart receipt");
	expect(current.getActiveToolNames()).toContain("ask");
	stateRead.mockClear();
	let readsBeforeRun = -1;
	const prompt = vi.spyOn(current.agent, "prompt").mockImplementation(async () => {
		readsBeforeRun = stateRead.mock.calls.length;
		const message = createAssistantMessage("Recorded.");
		current.agent.emitExternalEvent({ type: "turn_start" });
		current.agent.emitExternalEvent({ type: "message_end", message });
		current.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	});
	try {
		await current.prompt("Continue the current work.");
		await current.waitForIdle();
	} finally {
		prompt.mockRestore();
	}
	expect(readsBeforeRun).toBe(0);
	expect(current.restartCleanupWarning).toContain("restart receipt");
}, 30_000);

test("disposed sessions do not retry an unknown hydration", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession("deep-interview", () => {
		stateRead.mockRejectedValueOnce(new Error("Transient state read failure"));
	});
	await current.dispose();
	stateRead.mockClear();
	await current.refreshEffectiveActiveWorkflowSkillState();
	expect(stateRead).not.toHaveBeenCalled();
	expect(current.getActiveToolNames()).not.toContain("ask");
}, 30_000);

test("closing admission does not retry unknown hydration before disposal settles", async () => {
	const stateRead = vi.spyOn(activeState, "readVisibleSkillActiveStateWithStatus");
	const current = await resumeSession("deep-interview", () => {
		stateRead.mockRejectedValueOnce(new Error("Transient state read failure"));
	});
	const closing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	current.registerToolSessionCleanup(async () => {
		closing.resolve();
		await release.promise;
	});
	const disposal = current.dispose();
	try {
		await closing.promise;
		stateRead.mockClear();
		await current.refreshEffectiveActiveWorkflowSkillState();
		expect(stateRead).not.toHaveBeenCalled();
		expect(current.getActiveToolNames()).not.toContain("ask");
	} finally {
		release.resolve();
		await disposal;
	}
}, 30_000);
