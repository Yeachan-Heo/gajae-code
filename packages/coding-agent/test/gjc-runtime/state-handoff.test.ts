import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai/types";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	crystalMarkdown,
	crystalSnapshotDigest,
	type DeepInterviewCrystal,
} from "@gajae-code/coding-agent/gjc-runtime/deep-interview-crystallize";
import {
	assertDeepInterviewCrystalCoversLiveTranscript,
	authoritativeConversationSnapshot,
	runNativeDeepInterviewCommand,
} from "@gajae-code/coding-agent/gjc-runtime/deep-interview-runtime";
import {
	createDeepInterviewIntentManifest,
	reviewDeepInterviewIntent,
} from "@gajae-code/coding-agent/gjc-runtime/deep-interview-state";
import { runNativeRalplanCommand } from "@gajae-code/coding-agent/gjc-runtime/ralplan-runtime";
import {
	activeSnapshotPath,
	auditPath,
	modeStatePath,
	sessionSpecsDir,
	sessionStateDir,
} from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { CURRENT_SESSION_VERSION } from "@gajae-code/coding-agent/sdk/session-readonly/format";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { AskTool } from "@gajae-code/coding-agent/tools/ask";
import { migrateAndPersistLegacyState } from "../../src/gjc-runtime/state-migrations";
import {
	assertExecutionApprovalTranscriptBoundary,
	captureExecutionApprovalPresentation,
	captureExecutionApprovalTranscriptBoundary,
	deepInterviewExecutionApprovalRecordPath,
	nonCrystalExecutionApprovalRecordPath,
	reconcileWorkflowSkillState,
	recordDeepInterviewExecutionApproval,
	recordNonCrystalExecutionApproval,
	revokeDeepInterviewExecutionApproval,
	runNativeStateCommand,
	type StateCommandResult,
} from "../../src/gjc-runtime/state-runtime";

import {
	beginWorkflowTransactionJournal,
	readWorkflowTransactionJournal,
	stampWorkflowEnvelopeChecksum,
	updateWorkflowTransactionJournal,
	withWorkflowStateLock,
	writeActiveEntry,
} from "../../src/gjc-runtime/state-writer";
import { projectLatestRalplanRun, projectRalplanFinalRun } from "../../src/gjc-runtime/workflow-recovery-projection";
import { WORKFLOW_STATE_VERSION } from "../../src/skill-state/workflow-state-contract";

const TEST_SESSION_ID = "test-session";

// These tests exercise native workflow state, real SessionManager transcripts,
// and file-locked atomic writes in isolated temp trees. Bun's 5s default
// per-test budget is too tight for CI disk stalls, and a timed-out test keeps
// running after the runner advances, so give every test in this shard room to
// finish instead of leaking in-flight work into the next test (#8762).
setDefaultTimeout(30_000);

function readyCrystal(): DeepInterviewCrystal {
	const messages = [{ index: 0, role: "user" as const, content: "Build the approved feature." }];
	return {
		schema_version: 1,
		spec_version: 1,
		lifecycle: "ready",
		source: {
			revision: 1,
			start: 0,
			end: 0,
			messages,
			digest: crystalSnapshotDigest({ revision: 1, start: 0, end: 0, messages }),
		},
		items: [
			{
				id: "goal:approved-feature",
				kind: "goal",
				classification: "confirmed",
				statement: "Build the approved feature",
				anchor: { message_index: 0, quote: "Build the approved feature." },
			},
		],
		open_gaps: [],
		conflicts: [],
		delta: {
			kind: "none",
			changed_ids: [],
			added_ids: ["goal:approved-feature"],
			preserved_ids: [],
			approval_invalidated: false,
		},
		execution_approval: "not-approved",
	};
}

async function writePublishedReadyCrystal(
	cwd: string,
	options: { recordApproval?: boolean } = {},
): Promise<{ callerPath: string; specPath: string }> {
	const crystal = readyCrystal();
	const content = crystalMarkdown(crystal);
	const specsDir = sessionSpecsDir(cwd, TEST_SESSION_ID);
	const specPath = path.join(specsDir, "deep-interview-approved-v1.md");
	const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
	await fs.mkdir(specsDir, { recursive: true });
	await fs.writeFile(specPath, content);
	const published = stampWorkflowEnvelopeChecksum(
		{
			skill: "deep-interview",
			version: 2,
			session_id: TEST_SESSION_ID,
			active: true,
			current_phase: "handoff",
			spec_path: specPath,
			spec_sha256: createHash("sha256").update(content).digest("hex"),
			state: {
				crystal,
				execution_approval: "not-approved",
				rounds: [],
				established_facts: [],
			},
			receipt: { owner: "gjc-runtime", command: "gjc deep-interview crystallize" },
		},
		callerPath,
	);
	await writeJson(callerPath, published);
	if (options.recordApproval !== false) await recordExecutionApproval(cwd);
	return { callerPath, specPath };
}

async function writeLegacyApprovedCrystal(cwd: string): Promise<string> {
	const crystal = readyCrystal();
	const content = crystalMarkdown(crystal);
	const specsDir = sessionSpecsDir(cwd, TEST_SESSION_ID);
	const specPath = path.join(specsDir, "deep-interview-legacy-v1.md");
	const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
	const specSha256 = createHash("sha256").update(content).digest("hex");
	await fs.mkdir(specsDir, { recursive: true });
	await fs.writeFile(specPath, content);
	await writeJson(
		callerPath,
		stampWorkflowEnvelopeChecksum(
			{
				skill: "deep-interview",
				version: 1,
				session_id: TEST_SESSION_ID,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				spec_sha256: specSha256,
				state: {
					crystal,
					execution_approval: "approved",
					execution_approval_receipt: {
						method: "explicit-state-action",
						approved_at: "2026-09-03T00:00:00.000Z",
						mutation_id: "legacy-forged-approval",
						spec_sha256: specSha256,
						crystal_spec_version: crystal.spec_version,
						crystal_source_digest: crystal.source.digest,
					},
				},
				receipt: { owner: "gjc-runtime", command: "gjc deep-interview crystallize" },
			},
			callerPath,
		),
	);
	return callerPath;
}

function restoreSessionId(sessionId: string | undefined): void {
	if (sessionId === undefined) delete process.env.GJC_SESSION_ID;
	else process.env.GJC_SESSION_ID = sessionId;
}

function restoreEnvironmentValue(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function parseRequiredJson(text: string | undefined, source: string): Record<string, unknown> {
	if (typeof text !== "string" || text.trim().length === 0) {
		throw new Error(`${source} must contain non-empty JSON output`);
	}
	const parsed: unknown = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${source} must contain a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

interface TestEnvironmentScope {
	sessionId: string | undefined;
	sessionFile: string | undefined;
}

let activeTestEnvironmentScope: TestEnvironmentScope | undefined;

function restoreTestEnvironment(scope: TestEnvironmentScope): void {
	restoreSessionId(scope.sessionId);
	restoreEnvironmentValue("GJC_SESSION_FILE", scope.sessionFile);
}

function beginTestEnvironmentScope(): TestEnvironmentScope {
	// A timed-out test keeps running in the background after Bun advances to the
	// next test. Roll back any scope that never closed before capturing this
	// test's baseline so the stale test's late cleanup cannot clobber it.
	if (activeTestEnvironmentScope) restoreTestEnvironment(activeTestEnvironmentScope);
	const scope: TestEnvironmentScope = {
		sessionId: process.env.GJC_SESSION_ID,
		sessionFile: process.env.GJC_SESSION_FILE,
	};
	activeTestEnvironmentScope = scope;
	return scope;
}

function endTestEnvironmentScope(scope: TestEnvironmentScope): void {
	if (activeTestEnvironmentScope !== scope) return;
	restoreTestEnvironment(scope);
	activeTestEnvironmentScope = undefined;
}

async function withTempCwd(fn: (cwd: string) => Promise<void>): Promise<void> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-state-handoff-")));
	// Most tests use an isolated session id so the runtime's env-default lookup
	// cannot select a host-shell session. Tests targeting that lookup set their
	// own session id inside the scope.
	const scope = beginTestEnvironmentScope();
	process.env.GJC_SESSION_ID = TEST_SESSION_ID;
	try {
		await fn(dir);
	} finally {
		endTestEnvironmentScope(scope);
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, JSON.stringify(value, null, 2));
}

async function readJson(filePath: string): Promise<Record<string, unknown> | null> {
	try {
		const raw = await fs.readFile(filePath, "utf-8");
		return parseRequiredJson(raw, `JSON file ${filePath}`);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === "ENOENT") return null;
		throw err;
	}
}

async function recordExecutionApproval(
	cwd: string,
	questionId = "execution-approval",
	approvalStage: "deep-interview" | "ralplan" = "deep-interview",
	lineage: "ordinary" | "crystal" = "crystal",
): Promise<void> {
	const existingRecord = await readJson(deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID));
	if (typeof existingRecord?.transcript_path === "string" && questionId === "execution-approval") return;
	let transcriptPath: string;
	if (typeof existingRecord?.transcript_path === "string") {
		// Repeated fixture calls must not rewrite the prefix bound by pending consent.
		transcriptPath = existingRecord.transcript_path;
	} else {
		// GJC_SESSION_ID selects workflow state; create() only adopts it for lifecycle launches.
		// Open an explicit header so transcript authority never depends on inherited lifecycle env.
		const sessionDir = path.join(cwd, ".gjc", "sessions");
		transcriptPath = path.join(sessionDir, `${TEST_SESSION_ID}.jsonl`);
		await fs.mkdir(sessionDir, { recursive: true });
		await fs.writeFile(
			transcriptPath,
			`${JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: TEST_SESSION_ID,
				timestamp: new Date().toISOString(),
				cwd,
			})}\n`,
			{ mode: 0o600, flag: "wx" },
		);
		const manager = await SessionManager.open(transcriptPath, SessionManager.explicitDestination(sessionDir));
		try {
			expect(manager.getSessionId()).toBe(TEST_SESSION_ID);
			manager.appendMessage({ role: "user", content: "Build the approved feature.", timestamp: 1 });
			manager.appendMessage(
				persistedApprovalAssistant([
					{ type: "toolCall", id: questionId, name: "ask", arguments: { question: "Approve execution?" } },
				]),
			);
			await manager.ensureOnDisk();
			await manager.flush();
			transcriptPath = manager.getSessionFile()!;
		} finally {
			await manager.close();
		}
	}
	if (typeof existingRecord?.transcript_path === "string") {
		const manager = await SessionManager.open(
			transcriptPath,
			SessionManager.explicitDestination(path.dirname(transcriptPath)),
		);
		try {
			manager.appendMessage(
				persistedApprovalAssistant([{ type: "toolCall", id: questionId, name: "ask", arguments: {} }]),
			);
			await manager.flush();
		} finally {
			await manager.close();
		}
	}
	const transcript = await Bun.file(transcriptPath).text();
	const recordApproval =
		lineage === "ordinary" ? recordNonCrystalExecutionApproval : recordDeepInterviewExecutionApproval;
	await recordApproval({
		cwd,
		sessionId: TEST_SESSION_ID,
		questionId,
		gateId: questionId,
		toolCallId: questionId,
		target: "ultragoal",
		selectedOptions: ["Approve execution via ultragoal"],
		transcriptPath,
		transcriptSha256: createHash("sha256").update(transcript).digest("hex"),
		answerProvenance: "interactive-ui",
		approvalStage,
		presentation: await captureExecutionApprovalPresentation(cwd, TEST_SESSION_ID, approvalStage),
	});
	const manager = await SessionManager.open(
		transcriptPath,
		SessionManager.explicitDestination(path.dirname(transcriptPath)),
	);
	try {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: questionId,
			toolName: "ask",
			content: [{ type: "text", text: "Approve execution via ultragoal" }],
			details: { questions: [{ id: questionId, selectedOptions: ["Approve execution via ultragoal"] }] },
			isError: false,
			timestamp: Date.now(),
		});
		await manager.flush();
	} finally {
		await manager.close();
	}
}

function persistedApprovalAssistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "approval-test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

async function publishPersistedCrystal(cwd: string, sessionId: string): Promise<Record<string, unknown>> {
	const live = await authoritativeConversationSnapshot(cwd, sessionId);
	const source = { revision: live.revision, start: 0, end: live.messages.length - 1, messages: live.messages };
	const result = await runNativeDeepInterviewCommand(
		[
			"--crystallize",
			"--session-id",
			sessionId,
			"--slug",
			"persisted-approval",
			"--input",
			JSON.stringify({
				current_revision: live.revision,
				snapshot: { ...source, digest: crystalSnapshotDigest(source) },
				items: live.messages
					.filter(message => message.role === "user")
					.map(message => ({
						id: `requirement:${message.index}`,
						kind: "acceptance_criterion",
						classification: "confirmed",
						statement: message.content,
						anchor: { message_index: message.index, quote: message.content },
					})),
			}),
			"--json",
		],
		cwd,
	);
	expect(result.status, result.stderr).toBe(0);
	return (await readJson(modeStatePath(cwd, sessionId, "deep-interview")))!;
}

async function withPersistedApprovalSession(
	fn: (cwd: string, manager: SessionManager, sessionId: string, transcriptPath: string) => Promise<void>,
): Promise<void> {
	await withTempCwd(async cwd => {
		await initTheme(false);
		const manager = SessionManager.create(
			cwd,
			SessionManager.explicitDestination(path.join(cwd, ".gjc", "sessions")),
		);
		const sessionId = manager.getSessionId();
		process.env.GJC_SESSION_ID = sessionId;
		try {
			manager.appendMessage({ role: "user", content: "Build a report.", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			const transcriptPath = manager.getSessionFile()!;
			process.env.GJC_SESSION_FILE = transcriptPath;
			await publishPersistedCrystal(cwd, sessionId);
			await fn(cwd, manager, sessionId, transcriptPath);
		} finally {
			await manager.close();
		}
	});
}

async function askAndPersistExecutionApproval(
	cwd: string,
	manager: SessionManager,
	questionId: string,
	stage: "deep-interview" | "ralplan" = "deep-interview",
): Promise<void> {
	const label = "Approve execution via ultragoal";
	const toolCallId = `provider-${questionId}`;
	const args = {
		questions: [
			{
				id: questionId,
				question: "Approve this published specification for execution?",
				options: [{ label }, { label: "Keep planning" }],
				workflowGate:
					stage === "ralplan"
						? { stage: "ralplan" as const, kind: "approval" as const }
						: { stage: "deep-interview" as const, kind: "execution" as const },
			},
		],
	};
	manager.appendMessage(
		persistedApprovalAssistant([{ type: "toolCall", id: toolCallId, name: "ask", arguments: args }]),
	);
	await manager.flush();
	const tool = new AskTool({
		cwd,
		hasUI: true,
		settings: Settings.isolated(),
		getSessionId: () => manager.getSessionId(),
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => "*",
	});
	const context = { hasUI: true, ui: { select: async () => label }, abort: () => {} } as unknown as AgentToolContext;
	const result = await tool.execute(toolCallId, args, undefined, undefined, context);
	manager.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName: "ask",
		content: result.content,
		details: result.details,
		isError: false,
		timestamp: Date.now(),
	});
	manager.appendMessage(
		persistedApprovalAssistant([{ type: "text", text: "Your approval is recorded; execution has not started." }]),
	);
	await manager.flush();
}

async function approvePersistedCrystal(cwd: string, sessionId: string): Promise<StateCommandResult> {
	return runNativeDeepInterviewCommand(["approve-execution", "--session-id", sessionId, "--json"], cwd);
}

async function handoffPersistedCrystal(cwd: string, sessionId: string): Promise<StateCommandResult> {
	return runNativeStateCommand(
		["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--session-id", sessionId, "--json"],
		cwd,
	);
}

describe("gjc state handoff", () => {
	it("persists real Ask toolResult and assistant continuation before Crystal approval and handoff", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId, transcriptPath) => {
			await askAndPersistExecutionApproval(cwd, manager, "persisted-ask-v1");
			const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
			const pending = (await readJson(recordPath))!;
			expect(pending.status).toBe("pending");
			expect(pending.transcript_path).toBe(transcriptPath);
			expect((pending.transcript_boundary as { approval_tool_call_id?: string }).approval_tool_call_id).toBe(
				"provider-persisted-ask-v1",
			);
			expect(
				createHash("sha256")
					.update(await Bun.file(transcriptPath).text())
					.digest("hex"),
			).not.toBe(pending.transcript_sha256);
			expect(await readJson(modeStatePath(cwd, sessionId, "ultragoal"))).toBeNull();
			const approved = await approvePersistedCrystal(cwd, sessionId);
			expect(approved.status, approved.stderr).toBe(0);
			manager.appendMessage(persistedApprovalAssistant([{ type: "text", text: "The approved handoff is ready." }]));
			await manager.flush();
			const caller = (await readJson(modeStatePath(cwd, sessionId, "deep-interview")))!;
			const inner = caller.state as Record<string, unknown>;
			const receipt = inner.execution_approval_receipt as Record<string, unknown>;
			expect(receipt.transcript_boundary).toEqual(pending.transcript_boundary);
			expect(receipt.spec_sha256).toBe(pending.spec_sha256);
			expect(receipt.crystal_source_digest).toBe(pending.crystal_source_digest);
			expect(await readJson(modeStatePath(cwd, sessionId, "ultragoal"))).toBeNull();
			const handoff = await handoffPersistedCrystal(cwd, sessionId);
			expect(handoff.status, handoff.stderr).toBe(0);
			const callee = (await readJson(modeStatePath(cwd, sessionId, "ultragoal")))!;
			expect(callee.handoff_from).toBe("deep-interview");
			expect((await readJson(recordPath))?.status).toBe("consumed");
		});
	});

	it("replaces or retires a base-version pending approval record with missing provenance", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId) => {
			await askAndPersistExecutionApproval(cwd, manager, "legacy-provenance-record");
			const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
			const legacy = (await readJson(recordPath))! as Record<string, unknown>;
			delete legacy.answer_provenance;
			await writeJson(recordPath, legacy);

			await askAndPersistExecutionApproval(cwd, manager, "fresh-provenance-record");
			const fresh = (await readJson(recordPath))! as Record<string, unknown>;
			expect(fresh).toMatchObject({
				status: "pending",
				question_id: "fresh-provenance-record",
				answer_provenance: "interactive-ui",
			});

			delete fresh.answer_provenance;
			await writeJson(recordPath, fresh);
			await revokeDeepInterviewExecutionApproval(cwd, sessionId);
			const revoked = (await readJson(recordPath))! as Record<string, unknown>;
			expect(revoked.status).toBe("consumed");
			expect(revoked).not.toHaveProperty("answer_provenance");
		});
	});

	it("rejects a later user-bearing Ask result after approval", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId) => {
			await askAndPersistExecutionApproval(cwd, manager, "persisted-ask-later-result");
			const approved = await approvePersistedCrystal(cwd, sessionId);
			expect(approved.status, approved.stderr).toBe(0);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "later-ask-result",
				toolName: "ask",
				content: [{ type: "text", text: "Stop here and replace the approved requirement." }],
				details: { questions: [{ id: "later-ask-result", customInput: "Stop here" }] },
				isError: false,
				timestamp: Date.now(),
			});
			await manager.flush();
			const handoff = await handoffPersistedCrystal(cwd, sessionId);
			expect(handoff.status).toBe(2);
			expect(handoff.stderr).toContain("user-bearing Ask result");
		});
	});

	it("rejects an approval Ask tool-call ID reused from the captured prefix", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId, transcriptPath) => {
			const reusedToolCallId = "provider-reused-prefix";
			const currentToolCallId = "provider-current-approval";
			manager.appendMessage(
				persistedApprovalAssistant([{ type: "toolCall", id: reusedToolCallId, name: "ask", arguments: {} }]),
			);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: reusedToolCallId,
				toolName: "ask",
				content: [{ type: "text", text: "The earlier Ask result" }],
				details: { questions: [{ id: "earlier", customInput: "The earlier Ask result" }] },
				isError: false,
				timestamp: Date.now(),
			});
			manager.appendMessage(
				persistedApprovalAssistant([{ type: "toolCall", id: currentToolCallId, name: "ask", arguments: {} }]),
			);
			await manager.flush();
			const prefix = await Bun.file(transcriptPath).text();
			const prefixSha256 = createHash("sha256").update(prefix).digest("hex");
			const boundary = await captureExecutionApprovalTranscriptBoundary(
				cwd,
				sessionId,
				transcriptPath,
				prefixSha256,
				currentToolCallId,
			);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: reusedToolCallId,
				toolName: "ask",
				content: [{ type: "text", text: "The reused approval result" }],
				details: { questions: [{ id: "approval", selectedOptions: ["Approve execution via ultragoal"] }] },
				isError: false,
				timestamp: Date.now(),
			});
			await manager.flush();
			await expect(
				assertExecutionApprovalTranscriptBoundary(cwd, sessionId, transcriptPath, prefixSha256, boundary),
			).rejects.toThrow("user-bearing Ask result");
		});
	});

	it("rejects an approval Ask ID reused from a dangling assistant tool call", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId, transcriptPath) => {
			const danglingToolCallId = "provider-dangling-ask";
			const currentToolCallId = "provider-current-approval";
			manager.appendMessage(
				persistedApprovalAssistant([{ type: "toolCall", id: danglingToolCallId, name: "ask", arguments: {} }]),
			);
			manager.appendMessage(
				persistedApprovalAssistant([{ type: "toolCall", id: currentToolCallId, name: "ask", arguments: {} }]),
			);
			await manager.flush();
			const prefix = await Bun.file(transcriptPath).text();
			const prefixSha256 = createHash("sha256").update(prefix).digest("hex");
			const boundary = await captureExecutionApprovalTranscriptBoundary(
				cwd,
				sessionId,
				transcriptPath,
				prefixSha256,
				currentToolCallId,
			);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: danglingToolCallId,
				toolName: "ask",
				content: [{ type: "text", text: "Reused dangling approval" }],
				details: { questions: [{ id: "approval", selectedOptions: ["Approve execution via ultragoal"] }] },
				isError: false,
				timestamp: Date.now(),
			});
			await manager.flush();
			await expect(
				assertExecutionApprovalTranscriptBoundary(cwd, sessionId, transcriptPath, prefixSha256, boundary),
			).rejects.toThrow("user-bearing Ask result");
		});
	});

	it("requires exactly one fresh approval Ask result after the captured prefix", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId, transcriptPath) => {
			manager.appendMessage(
				persistedApprovalAssistant([
					{ type: "toolCall", id: "provider-fresh-required", name: "ask", arguments: {} },
				]),
			);
			await manager.flush();
			const prefix = await Bun.file(transcriptPath).text();
			const prefixSha256 = createHash("sha256").update(prefix).digest("hex");
			const boundary = await captureExecutionApprovalTranscriptBoundary(
				cwd,
				sessionId,
				transcriptPath,
				prefixSha256,
				"provider-fresh-required",
			);
			await expect(
				assertExecutionApprovalTranscriptBoundary(cwd, sessionId, transcriptPath, prefixSha256, boundary),
			).rejects.toThrow("lacks the recorded Ask result");
			manager.appendMessage(persistedApprovalAssistant([{ type: "text", text: "Only an assistant continuation." }]));
			await manager.flush();
			await expect(
				assertExecutionApprovalTranscriptBoundary(cwd, sessionId, transcriptPath, prefixSha256, boundary),
			).rejects.toThrow("lacks the recorded Ask result");
		});
	});

	it("rejects legacy pending approval records without a tool-call identity", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId) => {
			await askAndPersistExecutionApproval(cwd, manager, "legacy-boundary");
			const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
			const record = (await readJson(recordPath)) as Record<string, unknown>;
			const boundary = { ...(record.transcript_boundary as Record<string, unknown>) };
			delete boundary.approval_tool_call_id;
			await Bun.write(recordPath, `${JSON.stringify({ ...record, transcript_boundary: boundary })}\n`);
			const approved = await approvePersistedCrystal(cwd, sessionId);
			expect(approved.status).toBe(2);
			expect(approved.stderr).toContain("approval");
		});
	});

	it("accepts fresh Ask consent for invalidated Crystal v2 while retaining v1 audit and rejecting replay", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId) => {
			await askAndPersistExecutionApproval(cwd, manager, "approval-v1");
			const firstApproval = await approvePersistedCrystal(cwd, sessionId);
			expect(firstApproval.status, firstApproval.stderr).toBe(0);
			const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
			const consumedV1 = (await readJson(recordPath))!;
			expect(consumedV1.status).toBe("consumed");
			await expect(askAndPersistExecutionApproval(cwd, manager, "same-publication-replay")).rejects.toThrow(
				"already consumed",
			);
			manager.appendMessage({ role: "user", content: "Encrypt backups.", timestamp: Date.now() });
			await manager.flush();
			await expect(assertDeepInterviewCrystalCoversLiveTranscript(cwd, sessionId)).rejects.toThrow(
				"re-crystallization",
			);
			expect((await handoffPersistedCrystal(cwd, sessionId)).status).toBe(2);
			const publishedV2 = await publishPersistedCrystal(cwd, sessionId);
			const crystalV2 = (publishedV2.state as Record<string, unknown>).crystal as DeepInterviewCrystal;
			expect(crystalV2.spec_version).toBe(2);
			expect(crystalV2.delta.approval_invalidated).toBe(true);
			expect((publishedV2.state as Record<string, unknown>).execution_approval).toBe("not-approved");
			expect((await handoffPersistedCrystal(cwd, sessionId)).status).toBe(2);
			await askAndPersistExecutionApproval(cwd, manager, "approval-v2");
			const pendingV2 = (await readJson(recordPath))!;
			expect(pendingV2.crystal_spec_version).toBe(2);
			expect(pendingV2.crystal_source_digest).toBe(crystalV2.source.digest);
			expect(pendingV2.spec_path).toBe(publishedV2.spec_path);
			expect(pendingV2.spec_sha256).toBe(publishedV2.spec_sha256);
			expect(pendingV2.gate_id).not.toBe(consumedV1.gate_id);
			expect(await readJson(`${recordPath}.1.${consumedV1.spec_sha256}.consumed`)).toEqual(consumedV1);
			const secondApproval = await approvePersistedCrystal(cwd, sessionId);
			expect(secondApproval.status, secondApproval.stderr).toBe(0);
			expect((await approvePersistedCrystal(cwd, sessionId)).status).toBe(2);
			expect(await readJson(modeStatePath(cwd, sessionId, "ultragoal"))).toBeNull();
			const handoff = await handoffPersistedCrystal(cwd, sessionId);
			expect(handoff.status, handoff.stderr).toBe(0);
			expect((await readJson(recordPath))?.crystal_spec_version).toBe(2);
		});
	});

	it("renews consumed Crystal v1 consent through published v2 and a fresh Ralplan final Ask", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId) => {
			await askAndPersistExecutionApproval(cwd, manager, "ralplan-renewal-v1");
			const firstApproval = await approvePersistedCrystal(cwd, sessionId);
			expect(firstApproval.status, firstApproval.stderr).toBe(0);
			const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
			const consumedV1 = (await readJson(recordPath))!;
			manager.appendMessage({ role: "user", content: "Encrypt backups.", timestamp: Date.now() });
			await manager.flush();
			const publishedV2 = await publishPersistedCrystal(cwd, sessionId);
			const crystalV2 = (publishedV2.state as Record<string, unknown>).crystal as DeepInterviewCrystal;
			expect(crystalV2.spec_version).toBe(2);
			const planning = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--session-id", sessionId, "--json"],
				cwd,
			);
			expect(planning.status, planning.stderr).toBe(0);
			await fs.writeFile(path.join(cwd, ".gjc", "config.yml"), "gjc:\n  ralplan:\n    autoHandoff: off\n");
			const seed = await runNativeRalplanCommand(
				["--json", "--session-id", sessionId, "refine the encrypted backup specification"],
				cwd,
			);
			expect(seed.status, seed.stderr).toBe(0);
			const runId = parseRequiredJson(seed.stdout, "ralplan seed stdout").run_id as string;
			const artifactPath = path.join(cwd, "renewal-final.md");
			await fs.writeFile(artifactPath, `# Final\n${"계획".repeat(60_000)}`);
			const final = await runNativeRalplanCommand(
				[
					"--write",
					"--stage",
					"final",
					"--stage_n",
					"1",
					"--artifact",
					artifactPath,
					"--run-id",
					runId,
					"--session-id",
					sessionId,
					"--json",
				],
				cwd,
			);
			expect(final.status, final.stderr).toBe(0);
			const handoff = () =>
				runNativeStateCommand(
					["handoff", "--mode", "ralplan", "--to", "ultragoal", "--session-id", sessionId, "--json"],
					cwd,
				);
			expect((await handoff()).status).toBe(2);
			await askAndPersistExecutionApproval(cwd, manager, "ralplan-renewal-v2", "ralplan");
			const consumedV2 = (await readJson(recordPath))!;
			expect(consumedV2.status).toBe("pending");
			expect(consumedV2.approval_stage).toBe("ralplan");
			expect(consumedV2.ralplan_run_id).toBe(runId);
			expect(consumedV2.crystal_spec_version).toBe(2);
			expect(consumedV2.crystal_source_digest).toBe(crystalV2.source.digest);
			expect(consumedV2.spec_sha256).toBe(publishedV2.spec_sha256);
			expect(consumedV2.question_id).not.toBe(consumedV1.question_id);
			expect(consumedV2.gate_id).not.toBe(consumedV1.gate_id);
			expect(await readJson(`${recordPath}.1.${consumedV1.spec_sha256}.consumed`)).toEqual(consumedV1);
			expect((await approvePersistedCrystal(cwd, sessionId)).status).toBe(0);
			const ready = await runNativeStateCommand(
				[
					"write",
					"--mode",
					"ralplan",
					"--session-id",
					sessionId,
					"--input",
					JSON.stringify({ current_phase: "handoff" }),
					"--json",
				],
				cwd,
			);
			expect(ready.status, ready.stderr).toBe(0);
			expect(await readJson(modeStatePath(cwd, sessionId, "ultragoal"))).toBeNull();
			const admitted = await handoff();
			expect(admitted.status, admitted.stderr).toBe(0);
			await expect(
				askAndPersistExecutionApproval(cwd, manager, "ralplan-renewal-replay", "ralplan"),
			).rejects.toThrow("current final plan");
			const approvedState = (await readJson(modeStatePath(cwd, sessionId, "deep-interview")))!;
			expect((approvedState.state as Record<string, unknown>).execution_approval).toBe("approved");
			expect((await readJson(modeStatePath(cwd, sessionId, "ultragoal")))?.handoff_from).toBe("ralplan");
			expect((await readJson(recordPath))?.status).toBe("consumed");
		});
	});

	it("renews consumed Crystal v1 consent for changed v3 after an unapproved v2 publication", async () => {
		await withPersistedApprovalSession(async (cwd, manager, sessionId) => {
			await askAndPersistExecutionApproval(cwd, manager, "skipped-version-v1");
			const firstApproval = await approvePersistedCrystal(cwd, sessionId);
			expect(firstApproval.status, firstApproval.stderr).toBe(0);
			const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
			const consumedV1 = (await readJson(recordPath))!;
			for (const [version, content] of [
				[2, "Encrypt backups."],
				[3, "Retain backups for thirty days."],
			] as const) {
				manager.appendMessage({ role: "user", content, timestamp: Date.now() });
				await manager.flush();
				const published = await publishPersistedCrystal(cwd, sessionId);
				const inner = published.state as Record<string, unknown>;
				expect((inner.crystal as DeepInterviewCrystal).spec_version).toBe(version);
				expect(inner.execution_approval).toBe("not-approved");
				expect(inner.execution_approval_receipt).toBeUndefined();
				expect(await readJson(recordPath)).toEqual(consumedV1);
				expect((await handoffPersistedCrystal(cwd, sessionId)).status).toBe(2);
			}
			await askAndPersistExecutionApproval(cwd, manager, "skipped-version-v3");
			const publishedV3 = (await readJson(modeStatePath(cwd, sessionId, "deep-interview")))!;
			const crystalV3 = (publishedV3.state as Record<string, unknown>).crystal as DeepInterviewCrystal;
			const pendingV3 = (await readJson(recordPath))!;
			expect(pendingV3.status).toBe("pending");
			expect(pendingV3.crystal_spec_version).toBe(3);
			expect(pendingV3.crystal_source_digest).toBe(crystalV3.source.digest);
			expect(pendingV3.spec_sha256).toBe(publishedV3.spec_sha256);
			expect(pendingV3.question_id).not.toBe(consumedV1.question_id);
			expect(pendingV3.gate_id).not.toBe(consumedV1.gate_id);
			expect(await readJson(`${recordPath}.1.${consumedV1.spec_sha256}.consumed`)).toEqual(consumedV1);
			const approved = await approvePersistedCrystal(cwd, sessionId);
			expect(approved.status, approved.stderr).toBe(0);
			await expect(askAndPersistExecutionApproval(cwd, manager, "skipped-version-replay")).rejects.toThrow(
				"already consumed",
			);
			expect((await approvePersistedCrystal(cwd, sessionId)).status).toBe(2);
			const handoff = await handoffPersistedCrystal(cwd, sessionId);
			expect(handoff.status).toBe(2);
			expect(handoff.stderr).toContain("new Ask call");
			expect((await readJson(recordPath))?.crystal_spec_version).toBe(3);
			expect((await readJson(recordPath))?.status).toBe("consumed");
		});
	});

	// SessionManager persists full rewrites by atomic rename (new inode). Approval binds content, so a
	// real rewrite of the same entries must not invalidate consent, before approval or at handoff.
	for (const afterApproval of [false, true]) {
		it(`accepts persisted Ask consent after a SessionManager full rewrite ${afterApproval ? "at handoff" : "before approval"}`, async () => {
			await withPersistedApprovalSession(async (cwd, manager, sessionId, transcriptPath) => {
				await askAndPersistExecutionApproval(cwd, manager, "rewrite-approval");
				const inodeBefore = (await fs.stat(transcriptPath)).ino;
				const bytesBefore = await Bun.file(transcriptPath).text();
				if (afterApproval) {
					const approved = await approvePersistedCrystal(cwd, sessionId);
					expect(approved.status, approved.stderr).toBe(0);
				}
				await manager.rewriteEntries();
				expect((await fs.stat(transcriptPath)).ino).not.toBe(inodeBefore);
				expect(await Bun.file(transcriptPath).text()).toBe(bytesBefore);
				if (!afterApproval) {
					const approved = await approvePersistedCrystal(cwd, sessionId);
					expect(approved.status, approved.stderr).toBe(0);
				}
				manager.appendMessage(
					persistedApprovalAssistant([{ type: "text", text: "The approved handoff is ready." }]),
				);
				await manager.flush();
				await manager.rewriteEntries();
				const handoff = await handoffPersistedCrystal(cwd, sessionId);
				expect(handoff.status, handoff.stderr).toBe(0);
				expect((await readJson(modeStatePath(cwd, sessionId, "ultragoal")))?.handoff_from).toBe("deep-interview");
			});
		});
	}

	for (const mutation of ["replacement-edit", "prefix-edit", "new-user", "branch-rewind", "stale-spec"] as const) {
		for (const afterApproval of [false, true]) {
			it(`rejects persisted Ask consent after ${mutation} ${afterApproval ? "at handoff" : "before approval"}`, async () => {
				await withPersistedApprovalSession(async (cwd, manager, sessionId, transcriptPath) => {
					await askAndPersistExecutionApproval(cwd, manager, "negative-approval");
					const pending = (await readJson(deepInterviewExecutionApprovalRecordPath(cwd, sessionId)))!;
					if (afterApproval) {
						const approved = await approvePersistedCrystal(cwd, sessionId);
						expect(approved.status, approved.stderr).toBe(0);
					}
					const transcript = await Bun.file(transcriptPath).text();
					if (mutation === "replacement-edit") {
						// An atomic replacement is judged by content: an edited prefix is still rejected.
						await Bun.write(
							`${transcriptPath}.replacement`,
							transcript.replace("Build a report.", "Build a portal."),
						);
						await fs.chmod(`${transcriptPath}.replacement`, 0o600);
						await fs.rename(`${transcriptPath}.replacement`, transcriptPath);
					} else if (mutation === "prefix-edit") {
						await Bun.write(transcriptPath, transcript.replace("Build a report.", "Build a portal."));
					} else if (mutation === "new-user") {
						manager.appendMessage({ role: "user", content: "Also delete backups.", timestamp: Date.now() });
						await manager.flush();
					} else if (mutation === "branch-rewind") {
						await fs.appendFile(
							transcriptPath,
							`${JSON.stringify({
								type: "message",
								id: "rewound-assistant",
								parentId: null,
								message: persistedApprovalAssistant([{ type: "text", text: "Continue on an earlier branch." }]),
							})}\n`,
						);
					} else {
						await fs.appendFile(pending.spec_path as string, "\nChanged requirement.\n");
					}
					const approved = await approvePersistedCrystal(cwd, sessionId);
					expect(approved.status, approved.stderr).toBe(2);
					expect((await handoffPersistedCrystal(cwd, sessionId)).status).toBe(2);
					expect((await readJson(deepInterviewExecutionApprovalRecordPath(cwd, sessionId)))?.status).toBe(
						afterApproval ? "consumed" : "pending",
					);
					expect(await readJson(modeStatePath(cwd, sessionId, "ultragoal"))).toBeNull();
				});
			});
		}
	}
	it("transitions caller -> callee atomically across mode-state and active-state", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
				updated_at: "2026-01-01T00:00:00.000Z",
			});

			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(0);
			const payload = parseRequiredJson(result.stdout, "handoff stdout");
			expect(payload.from).toBe("deep-interview");
			expect(payload.to).toBe("ralplan");
			expect(typeof payload.handoff_at).toBe("string");
			expect(payload.ok).toBe(true);
			expect(payload.state).toBeUndefined();
			const handoffAt = payload.handoff_at as string;

			const caller = await readJson(callerPath);
			expect(caller?.active).toBe(false);
			expect(caller?.current_phase).toBe("handoff");
			expect(caller?.handoff_to).toBe("ralplan");
			expect(caller?.handoff_at).toBe(handoffAt);
			expect(caller?.version).toBe(WORKFLOW_STATE_VERSION);

			const callee = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"));
			expect(callee?.active).toBe(true);
			expect(callee?.handoff_from).toBe("deep-interview");
			expect(callee?.handoff_at).toBe(handoffAt);
			expect(callee?.version).toBe(WORKFLOW_STATE_VERSION);

			const activeState = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const activeSkills = (activeState?.active_skills as Array<Record<string, unknown>>) ?? [];
			// Handoff demotes the caller to active:false with handoff_to lineage so
			// downstream readers can audit the transition; HUD readers filter on
			// active!==false so the demoted entry stays out of the visible bar.
			const ralplan = activeSkills.find(e => e.skill === "ralplan");
			const di = activeSkills.find(e => e.skill === "deep-interview");
			expect(ralplan?.active).toBe(true);
			expect(ralplan?.handoff_from).toBe("deep-interview");
			expect(typeof ralplan?.handoff_at).toBe("string");
			expect(di?.active).toBe(false);
			expect(di?.handoff_to).toBe("ralplan");
			expect(di?.handoff_at).toBe(handoffAt);
		});
	});
	for (const caller of ["deep-interview", "ultragoal"] as const) {
		it(`starts a new Ralplan artifact run on ${caller} handoff after retirement`, async () => {
			await withTempCwd(async cwd => {
				const sessionId = TEST_SESSION_ID;
				const rpPath = modeStatePath(cwd, sessionId, "ralplan");
				const original = await runNativeRalplanCommand(["Plan the old export"], cwd);
				expect(original.status, original.stderr).toBe(0);
				const writeArtifact = (stage: string, objective: string) =>
					runNativeRalplanCommand(
						["--write", "--stage", stage, "--stage_n", "1", "--artifact", objective, "--json"],
						cwd,
					);
				const oldObjective = "Plan the old export";
				const final = await writeArtifact("final", oldObjective);
				expect(final.status, final.stderr).toBe(0);
				const oldRunId = parseRequiredJson(final.stdout, "old final receipt").run_id as string;
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({ objective: oldObjective });
				const clear = await runNativeStateCommand(["clear", "--mode", "ralplan", "--force"], cwd);
				expect(clear.status, clear.stderr).toBe(0);
				const retired = (await readJson(rpPath))!;
				expect(retired).toMatchObject({ active: false, run_id: oldRunId });
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				if (caller === "deep-interview") {
					const inactive = await runNativeStateCommand(
						[
							"write",
							"--mode",
							"ralplan",
							"--force",
							"--input",
							JSON.stringify({ active: false, current_phase: "complete" }),
						],
						cwd,
					);
					expect(inactive.status, inactive.stderr).toBe(0);
					const updated = (await readJson(rpPath))!;
					expect(updated.receipt).not.toEqual(retired.receipt);
				}

				const callerSeed = await runNativeStateCommand(
					[
						"write",
						"--mode",
						caller,
						"--input",
						JSON.stringify({
							active: true,
							current_phase: caller === "deep-interview" ? "interviewing" : "active",
						}),
					],
					cwd,
				);
				expect(callerSeed.status, callerSeed.stderr).toBe(0);
				const args = ["handoff", "--mode", caller, "--to", "ralplan", "--json"];
				const handoffAt = "2026-01-01T12:00:00.000Z";
				const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE;
				const originalToISOString = Date.prototype.toISOString;
				Date.prototype.toISOString = () => handoffAt;
				process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE = `${caller}:handoff:ralplan:${handoffAt}`;
				try {
					const interrupted = await runNativeStateCommand(args, cwd);
					expect(interrupted.status, interrupted.stderr).toBe(1);
					expect(interrupted.stderr).toContain("injected handoff failure after callee write");
				} finally {
					Date.prototype.toISOString = originalToISOString;
					restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE", priorFailpoint);
				}
				const newMode = await readJson(rpPath);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				expect(retired.auto_handoff).toBeUndefined();
				const retry = await runNativeStateCommand(args, cwd);
				expect(retry.status, retry.stderr).toBe(0);
				expect(await readJson(rpPath)).toEqual(newMode);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				expect(newMode).toMatchObject({ active: true, handoff_from: caller, current_phase: "planner" });
				expect(newMode?.run_id).not.toBe(oldRunId);
				expect(newMode?.task).toBeUndefined();
				expect(newMode?.auto_handoff).toBeUndefined();

				const newObjective = "Plan the replacement export";
				const planner = await writeArtifact("planner", newObjective);
				expect(planner.status, planner.stderr).toBe(0);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({
					source: "ralplan-run",
					objective: newObjective,
					provenance: { runId: newMode?.run_id },
				});
				expect(await projectRalplanFinalRun({ cwd, sessionId, runId: oldRunId })).toMatchObject({
					source: "ralplan-final",
					objective: oldObjective,
				});
			});
		});
	}
	it("records ready-Crystal execution approval only through a separate explicit action", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			const approvalRecord = await fs.readFile(
				deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID),
				"utf8",
			);
			expect(approvalRecord).not.toContain("Approve execution via ultragoal");
			expect(JSON.parse(approvalRecord).answer_hash).toMatch(/^[a-f0-9]{64}$/);
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status, approval.stderr).toBe(0);
			const after = (await readJson(callerPath)) as Record<string, unknown>;
			expect((after.state as Record<string, unknown>).execution_approval).toBe("approved");
			expect((after.state as Record<string, unknown>).execution_approval_receipt).toMatchObject({
				method: "explicit-state-action",
			});
			const reused = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(reused.status).toBe(2);
			expect(reused.stderr).toContain("already consumed");
			const handoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(handoff.status).toBe(0);
		});
	});
	it("rejects direct execution approval without a structured user-origin record", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd, { recordApproval: false });
			const before = await fs.readFile(callerPath, "utf8");
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(2);
			expect(approval.stderr).toContain("user-origin execution approval record");
			expect(await fs.readFile(callerPath, "utf8")).toBe(before);
			await expect(fs.access(deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID))).rejects.toThrow();
		});
	});
	it("rejects wrong-target, stale, and replaced execution approval records", async () => {
		for (const mutation of ["wrong-target", "stale-revision", "symlink"] as const) {
			await withTempCwd(async cwd => {
				await writePublishedReadyCrystal(cwd);
				const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID);
				const record = (await readJson(recordPath)) as Record<string, unknown>;
				if (mutation === "wrong-target") record.target = "ralplan";
				if (mutation === "stale-revision") record.state_revision = (record.state_revision as number) + 1;
				if (mutation === "symlink") {
					const external = path.join(cwd, "external-approval.json");
					await writeJson(external, record);
					await fs.rm(recordPath);
					await fs.symlink(external, recordPath);
				} else await writeJson(recordPath, record);
				const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
				expect(approval.status).toBe(2);
			});
		}
	});
	it("rejects ordinary spec execution approval without a user-origin approval record", async () => {
		await withTempCwd(async cwd => {
			const specPath = path.join(cwd, "legacy.md");
			await fs.writeFile(specPath, "# Legacy\n");
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 2,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				spec_sha256: createHash("sha256").update("# Legacy\n").digest("hex"),
				state: { rounds: [], established_facts: [] },
			});
			const before = await fs.readFile(callerPath, "utf-8");
			const result = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("ordinary execution approval is missing, expired or consumed");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
		});
	});
	it("rejects execution approval for tampered canonical Crystal state", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			const tampered = (await readJson(callerPath)) as Record<string, unknown>;
			(tampered.state as Record<string, unknown>).rounds = [{ round: 99 }];
			await writeJson(callerPath, tampered);
			const before = await fs.readFile(callerPath, "utf-8");
			const result = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("execution approval refuses tampered workflow state");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
		});
	});
	it("rejects execution approval through generic and reconcile state writers", async () => {
		await withTempCwd(async cwd => {
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(statePath, {
				skill: "deep-interview",
				version: 2,
				active: true,
				current_phase: "interviewing",
				state: { rounds: [] },
			});
			const generic = await runNativeStateCommand(
				[
					"write",
					"--mode",
					"deep-interview",
					"--input",
					JSON.stringify({
						state: {
							execution_approval: "approved",
							execution_approval_receipt: { method: "explicit-state-action" },
						},
					}),
					"--json",
				],
				cwd,
			);
			expect(generic.status).toBe(2);
			expect(generic.stderr).toContain("immutable through generic state write");
			await expect(
				reconcileWorkflowSkillState({
					cwd,
					mode: "deep-interview",
					sessionId: TEST_SESSION_ID,
					active: true,
					phase: "interviewing",
					payload: {
						state: {
							rounds: [],
							execution_approval: "approved",
							execution_approval_receipt: { method: "explicit-state-action" },
						},
					},
				}),
			).rejects.toThrow("immutable through runtime reconciliation");
			const after = await readJson(statePath);
			expect((after?.state as Record<string, unknown>).execution_approval).toBeUndefined();
			await expect(
				reconcileWorkflowSkillState({
					cwd,
					mode: "deep-interview",
					sessionId: TEST_SESSION_ID,
					active: true,
					phase: "handoff",
					payload: { state: { rounds: [], crystal: readyCrystal() } },
				}),
			).rejects.toThrow("canonical Crystal is immutable through runtime reconciliation");
		});
	});
	it("rejects introducing Ralplan handoff lineage through generic state write", async () => {
		await withTempCwd(async cwd => {
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(statePath, {
				skill: "ralplan",
				version: 2,
				active: true,
				current_phase: "planner",
				run_id: "fresh-standalone-run",
			});
			const result = await runNativeStateCommand(
				[
					"write",
					"--mode",
					"ralplan",
					"--input",
					JSON.stringify({ handoff_from: "deep-interview", handoff_at: "2026-01-01T00:00:00.000Z" }),
					"--json",
				],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("handoff lineage cannot be introduced through generic state write");
			expect(await readJson(statePath)).not.toHaveProperty("handoff_from");
		});
	});
	it("revokes pre-v2 Crystal authority through generic and reconcile writers", async () => {
		await withTempCwd(async cwd => {
			const callerPath = await writeLegacyApprovedCrystal(cwd);
			const generic = await runNativeStateCommand(
				[
					"write",
					"--mode",
					"deep-interview",
					"--input",
					JSON.stringify({ state: { note: "generic legacy repair" } }),
					"--json",
				],
				cwd,
			);
			expect(generic.status).toBe(0);
			const repaired = await readJson(callerPath);
			expect(repaired?.current_phase).toBe("interviewing");
			expect(repaired?.spec_path).toBeUndefined();
			const repairedInner = repaired?.state as Record<string, unknown>;
			expect(repairedInner.crystal).toBeUndefined();
			expect(repairedInner.execution_approval).toBe("not-approved");
			expect(repairedInner.execution_approval_receipt).toBeUndefined();
			const handoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(handoff.status).toBe(2);
		});

		await withTempCwd(async cwd => {
			const callerPath = await writeLegacyApprovedCrystal(cwd);
			await reconcileWorkflowSkillState({
				cwd,
				mode: "deep-interview",
				sessionId: TEST_SESSION_ID,
				active: true,
				phase: "handoff",
				payload: { state: { note: "reconcile legacy repair" } },
			});
			const repaired = await readJson(callerPath);
			expect(repaired?.current_phase).toBe("handoff");
			expect(repaired?.spec_path).toBeUndefined();
			const repairedInner = repaired?.state as Record<string, unknown>;
			expect(repairedInner.crystal).toBeUndefined();
			expect(repairedInner.execution_approval).toBe("not-approved");
			expect(repairedInner.execution_approval_receipt).toBeUndefined();
			const handoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(handoff.status).toBe(2);
		});
	});
	it("does not let a handoff request grant ready-Crystal execution approval", async () => {
		await withTempCwd(async cwd => {
			const specPath = path.join(cwd, "crystal.md");
			await fs.writeFile(specPath, "# Crystal\n");
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 2,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				spec_sha256: createHash("sha256").update("# Crystal\n").digest("hex"),
				state: { crystal: readyCrystal(), execution_approval: "not-approved" },
			});
			const before = await fs.readFile(callerPath, "utf-8");
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--approve-execution", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("unknown gjc state flag: --approve-execution");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});
	it("rejects ready-Crystal execution handoff without explicit approval", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("crystallization never grants execution approval");
		});
	});
	it("enforces a locked Round-0 contract for crystallized planning handoff", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			const state = (await readJson(callerPath)) as Record<string, unknown>;
			(state.state as Record<string, unknown>).intent_contract_required = true;
			await writeJson(callerPath, stampWorkflowEnvelopeChecksum(state, callerPath));
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("requires a locked Round 0 intent contract");
		});
	});
	it("rejects pre-hardening approval receipts even on checksummed v2 state", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			const forged = (await readJson(callerPath)) as Record<string, unknown>;
			const inner = forged.state as Record<string, unknown>;
			const crystal = inner.crystal as DeepInterviewCrystal;
			inner.execution_approval = "approved";
			inner.execution_approval_receipt = {
				method: "explicit-state-action",
				approved_at: "2026-09-03T00:00:00.000Z",
				mutation_id: "pre-hardening",
				spec_sha256: forged.spec_sha256,
				crystal_spec_version: crystal.spec_version,
				crystal_source_digest: crystal.source.digest,
			};
			await writeJson(callerPath, stampWorkflowEnvelopeChecksum(forged, callerPath));
			const before = await fs.readFile(callerPath, "utf-8");
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(2);
			expect(approval.stderr).toContain("lacks explicit provenance");
			const handoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(handoff.status).toBe(2);
			expect(handoff.stderr).toContain("lacks explicit provenance");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
		});
	});
	it("rejects approval grants from pre-v2 canonical-looking state", async () => {
		await withTempCwd(async cwd => {
			const callerPath = await writeLegacyApprovedCrystal(cwd);
			const legacy = (await readJson(callerPath)) as Record<string, unknown>;
			const inner = legacy.state as Record<string, unknown>;
			inner.execution_approval = "not-approved";
			delete inner.execution_approval_receipt;
			await writeJson(callerPath, stampWorkflowEnvelopeChecksum(legacy, callerPath));
			const before = await fs.readFile(callerPath, "utf-8");
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(2);
			expect(approval.stderr).toContain("requires current deep-interview state version");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
		});
	});
	it("rejects execution handoff after approved Crystal state is tampered", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(0);
			const tampered = (await readJson(callerPath)) as Record<string, unknown>;
			(tampered.state as Record<string, unknown>).rounds = [{ round: 99 }];
			await writeJson(callerPath, tampered);
			const before = await fs.readFile(callerPath, "utf-8");
			const handoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(handoff.status).toBe(2);
			expect(handoff.stderr).toContain("execution handoff refuses tampered mode-state");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});
	it("rejects attempts to rewrite approved Crystal lifecycle before execution handoff", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(0);
			const before = await fs.readFile(callerPath, "utf-8");
			await expect(
				reconcileWorkflowSkillState({
					cwd,
					mode: "deep-interview",
					sessionId: TEST_SESSION_ID,
					active: true,
					phase: "interviewing",
					payload: {},
				}),
			).rejects.toThrow("approved Crystal lifecycle is immutable through runtime reconciliation");
			const generic = await runNativeStateCommand(
				[
					"write",
					"--mode",
					"deep-interview",
					"--input",
					JSON.stringify({ current_phase: "interviewing" }),
					"--json",
				],
				cwd,
			);
			expect(generic.status).toBe(2);
			expect(generic.stderr).toContain("approved Crystal lifecycle is immutable through generic state write");
			const nested = await runNativeStateCommand(
				[
					"write",
					"--mode",
					"deep-interview",
					"--input",
					JSON.stringify({ state: { current_phase: "interviewing" } }),
					"--force",
					"--json",
				],
				cwd,
			);
			expect(nested.status).toBe(2);
			expect(nested.stderr).toContain("approved Crystal lifecycle is immutable through generic state write");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});
	it("rejects legacy final-spec execution handoff without a ready approved Crystal", async () => {
		await withTempCwd(async cwd => {
			const specPath = path.join(cwd, "legacy.md");
			await fs.writeFile(specPath, "# Legacy\n");
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 2,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				spec_sha256: createHash("sha256").update("# Legacy\n").digest("hex"),
				state: { rounds: [], established_facts: [] },
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("execution handoff requires checksummed canonical state");
			expect((await readJson(callerPath))?.active).toBe(true);
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});

	it("bounds referenced legacy specs before a deep-interview handoff mutates workflow state", async () => {
		const writeLegacyCaller = async (cwd: string, spec: string) => {
			const specPath = path.join(cwd, "legacy-spec.md");
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await fs.writeFile(specPath, spec, "utf-8");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				state: { rounds: [] },
			});
			return callerPath;
		};

		await withTempCwd(async cwd => {
			await writeLegacyCaller(cwd, "😀".repeat(100_000));
			const exact = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(exact.status).toBe(0);
		});

		await withTempCwd(async cwd => {
			const callerPath = await writeLegacyCaller(cwd, "😀".repeat(100_001));
			const before = await fs.readFile(callerPath, "utf-8");
			const rejected = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(rejected.status).toBe(2);
			expect(rejected.stderr).toContain("persisted deep-interview spec is invalid");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"))).rejects.toThrow();
			await expect(fs.access(activeSnapshotPath(cwd, TEST_SESSION_ID))).rejects.toThrow();
			await expect(fs.access(path.join(sessionStateDir(cwd, TEST_SESSION_ID), "transactions"))).rejects.toThrow();
		});
	});

	it("serializes a handoff with a concurrent state write to the callee mode-state", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "interviewing",
				updated_at: "2026-01-01T00:00:00.000Z",
			});
			await writeJson(calleePath, {
				skill: "ralplan",
				version: WORKFLOW_STATE_VERSION,
				active: false,
				current_phase: "planner",
				updated_at: "2026-01-01T00:00:00.000Z",
			});

			const [handoff, write] = await Promise.all([
				runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd),
				runNativeStateCommand(
					["write", "--mode", "ralplan", "--input", '{"current_phase":"planner","concurrent":true}', "--json"],
					cwd,
				),
			]);

			expect(handoff.status).toBe(0);
			expect(write.status).toBe(0);
			const callee = await readJson(calleePath);
			expect(callee?.state_revision).toBe(2);
			expect(callee?.skill).toBe("ralplan");
			expect(callee?.version).toBe(WORKFLOW_STATE_VERSION);
		});
	});

	it("normalizes legacy caller and callee envelopes to v2 during handoff", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			await writeJson(calleePath, {
				skill: "ralplan",
				active: false,
				current_phase: "planner",
			});

			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);

			expect(result.status).toBe(0);
			const caller = await readJson(callerPath);
			const callee = await readJson(calleePath);
			expect(caller?.version).toBe(2);
			expect(callee?.version).toBe(2);
		});
	});

	it("bootstraps an absent callee mode-state during handoff", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});

			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);

			expect(result.status).toBe(0);
			const callee = await readJson(calleePath);
			expect(callee?.active).toBe(true);
			expect(callee?.current_phase).toBe("planner");
			expect(callee?.handoff_from).toBe("deep-interview");
		});
	});

	it("fails closed on missing or stale locked intent at shared handoff", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "handoff",
				state: { intent_contract_required: true, rounds: [] },
			});
			const missing = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(missing.status).toBe(2);
			expect(missing.stderr).toContain("requires a locked Round 0 intent contract");
			const runtimeMissing = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "made-up-skill", "--json"],
				cwd,
			);
			expect(runtimeMissing.status).toBe(2);
			expect(runtimeMissing.stderr).toContain("requires a canonical GJC workflow skill");
			const unchanged = await readJson(callerPath);
			expect(unchanged?.active).toBe(true);
		});

		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const answerHash = "a".repeat(64);
			const items = [{ id: "artifact:report", category: "artifact" as const, statement: "Produce report" }];
			const contract = createDeepInterviewIntentManifest(items, { round: 0, answer_hash: answerHash });
			const review = reviewDeepInterviewIntent(contract, items, {
				status: "not_required",
				supporting_substitutions: [],
			});
			const specPath = path.join(cwd, "intent-spec.md");
			const content = "# Intent\nartifact:report\n";
			await fs.writeFile(specPath, content, "utf-8");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				spec_sha256: createHash("sha256").update(content).digest("hex"),
				state: {
					intent_contract_required: true,
					intent_contract: contract,
					intent_review: review,
					rounds: [{ round: 0, answer_hash: answerHash }],
				},
			});
			await fs.writeFile(specPath, `${content}tampered\n`, "utf-8");
			const stale = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(stale.status).toBe(2);
			expect(stale.stderr).toContain("spec hash mismatch");
		});
	});

	it("rejects corrupt callee mode-state without --force and overwrites with --force", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			await fs.mkdir(path.dirname(calleePath), { recursive: true });
			await fs.writeFile(calleePath, "{broken json", "utf-8");

			const rejected = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(rejected.status).toBe(2);
			expect(rejected.stderr).toContain("existing state for ralplan is corrupt or tampered");
			expect(await fs.readFile(calleePath, "utf-8")).toBe("{broken json");

			const forced = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json", "--force"],
				cwd,
			);
			expect(forced.status).toBe(0);
			const callee = await readJson(calleePath);
			expect(callee?.active).toBe(true);
			expect(callee?.handoff_from).toBe("deep-interview");
		});
	});

	it("rejects corrupt caller mode-state without --force and proceeds with --force", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await fs.mkdir(path.dirname(callerPath), { recursive: true });
			await fs.writeFile(callerPath, "{broken json", "utf-8");

			const rejected = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(rejected.status).toBe(2);
			expect(rejected.stderr).toContain("existing state for deep-interview is corrupt or tampered");
			expect(await fs.readFile(callerPath, "utf-8")).toBe("{broken json");

			const forced = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json", "--force"],
				cwd,
			);
			expect(forced.status).toBe(0);
			const caller = await readJson(callerPath);
			expect(caller?.active).toBe(false);
			const callee = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"));
			expect(callee?.handoff_from).toBe("deep-interview");
		});
	});

	it("writes callee mode-state before caller mode-state using the caller-write failpoint", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			const handoffAt = "2026-06-03T00:00:00.000Z";
			const mutationId = `deep-interview:handoff:ralplan:${handoffAt}`;
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});

			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER = mutationId;
			try {
				const result = await runNativeStateCommand(
					["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
					cwd,
				);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(`injected handoff failure after caller write for ${mutationId}`);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLER", priorFailpoint);
			}

			// The failpoint executes only after the caller write. Its observable state
			// proves the callee was persisted first without relying on filesystem mtimes.
			const callee = await readJson(calleePath);
			const caller = await readJson(callerPath);
			expect(callee?.active).toBe(true);
			expect(callee?.handoff_from).toBe("deep-interview");
			expect(caller?.active).toBe(false);
			expect(caller?.handoff_to).toBe("ralplan");
			expect(await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID))).toBeNull();
		});
	});

	it("rejects caller-write recovery when the persisted callee checksum is tampered", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			const handoffAt = "2026-06-03T00:00:00.000Z";
			const mutationId = `deep-interview:handoff:ralplan:${handoffAt}`;
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER = mutationId;
			try {
				expect(
					(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan"], cwd)).status,
				).toBe(1);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLER", priorFailpoint);
			}
			const tamperedCallee = (await readJson(calleePath)) as Record<string, unknown>;
			tamperedCallee.current_phase = "final";
			delete (tamperedCallee.receipt as Record<string, unknown>).content_sha256;
			await writeJson(calleePath, tamperedCallee);
			const retried = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(retried.status).toBe(2);
			expect(retried.stderr).toContain("requires checksummed canonical callee state");
			expect((await readJson(calleePath))?.current_phase).toBe("final");
		});
	});

	it("rejects callee-write recovery when the persisted caller checksum is tampered", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			const handoffAt = "2026-06-03T00:00:00.000Z";
			const mutationId = `deep-interview:handoff:ralplan:${handoffAt}`;
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE = mutationId;
			try {
				expect(
					(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan"], cwd)).status,
				).toBe(1);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE", priorFailpoint);
			}
			const tamperedCaller = (await readJson(callerPath)) as Record<string, unknown>;
			(tamperedCaller.state as Record<string, unknown>).rounds = [{ round: 99 }];
			delete ((tamperedCaller.receipt as Record<string, unknown>).content_sha256 as Record<string, unknown>)
				.computed_at;
			await writeJson(callerPath, tamperedCaller);
			const retried = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(retried.status).toBe(2);
			expect(retried.stderr).toContain("requires checksummed canonical caller state");
			expect(((await readJson(callerPath))?.state as Record<string, unknown>).rounds).toEqual([{ round: 99 }]);
		});
	});

	it("serializes the callee read-modify-write with sanctioned callee writers", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			let settled = false;
			let handoff: Promise<StateCommandResult> | undefined;
			await withWorkflowStateLock(
				calleePath,
				async () => {
					handoff = runNativeStateCommand(
						["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
						cwd,
					).then(result => {
						settled = true;
						return result;
					});
					await Bun.sleep(25);
					expect(settled).toBe(false);
					await writeJson(calleePath, {
						skill: "ralplan",
						version: 1,
						active: false,
						current_phase: "final",
						note: "concurrent sanctioned update",
					});
				},
				{ cwd },
			);
			const result = await handoff!;
			expect(result.status).toBe(0);
			expect((await readJson(calleePath))?.note).toBe("concurrent sanctioned update");
		});
	});

	it("recovers an approved ultragoal handoff after caller persistence", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(0);
			const handoffAt = "2026-09-04T00:00:00.000Z";
			const mutationId = `deep-interview:handoff:ultragoal:${handoffAt}`;
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER = mutationId;
			try {
				const failed = await runNativeStateCommand(
					["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
					cwd,
				);
				expect(failed.status).toBe(1);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLER", priorFailpoint);
			}
			expect((await readJson(callerPath))?.active).toBe(false);
			const recovered = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(recovered.status).toBe(0);
			const active = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const skills = (active?.active_skills as Array<Record<string, unknown>>) ?? [];
			expect(skills.find(entry => entry.skill === "ultragoal")?.active).toBe(true);
		});
	});

	it("records recovered approved D-to-R provenance for a later R-to-U handoff", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const handoffAt = "2026-09-04T00:00:00.000Z";
			const mutationId = `deep-interview:handoff:ralplan:${handoffAt}`;
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER = mutationId;
			try {
				expect(
					(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd))
						.status,
				).toBe(1);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLER", priorFailpoint);
			}
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd))
					.status,
			).toBe(0);
			const recoveredAudit = (await fs.readFile(auditPath(cwd, TEST_SESSION_ID), "utf8"))
				.split(/\r?\n/)
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>)
				.filter(
					entry =>
						entry.verb === "handoff" && entry.mutation_id === mutationId && typeof entry.caller_path === "string",
				);
			expect(recoveredAudit.map(entry => entry.forced)).toEqual([false]);
			expect(
				(
					await runNativeStateCommand(
						["write", "--mode", "ralplan", "--input", JSON.stringify({ current_phase: "handoff" }), "--json"],
						cwd,
					)
				).status,
			).toBe(0);
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"], cwd)).status,
			).toBe(2);
		});
	});

	it("accepts sanctioned ralplan final admission after unapproved Crystal refinement", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd))
					.status,
			).toBe(0);
			await fs.appendFile(auditPath(cwd, TEST_SESSION_ID), `${"x".repeat(2 * 1024 * 1024)}\n`);
			await fs.writeFile(path.join(cwd, ".gjc", "config.yml"), "gjc:\n  ralplan:\n    autoHandoff: ultragoal\n");
			const seed = await runNativeRalplanCommand(["--json", "refine the crystallized specification"], cwd);
			expect(seed.status, seed.stderr).toBe(0);
			const runId = parseRequiredJson(seed.stdout, "ralplan seed stdout").run_id;
			expect(typeof runId).toBe("string");
			const artifactPath = path.join(cwd, "large-auto-final.md");
			await fs.writeFile(artifactPath, `# Final\n${"계획".repeat(60_000)}`);
			const final = await runNativeRalplanCommand(
				[
					"--write",
					"--stage",
					"final",
					"--stage_n",
					"1",
					"--artifact",
					artifactPath,
					"--run-id",
					runId as string,
					"--json",
				],
				cwd,
			);
			expect(final.status, final.stderr).toBe(0);
			const result = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status, result.stderr).toBe(0);
		});
	});

	it("rejects Ralplan execution from an ordinary off receipt without user approval evidence", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd))
					.status,
			).toBe(0);
			const seed = await runNativeRalplanCommand(["--json", "refine before explicit execution approval"], cwd);
			expect(seed.status, seed.stderr).toBe(0);
			const runId = parseRequiredJson(seed.stdout, "ralplan seed stdout").run_id as string;
			const artifactPath = path.join(cwd, "large-final.md");
			await fs.writeFile(artifactPath, `# Final\n${"계획".repeat(60_000)}`);
			const final = await runNativeRalplanCommand(
				["--write", "--stage", "final", "--stage_n", "1", "--artifact", artifactPath, "--run-id", runId, "--json"],
				cwd,
			);
			expect(final.status, final.stderr).toBe(0);
			const result = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("approval lineage");
			await recordExecutionApproval(cwd, "ralplan-final-approval", "ralplan");
			const approved = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approved.status, approved.stderr).toBe(0);
			const readyForHandoff = await runNativeStateCommand(
				["write", "--mode", "ralplan", "--input", JSON.stringify({ current_phase: "handoff" }), "--json"],
				cwd,
			);
			expect(readyForHandoff.status, readyForHandoff.stderr).toBe(0);
			const admitted = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(admitted.status, admitted.stderr).toBe(0);
		});
	});

	it("reads Ralplan handoff lineage only after acquiring the seed lock", async () => {
		await withTempCwd(async cwd => {
			const ralplanPath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			expect(
				(
					await runNativeStateCommand(
						["write", "--mode", "ralplan", "--input", JSON.stringify({ current_phase: "planner" }), "--json"],
						cwd,
					)
				).status,
			).toBe(0);
			let seedPromise: Promise<{ status: number; stdout?: string; stderr?: string }> | undefined;
			await withWorkflowStateLock(
				ralplanPath,
				async () => {
					seedPromise = runNativeRalplanCommand(["--json", "preserve concurrent handoff lineage"], cwd);
					await Bun.sleep(25);
					const current = (await readJson(ralplanPath)) as Record<string, unknown>;
					await writeJson(
						ralplanPath,
						stampWorkflowEnvelopeChecksum(
							{
								...current,
								handoff_from: "deep-interview",
								handoff_at: "2026-06-05T00:00:00.000Z",
							},
							ralplanPath,
							"2026-06-05T00:00:00.000Z",
						),
					);
				},
				{ cwd },
			);
			const seed = await seedPromise!;
			expect(seed.status, seed.stderr).toBe(0);
			const persisted = await readJson(ralplanPath);
			expect(persisted?.handoff_from).toBe("deep-interview");
			expect(persisted?.handoff_at).toBe("2026-06-05T00:00:00.000Z");
		});
	});

	it("does not carry terminal Ralplan lineage into a newly seeded task", async () => {
		await withTempCwd(async cwd => {
			const ralplanPath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			expect(
				(
					await runNativeStateCommand(
						["write", "--mode", "ralplan", "--input", JSON.stringify({ current_phase: "planner" }), "--json"],
						cwd,
					)
				).status,
			).toBe(0);
			const existing = (await readJson(ralplanPath)) as Record<string, unknown>;
			await writeJson(
				ralplanPath,
				stampWorkflowEnvelopeChecksum(
					{
						...existing,
						active: false,
						current_phase: "complete",
						handoff_from: "deep-interview",
						handoff_at: "2026-06-06T00:00:00.000Z",
					},
					ralplanPath,
					"2026-06-06T00:00:00.000Z",
				),
			);
			const seed = await runNativeRalplanCommand(["--json", "start a distinct planning task"], cwd);
			expect(seed.status, seed.stderr).toBe(0);
			const persisted = await readJson(ralplanPath);
			expect(persisted?.handoff_from).toBeUndefined();
			expect(persisted?.handoff_at).toBeUndefined();
		});
	});

	it("repairs a missing Deep Interview handoff index on exact retry", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			const first = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(first.status, first.stderr).toBe(0);
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			const activePath = activeSnapshotPath(cwd, TEST_SESSION_ID);
			const caller = (await readJson(callerPath)) as Record<string, unknown>;
			const receipt = caller.receipt as Record<string, unknown>;
			const mutationId = receipt.mutation_id as string;
			const indexPath = path.join(
				sessionStateDir(cwd, TEST_SESSION_ID),
				"deep-interview-handoff-ralplan-audit.json",
			);
			await fs.rm(indexPath);
			await beginWorkflowTransactionJournal({
				cwd,
				sessionId: TEST_SESSION_ID,
				mutationId,
				caller: "deep-interview",
				callee: "ralplan",
				paths: [callerPath, calleePath, activePath],
			});
			await updateWorkflowTransactionJournal(cwd, TEST_SESSION_ID, mutationId, {
				steps: ["callee-mode-state", "caller-mode-state", "active-state", "handoff-audit"],
			});
			await fs.appendFile(auditPath(cwd, TEST_SESSION_ID), `${"x".repeat(2 * 1024 * 1024)}\n`);
			const retried = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(retried.status, retried.stderr).toBe(0);
			expect(JSON.parse(await fs.readFile(indexPath, "utf8")).mutation_id).toBe(mutationId);
			const handoffEvents = (await fs.readFile(auditPath(cwd, TEST_SESSION_ID), "utf8"))
				.split(/\r?\n/)
				.filter(Boolean)
				.map(line => {
					try {
						return JSON.parse(line) as Record<string, unknown>;
					} catch {
						return undefined;
					}
				})
				.filter(
					entry =>
						entry?.verb === "handoff" && entry.mutation_id === mutationId && entry.caller_receipt !== undefined,
				);
			expect(handoffEvents).toHaveLength(1);
		});
	});

	it("rejects a restamped Ralplan final admission without its final ledger artifact", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd))
					.status,
			).toBe(0);
			const ralplanPath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			const ralplan = (await readJson(ralplanPath)) as Record<string, unknown>;
			const admittedAt = "2026-06-04T00:00:00.000Z";
			await writeJson(
				ralplanPath,
				stampWorkflowEnvelopeChecksum(
					{
						...ralplan,
						run_id: "forged-run",
						current_phase: "handoff",
						auto_handoff: {
							configuredTarget: "ultragoal",
							effectiveTarget: "ultragoal",
							degradationReason: null,
							source: "project",
						},
						receipt: {
							version: 1,
							skill: "ralplan",
							owner: "gjc-runtime",
							command: "gjc ralplan final-admission",
							state_path: ralplanPath,
							storage_path: ralplanPath,
							mutated_at: admittedAt,
							fresh_until: admittedAt,
							status: "fresh",
							mutation_id: `ralplan:final-admission:${admittedAt}`,
						},
					},
					ralplanPath,
					admittedAt,
				),
			);
			const result = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("non-stuck verified final plan evidence");
		});
	});

	it("rejects missing --to", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const result = await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--json"], cwd);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("--to");
		});
	});

	it("demotes a non-interview caller without creating runtime mode-state when callee is a runtime skill", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"), {
				skill: "ralplan",
				version: 1,
				active: true,
				current_phase: "handoff",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "made-up-skill", "--json"],
				cwd,
			);
			expect(result.status).toBe(0);
			const payload = parseRequiredJson(result.stdout, "runtime-callee handoff stdout");
			expect(payload.from).toBe("ralplan");
			expect(payload.to).toBe("made-up-skill");

			const caller = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"));
			expect(caller?.active).toBe(false);
			expect(caller?.current_phase).toBe("handoff");
			expect(caller?.handoff_to).toBe("made-up-skill");
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "made-up-skill"))).rejects.toThrow();

			const activeState = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const activeSkills = (activeState?.active_skills as Array<Record<string, unknown>>) ?? [];
			expect(activeSkills.find(e => e.skill === "made-up-skill")).toBeUndefined();
			const callerEntry = activeSkills.find(e => e.skill === "ralplan");
			expect(callerEntry?.active).not.toBe(true);
			if (callerEntry) expect(callerEntry.handoff_to).toBe("made-up-skill");
		});
	});

	it("rejects deep-interview handoff to a runtime skill", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "runtime-executor", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("requires a canonical GJC workflow skill");
			expect((await readJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview")))?.active).toBe(true);
		});
	});

	it("rejects unsafe runtime callee path components", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "../made-up-skill", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("invalid path component for --to");
		});
	});

	it("rejects --to equal to caller", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"), {
				skill: "ralplan",
				version: 1,
				active: true,
				current_phase: "planning",
			});
			const result = await runNativeStateCommand(["handoff", "--mode", "ralplan", "--to", "ralplan", "--json"], cwd);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("must differ from caller");
		});
	});

	it("rejects handoff when caller mode-state file does not exist", async () => {
		await withTempCwd(async cwd => {
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("caller is not active");
		});
	});

	it("completes promptly when the handoff cwd equals process.cwd() (no self-locked active-state)", async () => {
		await withTempCwd(async cwd => {
			// Regression: handleHandoff must not hold the `skill-active-state.json`
			// lock across the inner rebuild, which re-locks the same file. That
			// self-contention only manifests when the handoff cwd is also the
			// process cwd (the real CLI case) — otherwise the outer lock resolves
			// against process.cwd() and lands on a different, unused path.
			const priorCwd = process.cwd();
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			process.chdir(cwd);
			try {
				const started = Date.now();
				const result = await runNativeStateCommand(
					["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
					cwd,
				);
				const elapsed = Date.now() - started;
				expect(result.status).toBe(0);
				// A self-locked rebuild would exhaust 50 retries (~5s) before failing.
				expect(elapsed).toBeLessThan(3000);
				const callee = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"));
				expect(callee?.active).toBe(true);
				expect(callee?.handoff_from).toBe("deep-interview");
			} finally {
				process.chdir(priorCwd);
			}
		});
	});

	it("supports backward chain ultragoal -> ralplan", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"), {
				skill: "ultragoal",
				version: 1,
				active: true,
				current_phase: "goal-planning",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "ultragoal", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(0);
			const ultragoal = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"));
			expect(ultragoal?.active).toBe(false);
			expect(ultragoal?.current_phase).toBe("handoff");
			expect(ultragoal?.handoff_to).toBe("ralplan");
			const ralplan = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"));
			expect(ralplan?.active).toBe(true);
			expect(ralplan?.handoff_from).toBe("ultragoal");
		});
	});
	it("handoffs session-scoped state when --session-id is forwarded", async () => {
		await withTempCwd(async cwd => {
			const sessionId = "session-G007";
			await writeJson(modeStatePath(cwd, sessionId, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
				session_id: sessionId,
			});

			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--session-id", sessionId, "--json"],
				cwd,
			);
			expect(result.status).toBe(0);

			// Session-scoped caller mode-state demoted; root mode-state untouched.
			const caller = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "deep-interview"), "utf-8"),
				"session caller mode state",
			);
			expect(caller.active).toBe(false);
			expect(caller.current_phase).toBe("handoff");

			const callee = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "ralplan"), "utf-8"),
				"session callee mode state",
			);
			expect(callee.active).toBe(true);
			expect(callee.handoff_from).toBe("deep-interview");

			// Root state files were NOT mutated for this session-scoped handoff.
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview"))).rejects.toThrow();

			// Session-scoped active-state has callee active and carries lineage.
			const sessionActive = parseRequiredJson(
				await fs.readFile(activeSnapshotPath(cwd, sessionId), "utf-8"),
				"session active state",
			) as { active_skills?: Array<Record<string, unknown>> };
			const ralplanEntry = sessionActive.active_skills?.find(e => e.skill === "ralplan");
			expect(ralplanEntry?.handoff_from).toBe("deep-interview");
			expect(typeof ralplanEntry?.handoff_at).toBe("string");
		});
	});
	it("propagates strict sync failure when active-state write fails after mode-state writes succeed", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(callerPath, {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			// Pre-create the root active-state path AS A DIRECTORY so writing it
			// fails *after* both mode-state writes have already succeeded. This
			// exercises the strict active-state path, not the pre-sync mode-state
			// path, and proves the CLI returns non-zero status when the atomic
			// transaction cannot complete.
			await fs.mkdir(activeSnapshotPath(cwd, TEST_SESSION_ID), { recursive: true });

			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/director(?:y|ies)|EISDIR/i);
			// Mode-state writes precede strict active-state synchronization. Removing
			// the transient obstruction and retrying the same documented handoff command
			// must rebuild the active lineage without overwriting either mode-state.
			const caller = parseRequiredJson(await fs.readFile(callerPath, "utf-8"), "caller mode state");
			expect(caller.current_phase).toBe("handoff");
			expect(caller.active).toBe(false);
			const callee = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, TEST_SESSION_ID, "ralplan"), "utf-8"),
				"callee mode state",
			);
			expect(callee.active).toBe(true);
			expect(callee.handoff_from).toBe("deep-interview");

			await fs.rm(activeSnapshotPath(cwd, TEST_SESSION_ID), { recursive: true, force: true });
			const retried = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(retried.status).toBe(0);
			const recoveredActive = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const recoveredSkills = (recoveredActive?.active_skills as Array<Record<string, unknown>>) ?? [];
			expect(recoveredSkills.find(entry => entry.skill === "deep-interview")?.handoff_to).toBe("ralplan");
			expect(recoveredSkills.find(entry => entry.skill === "ralplan")?.handoff_from).toBe("deep-interview");
		});
	});

	it("treats corrupt active-state JSON as a strict failure", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			await fs.mkdir(sessionStateDir(cwd, TEST_SESSION_ID), { recursive: true });
			await fs.writeFile(activeSnapshotPath(cwd, TEST_SESSION_ID), "{ not valid json");

			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/json|parse|unexpected/i);
			expect(await fs.readFile(activeSnapshotPath(cwd, TEST_SESSION_ID), "utf-8")).toBe("{ not valid json");
		});
	});

	it("rejects unapproved D->R->U execution laundering while preserving lineage", async () => {
		await withTempCwd(async cwd => {
			const stateDir = sessionStateDir(cwd, TEST_SESSION_ID);
			await writeJson(path.join(stateDir, "deep-interview-state.json"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
				owner_generation: "deep-interview-generation",
			});

			// Step 1: D -> R.
			const step1 = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(step1.status).toBe(0);

			// Bridge state for step 2: ralplan must look ready-to-hand-off.
			await fs.writeFile(
				path.join(stateDir, "ralplan-state.json"),
				JSON.stringify(
					{
						...(parseRequiredJson(
							await fs.readFile(path.join(stateDir, "ralplan-state.json"), "utf-8"),
							"ralplan bridge mode state",
						) as Record<string, unknown>),
						current_phase: "handoff",
					},
					null,
					2,
				),
			);

			// Step 2: R -> U.
			const step2 = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json", "--force"],
				cwd,
			);
			expect(step2.status).toBe(2);
			expect(step2.stderr).toContain("non-stuck verified final plan evidence");
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();

			// The failed execution attempt must leave the already-persisted D -> R
			// lineage untouched and must not promote a new Ultragoal state.
			const activeState = (await readJson(path.join(stateDir, "skill-active-state.json"))) as {
				active_skills?: Array<Record<string, unknown>>;
			};
			const skills = activeState?.active_skills ?? [];
			const di = skills.find(e => e.skill === "deep-interview");
			const rp = skills.find(e => e.skill === "ralplan");
			expect(di?.active).toBe(false);
			expect(di?.handoff_to).toBe("ralplan");
			expect(rp?.active).toBe(true);
			expect(rp?.handoff_from).toBe("deep-interview");
			for (const entry of [di, rp]) expect(entry?.owner_generation).toBeUndefined();
			const demotedDeepInterview = await readJson(path.join(stateDir, "deep-interview-state.json"));
			const successorRalplan = await readJson(path.join(stateDir, "ralplan-state.json"));
			expect(demotedDeepInterview?.owner_generation).toBe("deep-interview-generation");
			expect(successorRalplan?.owner_generation).toBeUndefined();
			expect(successorRalplan?.active).toBe(true);
		});
	});
	it("seeds ralplan state from an explicit --session-id even when GJC_SESSION_ID is unset", async () => {
		await withTempCwd(async cwd => {
			const sessionId = "ralplan-explicit-seed";
			delete process.env.GJC_SESSION_ID;
			const seed = await runNativeRalplanCommand(
				["--json", "--session-id", sessionId, "refine the backup plan"],
				cwd,
			);
			expect(seed.status, seed.stderr).toBe(0);
			expect(await readJson(modeStatePath(cwd, sessionId, "ralplan"))).not.toBeNull();
		});
	});

	it("defaults session-id from GJC_SESSION_ID env var when no --session-id flag is passed", async () => {
		await withTempCwd(async cwd => {
			const sessionId = "session-env-default";
			await writeJson(modeStatePath(cwd, sessionId, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
				session_id: sessionId,
			});

			process.env.GJC_SESSION_ID = sessionId;
			// No --session-id flag; runtime must pick the env var.
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(0);
			// Session-scoped mode-state demoted (proves env default was applied).
			const caller = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "deep-interview"), "utf-8"),
				"env-default caller mode state",
			);
			expect(caller.active).toBe(false);
			expect(caller.current_phase).toBe("handoff");
		});
	});

	it("supports the documented agent flow: write current_phase=handoff via env-defaulted session, then handoff CLI from skill tool", async () => {
		await withTempCwd(async cwd => {
			const sessionId = "session-docs-flow";
			// Bootstrap: an active deep-interview session-scoped state exists.
			await writeJson(modeStatePath(cwd, sessionId, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
				session_id: sessionId,
			});

			process.env.GJC_SESSION_ID = sessionId;
			// Step 1 (agent shell): documented prep write — no --session-id flag, env picks it up.
			const writeResult = await runNativeStateCommand(
				["write", "--mode", "deep-interview", "--input", JSON.stringify({ current_phase: "handoff" }), "--json"],
				cwd,
			);
			expect(writeResult.status).toBe(0);
			const di1 = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "deep-interview"), "utf-8"),
				"documented-flow preparation state",
			);
			expect(di1.current_phase).toBe("handoff");
			expect(di1.active).toBe(true); // write does NOT demote; only handoff verb does

			// Step 2 (skill tool path): handoff verb without --session-id; env defaults it.
			const handoffResult = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(handoffResult.status).toBe(0);
			const di2 = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "deep-interview"), "utf-8"),
				"documented-flow caller mode state",
			);
			expect(di2.active).toBe(false);
			expect(di2.handoff_to).toBe("ralplan");
			const rp = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "ralplan"), "utf-8"),
				"documented-flow callee mode state",
			);
			expect(rp.active).toBe(true);
			expect(rp.handoff_from).toBe("deep-interview");
		});
	});

	it("rejects a restamped approved Crystal without the sanctioned approval audit record", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd, { recordApproval: false });
			const forged = (await readJson(callerPath)) as Record<string, unknown>;
			const inner = forged.state as Record<string, unknown>;
			const crystal = inner.crystal as DeepInterviewCrystal;
			const approvedAt = "2026-09-05T00:00:00.000Z";
			inner.execution_approval = "approved";
			inner.execution_approval_receipt = {
				schema_version: 1,
				method: "explicit-state-action",
				approved_at: approvedAt,
				mutation_id: `deep-interview:approve-execution:${approvedAt}`,
				spec_sha256: forged.spec_sha256,
				crystal_spec_version: crystal.spec_version,
				crystal_source_digest: crystal.source.digest,
			};
			await writeJson(callerPath, stampWorkflowEnvelopeChecksum(forged, callerPath));
			await expect(fs.access(auditPath(cwd, TEST_SESSION_ID))).rejects.toThrow();

			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("explicit provenance");
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});

	it("finds execution approval in a bounded tail of a large audit ledger", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const ledgerPath = auditPath(cwd, TEST_SESSION_ID);
			await fs.appendFile(ledgerPath, `${"x".repeat(2 * 1024 * 1024)}\n`);
			expect(
				JSON.parse(
					await fs.readFile(
						path.join(sessionStateDir(cwd, TEST_SESSION_ID), "deep-interview-approval-audit.json"),
						"utf8",
					),
				).mutation_id,
			).toMatch(/^deep-interview:approve-execution:/);
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status, result.stderr).toBe(0);
		});
	});

	it("rejects a symlinked oversized execution approval index", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const indexPath = path.join(sessionStateDir(cwd, TEST_SESSION_ID), "deep-interview-approval-audit.json");
			const oversizedPath = path.join(cwd, "oversized-approval.json");
			await fs.writeFile(oversizedPath, "x".repeat(128 * 1024));
			await fs.rm(indexPath);
			await fs.symlink(oversizedPath, indexPath);
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("execution approval index is invalid");
		});
	});

	it("rejects a future deep-interview envelope at execution handoff", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(0);
			const future = (await readJson(callerPath)) as Record<string, unknown>;
			future.version = WORKFLOW_STATE_VERSION + 1;
			await writeJson(callerPath, stampWorkflowEnvelopeChecksum(future, callerPath));
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("unsupported future version");
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});

	it("only force-clears a mismatched interview and discards the foreign envelope", async () => {
		await withTempCwd(async cwd => {
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const foreign = { session_id: "other-session", active: true, state: { transcript: "foreign" } };
			await writeJson(statePath, foreign);
			const scope = ["--mode", "deep-interview", "--session-id", TEST_SESSION_ID, "--json"];
			for (const args of [["clear"], ["write", "--force", "--input", '{"active":true}']]) {
				const refused = await runNativeStateCommand([...args, ...scope], cwd);
				expect(refused.status).toBe(2);
				expect(refused.stderr).toContain("identity mismatch");
				expect(await readJson(statePath)).toEqual(foreign);
			}
			const result = await runNativeStateCommand(["clear", "--force", ...scope], cwd);
			expect(result.status, result.stderr).toBe(0);
			const cleared = await readJson(statePath);
			expect(cleared).toMatchObject({ session_id: TEST_SESSION_ID, active: false, current_phase: "complete" });
			expect(cleared).not.toHaveProperty("state");

			const future = { ...foreign, version: WORKFLOW_STATE_VERSION + 1 };
			await writeJson(statePath, future);
			const rejected = await runNativeStateCommand(["clear", "--force", ...scope], cwd);
			expect(rejected.status).toBe(2);
			expect(rejected.stderr).toContain("unsupported future version");
			expect(await readJson(statePath)).toEqual(future);
		});
	});

	it("refuses forced clear when the stored interview identity differs only by case", async () => {
		await withTempCwd(async cwd => {
			const statePath = modeStatePath(cwd, "foo", "deep-interview");
			const stored = {
				session_id: "Foo",
				active: true,
				current_phase: "interviewing",
				state: { transcript: "case-aliased" },
			};
			await writeJson(statePath, stored);
			const result = await runNativeStateCommand(
				["clear", "--force", "--mode", "deep-interview", "--session-id", "foo", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("identity mismatch");
			expect(await readJson(statePath)).toEqual(stored);
		});
	});

	it("force-clears a mismatched interview and retires a newer positive-revision active entry", async () => {
		await withTempCwd(async cwd => {
			const activeEntryPath = path.join(sessionStateDir(cwd, TEST_SESSION_ID), "active", "deep-interview.json");
			await writeActiveEntry(
				cwd,
				{ sessionId: TEST_SESSION_ID },
				"deep-interview",
				{
					skill: "deep-interview",
					phase: "interviewing",
					active: true,
					session_id: TEST_SESSION_ID,
					source_state_revision: 7,
				},
				{ cwd },
			);
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(statePath, {
				session_id: "other-session",
				active: true,
				current_phase: "interviewing",
				state: { transcript: "foreign" },
			});
			const result = await runNativeStateCommand(
				["clear", "--force", "--mode", "deep-interview", "--session-id", TEST_SESSION_ID, "--json"],
				cwd,
			);
			expect(result.status, result.stderr).toBe(0);
			expect(await readJson(statePath)).toMatchObject({
				session_id: TEST_SESSION_ID,
				active: false,
				current_phase: "complete",
			});
			await expect(fs.access(activeEntryPath)).rejects.toThrow();
			const active = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const skills = (active?.active_skills as Array<Record<string, unknown>> | undefined) ?? [];
			expect(skills.some(entry => entry.skill === "deep-interview" && entry.active !== false)).toBe(false);
		});
	});

	it("ordinary clear retires a newer active entry whose projection revision advanced independently", async () => {
		await withTempCwd(async cwd => {
			const activeEntryPath = path.join(sessionStateDir(cwd, TEST_SESSION_ID), "active", "deep-interview.json");
			for (let i = 0; i < 5; i++) {
				await writeActiveEntry(
					cwd,
					{ sessionId: TEST_SESSION_ID },
					"deep-interview",
					{
						skill: "deep-interview",
						phase: "interviewing",
						active: true,
						session_id: TEST_SESSION_ID,
						hud: { version: 1, summary: `hud replay ${i}` },
					},
					{ cwd },
				);
			}
			const advanced = await readJson(activeEntryPath);
			expect(advanced?.source_state_revision).toBeGreaterThan(1);
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(statePath, {
				session_id: TEST_SESSION_ID,
				active: true,
				current_phase: "interviewing",
				state: { transcript: "live" },
			});
			const result = await runNativeStateCommand(
				["clear", "--mode", "deep-interview", "--session-id", TEST_SESSION_ID, "--json"],
				cwd,
			);
			expect(result.status, result.stderr).toBe(0);
			expect(await readJson(statePath)).toMatchObject({
				session_id: TEST_SESSION_ID,
				active: false,
				current_phase: "complete",
			});
			await expect(fs.access(activeEntryPath)).rejects.toThrow();
			const active = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const skills = (active?.active_skills as Array<Record<string, unknown>> | undefined) ?? [];
			expect(skills.some(entry => entry.skill === "deep-interview" && entry.active !== false)).toBe(false);
		});
	});

	it("clear sanitizes terminal control characters from malformed active-entry filenames", async () => {
		await withTempCwd(async cwd => {
			const activeDir = path.join(sessionStateDir(cwd, TEST_SESSION_ID), "active");
			await fs.mkdir(activeDir, { recursive: true });
			await fs.writeFile(path.join(activeDir, "bad\u001b[31m\nspoof.json"), "{}");
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			await writeJson(statePath, {
				session_id: TEST_SESSION_ID,
				active: true,
				current_phase: "interviewing",
				state: { transcript: "live" },
			});
			const result = await runNativeStateCommand(
				["clear", "--mode", "deep-interview", "--session-id", TEST_SESSION_ID, "--json"],
				cwd,
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("not a skill entry record");
			expect(result.stderr).not.toContain("\u001b");
			expect(result.stderr).not.toContain("\nspoof");
			expect(result.stderr).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
		});
	});

	it("force-clears mismatched interviews for Unicode session ids with distinct encoded paths", async () => {
		await withTempCwd(async cwd => {
			for (const [selected, stored] of [
				["e\u0301", "\u00e9"],
				["\u00df", "SS"],
				["\u00e9", "\u00c9"],
			] as const) {
				const statePath = modeStatePath(cwd, selected, "deep-interview");
				const otherPath = modeStatePath(cwd, stored, "deep-interview");
				await writeJson(otherPath, {
					session_id: stored,
					active: true,
					current_phase: "interviewing",
					state: { transcript: "other" },
				});
				await writeJson(statePath, {
					session_id: stored,
					active: true,
					current_phase: "interviewing",
					state: { transcript: "foreign" },
				});
				const result = await runNativeStateCommand(
					["clear", "--force", "--mode", "deep-interview", "--session-id", selected, "--json"],
					cwd,
				);
				expect(result.status, result.stderr).toBe(0);
				const cleared = await readJson(statePath);
				expect(cleared).toMatchObject({
					session_id: selected,
					active: false,
					current_phase: "complete",
				});
				expect(cleared).not.toHaveProperty("state");
				expect(await readJson(otherPath)).toMatchObject({
					session_id: stored,
					active: true,
					state: { transcript: "other" },
				});
			}
		});
	});

	it("rejects clearing a future workflow envelope without downgrading it", async () => {
		await withTempCwd(async cwd => {
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(statePath, {
				skill: "ralplan",
				version: WORKFLOW_STATE_VERSION + 1,
				active: true,
				current_phase: "planner",
				future_field: "preserve",
			});
			const before = await fs.readFile(statePath, "utf8");
			const result = await runNativeStateCommand(["clear", "--mode", "ralplan", "--force", "--json"], cwd);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("unsupported future version");
			expect(await fs.readFile(statePath, "utf8")).toBe(before);
		});
	});

	it("refuses ultragoal handoff while the approval audit journal is incomplete", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			const priorFailpoint = process.env.GJC_STATE_APPROVAL_FAIL_BEFORE_AUDIT;
			process.env.GJC_STATE_APPROVAL_FAIL_BEFORE_AUDIT = "1";
			let approval: StateCommandResult;
			try {
				approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			} finally {
				restoreEnvironmentValue("GJC_STATE_APPROVAL_FAIL_BEFORE_AUDIT", priorFailpoint);
			}
			expect(approval.status).not.toBe(0);
			expect(approval.stderr).toContain("injected approval audit failure");
			const indexPath = path.join(sessionStateDir(cwd, TEST_SESSION_ID), "deep-interview-approval-audit.json");
			await expect(fs.access(indexPath)).rejects.toThrow();
			const handoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(handoff.status).toBe(2);
			expect(handoff.stderr).toContain("deep-interview execution approval journal is incomplete");
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});

	it("still hands off a committed execution approval when the ledger tail omits the audit line", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const ledgerPath = auditPath(cwd, TEST_SESSION_ID);
			await fs.appendFile(ledgerPath, `${"x".repeat(2 * 1024 * 1024)}\n`);
			const handoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(handoff.status, handoff.stderr).toBe(0);
			expect(await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).not.toBeNull();
		});
	});

	it("repairs a missing specialized approval audit on exact retry", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			const approvalAuditPath = auditPath(cwd, TEST_SESSION_ID);
			const priorFailpoint = process.env.GJC_STATE_APPROVAL_FAIL_BEFORE_AUDIT;
			process.env.GJC_STATE_APPROVAL_FAIL_BEFORE_AUDIT = "1";
			let first: StateCommandResult;
			try {
				first = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			} finally {
				restoreEnvironmentValue("GJC_STATE_APPROVAL_FAIL_BEFORE_AUDIT", priorFailpoint);
			}
			expect(first.status).not.toBe(0);
			const persisted = await readJson(callerPath);
			const persistedInner = persisted?.state as Record<string, unknown>;
			const approvalReceipt = persistedInner.execution_approval_receipt as Record<string, unknown>;
			expect(persistedInner.execution_approval).toBe("approved");
			expect(persisted?.state_revision).toBe(approvalReceipt.state_revision);
			expect((persisted?.receipt as Record<string, unknown>)?.mutation_id).toBe(approvalReceipt.mutation_id);
			expect(
				await readWorkflowTransactionJournal(cwd, TEST_SESSION_ID, approvalReceipt.mutation_id as string),
			).toMatchObject({
				status: "pending",
				steps: ["approval-state", "approval-record", "approval-index"],
				approval_audit_offset: expect.any(Number),
			});
			const filler = `${JSON.stringify({ event: "filler", payload: "x".repeat(1024) })}\n`.repeat(9_000);
			await fs.appendFile(approvalAuditPath, filler);
			expect((await fs.stat(approvalAuditPath)).size).toBeGreaterThan(8 * 1024 * 1024);
			const retried = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(retried.status, retried.stderr).toBe(0);
			expect(await fs.readFile(approvalAuditPath, "utf8")).toContain('"verb":"approve-execution"');
			const specializedRows = () =>
				fs.readFile(approvalAuditPath, "utf8").then(raw =>
					raw
						.split(/\r?\n/)
						.filter(Boolean)
						.map(line => JSON.parse(line) as Record<string, unknown>)
						.filter(
							entry =>
								entry.verb === "approve-execution" &&
								entry.mutation_id === approvalReceipt.mutation_id &&
								entry.approved_at !== undefined,
						),
				);
			expect(await specializedRows()).toHaveLength(1);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(2);
			expect(await specializedRows()).toHaveLength(1);
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"], cwd))
					.status,
			).toBe(0);
		});
	});

	it("replaces a stale approval index from a pending post-audit journal", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const approved = (await readJson(callerPath)) as Record<string, unknown>;
			const approval = (approved.state as Record<string, unknown>).execution_approval_receipt as Record<
				string,
				unknown
			>;
			const mutationId = approval.mutation_id as string;
			const indexPath = path.join(sessionStateDir(cwd, TEST_SESSION_ID), "deep-interview-approval-audit.json");
			const staleIndex = JSON.parse(await fs.readFile(indexPath, "utf8")) as Record<string, unknown>;
			staleIndex.mutation_id = "deep-interview:approve-execution:2026-01-01T00:00:00.000Z";
			await fs.writeFile(indexPath, `${JSON.stringify(staleIndex)}\n`);
			await beginWorkflowTransactionJournal({
				cwd,
				sessionId: TEST_SESSION_ID,
				mutationId,
				caller: "deep-interview",
				paths: [
					callerPath,
					deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID),
					auditPath(cwd, TEST_SESSION_ID),
				],
			});
			await updateWorkflowTransactionJournal(cwd, TEST_SESSION_ID, mutationId, {
				steps: ["approval-state", "approval-audit"],
			});
			const retried = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(retried.status, retried.stderr).toBe(0);
			expect(JSON.parse(await fs.readFile(indexPath, "utf8")).mutation_id).toBe(mutationId);
			expect(await readWorkflowTransactionJournal(cwd, TEST_SESSION_ID, mutationId)).toBeUndefined();
		});
	});

	it("does not duplicate an aged approval audit after a post-append crash", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const approved = (await readJson(callerPath)) as Record<string, unknown>;
			const approval = (approved.state as Record<string, unknown>).execution_approval_receipt as Record<
				string,
				unknown
			>;
			const mutationId = approval.mutation_id as string;
			const approvalAuditPath = auditPath(cwd, TEST_SESSION_ID);
			const auditText = await fs.readFile(approvalAuditPath, "utf8");
			let approvalOffset = 0;
			for (const line of auditText.split(/(?<=\n)/)) {
				const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
				if (parsed.mutation_id === mutationId && parsed.approved_at !== undefined) break;
				approvalOffset += Buffer.byteLength(line);
			}
			await beginWorkflowTransactionJournal({
				cwd,
				sessionId: TEST_SESSION_ID,
				mutationId,
				caller: "deep-interview",
				paths: [callerPath, deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID), approvalAuditPath],
			});
			await updateWorkflowTransactionJournal(cwd, TEST_SESSION_ID, mutationId, {
				steps: ["approval-state", "approval-index"],
				approval_audit_offset: approvalOffset,
			});
			const filler = `${JSON.stringify({ event: "filler", payload: "x".repeat(1024) })}\n`.repeat(9_000);
			await fs.appendFile(approvalAuditPath, filler);
			const retried = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(retried.status, retried.stderr).toBe(0);
			const specialized = (await fs.readFile(approvalAuditPath, "utf8"))
				.split(/\r?\n/)
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>)
				.filter(entry => entry.mutation_id === mutationId && entry.approved_at !== undefined);
			expect(specialized).toHaveLength(1);
		});
	});

	it("recovers an approved state from an empty-step transaction journal", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const approved = (await readJson(callerPath)) as Record<string, unknown>;
			const approval = (approved.state as Record<string, unknown>).execution_approval_receipt as Record<
				string,
				unknown
			>;
			const mutationId = approval.mutation_id as string;
			const approvalAuditPath = auditPath(cwd, TEST_SESSION_ID);
			await fs.rm(path.join(path.dirname(callerPath), "deep-interview-approval-audit.json"));
			await fs.rm(approvalAuditPath);
			await beginWorkflowTransactionJournal({
				cwd,
				sessionId: TEST_SESSION_ID,
				mutationId,
				caller: "deep-interview",
				paths: [callerPath, deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID), approvalAuditPath],
			});
			const retried = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(retried.status, retried.stderr).toBe(0);
			expect(await fs.readFile(approvalAuditPath, "utf8")).toContain(`"mutation_id":"${mutationId}"`);
		});
	});

	it("fails closed when pending approval recovery sees a symlinked audit", async () => {
		if (process.platform === "win32") return;
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const approved = (await readJson(callerPath)) as Record<string, unknown>;
			const approval = (approved.state as Record<string, unknown>).execution_approval_receipt as Record<
				string,
				unknown
			>;
			const mutationId = approval.mutation_id as string;
			const approvalAuditPath = auditPath(cwd, TEST_SESSION_ID);
			await beginWorkflowTransactionJournal({
				cwd,
				sessionId: TEST_SESSION_ID,
				mutationId,
				caller: "deep-interview",
				paths: [callerPath, deepInterviewExecutionApprovalRecordPath(cwd, TEST_SESSION_ID), approvalAuditPath],
			});
			await updateWorkflowTransactionJournal(cwd, TEST_SESSION_ID, mutationId, {
				steps: ["approval-state", "approval-index"],
				approval_audit_offset: 0,
			});
			const external = path.join(cwd, "external-audit.jsonl");
			await fs.writeFile(external, "external\n");
			await fs.rm(approvalAuditPath);
			await fs.symlink(external, approvalAuditPath);
			const retried = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(retried.status).toBe(2);
			expect(await fs.readFile(external, "utf8")).toBe("external\n");
		});
	});

	it("does not mint approval audit provenance without a pending approval journal", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			await fs.rm(auditPath(cwd, TEST_SESSION_ID), { force: true });
			await fs.rm(path.join(sessionStateDir(cwd, TEST_SESSION_ID), "deep-interview-approval-audit.json"), {
				force: true,
			});
			const retried = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(retried.status).toBe(2);
			expect(retried.stderr).toContain("already consumed");
		});
	});

	it("preserves forced D-to-R provenance across caller-write recovery", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const handoffAt = "2026-09-04T00:00:00.000Z";
			const mutationId = `deep-interview:handoff:ralplan:${handoffAt}`;
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER = mutationId;
			try {
				expect(
					(
						await runNativeStateCommand(
							["handoff", "--mode", "deep-interview", "--to", "ralplan", "--force", "--json"],
							cwd,
						)
					).status,
				).toBe(1);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLER", priorFailpoint);
			}
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd))
					.status,
			).toBe(0);
			const recoveredAudit = (await fs.readFile(auditPath(cwd, TEST_SESSION_ID), "utf8"))
				.split(/\r?\n/)
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>)
				.filter(
					entry =>
						entry.verb === "handoff" && entry.mutation_id === mutationId && typeof entry.caller_path === "string",
				);
			expect(recoveredAudit.map(entry => entry.forced)).toEqual([true]);
			expect(
				(
					await runNativeStateCommand(
						["write", "--mode", "ralplan", "--input", JSON.stringify({ current_phase: "handoff" }), "--json"],
						cwd,
					)
				).status,
			).toBe(0);
			const blocked = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(blocked.status, blocked.stderr).toBe(2);
			expect(blocked.stderr).toContain("non-stuck verified final plan evidence");
		});
	});

	it("preserves forced D-to-R provenance across callee-write recovery", async () => {
		await withTempCwd(async cwd => {
			await writePublishedReadyCrystal(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			const handoffAt = "2026-09-04T00:00:00.000Z";
			const mutationId = `deep-interview:handoff:ralplan:${handoffAt}`;
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE = mutationId;
			try {
				expect(
					(
						await runNativeStateCommand(
							["handoff", "--mode", "deep-interview", "--to", "ralplan", "--force", "--json"],
							cwd,
						)
					).status,
				).toBe(1);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE", priorFailpoint);
			}
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"], cwd))
					.status,
			).toBe(0);
			const recoveredAudit = (await fs.readFile(auditPath(cwd, TEST_SESSION_ID), "utf8"))
				.split(/\r?\n/)
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>)
				.filter(
					entry =>
						entry.verb === "handoff" && entry.mutation_id === mutationId && typeof entry.caller_path === "string",
				);
			expect(recoveredAudit.map(entry => entry.forced)).toEqual([true]);
			expect(
				(
					await runNativeStateCommand(
						["write", "--mode", "ralplan", "--input", JSON.stringify({ current_phase: "handoff" }), "--json"],
						cwd,
					)
				).status,
			).toBe(0);
			const blocked = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(blocked.status, blocked.stderr).toBe(2);
		});
	});

	it("rejects execution handoff when normalized deep-interview inner state is missing", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			const envelope = (await readJson(callerPath)) as Record<string, unknown>;
			delete envelope.state;
			await writeJson(callerPath, stampWorkflowEnvelopeChecksum(envelope, callerPath));
			const result = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("requires normalized inner state");
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"))).rejects.toThrow();
		});
	});

	it("keeps post-approval intent and ready-Crystal evidence immutable through reconciliation", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			const published = (await readJson(callerPath)) as Record<string, unknown>;
			(published.state as Record<string, unknown>).intent_review = { status: "not_required" };
			await writeJson(callerPath, stampWorkflowEnvelopeChecksum(published, callerPath));
			const approval = await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);
			expect(approval.status).toBe(0);

			await expect(
				reconcileWorkflowSkillState({
					cwd,
					mode: "deep-interview",
					sessionId: TEST_SESSION_ID,
					active: true,
					phase: "handoff",
					payload: { state: { intent_review: { status: "changed" } } },
				}),
			).rejects.toThrow("approved intent review is immutable through runtime reconciliation");
			await expect(
				reconcileWorkflowSkillState({
					cwd,
					mode: "deep-interview",
					sessionId: TEST_SESSION_ID,
					active: true,
					phase: "handoff",
					payload: { state: { intent_contract: { items: [] } } },
				}),
			).rejects.toThrow("canonical Round 0 intent contract is immutable through runtime reconciliation");
			await expect(
				reconcileWorkflowSkillState({
					cwd,
					mode: "deep-interview",
					sessionId: TEST_SESSION_ID,
					active: true,
					phase: "handoff",
					payload: { state: { rounds: [{ round_key: "forged", lifecycle: "answered" }] } },
				}),
			).rejects.toThrow("ready Crystal evidence is immutable through runtime reconciliation");
		});
	});

	it("does not reset a progressed Ultragoal on a completed handoff retry", async () => {
		await withTempCwd(async cwd => {
			const { callerPath } = await writePublishedReadyCrystal(cwd);
			expect((await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd)).status).toBe(0);
			expect(
				(await runNativeStateCommand(["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"], cwd))
					.status,
			).toBe(0);
			await reconcileWorkflowSkillState({
				cwd,
				mode: "ultragoal",
				sessionId: TEST_SESSION_ID,
				active: true,
				phase: "active",
				payload: { status: "active", goals: [{ id: "g1", title: "progressed", status: "active" }] },
			});
			const retried = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ultragoal", "--json"],
				cwd,
			);
			expect(retried.status).toBe(0);
			const ultragoal = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "ultragoal"));
			expect(ultragoal?.current_phase).toBe("active");
			expect((ultragoal?.goals as Array<Record<string, unknown>>)?.[0]?.id).toBe("g1");
			expect((await readJson(callerPath))?.active).toBe(false);
		});
	});

	it("serializes migration read-modify-write behind the resolved mode-state lock", async () => {
		await withTempCwd(async cwd => {
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writeJson(statePath, {
				version: 1,
				skill: "ralplan",
				active: true,
				current_phase: "planning",
			});
			let migration: Promise<{ migrated: boolean; path: string }> | undefined;
			await withWorkflowStateLock(
				statePath,
				async () => {
					migration = migrateAndPersistLegacyState({
						cwd,
						skill: "ralplan",
						statePath,
						sessionId: TEST_SESSION_ID,
					});
					await Bun.sleep(25);
					await writeJson(statePath, {
						version: 1,
						skill: "ralplan",
						active: true,
						current_phase: "final",
						concurrent_marker: true,
					});
				},
				{ cwd },
			);
			expect(migration).toBeDefined();
			await migration!;
			const migrated = await readJson(statePath);
			expect(migrated?.concurrent_marker).toBe(true);
			expect(migrated?.version).toBe(WORKFLOW_STATE_VERSION);
		});
	});

	it("resolves an @file handoff selector snapshot once", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview"), {
				skill: "deep-interview",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const selectorPath = path.join(cwd, "handoff-selectors.json");
			await writeJson(selectorPath, { skill: "deep-interview", session_id: TEST_SESSION_ID });
			const result = await runNativeStateCommand(
				["handoff", "--input", `@${selectorPath}`, "--to", "ralplan", "--json"],
				cwd,
			);
			expect(result.status).toBe(0);
			expect((await readJson(modeStatePath(cwd, TEST_SESSION_ID, "deep-interview")))?.active).toBe(false);
		});
	});

	it("preserves Crystal lineage through forward handoff DI->RP", async () => {
		await withTempCwd(async cwd => {
			const diPath = modeStatePath(cwd, TEST_SESSION_ID, "deep-interview");
			const rpPath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");
			await writePublishedReadyCrystal(cwd);
			await recordExecutionApproval(cwd);
			await runNativeDeepInterviewCommand(["approve-execution", "--json"], cwd);

			// DI -> RP forward handoff preserves DI lineage on RP
			const rpHandoff = await runNativeStateCommand(
				["handoff", "--mode", "deep-interview", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(rpHandoff.status, rpHandoff.stderr).toBe(0);

			// Verify that DI lineage is preserved on RP
			const diAfterRp = (await readJson(diPath))!;
			expect(diAfterRp.handoff_from).toBeUndefined();
			expect(diAfterRp.upstream_handoff_at).toBeUndefined();

			const rpAfterHandoff = (await readJson(rpPath))!;
			expect(rpAfterHandoff.handoff_from).toBe("deep-interview");
			expect(rpAfterHandoff.upstream_handoff_at).toBeUndefined();
		});
	});

	it("clears lineage on backward handoff UG->RP to allow re-entry", async () => {
		await withTempCwd(async cwd => {
			const ugPath = modeStatePath(cwd, TEST_SESSION_ID, "ultragoal");
			const rpPath = modeStatePath(cwd, TEST_SESSION_ID, "ralplan");

			// Initialize UG with handoff_from (as if it came from RP)
			const diUgHandoffAt = "2026-01-01T12:00:00.000Z";
			await writeJson(ugPath, {
				skill: "ultragoal",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "executing",
				handoff_from: "ralplan",
				handoff_at: diUgHandoffAt,
			});

			// Initialize RP to be ready for return handoff
			await writeJson(rpPath, {
				skill: "ralplan",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "planning",
			});

			// UG -> RP backward handoff
			const rpReturn = await runNativeStateCommand(
				["handoff", "--mode", "ultragoal", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(rpReturn.status, rpReturn.stderr).toBe(0);

			// UG should clear its reverse edge on backward handoff
			const ugAfterReturn = (await readJson(ugPath))!;
			expect(ugAfterReturn.active).toBe(false);
			expect(ugAfterReturn.handoff_to).toBe("ralplan");
			expect(ugAfterReturn.handoff_from).toBeUndefined();
			expect(ugAfterReturn.upstream_handoff_at).toBeUndefined();

			// RP comes back active with UG lineage
			const rpAfterReturn = (await readJson(rpPath))!;
			expect(rpAfterReturn.active).toBe(true);
			expect(rpAfterReturn.handoff_from).toBe("ultragoal");
		});
	});
});

// Regression tests for issue #8330: lineage cleanup on handoff retry
// These tests verify that the normalization function clears stale reverse edges
// to prevent cycle detection errors during same-run re-entry scenarios.
describe("gjc state handoff regression: lineage cleanup (#8330)", () => {
	it("clears stale reverse edge during backward handoff (UG->RP)", async () => {
		await withTempCwd(async cwd => {
			const sessionId = TEST_SESSION_ID;
			const ugPath = modeStatePath(cwd, sessionId, "ultragoal");
			const rpPath = modeStatePath(cwd, sessionId, "ralplan");

			// Simulate base-version handoff: UG->RP without cleanup
			const ugHandoffAt = "2024-01-01T00:00:00Z";

			// UG must be active to perform handoff
			await writeJson(ugPath, {
				skill: "ultragoal",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "executing",
				handoff_from: "ralplan", // stale reverse edge from base version
				upstream_handoff_at: ugHandoffAt, // stale reverse edge from base version
				handoff_at: ugHandoffAt,
			});

			await writeJson(rpPath, {
				skill: "ralplan",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "planning",
			});

			// Perform UG->RP handoff (should apply cleanup and clear stale edges)
			const ugRetry = await runNativeStateCommand(
				["handoff", "--mode", "ultragoal", "--to", "ralplan", "--json"],
				cwd,
			);
			expect(ugRetry.status, ugRetry.stderr).toBe(0);

			// UG should have stale edges cleared
			const ugAfterRetry = (await readJson(ugPath))!;
			expect(ugAfterRetry.handoff_from).toBeUndefined();
			expect(ugAfterRetry.upstream_handoff_at).toBeUndefined();
		});
	});

	it("persists reverse-edge cleanup on exact retry of a completed UG->RP handoff", async () => {
		await withTempCwd(async cwd => {
			const sessionId = TEST_SESSION_ID;
			const ugPath = modeStatePath(cwd, sessionId, "ultragoal");
			const rpPath = modeStatePath(cwd, sessionId, "ralplan");
			const args = ["handoff", "--mode", "ultragoal", "--to", "ralplan", "--json"];
			await writeJson(ugPath, {
				skill: "ultragoal",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "executing",
			});

			await writeJson(rpPath, {
				skill: "ralplan",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "planning",
			});

			const completed = await runNativeStateCommand(args, cwd);
			expect(completed.status, completed.stderr).toBe(0);
			const caller = (await readJson(ugPath))!;
			const callee = await readJson(rpPath);
			expect(caller.active).toBe(false);
			expect(caller.handoff_to).toBe("ralplan");

			// Restore only the old reverse edge, retaining the real transition receipt and journal.
			await writeJson(
				ugPath,
				stampWorkflowEnvelopeChecksum(
					{ ...caller, handoff_from: "ralplan", upstream_handoff_at: "2024-01-01T00:00:00Z" },
					ugPath,
				),
			);
			const ugRetry = await runNativeStateCommand(args, cwd);
			expect(ugRetry.status, ugRetry.stderr).toBe(0);

			const ugAfterRetry = (await readJson(ugPath))!;
			expect(ugAfterRetry.active).toBe(false);
			expect(ugAfterRetry.current_phase).toBe("handoff");
			expect(ugAfterRetry.handoff_to).toBe("ralplan");
			expect(ugAfterRetry.handoff_at).toBe(caller.handoff_at);
			expect(ugAfterRetry.handoff_from).toBeUndefined();
			expect(ugAfterRetry.upstream_handoff_at).toBeUndefined();
			expect(await readJson(rpPath)).toEqual(callee);

			const auditCount = async () => {
				const entries = Bun.JSONL.parse(await Bun.file(auditPath(cwd, sessionId)).text()) as { paths?: string[] }[];
				return entries.filter(entry => entry.paths?.includes(ugPath)).length;
			};
			const countAfterCleanup = await auditCount();
			expect(countAfterCleanup).toBeGreaterThan(0);
			const repeated = await runNativeStateCommand(args, cwd);
			expect(repeated.status, repeated.stderr).toBe(0);
			expect((await readJson(ugPath))!.state_revision).toBe(ugAfterRetry.state_revision);
			expect(await auditCount()).toBe(countAfterCleanup);
		});
	});

	async function prepareReturnedPlan(cwd: string, autoHandoff: "ultragoal" | "off" = "ultragoal") {
		const sessionId = TEST_SESSION_ID;
		const rpPath = modeStatePath(cwd, sessionId, "ralplan");
		const ugPath = modeStatePath(cwd, sessionId, "ultragoal");
		await writeJson(ugPath, {
			skill: "ultragoal",
			version: WORKFLOW_STATE_VERSION,
			active: true,
			current_phase: "executing",
		});
		const returned = await runNativeStateCommand(["handoff", "--mode", "ultragoal", "--to", "ralplan"], cwd);
		expect(returned.status, returned.stderr).toBe(0);
		const returnAt = (await readJson(rpPath))!.handoff_at as string;
		await Bun.write(path.join(cwd, ".gjc", "config.yml"), `gjc:\n  ralplan:\n    autoHandoff: ${autoHandoff}\n`);
		const seed = await runNativeRalplanCommand(["--json", "revise the returned plan"], cwd);
		expect(seed.status, seed.stderr).toBe(0);
		const runId = parseRequiredJson(seed.stdout, "ralplan seed stdout").run_id as string;
		const artifact = path.join(cwd, "final.md");
		await Bun.write(artifact, "# Revised final plan\n");
		const final = await runNativeRalplanCommand(
			["--write", "--stage", "final", "--stage_n", "1", "--artifact", artifact, "--run-id", runId, "--json"],
			cwd,
		);
		expect(final.status, final.stderr).toBe(0);
		return { sessionId, rpPath, ugPath, returnAt };
	}

	it("recovers ordinary-approved RP->UG after caller persistence only for the exact approved pair", async () => {
		await withTempCwd(async cwd => {
			const { sessionId, rpPath, ugPath, returnAt } = await prepareReturnedPlan(cwd, "off");
			const args = ["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"];
			await recordExecutionApproval(cwd, "approve-revision", "ralplan", "ordinary");
			expect((await runNativeStateCommand(args, cwd)).status).toBe(2);
			const approved = await runNativeStateCommand(["approve-execution", "--mode", "ralplan", "--json"], cwd);
			expect(approved.status, approved.stderr).toBe(0);
			const handoffAt = new Date(Date.parse(returnAt) + 1000).toISOString();
			const mutationId = `ralplan:handoff:ultragoal:${handoffAt}`;
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER = mutationId;
			try {
				const interrupted = await runNativeStateCommand(args, cwd);
				expect(interrupted.status, interrupted.stderr).toBe(1);
				expect(interrupted.stderr).toContain("injected handoff failure after caller write");
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLER", priorFailpoint);
			}
			const caller = (await readJson(rpPath))!;
			const callee = (await readJson(ugPath))!;
			expect(caller).toMatchObject({ active: false, handoff_to: "ultragoal", handoff_at: handoffAt });
			expect(caller.handoff_from).toBeUndefined();
			const receipt = { ...(callee.receipt as Record<string, unknown>), mutation_id: "unrelated" };
			await writeJson(ugPath, stampWorkflowEnvelopeChecksum({ ...callee, receipt }, ugPath));
			const rejected = await runNativeStateCommand(args, cwd);
			expect(rejected.status).toBe(2);
			expect(rejected.stderr).toContain("cannot authenticate the persisted callee receipt");
			await writeJson(ugPath, callee);
			const approvalPath = nonCrystalExecutionApprovalRecordPath(cwd, sessionId, "ralplan");
			await fs.rename(approvalPath, `${approvalPath}.saved`);
			expect((await runNativeStateCommand(args, cwd)).status).toBe(2);
			await fs.rename(`${approvalPath}.saved`, approvalPath);
			expect(await readWorkflowTransactionJournal(cwd, sessionId, mutationId)).toMatchObject({
				status: "pending",
				steps: ["callee-mode-state", "caller-mode-state"],
			});
			const retry = await runNativeStateCommand(args, cwd);
			expect(retry.status, retry.stderr).toBe(0);
			expect(await readJson(rpPath)).toEqual(caller);
			expect(await readJson(ugPath)).toEqual(callee);
			const active = await readJson(activeSnapshotPath(cwd, sessionId));
			const skills = active?.active_skills as Array<Record<string, unknown>>;
			expect(skills.find(entry => entry.skill === "ultragoal")?.active).toBe(true);
			expect(skills.find(entry => entry.skill === "ralplan")?.active).toBe(false);
			expect(await readWorkflowTransactionJournal(cwd, sessionId, mutationId)).toBeUndefined();
		});
	});

	it("hands off an amended plan without replaying a completed UG->RP return with a stale reverse edge", async () => {
		await withTempCwd(async cwd => {
			const { rpPath, ugPath, returnAt } = await prepareReturnedPlan(cwd);
			const returned = (await readJson(ugPath))!;
			const historical = {
				...returned,
				handoff_from: "ralplan",
				upstream_handoff_at: new Date(Date.parse(returnAt) - 1000).toISOString(),
			};
			const args = ["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"];
			const receipt = { ...(returned.receipt as Record<string, unknown>), mutation_id: "unrelated" };
			await writeJson(ugPath, stampWorkflowEnvelopeChecksum({ ...historical, receipt }, ugPath));
			const rejected = await runNativeStateCommand(args, cwd);
			expect(rejected.status, rejected.stderr).toBe(2);
			expect(rejected.stderr).toContain("cannot authenticate Ultragoal return lineage");
			expect(await readJson(rpPath)).toMatchObject({
				active: true,
				handoff_from: "ultragoal",
				handoff_at: returnAt,
			});

			await writeJson(ugPath, stampWorkflowEnvelopeChecksum(historical, ugPath));
			const forward = await runNativeStateCommand(args, cwd);
			expect(forward.status, forward.stderr).toBe(0);
			const plan = (await readJson(rpPath))!;
			expect(plan).toMatchObject({ active: false, handoff_to: "ultragoal" });
			expect(plan.handoff_from).toBeUndefined();
			expect(await readJson(ugPath)).toMatchObject({
				active: true,
				handoff_from: "ralplan",
				handoff_at: plan.handoff_at,
			});
		});
	});

	it("recovers RP->UG after the callee write with a distinct UG->RP return timestamp", async () => {
		await withTempCwd(async cwd => {
			const { sessionId, rpPath, ugPath, returnAt } = await prepareReturnedPlan(cwd);

			const args = ["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json"];
			const handoffAt = new Date(Date.parse(returnAt) + 1000).toISOString();
			const mutationId = `ralplan:handoff:ultragoal:${handoffAt}`;
			const priorFailpoint = process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE = mutationId;
			try {
				const interrupted = await runNativeStateCommand(args, cwd);
				expect(interrupted.status, interrupted.stderr).toBe(1);
				expect(interrupted.stderr).toContain("injected handoff failure after callee write");
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE", priorFailpoint);
			}
			const caller = (await readJson(rpPath))!;
			const callee = (await readJson(ugPath))!;
			expect(caller).toMatchObject({ active: true, handoff_from: "ultragoal", handoff_at: returnAt });
			expect(callee).toMatchObject({ active: true, handoff_from: "ralplan", handoff_at: handoffAt });
			expect(await readWorkflowTransactionJournal(cwd, sessionId, mutationId)).toMatchObject({
				status: "pending",
				steps: ["callee-mode-state"],
			});

			// A pending journal alone must not authenticate an unrelated callee receipt.
			const receipt = { ...(callee.receipt as Record<string, unknown>), mutation_id: "unrelated" };
			await writeJson(ugPath, stampWorkflowEnvelopeChecksum({ ...callee, receipt }, ugPath));
			const rejected = await runNativeStateCommand(args, cwd);
			expect(rejected.status, rejected.stderr).toBe(2);
			expect(rejected.stderr).toContain("journal/callee receipt identity mismatch");
			expect(await readJson(rpPath)).toEqual(caller);
			await writeJson(ugPath, callee);

			const retry = await runNativeStateCommand(args, cwd);
			expect(retry.status, retry.stderr).toBe(0);
			const recovered = (await readJson(rpPath))!;
			expect(recovered).toMatchObject({
				active: false,
				current_phase: "handoff",
				handoff_to: "ultragoal",
				handoff_at: handoffAt,
				receipt: { mutation_id: mutationId },
			});
			expect(recovered.handoff_from).toBeUndefined();
			expect(recovered.upstream_handoff_at).toBeUndefined();
			expect(await readJson(ugPath)).toEqual(callee);
			const active = await readJson(activeSnapshotPath(cwd, sessionId));
			const skills = active?.active_skills as Array<Record<string, unknown>>;
			expect(skills.find(entry => entry.skill === "ultragoal")?.active).toBe(true);
			expect(skills.find(entry => entry.skill === "ralplan")?.active).toBe(false);
			expect(await readWorkflowTransactionJournal(cwd, sessionId, mutationId)).toBeUndefined();
		});
	});
});
