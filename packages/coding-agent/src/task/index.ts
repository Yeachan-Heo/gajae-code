/**
 * Task tool - Delegate tasks to specialized agents.
 *
 * Discovers agent definitions from:
 *   - Bundled agents (shipped with gjc-coding-agent)
 *   - ~/.gjc/agent/agents/*.md (user-level)
 *   - .gjc/agents/*.md (project-level)
 *
 * Supports:
 *   - Single agent execution
 *   - Parallel execution with concurrency limits
 *   - Progress tracking via JSON events
 *   - Session artifacts for debugging
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { Model, Usage } from "@gajae-code/ai/core";
import {
	type AsyncJob,
	AsyncJobManager,
	OwnerSubagentShutdownError,
	type ResumeRunner,
	type SubagentRunOutcome,
} from "@gajae-code/coding-agent/async";
import { $pickenv, prompt, Snowflake } from "@gajae-code/utils";
import type { ToolSession } from "..";
import { rememberAsyncOutputNotice } from "../async/result-formatting";
import { normalizeTierSelector, type RoutingOutcome, resolveTaskRouting } from "../config/autorouting";
import { AUTOROUTING_SELECTOR_MAX_LENGTH, type AutoroutingReasonCode } from "../config/autorouting-contract";
import { type ResolvedProfileBinding, resolveProfileBindings } from "../config/model-profiles";
import { resolveAgentModelPatterns } from "../config/model-resolver";
import { normalizeModelSelectorValue } from "../config/model-selector-value";
import type { Theme } from "../modes/theme/theme";
import type { PlanModeState } from "../plan-mode/state";
import planModeSubagentPrompt from "../prompts/system/plan-mode-subagent.md" with { type: "text" };
import taskSummaryTemplate from "../prompts/tools/task-summary.md" with { type: "text" };
import type { ForkContextSeed } from "../session/agent-session";
import { wrapUntrustedContent } from "../session/messages";
import { splitSelectorThinkingSuffix } from "../thinking";
import { captureToolArtifactOwner } from "../tools/artifact-owner";
import { formatBytes, formatDuration } from "../tools/render-utils";
import { renderTaskDescription } from "../tools/session-descriptions";
import { ToolError, throwIfAborted } from "../tools/tool-errors";
import { escapeXmlAttribute } from "../utils/xml-escape";
import {
	type AgentDefinition,
	type AgentProgress,
	type ForkContextMode,
	type ForkContextPolicy,
	getTaskSchema,
	hasCompleteAggregateUsageCostBreakdown,
	type SingleResult,
	type TaskItem,
	type TaskParams,
	type TaskRoutingEvidence,
	type TaskToolDetails,
	type TaskToolSchemaInstance,
} from "./types";

// Import review tools for side effects (registers subagent tool handlers)
import "../tools/review";
import {
	assertExecutionRootMatchesRepositoryBinding,
	assertPathUnderRepositoryBinding,
	captureRepositoryBinding,
	publicRepositoryBinding,
	type RepositoryBinding,
	RepositoryBindingError,
	resolveTaskRepositoryBinding,
} from "../gjc-runtime/repository-binding";
import { initializeLocalRoot, type LocalProtocolOptions, resolveLocalUrlToPath } from "../internal-urls";
import { ArtifactManager } from "../session/artifacts";
import { registerOwnedIfLineaged } from "../session/terminal-abort";
import { directoryEscapesWorkspace } from "../tools/workspace-confine";
import { generateCommitMessage } from "../utils/commit-message-generator";
import * as git from "../utils/git";
import { loadBundledAgents } from "./agents";
import { discoverAgents, filterVisibleAgents, getAgent } from "./discovery";
import {
	assertTaskArtifactAuthority,
	buildBoundedRoutingSkips,
	createManagedTaskPersistence,
	renderSubagentUserPrompt,
	runSubprocess,
} from "./executor";

import { adviseForkContextMode } from "./fork-context-advisory";
import { FORK_CONTEXT_TOKEN_BUDGET_BY_MODE } from "./fork-context-budget";
import { getTaskIdValidationError, validateAllocatedTaskId } from "./id";
import { AgentOutputManager } from "./output-manager";
import { mapWithConcurrencyLimit } from "./parallel";
import {
	assertNoRawTaskFields,
	buildPortableTaskPreview,
	buildTaskReceipt,
	buildTaskRoiSummary,
	type TaskResultReceipt,
} from "./receipt";
import { renderResult, renderCall as renderTaskCall } from "./render";
import { reconcileSpawnRoi } from "./roi-reconciliation";
import { getTaskSimpleModeCapabilities, type TaskSimpleMode } from "./simple-mode";
import { DEFAULT_SPAWN_THRESHOLD, evaluateSpawnGate } from "./spawn-gate";
import { SessionTaskPool, type TaskPoolSlot } from "./task-pool";
import {
	applyNestedPatches,
	captureBaseline,
	captureDeltaPatch,
	cleanupIsolation,
	cleanupTaskBranches,
	commitToBranch,
	ensureIsolation,
	getRepoRoot,
	type IsolationHandle,
	mergeTaskBranches,
	NestedPatchApplyError,
	parseIsolationMode,
	serializeRecoveryPatchBundle,
	type TaskBranchCleanupResult,
	verifyNestedPatchesApplied,
	verifyRootPatchesApplied,
	type WorktreeBaseline,
} from "./worktree";

interface DuplicateIdentity {
	role: string;
	ownerId?: string;
	parentSession: string | null;
	repository: { root: string; relativeSubdir: string | null };
}

interface DuplicateDisposition {
	action: "warned" | "superseded";
	predecessorIds: string[];
}

interface TaskArtifactPersistence {
	effectiveArtifactsDir: string | undefined;
	parentArtifactManager: ArtifactManager | undefined;
}

interface TaskResumeDescriptor {
	toolCallId: string;
	params: TaskParams;
	task: TaskItem & { id: string };
	sessionFile: string | null;
	artifactPersistence: TaskArtifactPersistence;
	durableOutputAllowed?: boolean;
	forkContextSeed?: ForkContextSeed;
	agentSource: AgentDefinition["source"];
	repositoryBinding: RepositoryBinding;
	duplicateIdentity: DuplicateIdentity;
	duplicatePolicy: "warn" | "supersede";
	initialDisposition?: DuplicateDisposition;
	lastAdmissionFailure?: string;
	/** Nesting depth of the launching session; resumes acquire the same task-pool level. */
	taskDepth: number;
}

function isTaskResumeDescriptor(value: unknown): value is TaskResumeDescriptor {
	return (
		typeof value === "object" &&
		value !== null &&
		"task" in value &&
		"params" in value &&
		"taskDepth" in value &&
		typeof value.taskDepth === "number"
	);
}

/** Retain the caller-visible execution inputs for detached and resumed runs. */
function captureTaskExecutionScope(session: ToolSession): {
	session: ToolSession;
	profileBindings?: ResolvedProfileBinding;
} {
	const snapshot = new Map<PropertyKey, unknown>([
		["cwd", session.cwd],
		["hasUI", session.hasUI],
		["contextFiles", session.contextFiles ? [...session.contextFiles] : undefined],
		["workspaceTree", session.workspaceTree],
		["home", session.home],
		["profileAuthority", session.profileAuthority],
		["skills", session.skills ? [...session.skills] : undefined],
		["promptTemplates", session.promptTemplates ? [...session.promptTemplates] : undefined],
		["enableLsp", session.enableLsp],
		["hasEditTool", session.hasEditTool],
		["eventBus", session.eventBus],
		["outputSchema", session.outputSchema],
		["requireYieldTool", session.requireYieldTool],
		["taskDepth", session.taskDepth],
		["currentAgentType", session.currentAgentType],
		["model", session.model],
		["settings", session.settings.snapshot()],
		["serviceTier", session.serviceTier],
		["authStorage", session.authStorage],
		["modelRegistry", session.modelRegistry],
		["agentRegistry", session.agentRegistry],
	]);
	for (const key of [
		"getSessionFile",
		"getHostSessionStorage",
		"getSessionSpawns",
		"getSessionId",
		"getAsyncJobManager",
		"getCredentialSessionId",
		"getAgentId",
		"getTaskPool",
		"getSessionAgentDir",
		"getActiveModelString",
		"getModelString",
		"getActiveModelProfile",
		"getCompactContext",
		"getMcpManager",
		"getHindsightSessionState",
		"isManagedSessionDestination",
	] as const) {
		const accessor: unknown = Reflect.get(session, key, session);
		if (typeof accessor === "function") {
			const value: unknown = Reflect.apply(accessor, session, []);
			snapshot.set(key, () => value);
		} else {
			snapshot.set(key, accessor);
		}
	}

	if (session.getAgentModelOverrides) {
		const overrides = session.getAgentModelOverrides();
		const copy = Object.fromEntries(
			Object.entries(overrides).map(([role, value]) => [role, Array.isArray(value) ? [...value] : value]),
		);
		snapshot.set("getAgentModelOverrides", () => copy);
	}
	if (session.getEffectiveModelRole) {
		const readEffectiveRole = session.getEffectiveModelRole.bind(session);
		const roles = new Set([
			"default",
			"executor",
			"planner",
			"critic",
			"architect",
			"image",
			...Object.keys(session.settings.getModelRoles()),
		]);
		const effectiveRoles = new Map([...roles].map(role => [role, readEffectiveRole(role)] as const));
		snapshot.set("getEffectiveModelRole", (role: string) => effectiveRoles.get(role));
	}
	if (session.hasSessionAgentModelOverride) {
		const ownedRoles = new Set(
			["executor", "planner", "critic", "architect"].filter(role => session.hasSessionAgentModelOverride?.(role)),
		);
		snapshot.set("hasSessionAgentModelOverride", (role: string) => ownedRoles.has(role));
	}

	const profileAccessor = snapshot.get("getActiveModelProfile");
	const profileName = typeof profileAccessor === "function" ? profileAccessor() : undefined;
	const profile = typeof profileName === "string" ? session.modelRegistry?.getModelProfile?.(profileName) : undefined;
	const profileBindings = profile ? structuredClone(resolveProfileBindings(profile)) : undefined;
	const boundMethods = new Map<PropertyKey, { source: unknown; bound: unknown }>();
	const capturedSession = new Proxy(session, {
		get(target, property) {
			if (snapshot.has(property)) return snapshot.get(property);
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const cached = boundMethods.get(property);
			if (cached?.source === value) return cached.bound;
			const bound = value.bind(target);
			boundMethods.set(property, { source: value, bound });
			return bound;
		},
	}) as ToolSession;
	return { session: capturedSession, profileBindings };
}

/** Approval policy copied into a task child. A missing mode stays `allow`, the child default. */
function inheritedSubagentApproval(session: ToolSession) {
	const mode = session.getSdkPermissionMode?.();
	return {
		sdkPermissionMode: mode === "deny" || mode === "prompt" ? mode : ("allow" as const),
		sdkPermissionProvider: session.getSdkPermissionProvider?.(),
		clientBridge: session.getClientBridge?.(),
	};
}

/** Enabled plan mode only. A missing or disabled state leaves the child writable. */
function inheritedPlanMode(session: ToolSession): { planModeState?: PlanModeState } {
	const state = session.getPlanModeState?.();
	if (!state?.enabled || !state.planFilePath) return {};
	return {
		planModeState: {
			enabled: true,
			planFilePath: state.planFilePath,
			...(state.workflow ? { workflow: state.workflow } : {}),
			...(state.reentry !== undefined ? { reentry: state.reentry } : {}),
		},
	};
}

/** Parent bash posture for a task child. Blank prefixes are not a restriction. */
function inheritedBashRestriction(session: ToolSession): {
	bashRestrictionProfile?: ToolSession["bashRestrictionProfile"];
	parentBashAllowedPrefixes?: string[];
} {
	const profile = session.bashRestrictionProfile;
	const prefixes = (session.bashAllowedPrefixes ?? [])
		.map(prefix => prefix.trim())
		.filter(prefix => prefix.length > 0);
	if (!profile && prefixes.length === 0) return {};
	return {
		...(profile ? { bashRestrictionProfile: profile } : {}),
		...(prefixes.length > 0 ? { parentBashAllowedPrefixes: prefixes } : {}),
	};
}

function renderTaskAssignment(assignment: string, simpleMode: TaskSimpleMode): string {
	return renderSubagentUserPrompt(assignment, simpleMode === "independent");
}

export function subagentRunOutcomeFromSingleResult(
	finalText: string,
	singleResult:
		| (Pick<SingleResult, "aborted" | "exitCode" | "paused" | "setupFailure" | "localErrorSummary"> &
				Partial<Pick<TaskResultReceipt, "status">>)
		| undefined,
): string | SubagentRunOutcome {
	if (singleResult?.paused) return { kind: "paused" };
	if (!singleResult) return { kind: "failed", text: finalText };
	if (singleResult?.status && singleResult.status !== "completed") {
		return {
			kind: "failed",
			text: finalText,
			...(singleResult.setupFailure && !singleResult.aborted
				? { setupFailureSummary: singleResult.setupFailure.summary }
				: {}),
			...(singleResult.localErrorSummary && !singleResult.aborted
				? { localErrorSummary: singleResult.localErrorSummary }
				: {}),
		};
	}
	if (singleResult && ((singleResult.aborted ?? false) || singleResult.exitCode !== 0)) {
		return {
			kind: "failed",
			text: finalText,
			...(singleResult.setupFailure && !singleResult.aborted
				? { setupFailureSummary: singleResult.setupFailure.summary }
				: {}),
			...(singleResult.localErrorSummary && !singleResult.aborted
				? { localErrorSummary: singleResult.localErrorSummary }
				: {}),
		};
	}
	return finalText;
}

interface TaskSafeEffectReceipt {
	appliedBranches: string[];
	failedBranches: string[];
	publishedBranches?: Array<{ branchName: string; commitSha?: string; reason?: string }>;
	rootPatches?: {
		outcome: "applied" | "not_applied" | "applied_unverified" | "apply_uncertain";
		hadChanges?: boolean;
	};
	nestedPatches?: {
		outcome: "applied" | "not_applied" | "applied_unverified" | "rollback_failed";
		rollbackFailed?: string[];
	};
	stashRestore?: {
		applied: boolean;
		dropped: boolean;
		failed: boolean;
		cleanupUnconfirmed?: boolean;
		preserved?: { oid: string; message: string };
	};
	stashUnverified?: { marker: string; oid?: string };
}

const SAFE_BRANCH_CLEANUP_REASONS: ReadonlySet<string> = new Set([
	"commit ownership was not recorded",
	"branch ref moved or is checked out",
	"Operation aborted",
	"Tool session owner changed",
	"branch ref cleanup failed",
]);

function safeBranchCleanupReason(reason: string): string {
	return SAFE_BRANCH_CLEANUP_REASONS.has(reason) ? reason : "branch ref cleanup failed";
}

function frameMergeDiagnostics(diagnostics: readonly string[]): string {
	const combined = diagnostics
		.map(entry => entry.trim())
		.filter(Boolean)
		.join("\n");
	return combined ? `\n\n${wrapUntrustedContent(combined)}` : "";
}

function isOwnershipLossError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message === "Tool session owner changed";
}

/**
 * Build a bounded error receipt for ownership loss after side effects.
 * It deliberately carries only apply/restore outcomes and recovery coordinates;
 * task outputs and artifact URLs remain private.
 */
function formatOwnershipLossReceipt(error: unknown, receipt: TaskSafeEffectReceipt): string | undefined {
	if (!isOwnershipLossError(error)) return undefined;
	const lines: string[] = [];
	if (receipt.appliedBranches.length > 0) {
		lines.push(`Merged: ${receipt.appliedBranches.join(", ")}.`);
	}
	if (receipt.failedBranches.length > 0) {
		lines.push(`Failed: ${receipt.failedBranches.join(", ")}.`);
	}
	if (receipt.rootPatches) {
		switch (receipt.rootPatches.outcome) {
			case "applied":
				lines.push(
					receipt.rootPatches.hadChanges === false ? "Applied patches: no changes." : "Applied patches: yes.",
				);
				break;
			case "not_applied":
				lines.push("Patches were not applied.");
				break;
			case "applied_unverified":
				lines.push("Patches were applied but verification failed; changes may remain in the owner worktree.");
				break;
			case "apply_uncertain":
				lines.push(
					"Patch application did not finish cleanly; changes may remain in the owner worktree. Inspect the worktree before retrying.",
				);
				break;
		}
	}
	if (receipt.nestedPatches) {
		switch (receipt.nestedPatches.outcome) {
			case "applied":
				lines.push("Nested repository patches applied.");
				break;
			case "not_applied":
				lines.push("Nested repository patches were not applied.");
				break;
			case "applied_unverified":
				lines.push(
					"Nested repository patches were applied but verification failed; changes may remain in the owner worktree.",
				);
				break;
			case "rollback_failed": {
				const paths = receipt.nestedPatches.rollbackFailed?.join(", ");
				lines.push(
					`Nested repository patch rollback failed${paths ? ` for: ${paths}` : ""}; changes may remain in the owner worktree.`,
				);
				break;
			}
		}
	}
	if (receipt.stashUnverified) {
		const oid = receipt.stashUnverified.oid ? `; stash OID: ${receipt.stashUnverified.oid}` : "";
		lines.push(
			`Stash push unverified; no branches were cherry-picked. Recovery marker: ${receipt.stashUnverified.marker}${oid}.`,
		);
	}
	if (receipt.publishedBranches && receipt.publishedBranches.length > 0) {
		const branches = receipt.publishedBranches.map(entry => {
			const ref = `refs/heads/${entry.branchName}`;
			const detail = [entry.commitSha, entry.reason ? safeBranchCleanupReason(entry.reason) : undefined]
				.filter(Boolean)
				.join("; ");
			return detail ? `${ref} (${detail})` : ref;
		});
		lines.push(`Remaining task branches: ${branches.join(", ")}.`);
	}
	if (receipt.stashRestore) {
		if (receipt.stashRestore.failed) {
			lines.push(
				"Stash restore conflict: changes may be partially applied. Inspect the worktree and index before recovery. Do not blindly re-apply the stash.",
			);
		} else if (receipt.stashRestore.dropped) {
			lines.push("Stash restore: applied and dropped.");
		} else if (receipt.stashRestore.cleanupUnconfirmed) {
			lines.push("Stash restore: applied; cleanup not confirmed. Do not re-apply the stash.");
		} else {
			lines.push("Stash restore: applied; entry preserved.");
		}
		if (receipt.stashRestore.preserved) {
			lines.push(
				`Stash entry preserved: ${receipt.stashRestore.preserved.oid} (${receipt.stashRestore.preserved.message}). Verify this exact OID in the stash list before removing it.`,
			);
		}
	}
	if (lines.length === 0) return undefined;
	return `Tool session owner changed\nSafe error receipt: ${lines.join(" ")}`;
}

function rememberPortableTaskOutput(
	job: AsyncJob | undefined,
	receipts: readonly TaskResultReceipt[] | undefined,
): void {
	if (!job) return;
	for (const receipt of receipts ?? []) {
		rememberAsyncOutputNotice(job, receipt.preview, buildPortableTaskPreview(receipt));
		if (!receipt.outputRef) continue;
		rememberAsyncOutputNotice(job, `<synopsis ref="${receipt.outputRef.uri}">`, "<synopsis>");
	}
}

function createUsageTotals(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addUsageTotals(target: Usage, usage: Partial<Usage>): void {
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	const totalTokens = usage.totalTokens ?? input + output + cacheRead + cacheWrite;
	const cost =
		usage.cost ??
		({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		} satisfies Usage["cost"]);

	target.input += input;
	target.output += output;
	target.cacheRead += cacheRead;
	target.cacheWrite += cacheWrite;
	target.totalTokens += totalTokens;
	target.cost.input += cost.input;
	target.cost.output += cost.output;
	target.cost.cacheRead += cost.cacheRead;
	target.cost.cacheWrite += cost.cacheWrite;
	target.cost.total += cost.total;
}

/**
 * Stamp/resolve repository authority for every task before agent discovery or spawn.
 * Omitted bindings inherit the session worktree; declared ones must match it.
 */
async function resolveTaskItemsWithRepositoryBindings(
	cwd: string,
	tasks: readonly TaskItem[],
): Promise<{ tasks: TaskItem[]; error?: string }> {
	const resolved: TaskItem[] = [];
	for (const task of tasks) {
		try {
			const binding = await resolveTaskRepositoryBinding(cwd, task.repositoryBinding);
			if (binding.relativeSubdir) assertPathUnderRepositoryBinding(binding, ".");
			resolved.push({ ...task, repositoryBinding: binding });
		} catch (error) {
			const id = task.id?.trim() ? task.id : "(missing-id)";
			if (error instanceof RepositoryBindingError)
				return { tasks: [], error: `Task "${id}" repository binding rejected: ${error.message}` };
			return {
				tasks: [],
				error: `Task "${id}" repository binding rejected: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	return { tasks: resolved };
}

function duplicateIdentityForTask(
	task: TaskItem,
	role: string,
	ownerId: string | undefined,
	parentSession: string | null,
): DuplicateIdentity {
	const binding = task.repositoryBinding as RepositoryBinding;
	return {
		role: role.trim(),
		ownerId,
		parentSession,
		repository: { root: binding.commonDir ?? binding.worktreeRoot, relativeSubdir: binding.relativeSubdir ?? null },
	};
}

function duplicateIdentityKey(identity: DuplicateIdentity): string {
	return JSON.stringify([
		identity.role,
		identity.ownerId ?? null,
		identity.parentSession,
		identity.repository.root,
		identity.repository.relativeSubdir,
	]);
}

function repositoryBindingFromTask(task: TaskItem): RepositoryBinding | undefined {
	return task.repositoryBinding ? publicRepositoryBinding(task.repositoryBinding as RepositoryBinding) : undefined;
}

function validateTaskIdsForScheduling(tasks: readonly TaskItem[]): string | undefined {
	const invalid: string[] = [];
	for (let i = 0; i < tasks.length; i++) {
		const error = getTaskIdValidationError(tasks[i]?.id);
		if (error) invalid.push(`index ${i}: ${error}`);
	}
	return invalid.length > 0 ? `Invalid task ids: ${invalid.join(" ")}` : undefined;
}

// Re-export types and utilities
export { loadBundledAgents as BUNDLED_AGENTS } from "./agents";
export { discoverCommands, expandCommand, getCommand } from "./commands";
export { discoverAgents, getAgent } from "./discovery";
export {
	isValidAllocatedTaskId,
	isValidTaskId,
	TASK_ID_DESCRIPTION,
	TASK_ID_PATTERN,
	validateAllocatedTaskId,
	validateTaskId,
} from "./id";
export { AgentOutputManager } from "./output-manager";
export type { TaskResultReceipt } from "./receipt";
export {
	assertNoRawTaskFields,
	buildTaskReceipt,
	buildTaskRoi,
	buildTaskRoiSummary,
	findRawTaskLeakKeys,
	sanitizeTaskToolDetails,
} from "./receipt";
export type {
	AgentDefinition,
	AgentProgress,
	SingleResult,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
	TaskParams,
	TaskToolDetails,
} from "./types";
export {
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	taskSchema,
} from "./types";

function hasAvailableIrcTool(session: ToolSession): boolean {
	return session.settings.get("irc.enabled") === true && session.getToolByName?.("irc") !== undefined;
}

function callableAgents(agents: readonly AgentDefinition[], session: ToolSession): AgentDefinition[] {
	const disabledAgents = new Set(session.settings.get("task.disabledAgents"));
	const parentSpawns = session.getSessionSpawns() ?? "*";
	const allowedSpawns =
		parentSpawns === "*"
			? undefined
			: new Set(
					parentSpawns
						.split(",")
						.map(agent => agent.trim())
						.filter(Boolean),
				);
	return filterVisibleAgents(agents).filter(
		agent => !disabledAgents.has(agent.name) && (allowedSpawns === undefined || allowedSpawns.has(agent.name)),
	);
}
/** Isolation clones and diffs the root with host git, so a confined session refuses it before any git runs. */
function assertIsolationAllowed(session: ToolSession, params: TaskParams): void {
	if (session.filesystemRoot !== undefined && "isolated" in params && params.isolated === true) {
		throw new ToolError(
			"Isolated tasks are unavailable in a confined session because isolation runs git outside the sandbox.",
		);
	}
}

function createTaskModeError(text: string): AgentToolResult<TaskToolDetails> {
	return {
		content: [{ type: "text", text }],
		details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
	};
}

/** Remove only strict-provider blank placeholders for the optional caller-authored schema. */
function normalizeTaskAdmissionParams(params: TaskParams): TaskParams {
	if (typeof params.schema !== "string" || params.schema.trim() !== "") return params;
	const normalized = { ...params };
	delete normalized.schema;
	return normalized;
}

function validateTaskModeParams(simpleMode: TaskSimpleMode, params: TaskParams): string | undefined {
	const { contextEnabled, customSchemaEnabled } = getTaskSimpleModeCapabilities(simpleMode);
	const disallowedFields: string[] = [];
	if (!contextEnabled && params.context !== undefined) {
		disallowedFields.push("context");
	}
	if (!customSchemaEnabled && params.schema !== undefined) {
		disallowedFields.push("schema");
	}
	if (!contextEnabled) {
		const inheritedTaskIds = (params.tasks ?? [])
			.filter(task => task.inheritContext !== undefined && task.inheritContext !== "none")
			.map(task => task.id);
		if (inheritedTaskIds.length > 0) {
			disallowedFields.push(`inheritContext for task(s) ${inheritedTaskIds.join(", ")}`);
		}
	}
	if (disallowedFields.length === 0) {
		return undefined;
	}

	if (simpleMode === "schema-free") {
		return "task.simple is set to schema-free, so the task tool does not accept `schema`. Remove it and rely on the selected agent definition or inherited session schema.";
	}

	if (disallowedFields.length === 1) {
		return `task.simple is set to independent, so the task tool does not accept ${disallowedFields[0].startsWith("inheritContext") ? disallowedFields[0] : `\`${disallowedFields[0]}\``}. Put everything the subagent needs inside each task assignment.`;
	}

	return `task.simple is set to independent, so the task tool does not accept ${disallowedFields.map(field => (field.startsWith("inheritContext") ? field : `\`${field}\``)).join(", ")}. Put all required background and output expectations inside each task assignment or the selected agent definition.`;
}

function getForkContextPolicy(agent: AgentDefinition): ForkContextPolicy {
	return agent.forkContext ?? "forbidden";
}
const FORK_CONTEXT_MODES = [
	"none",
	"receipt",
	"last-turn",
	"bounded",
	"full",
] as const satisfies readonly ForkContextMode[];
const FORK_CONTEXT_MODE_SET = new Set<unknown>(FORK_CONTEXT_MODES);
const FORK_CONTEXT_REQUEST_MODES = ["receipt", "last-turn", "bounded", "full"] as const satisfies readonly Exclude<
	ForkContextMode,
	"none"
>[];
const FORK_CONTEXT_REQUEST_MODE_SET = new Set<unknown>(FORK_CONTEXT_REQUEST_MODES);

function isValidForkContextMode(value: unknown): value is ForkContextMode {
	return FORK_CONTEXT_MODE_SET.has(value);
}

function requestsForkContext(
	task: Pick<TaskItem, "inheritContext">,
): task is TaskItem & { inheritContext: Exclude<ForkContextMode, "none"> } {
	return FORK_CONTEXT_REQUEST_MODE_SET.has(task.inheritContext);
}

function normalizeForkContextCap(value: number | undefined, fallback: number, maximum: number): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.min(maximum, Math.max(1, Math.trunc(value)));
}

function resolveForkSeedParamsForMode(
	mode: ForkContextMode,
	configuredMaxMessages: number | undefined,
	configuredMaxTokens: number,
	model: Model | undefined,
): { maxMessages: number; maxTokens: number; preserveLatestUser?: boolean } | undefined {
	const capMessages = (defaultMaxMessages: number): number =>
		normalizeForkContextCap(configuredMaxMessages, defaultMaxMessages, defaultMaxMessages);
	switch (mode) {
		case "none":
			return undefined;
		case "receipt":
			return { maxMessages: 1, maxTokens: FORK_CONTEXT_TOKEN_BUDGET_BY_MODE.receipt };
		case "last-turn":
			return {
				maxMessages: 2,
				maxTokens: FORK_CONTEXT_TOKEN_BUDGET_BY_MODE["last-turn"],
				preserveLatestUser: true,
			};
		case "bounded":
			return { maxMessages: capMessages(50), maxTokens: FORK_CONTEXT_TOKEN_BUDGET_BY_MODE.bounded };
		case "full":
			return { maxMessages: capMessages(500), maxTokens: resolveForkContextMaxTokens(configuredMaxTokens, model) };
		default:
			return undefined;
	}
}

function validateForkContextRequests(
	tasks: readonly TaskItem[],
	agent: AgentDefinition,
	forkContextEnabled: boolean,
): string | undefined {
	const invalidTaskIds = tasks
		.filter(task => task.inheritContext !== undefined && !isValidForkContextMode(task.inheritContext as unknown))
		.map(task => task.id);
	if (invalidTaskIds.length > 0) {
		return `Invalid inheritContext for task(s) ${invalidTaskIds.join(", ")}. Allowed modes: ${FORK_CONTEXT_MODES.join(", ")}.`;
	}
	const requested = tasks.filter(requestsForkContext);
	if (requested.length === 0) return undefined;
	const taskIds = requested.map(task => task.id).join(", ");
	if (!forkContextEnabled) {
		return `Cannot inherit parent context for task(s) ${taskIds}: task.forkContext.enabled is false.`;
	}
	if (getForkContextPolicy(agent) !== "allowed") {
		return `Cannot inherit parent context for task(s) ${taskIds}: agent '${agent.name}' does not declare forkContext: allowed.`;
	}
	return undefined;
}

export function resolveForkContextMaxTokens(configured: number, model: Model | undefined): number {
	const contextWindow = model?.contextWindow;
	const fallback =
		contextWindow && Number.isFinite(contextWindow) && contextWindow > 0
			? Math.max(1, Math.floor(contextWindow * 0.15))
			: 15_000;
	return normalizeForkContextCap(configured, fallback, Number.MAX_SAFE_INTEGER);
}

const ROUTING_SUMMARY_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;

function sanitizeRoutingSummaryValue(value: string): string {
	return value.normalize("NFKC").replace(ROUTING_SUMMARY_UNSAFE_RE, " ").slice(0, AUTOROUTING_SELECTOR_MAX_LENGTH);
}

export function findRoutingSnapshotModel(selector: string, routingSnapshot: readonly Model[]): Model | undefined {
	const slash = selector.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = selector.slice(0, slash).toLowerCase();
	const modelId = selector.slice(slash + 1);
	const providerMatches = routingSnapshot.filter(candidate => candidate.provider.toLowerCase() === provider);
	return (
		providerMatches.find(candidate => candidate.id === modelId) ??
		providerMatches.find(candidate => {
			const suffix = splitSelectorThinkingSuffix(modelId);
			return (
				suffix.invalidSuffix === undefined && suffix.thinkingLevel !== undefined && candidate.id === suffix.selector
			);
		})
	);
}

/**
 * Project routing evidence into the XML-attribute-safe display view consumed by
 * the task-summary template. The template runtime uses noEscape, so every
 * interpolated attribute value must be escaped here.
 */
export function projectRoutingForSummary(
	routing: TaskRoutingEvidence | undefined,
): { tier: string; effectiveModel: string; note: string } | undefined {
	if (!routing) return undefined;
	return {
		tier: escapeXmlAttribute(sanitizeRoutingSummaryValue(routing.tier)),
		effectiveModel: escapeXmlAttribute(
			sanitizeRoutingSummaryValue(routing.effectiveModel ?? routing.requestedSelector),
		),
		note: escapeXmlAttribute(sanitizeRoutingSummaryValue(routing.note ?? "")),
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// Tool Class
// ═══════════════════════════════════════════════════════════════════════════
interface SessionLifetimeArtifactsState {
	readonly ownerAssert: () => void;
	dir?: string;
	manager?: ArtifactManager;
	ensurePromise?: Promise<string | null>;
	outputPrefix: string;
	authorized: boolean;
	cleanupRegistered: boolean;
	originalGetArtifactsDir?: ToolSession["getArtifactsDir"];
	originalGetAuthorizedArtifactsDirs?: ToolSession["getAuthorizedArtifactsDirs"];
	originalGetArtifactManager?: ToolSession["getArtifactManager"];
	originalIsArtifactManagerAuthorized?: ToolSession["isArtifactManagerAuthorized"];
	originalAgentOutputManager?: AgentOutputManager;
	installedGetArtifactsDir?: ToolSession["getArtifactsDir"];
	installedGetAuthorizedArtifactsDirs?: ToolSession["getAuthorizedArtifactsDirs"];
	installedGetArtifactManager?: ToolSession["getArtifactManager"];
	installedIsArtifactManagerAuthorized?: ToolSession["isArtifactManagerAuthorized"];
	installedAgentOutputManager?: AgentOutputManager;
}

const sessionLifetimeArtifacts = new WeakMap<ToolSession, SessionLifetimeArtifactsState>();

function sessionLifetimeArtifactsState(session: ToolSession, ownerAssert: () => void): SessionLifetimeArtifactsState {
	let state = sessionLifetimeArtifacts.get(session);
	// Do not join a predecessor's in-flight temporary directory allocation.
	if (state) {
		try {
			state.ownerAssert();
		} catch {
			sessionLifetimeArtifacts.delete(session);
			state = undefined;
		}
	}
	if (!state) {
		state = {
			ownerAssert,
			authorized: false,
			cleanupRegistered: false,
			outputPrefix: `0-Session${randomUUID().replaceAll("-", "")}`,
		};
		sessionLifetimeArtifacts.set(session, state);
	}
	return state;
}

/**
 * Task tool - Delegate tasks to specialized agents.
 *
 * Requires async initialization to discover available agents.
 * Use `TaskTool.create(session)` to instantiate.
 */
export class TaskTool implements AgentTool<TaskToolSchemaInstance, TaskToolDetails, Theme> {
	readonly name = "task";
	readonly label = "Task";
	readonly summary = "Spawn a subagent to complete a parallel task";
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly renderResult = renderResult;
	readonly #discoveredAgents: AgentDefinition[];
	readonly #blockedAgent: string | undefined;
	/**
	 * Session-lifetime durable artifact state is shared atomically by every
	 * TaskTool created for the same parent ToolSession.
	 */

	get parameters(): TaskToolSchemaInstance {
		// Isolation runs host git in the root, which a confined session must never do.
		const isolationEnabled =
			this.session.settings.get("task.isolation.mode") !== "none" && this.session.filesystemRoot === undefined;
		return getTaskSchema({ isolationEnabled, simpleMode: this.#getTaskSimpleMode() });
	}

	renderCall(args: unknown, options: Parameters<typeof renderTaskCall>[1], theme: Theme) {
		return renderTaskCall(args as TaskParams, options, theme);
	}

	get description(): string {
		return renderTaskDescription(this.session);
	}
	readonly #sessionRepositoryBinding: RepositoryBinding;
	readonly #ownerSession: ToolSession;
	readonly #assertOwner: () => void;
	readonly #parentModelProfileOwnershipMarker: unknown;
	readonly #parentProfileBindings: ResolvedProfileBinding | undefined;
	#testRunSubprocess: typeof runSubprocess | undefined;

	private constructor(
		private readonly session: ToolSession,
		discoveredAgents: AgentDefinition[],
		sessionRepositoryBinding: RepositoryBinding,
		ownerSession?: ToolSession,
		parentModelProfileOwnershipMarker?: unknown,
		parentProfileBindings?: ResolvedProfileBinding,
		assertOwner?: () => void,
	) {
		this.#blockedAgent = $pickenv("GJC_BLOCKED_AGENT", "PI_BLOCKED_AGENT");
		this.#discoveredAgents = discoveredAgents;
		this.#sessionRepositoryBinding = sessionRepositoryBinding;
		this.#ownerSession = ownerSession ?? session;
		this.#assertOwner = assertOwner ?? captureToolArtifactOwner(this.#ownerSession, { allowRelocation: true });
		this.#parentModelProfileOwnershipMarker = parentModelProfileOwnershipMarker;
		this.#parentProfileBindings = parentProfileBindings;
	}

	#runSubprocess(options: Parameters<typeof runSubprocess>[0]): Promise<SingleResult> {
		return (this.#testRunSubprocess ?? runSubprocess)(options);
	}

	#createExecutionFacade(assertOwner: () => void): TaskTool {
		const parentModelProfileOwnershipMarker = (
			this.#ownerSession as { sessionManager?: { getModelProfileOwnershipMarker?: () => unknown } }
		).sessionManager?.getModelProfileOwnershipMarker?.();
		const captured = captureTaskExecutionScope(this.#ownerSession);
		const invocation = new TaskTool(
			captured.session,
			this.#discoveredAgents,
			this.#sessionRepositoryBinding,
			this.#ownerSession,
			parentModelProfileOwnershipMarker,
			captured.profileBindings,
			assertOwner,
		);
		invocation.#testRunSubprocess = this.#testRunSubprocess;
		return invocation;
	}

	#getTaskSimpleMode(): TaskSimpleMode {
		return this.session.settings.get("task.simple");
	}

	/**
	 * The artifact store shared by this whole agent tree, when the session proves
	 * the exact manager relationship. Path containment is not authority: an
	 * unrelated manager can choose a lexically nested root or session filename.
	 */
	#sharedArtifactStore(): { dir: string; manager: ArtifactManager } | null {
		this.#assertOwner();
		const manager = this.session.getArtifactManager?.() ?? null;
		assertTaskArtifactAuthority(manager);
		if (!manager || this.session.isArtifactManagerAuthorized?.(manager) !== true) return null;
		this.#assertOwner();
		return { dir: path.resolve(manager.dir), manager };
	}

	/**
	 * Ensure a session-lifetime artifact directory when the parent has no session file.
	 * Returns null only when durable allocation fails (mkdir error) — callers must not
	 * advertise agent:// URIs without a successful allocation.
	 */
	async #ensureSessionLifetimeArtifacts(): Promise<{ dir: string; manager: ArtifactManager } | null> {
		const state = sessionLifetimeArtifactsState(this.#ownerSession, this.#assertOwner);
		if (state.authorized) return this.#sharedArtifactStore();
		if (this.session.ensureArtifactManager) {
			const manager = await this.session.ensureArtifactManager();
			this.#assertOwner();
			assertTaskArtifactAuthority(manager);
			if (manager && this.session.isArtifactManagerAuthorized?.(manager) === true) {
				const dir = path.resolve(manager.dir);
				state.dir = dir;
				state.manager = manager;
				if (!(await this.#authorizeSessionLifetimeArtifacts(state, dir, manager, false, false))) return null;
				return { dir, manager };
			}
			// A session-owned allocation failure cannot authorize Task to replace
			// the session's store or rotate the token of its own invocation.
			return null;
		}

		const sessionArtifactsDir = this.session.getArtifactsDir?.() ?? null;
		if (sessionArtifactsDir) {
			const manager = new ArtifactManager(sessionArtifactsDir);
			state.dir = sessionArtifactsDir;
			state.manager = manager;
			if (!(await this.#authorizeSessionLifetimeArtifacts(state, sessionArtifactsDir, manager, false, true)))
				return null;
			return { dir: sessionArtifactsDir, manager };
		}
		if (!this.session.registerSessionCleanup) return null;

		state.ensurePromise ??= this.#allocateSessionLifetimeArtifacts(state);
		const pending = state.ensurePromise;
		let dir: string | null;
		try {
			dir = await pending;
		} catch (error) {
			if (state.ensurePromise === pending) state.ensurePromise = undefined;
			throw error;
		}
		if (!dir || !state.manager) {
			state.ensurePromise = undefined;
			return null;
		}
		return { dir, manager: state.manager };
	}

	async #allocateSessionLifetimeArtifacts(state: SessionLifetimeArtifactsState): Promise<string | null> {
		let dir: string;
		try {
			dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-session-"));
		} catch {
			state.dir = undefined;
			state.manager = undefined;
			return null;
		}
		try {
			this.#assertOwner();
		} catch (error) {
			await fs.rmdir(dir);
			state.dir = undefined;
			state.manager = undefined;
			throw error;
		}
		state.dir = dir;
		state.manager = new ArtifactManager(dir);
		if (!(await this.#authorizeSessionLifetimeArtifacts(state, dir, state.manager, true, true))) return null;
		return dir;
	}

	/**
	 * Expose the durable root on the parent ToolSession so subsequent parent-side
	 * tools and same-session descendants can resolve agent:// without registry-wide
	 * enumeration (#3302 scoped authorization).
	 */
	async #authorizeSessionLifetimeArtifacts(
		state: SessionLifetimeArtifactsState,
		dir: string,
		manager: ArtifactManager,
		owned: boolean,
		adoptIntoSessionOwner: boolean,
	): Promise<boolean> {
		if (state.authorized) return this.#sharedArtifactStore()?.manager === manager;
		state.originalGetArtifactsDir = this.#ownerSession.getArtifactsDir;
		state.originalGetAuthorizedArtifactsDirs = this.#ownerSession.getAuthorizedArtifactsDirs;
		state.originalGetArtifactManager = this.#ownerSession.getArtifactManager;
		state.originalIsArtifactManagerAuthorized = this.#ownerSession.isArtifactManagerAuthorized;
		state.originalAgentOutputManager = this.#ownerSession.agentOutputManager;

		// ensureArtifactManager supplies live SDK accessors. Never pin them to
		// the first Task's store. Only install a facade for a Task-created root.
		if (adoptIntoSessionOwner) {
			let withdrawn = false;
			const useFallback = () => {
				if (withdrawn) return false;
				try {
					state.ownerAssert();
				} catch {
					withdrawn = true;
					return false;
				}
				const current = state.originalGetArtifactManager?.call(this.#ownerSession);
				if (
					current &&
					(current === manager ||
						state.originalIsArtifactManagerAuthorized?.call(this.#ownerSession, current) === true)
				)
					withdrawn = true;
				return !withdrawn;
			};
			state.installedGetArtifactsDir = () =>
				state.originalGetArtifactsDir?.call(this.#ownerSession) ?? (useFallback() ? dir : null);
			state.installedGetAuthorizedArtifactsDirs = () => {
				const dirs: string[] = [];
				const add = (candidate: string | null | undefined) => {
					if (!candidate) return;
					const normalized = path.resolve(candidate);
					if (!dirs.includes(normalized)) dirs.push(normalized);
				};
				for (const authorized of state.originalGetAuthorizedArtifactsDirs?.call(this.#ownerSession) ?? [])
					add(authorized);
				if (useFallback()) add(dir);
				return dirs;
			};
			state.installedGetArtifactManager = () =>
				useFallback() ? manager : (state.originalGetArtifactManager?.call(this.#ownerSession) ?? null);
			state.installedIsArtifactManagerAuthorized = candidate =>
				(candidate === manager && useFallback()) ||
				state.originalIsArtifactManagerAuthorized?.call(this.#ownerSession, candidate) === true;
		}
		if (owned || !this.#ownerSession.agentOutputManager) {
			state.installedAgentOutputManager = new AgentOutputManager(
				() => this.#ownerSession.getArtifactsDir?.() ?? null,
				{
					parentPrefix: owned ? state.outputPrefix : undefined,
					getArtifactOwnerToken: this.#ownerSession.getArtifactOwnerToken,
					getAuthorizedArtifactsDirs: () => this.#ownerSession.getAuthorizedArtifactsDirs?.() ?? [],
				},
			);
		}

		let cleanupRan = false;
		const cleanup = async () => {
			cleanupRan = true;
			if (adoptIntoSessionOwner) this.#ownerSession.releaseArtifactManager?.(manager);
			if (this.#ownerSession.getArtifactsDir === state.installedGetArtifactsDir)
				this.#ownerSession.getArtifactsDir = state.originalGetArtifactsDir;
			if (this.#ownerSession.getAuthorizedArtifactsDirs === state.installedGetAuthorizedArtifactsDirs)
				this.#ownerSession.getAuthorizedArtifactsDirs = state.originalGetAuthorizedArtifactsDirs;
			if (this.#ownerSession.getArtifactManager === state.installedGetArtifactManager)
				this.#ownerSession.getArtifactManager = state.originalGetArtifactManager;
			if (this.#ownerSession.isArtifactManagerAuthorized === state.installedIsArtifactManagerAuthorized)
				this.#ownerSession.isArtifactManagerAuthorized = state.originalIsArtifactManagerAuthorized;
			if (this.#ownerSession.agentOutputManager === state.installedAgentOutputManager)
				this.#ownerSession.agentOutputManager = state.originalAgentOutputManager;
			if (sessionLifetimeArtifacts.get(this.#ownerSession) === state)
				sessionLifetimeArtifacts.delete(this.#ownerSession);
			if (owned) await fs.rm(dir, { recursive: true, force: true });
		};
		const registerCleanup = this.#ownerSession.registerSessionCleanup;
		if (!registerCleanup) {
			state.dir = undefined;
			state.manager = undefined;
			state.ensurePromise = undefined;
			if (sessionLifetimeArtifacts.get(this.#ownerSession) === state)
				sessionLifetimeArtifacts.delete(this.#ownerSession);
			if (owned) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
			return false;
		}
		try {
			registerCleanup.call(this.#ownerSession, cleanup);
		} catch {
			state.dir = undefined;
			state.manager = undefined;
			state.ensurePromise = undefined;
			if (sessionLifetimeArtifacts.get(this.#ownerSession) === state)
				sessionLifetimeArtifacts.delete(this.#ownerSession);
			if (owned) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
			return false;
		}
		if (cleanupRan) return false;
		state.cleanupRegistered = true;
		if (adoptIntoSessionOwner && this.#ownerSession.adoptArtifactManager) {
			try {
				this.#ownerSession.adoptArtifactManager(manager);
			} catch {
				await cleanup();
				return false;
			}
			if (
				this.#ownerSession.getArtifactManager?.() !== manager ||
				this.#ownerSession.isArtifactManagerAuthorized?.(manager) !== true
			) {
				await cleanup();
				return false;
			}
		}

		state.authorized = true;
		if (adoptIntoSessionOwner) {
			this.#ownerSession.getArtifactsDir = state.installedGetArtifactsDir;
			this.#ownerSession.getAuthorizedArtifactsDirs = state.installedGetAuthorizedArtifactsDirs;
			this.#ownerSession.getArtifactManager = state.installedGetArtifactManager;
			this.#ownerSession.isArtifactManagerAuthorized = state.installedIsArtifactManagerAuthorized;
		}
		if (state.installedAgentOutputManager) this.#ownerSession.agentOutputManager = state.installedAgentOutputManager;
		return true;
	}

	/**
	 * Resolve the effective artifacts directory for this task batch.
	 *
	 * The session's ArtifactManager is authoritative when present: a subagent
	 * adopts its parent's manager, so honouring it keeps the whole agent tree on
	 * one artifact directory and one ID space instead of giving each nesting
	 * level a private store. Sessions without a manager fall back to the session
	 * artifacts path, then to the session-lifetime durable temp root.
	 */
	async #resolveEffectiveArtifactsDir(): Promise<{
		sessionArtifactsDir: string | null;
		durableArtifactsDir: string | null;
		effectiveArtifactsDir: string | undefined;
		parentArtifactManager: ArtifactManager | undefined;
	}> {
		const shared = this.#sharedArtifactStore();
		if (shared) {
			return {
				sessionArtifactsDir: shared.dir,
				durableArtifactsDir: null,
				effectiveArtifactsDir: shared.dir,
				parentArtifactManager: shared.manager,
			};
		}
		const sessionFile = this.session.getSessionFile();
		const sessionArtifactsDir = sessionFile ? sessionFile.slice(0, -6) : null;
		if (sessionArtifactsDir) {
			return {
				sessionArtifactsDir,
				durableArtifactsDir: null,
				effectiveArtifactsDir: sessionArtifactsDir,
				parentArtifactManager: undefined,
			};
		}
		const durable = await this.#ensureSessionLifetimeArtifacts();
		return {
			sessionArtifactsDir: null,
			durableArtifactsDir: durable?.dir ?? null,
			effectiveArtifactsDir: durable?.dir,
			parentArtifactManager: durable?.manager,
		};
	}

	#resolveAdmittedArtifactPersistence(admitted: TaskArtifactPersistence): TaskArtifactPersistence {
		assertTaskArtifactAuthority(admitted.parentArtifactManager);
		if (!admitted.parentArtifactManager?.getManagedStore()) return admitted;
		const admittedOwnerId = this.session.getSessionId?.();
		const currentOwnerId = this.#ownerSession.getSessionId?.();
		const admittedFile = this.session.getSessionFile();
		const currentFile = this.#ownerSession.getSessionFile();
		if (
			!admittedOwnerId ||
			admittedOwnerId !== currentOwnerId ||
			!admittedFile ||
			!currentFile ||
			path.basename(admittedFile) !== path.basename(currentFile)
		)
			return admitted;
		const current = this.#sharedArtifactStore();
		if (!current?.manager.getManagedStore()) return admitted;
		current.manager.assertManagedBinding();
		return { effectiveArtifactsDir: current.dir, parentArtifactManager: current.manager };
	}

	/**
	 * Create a TaskTool instance.
	 * Repository authority is captured from session cwd *before* agent discovery so
	 * multi-repo workspaces fail closed prior to context/discovery (#2901).
	 */
	static async create(session: ToolSession, options?: { runSubprocess?: typeof runSubprocess }): Promise<TaskTool> {
		const sessionRepositoryBinding = await captureRepositoryBinding(session.cwd, { displayPath: session.cwd });
		await assertExecutionRootMatchesRepositoryBinding(session.cwd, sessionRepositoryBinding);
		const { agents } = await discoverAgents(session.cwd);
		const tool = new TaskTool(session, agents, publicRepositoryBinding(sessionRepositoryBinding));
		tool.#testRunSubprocess = options?.runSubprocess;
		return tool;
	}

	/** Create catalog metadata from bundled agents only, without ambient filesystem discovery. */
	static async createForToolCatalog(session: ToolSession): Promise<TaskTool> {
		const sessionRepositoryBinding = await captureRepositoryBinding(session.cwd, { displayPath: session.cwd });
		await assertExecutionRootMatchesRepositoryBinding(session.cwd, sessionRepositoryBinding);
		return new TaskTool(session, loadBundledAgents(), publicRepositoryBinding(sessionRepositoryBinding));
	}

	/**
	 * The session's ENDPOINT-owned AsyncJobManager, falling back to the
	 * process-global instance. Concurrent top-level sessions each register
	 * their manager under their endpoint (sdk/session.ts), so a task job
	 * created by THIS session must be registered, resumed, and reported
	 * through THIS session's manager — otherwise a scope:"owned" abort
	 * consults the endpoint manager and cannot cancel or prove the task, and
	 * its completion is delivered by the wrong session's callback (review
	 * thread P1).
	 */
	#resolveOwnedJobManager(): AsyncJobManager | undefined {
		const endpointId = this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? undefined;
		return (
			this.session.getAsyncJobManager?.() ?? AsyncJobManager.forEndpoint(endpointId) ?? AsyncJobManager.instance()
		);
	}

	async execute(
		_toolCallId: string,
		rawParams: unknown,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>,
	): Promise<AgentToolResult<TaskToolDetails>> {
		const isCurrent = this.#ownerSession.captureTaskArtifactOwner?.();
		const assertOwner = isCurrent
			? () => {
					if (!isCurrent()) throw new ToolError("Tool session owner changed");
				}
			: captureToolArtifactOwner(this.#ownerSession, { allowRelocation: true });
		return this.#createExecutionFacade(assertOwner).#executeCaptured(_toolCallId, rawParams, signal, onUpdate);
	}

	async #executeCaptured(
		_toolCallId: string,
		rawParams: unknown,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>,
	): Promise<AgentToolResult<TaskToolDetails>> {
		const session = this.session;
		const params = normalizeTaskAdmissionParams(rawParams as TaskParams);
		assertIsolationAllowed(session, params);
		const simpleMode = session.settings.get("task.simple");
		const validationError = validateTaskModeParams(simpleMode, params);
		if (validationError) {
			return createTaskModeError(validationError);
		}

		// Re-verify session authority before using any discovered agents or scheduling work.
		try {
			await assertExecutionRootMatchesRepositoryBinding(session.cwd, this.#sessionRepositoryBinding);
		} catch (error) {
			const message =
				error instanceof RepositoryBindingError
					? error.message
					: error instanceof Error
						? error.message
						: String(error);
			return createTaskModeError(`Session repository binding rejected before task discovery: ${message}`);
		}
		this.#assertOwner();

		const rawTaskItems = params.tasks ?? [];
		const taskIdValidationError = validateTaskIdsForScheduling(rawTaskItems);
		if (taskIdValidationError) {
			return createTaskModeError(taskIdValidationError);
		}
		const bindingResolution = await resolveTaskItemsWithRepositoryBindings(session.cwd, rawTaskItems);
		this.#assertOwner();
		if (bindingResolution.error) {
			return createTaskModeError(bindingResolution.error);
		}
		const taskItems = bindingResolution.tasks;
		const paramsWithBindings: TaskParams = { ...params, tasks: taskItems };
		if (taskItems.length === 0) {
			return this.#executeSync(_toolCallId, paramsWithBindings, signal, onUpdate);
		}
		const agent = getAgent(this.#discoveredAgents, params.agent);
		if (!agent) {
			const available =
				callableAgents(this.#discoveredAgents, session)
					.map(agent => agent.name)
					.join(", ") || "none";
			return {
				content: [{ type: "text", text: `Unknown agent "${params.agent}". Available: ${available}` }],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
			};
		}

		const disabledAgents = session.settings.get("task.disabledAgents") as string[];
		if (disabledAgents.length > 0 && disabledAgents.includes(params.agent)) {
			const enabled = filterVisibleAgents(this.#discoveredAgents)
				.filter(a => !disabledAgents.includes(a.name))
				.map(a => a.name);
			return {
				content: [
					{
						type: "text",
						text: `Agent "${params.agent}" is disabled in settings. Enable it via /agents, or use a different agent type.${enabled.length > 0 ? ` Available: ${enabled.join(", ")}` : ""}`,
					},
				],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
			};
		}

		const forkContextValidationError = validateForkContextRequests(
			taskItems,
			agent,
			session.settings.get("task.forkContext.enabled"),
		);
		if (forkContextValidationError) {
			return createTaskModeError(forkContextValidationError);
		}

		const batchGateDecision = evaluateSpawnGate({ childCount: taskItems.length, plan: params.spawnPlan });
		if (batchGateDecision.outcome === "rejected") {
			return {
				content: [
					{
						type: "text",
						text: `Task spawn gate rejected this batch: ${batchGateDecision.reason}. Batches with more than ${DEFAULT_SPAWN_THRESHOLD} tasks require spawnPlan fields: ${batchGateDecision.missingFields.join(", ")}.`,
					},
				],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
			};
		}

		// The session's ENDPOINT-owned manager first: with concurrent top-level
		// sessions the process-global instance may belong to a different
		// session, and an endpoint-qualified owned registration recorded here
		// must live in the SAME manager the job actually runs in — otherwise a
		// scope:"owned" abort consults the endpoint manager, cannot cancel or
		// prove the task, and returns uncertainty while the task continues
		// (review thread P1).
		const manager = this.#resolveOwnedJobManager();
		if (!manager) {
			return {
				content: [{ type: "text", text: "Subagent background execution is unavailable in this session." }],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 0 },
			};
		}

		// Prefer file-backed session artifacts; otherwise allocate a session-lifetime
		// durable root so detached outputs remain readable for the parent session.
		// Resolve before ID allocation so agentOutputManager can scan the durable root.
		const { effectiveArtifactsDir: batchArtifactsDir, parentArtifactManager: asyncParentArtifactManager } =
			await this.#resolveEffectiveArtifactsDir();
		this.#assertOwner();
		let externalTaskSessionsDir: string | undefined;
		if (!batchArtifactsDir) {
			// Durable allocation failed: keep child session jsonl under local:// only.
			// Do not advertise agent:// URIs without durable output backing.
			const asyncLocalOptions: LocalProtocolOptions = {
				getAgentDir: () => session.getSessionAgentDir?.() ?? session.settings.getAgentDir(),
				getArtifactsDir: () => {
					this.#assertOwner();
					return this.session.getArtifactsDir?.() ?? null;
				},
				isManagedDestination: session.isManagedSessionDestination,
				getSessionId: session.getSessionId ?? (() => null),
			};
			await initializeLocalRoot(asyncLocalOptions);
			this.#assertOwner();
			externalTaskSessionsDir = resolveLocalUrlToPath("local://subagents/sessions", asyncLocalOptions);
			await fs.mkdir(externalTaskSessionsDir, { recursive: true, mode: 0o700 });
			this.#assertOwner();
		}

		const outputManager =
			this.session.agentOutputManager ?? new AgentOutputManager(() => this.session.getArtifactsDir?.() ?? null);
		const uniqueIds = await outputManager.allocateBatch(taskItems.map(t => t.id));
		this.#assertOwner();
		const fallbackAgentSource =
			this.#discoveredAgents.find(agent => agent.name === params.agent)?.source ?? "bundled";
		const progressByTaskId = new Map<string, AgentProgress>();
		for (let index = 0; index < taskItems.length; index++) {
			const taskItem = taskItems[index];
			const assignment = taskItem.assignment.trim();
			progressByTaskId.set(taskItem.id, {
				index,
				id: taskItem.id,
				agent: params.agent,
				agentSource: fallbackAgentSource,
				status: "pending",
				task: renderTaskAssignment(assignment, simpleMode),
				assignment,
				description: taskItem.description,
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				tokens: 0,
				cost: 0,
				durationMs: 0,
			});
		}

		const startedJobs: Array<{ jobId: string; taskId: string }> = [];
		const failedSchedules: Array<{
			task: TaskItem & { id: string };
			taskIndex: number;
			message: string;
			signalSkip: boolean;
			duplicateDisposition?: DuplicateDisposition;
		}> = [];
		let completedJobs = 0;
		let failedJobs = 0;

		const getProgressSnapshot = (): AgentProgress[] => {
			return Array.from(progressByTaskId.values())
				.sort((a, b) => a.index - b.index)
				.map(progress => structuredClone(progress));
		};

		const buildAsyncDetails = (state: "running" | "completed" | "failed", jobId: string): TaskToolDetails => ({
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress: getProgressSnapshot(),
			async: { state, jobId, type: "task" },
		});

		const emitAsyncUpdate = (state: "running" | "completed" | "failed", text: string): void => {
			const primaryJobId = startedJobs[0]?.jobId ?? "task";
			onUpdate?.({
				content: [{ type: "text", text }],
				details: buildAsyncDetails(state, primaryJobId),
			});
		};

		const ownerId = session.getAgentId?.() ?? undefined;
		const parentSession = session.getSessionFile();
		const admitDuplicateLaunch = (
			subagentId: string,
			task: TaskItem,
			policy: "warn" | "supersede",
			selfSubagentId?: string,
		): { ok: boolean; disposition?: DuplicateDisposition; error?: string; identity: DuplicateIdentity } => {
			const identity = duplicateIdentityForTask(task, params.agent, ownerId, parentSession);
			const key = duplicateIdentityKey(identity);
			const predecessors = (manager.getSubagentRecords?.({ ownerId }) ?? [])
				.filter(record => {
					if (record.subagentId === selfSubagentId || record.subagentId === subagentId) return false;
					if (record.status !== "running" && record.status !== "paused" && record.status !== "queued")
						return false;
					return record.duplicateIdentity === key;
				})
				.sort(
					(a, b) =>
						(b.currentJobId ? (manager.getJob(b.currentJobId)?.startTime ?? 0) : 0) -
							(a.currentJobId ? (manager.getJob(a.currentJobId)?.startTime ?? 0) : 0) ||
						a.subagentId.localeCompare(b.subagentId),
				);
			if (predecessors.length === 0) return { ok: true, identity };
			if (policy === "warn")
				return {
					ok: true,
					identity,
					disposition: { action: "warned", predecessorIds: predecessors.map(record => record.subagentId) },
				};
			for (const predecessor of predecessors)
				if (!manager.cancelSubagent(predecessor.subagentId, { ownerId }))
					return { ok: false, identity, error: "duplicate_supersede_failed" };
			return {
				ok: true,
				identity,
				disposition: { action: "superseded", predecessorIds: predecessors.map(record => record.subagentId) },
			};
		};
		let resumeRunner: ResumeRunner | undefined;
		if (typeof manager.setResumeRunner === "function") {
			resumeRunner = (
				_subagentId,
				message,
				resumeDescriptor,
				resumeToolCallId,
				admissionEndpointId,
				ownedRegistrationEndpointId,
			) => {
				const descriptor = isTaskResumeDescriptor(resumeDescriptor?.data) ? resumeDescriptor.data : undefined;
				if (!descriptor) return undefined;
				this.#assertOwner();
				const admission = (() => {
					const identity = descriptor.duplicateIdentity;
					const key = duplicateIdentityKey(identity);
					const predecessors = manager
						.getSubagentRecords({ ownerId })
						.filter(record => {
							if (
								record.subagentId === descriptor.task.id ||
								!["running", "paused", "queued"].includes(record.status)
							)
								return false;
							return record.duplicateIdentity === key;
						})
						.sort(
							(a, b) =>
								(b.currentJobId ? (manager.getJob(b.currentJobId)?.startTime ?? 0) : 0) -
									(a.currentJobId ? (manager.getJob(a.currentJobId)?.startTime ?? 0) : 0) ||
								a.subagentId.localeCompare(b.subagentId),
						);
					if (predecessors.length === 0) return { ok: true, identity };
					if (descriptor.duplicatePolicy === "warn")
						return {
							ok: true,
							identity,
							disposition: { action: "warned", predecessorIds: predecessors.map(record => record.subagentId) },
						};
					for (const predecessor of predecessors)
						if (!manager.cancelSubagent(predecessor.subagentId, { ownerId }))
							return { ok: false, identity, error: "duplicate_supersede_failed" };
					return {
						ok: true,
						identity,
						disposition: { action: "superseded", predecessorIds: predecessors.map(record => record.subagentId) },
					};
				})();
				if (!admission.ok) {
					descriptor.lastAdmissionFailure = admission.error;
					return undefined;
				}
				if (!descriptor) return undefined;
				const forkSeeds = descriptor.forkContextSeed
					? new Map([[descriptor.task.id, descriptor.forkContextSeed]])
					: undefined;
				const resumedTask = {
					...descriptor.task,
					repositoryBinding: descriptor.repositoryBinding,
					duplicate_policy: descriptor.duplicatePolicy,
				};
				const resumeJobId = manager.register(
					"task",
					descriptor.task.id,
					async ({ signal: runSignal, jobId }) => {
						const slot = await taskPool.acquire(descriptor.taskDepth, runSignal);
						if (runSignal.aborted) {
							taskPool.release(slot);
							throw new Error("Aborted before execution");
						}
						try {
							const result = await this.#executeSync(
								descriptor.toolCallId,
								{ ...descriptor.params, tasks: [resumedTask] },
								runSignal,
								undefined,
								[descriptor.task.id],
								forkSeeds,
								{
									runMode: message ? "message" : "resume",
									resumeMessage: message,
									asyncJobManager: manager,
									sessionFiles: new Map([[descriptor.task.id, descriptor.sessionFile]]),
									suppressRoiReconciliation: true,
									...(descriptor.durableOutputAllowed === true
										? { persistence: descriptor.artifactPersistence }
										: {
												persistence: {
													effectiveArtifactsDir: undefined,
													parentArtifactManager: undefined,
												},
											}),
								},
							);
							const finalText = result.content.find(part => part.type === "text")?.text ?? "(no output)";
							const rawSingleResult = result.details?.results[0];
							const singleResult = rawSingleResult
								? {
										...rawSingleResult,
										duplicateDisposition: (() => {
											const initial = descriptor.initialDisposition;
											const current = admission.disposition;
											if (!initial) return current;
											if (!current) return initial;
											return {
												action: current.action,
												predecessorIds: [
													...new Set([...initial.predecessorIds, ...current.predecessorIds]),
												],
											};
										})(),
									}
								: rawSingleResult;
							rememberPortableTaskOutput(manager.getJob(jobId), result.details?.results);
							return subagentRunOutcomeFromSingleResult(finalText, singleResult);
						} finally {
							taskPool.release(slot);
						}
					},
					{
						id: `${descriptor.task.id}-resume-${Snowflake.next()}`,
						ownerId: session.getAgentId?.() ?? undefined,
						await: descriptor.task.await,
						isProducerCurrent: session.captureInheritedArtifactOwner?.(),
						...(resumeDescriptor?.taskPathStore ? { taskPathStore: resumeDescriptor.taskPathStore } : {}),
						metadata: {
							subagent: {
								id: descriptor.task.id,
								agent: descriptor.params.agent,
								agentSource: descriptor.agentSource,
								duplicateIdentity: duplicateIdentityKey(descriptor.duplicateIdentity),
								duplicateDisposition: (admission.disposition?.action ??
									descriptor.initialDisposition?.action) as DuplicateDisposition["action"] | undefined,
								description: descriptor.task.description,
								assignment: descriptor.task.assignment.trim(),
							},
						},
					},
				);
				// Bind the resumed job to the CURRENT resume request's tool call
				// (the original launch id would attribute it to the OLD turn, so a
				// scope:"owned" abort of the resuming turn could miss it — review
				// thread P1).
				// The registration is ENDPOINT-qualified: concurrent sessions can
				// receive the same provider-local tool-call id, and an
				// endpoint-less resolve would take the FIRST matching binding —
				// registering B's task under A's endpoint/lineage (review P1).
				registerOwnedIfLineaged(
					manager,
					resumeToolCallId ?? descriptor.toolCallId,
					resumeJobId,
					admissionEndpointId ?? session.getAsyncEndpointId?.() ?? session.getSessionId?.() ?? undefined,
					ownedRegistrationEndpointId ?? AsyncJobManager.endpointIdOf(manager),
				);
				return resumeJobId;
			};
			manager.setResumeRunner(resumeRunner);
		}
		// Sessions without a shared pool still bound each call by task.maxConcurrency.
		const taskPool = session.getTaskPool?.() ?? new SessionTaskPool(session.settings);
		const taskDepth = session.taskDepth ?? 0;
		const buildForkContextSeedForTask = async (task: TaskItem): Promise<ForkContextSeed | undefined> => {
			if (!requestsForkContext(task)) return undefined;
			if (!session.buildForkContextSeed) {
				throw new Error("Current session cannot build fork-context seeds.");
			}
			const configuredMaxMessages = session.settings.has("task.forkContext.maxMessages")
				? session.settings.get("task.forkContext.maxMessages")
				: undefined;
			const configuredMaxTokens = session.settings.get("task.forkContext.maxTokens");
			const params = resolveForkSeedParamsForMode(
				task.inheritContext,
				configuredMaxMessages,
				configuredMaxTokens,
				session.model,
			);
			if (!params) return undefined;
			return await session.buildForkContextSeed({
				...params,
				signal,
			});
		};
		const frozenForkSeeds = new Map<string, ForkContextSeed>();

		for (let i = 0; i < taskItems.length; i++) {
			const taskItem = taskItems[i];
			if (signal?.aborted) {
				failedSchedules.push({
					task: taskItem as TaskItem & { id: string },
					taskIndex: i,
					message: "cancelled before scheduling",
					signalSkip: true,
				});
				const progress = progressByTaskId.get(taskItem.id);
				if (progress) {
					progress.status = "aborted";
				}
				continue;
			}

			const uniqueId = validateAllocatedTaskId(uniqueIds[i] ?? "");
			const frozenForkSeed = await buildForkContextSeedForTask(taskItem);
			this.#assertOwner();
			if (signal?.aborted) {
				for (let skippedIndex = i; skippedIndex < taskItems.length; skippedIndex++) {
					const skippedTask = taskItems[skippedIndex]!;
					failedSchedules.push({
						task: skippedTask as TaskItem & { id: string },
						taskIndex: skippedIndex,
						message: "cancelled before scheduling",
						signalSkip: true,
					});
					const skippedProgress = progressByTaskId.get(skippedTask.id);
					if (skippedProgress) skippedProgress.status = "aborted";
				}
				break;
			}
			if (frozenForkSeed) {
				frozenForkSeeds.set(uniqueId, frozenForkSeed);
				// The async callback may execute through a compatibility path that retains
				// the caller's task id instead of the allocated artifact id. Preserve the
				// same immutable seed under both identities so detached execution never
				// rebuilds context after dispatch.
				frozenForkSeeds.set(taskItem.id, frozenForkSeed);
			}
			const singleParams: TaskParams = { ...params, tasks: [taskItem] };
			const label = uniqueId;
			try {
				if (taskItem.await) manager.assertAwaitedJobsSupported(session.getAgentId?.() ?? undefined);
				const managedPersistence = asyncParentArtifactManager?.getManagedStore()
					? createManagedTaskPersistence(asyncParentArtifactManager, uniqueId)
					: undefined;
				const subtaskSessionFile = managedPersistence
					? null
					: path.join(batchArtifactsDir ?? externalTaskSessionsDir!, `${uniqueId}.jsonl`);
				// Path-backed Task outputs/sessions cannot follow an explicit store's
				// relocation; managed-store Tasks have no path store to invalidate.
				const taskPathStore = subtaskSessionFile ? path.resolve(path.dirname(subtaskSessionFile)) : undefined;
				const admission = admitDuplicateLaunch(uniqueId, taskItem, taskItem.duplicate_policy ?? "warn");
				if (!admission.ok) {
					failedSchedules.push({
						task: taskItem as TaskItem & { id: string },
						taskIndex: i,
						message: admission.error ?? "duplicate_supersede_failed",
						signalSkip: false,
						duplicateDisposition: admission.disposition,
					});
					continue;
				}
				const jobId = manager.register(
					"task",
					label,
					async ({ signal: runSignal, jobId, reportProgress }) => {
						const startedAt = Date.now();
						const progress = progressByTaskId.get(taskItem.id);
						let slot: TaskPoolSlot | undefined;
						try {
							slot = await taskPool.acquire(taskDepth, runSignal);
						} catch (error) {
							if (!runSignal.aborted) throw error;
						}
						if (runSignal.aborted) {
							if (slot) taskPool.release(slot);
							if (progress) {
								progress.status = "aborted";
								emitAsyncUpdate("running", `Background task ${taskItem.id} aborted before execution.`);
							}
							throw new Error("Aborted before execution");
						}
						if (progress) {
							progress.status = "running";
						}
						await reportProgress(
							`Running background task ${taskItem.id}...`,
							buildAsyncDetails("running", startedJobs[0]?.jobId ?? label) as unknown as Record<string, unknown>,
						);
						try {
							const result = await this.#executeSync(
								_toolCallId,
								singleParams,
								runSignal,
								undefined,
								[uniqueId],
								frozenForkSeeds,
								{
									asyncJobManager: manager,
									sessionFiles: new Map([[uniqueId, subtaskSessionFile]]),
									suppressRoiReconciliation: true,
									persistence: {
										effectiveArtifactsDir: batchArtifactsDir,
										parentArtifactManager: asyncParentArtifactManager,
									},
								},
							);
							const finalText = result.content.find(part => part.type === "text")?.text ?? "(no output)";
							const rawSingleResult = result.details?.results[0];
							const singleResult = rawSingleResult
								? {
										...rawSingleResult,
										duplicateDisposition: rawSingleResult.duplicateDisposition ?? admission.disposition,
									}
								: rawSingleResult;
							if (progress) {
								progress.status = singleResult?.paused
									? "paused"
									: singleResult?.aborted
										? "aborted"
										: singleResult?.status === "completed"
											? "completed"
											: "failed";
								progress.durationMs = singleResult?.durationMs ?? Math.max(0, Date.now() - startedAt);
								progress.tokens = singleResult?.tokens ?? 0;
								progress.contextTokens = singleResult?.contextTokens;
								progress.contextWindow = singleResult?.contextWindow;
								progress.cost = singleResult?.usage?.cost.total ?? 0;
								progress.extractedToolData = undefined;
								progress.retryFailure = singleResult?.retryFailure
									? {
											attempt: singleResult.retryFailure.attempt,
											errorMessage: singleResult.retryFailure.errorSummary,
										}
									: undefined;
								progress.retryState = undefined;
								progress.setupFailure = singleResult?.setupFailure;
							}
							completedJobs += 1;
							if (singleResult?.status !== "completed") {
								failedJobs += 1;
							}
							const remaining = taskItems.length - completedJobs;
							const isDone = remaining === 0;
							await reportProgress(
								isDone
									? `Background task batch complete: ${completedJobs}/${taskItems.length} finished.`
									: `Background task batch progress: ${completedJobs}/${taskItems.length} finished (${remaining} running).`,
								buildAsyncDetails(
									isDone ? (failedJobs > 0 || failedSchedules.length > 0 ? "failed" : "completed") : "running",
									startedJobs[0]?.jobId ?? label,
								) as unknown as Record<string, unknown>,
							);
							if (isDone) {
								emitAsyncUpdate(
									failedJobs > 0 || failedSchedules.length > 0 ? "failed" : "completed",
									`Background task batch complete: ${completedJobs}/${taskItems.length} finished.`,
								);
							}
							rememberPortableTaskOutput(manager.getJob(jobId), result.details?.results);
							return subagentRunOutcomeFromSingleResult(finalText, singleResult);
						} catch (error) {
							if (progress) {
								progress.status = "failed";
								progress.durationMs = Math.max(0, Date.now() - startedAt);
							}
							completedJobs += 1;
							failedJobs += 1;
							const remaining = taskItems.length - completedJobs;
							const isDone = remaining === 0;
							await reportProgress(
								isDone
									? `Background task batch complete with failures: ${failedJobs} failed.`
									: `Background task batch progress: ${completedJobs}/${taskItems.length} finished (${remaining} running).`,
								buildAsyncDetails(
									isDone ? "failed" : "running",
									startedJobs[0]?.jobId ?? label,
								) as unknown as Record<string, unknown>,
							);
							if (isDone) {
								emitAsyncUpdate(
									"failed",
									`Background task batch complete with failures: ${failedJobs} failed.`,
								);
							}
							throw error;
						} finally {
							if (slot) taskPool.release(slot);
						}
					},
					{
						id: label,
						ownerId: session.getAgentId?.() ?? undefined,
						await: taskItem.await,
						isProducerCurrent: session.captureInheritedArtifactOwner?.(),
						...(taskPathStore ? { taskPathStore } : {}),
						metadata: {
							subagent: {
								id: uniqueId,
								agent: params.agent,
								agentSource: fallbackAgentSource,
								duplicateIdentity: duplicateIdentityKey(admission.identity),
								duplicateDisposition: admission.disposition?.action,
								description: taskItem.description,
								assignment: taskItem.assignment.trim(),
							},
						},
						onProgress: (text, details) => {
							const progressDetails =
								(details as TaskToolDetails | undefined) ??
								buildAsyncDetails("running", startedJobs[0]?.jobId ?? label);
							onUpdate?.({ content: [{ type: "text", text }], details: progressDetails });
						},
					},
				);
				registerOwnedIfLineaged(
					manager,
					_toolCallId,
					jobId,
					session.getAsyncEndpointId?.() ?? session.getSessionId?.() ?? undefined,
				);
				startedJobs.push({ jobId, taskId: taskItem.id });
				if (typeof manager.registerResumeDescriptor === "function") {
					manager.registerResumeDescriptor(
						{
							subagentId: uniqueId,
							ownerId: session.getAgentId?.() ?? undefined,
							...(taskPathStore ? { taskPathStore } : {}),
							data: {
								toolCallId: _toolCallId,
								params,
								task: { ...taskItem, id: uniqueId },
								sessionFile: subtaskSessionFile,
								artifactPersistence: {
									effectiveArtifactsDir: batchArtifactsDir,
									parentArtifactManager: asyncParentArtifactManager,
								},
								durableOutputAllowed: Boolean(batchArtifactsDir),
								forkContextSeed: frozenForkSeed,
								agentSource: fallbackAgentSource,
								repositoryBinding: taskItem.repositoryBinding as RepositoryBinding,
								duplicateIdentity: admission.identity,
								duplicatePolicy: taskItem.duplicate_policy ?? "warn",
								initialDisposition: admission.disposition,
								taskDepth,
							} satisfies TaskResumeDescriptor,
						},
						resumeRunner,
					);
				}
				if (typeof manager.registerSubagentRecord === "function") {
					manager.registerSubagentRecord({
						subagentId: uniqueId,
						ownerId: session.getAgentId?.() ?? undefined,
						...(taskPathStore ? { taskPathStore } : {}),
						currentJobId: jobId,
						currentJobGeneration: manager.getJob(jobId)?.generation,
						historicalJobIds: [],
						status: manager.getJob(jobId)?.status ?? "running",
						sessionFile: subtaskSessionFile,
						resumable: true,
						duplicateIdentity: duplicateIdentityKey(admission.identity),
						duplicateDisposition: admission.disposition?.action,
					});
				}
			} catch (error) {
				const message =
					error instanceof OwnerSubagentShutdownError
						? error.message
						: error instanceof Error
							? error.message
							: String(error);
				failedSchedules.push({
					task: taskItem as TaskItem & { id: string },
					taskIndex: i,
					message,
					signalSkip: false,
				});
				const progress = progressByTaskId.get(taskItem.id);
				if (progress) {
					progress.status = "failed";
				}
			}
		}

		if (failedSchedules.length > 0) {
			completedJobs += failedSchedules.length;
			failedJobs += failedSchedules.length;
		}

		const scheduleFailureReceipts = failedSchedules
			.slice()
			.sort((a, b) => a.taskIndex - b.taskIndex)
			.map((entry, index) =>
				buildTaskReceipt({
					index,
					id: entry.task.id,
					agent: params.agent,
					agentSource: fallbackAgentSource,
					task: renderTaskAssignment(entry.task.assignment, simpleMode),
					assignment: entry.task.assignment,
					description: entry.task.description,
					status: "failed",
					exitCode: 1,
					aborted: entry.signalSkip ? true : undefined,
					abortReason: entry.signalSkip ? "Cancelled before start" : undefined,
					truncated: false,
					durationMs: 0,
					tokens: 0,
					output: "",
					stderr: entry.message,
					error: entry.message,
					duplicateDisposition: entry.duplicateDisposition,
				} as SingleResult),
			);
		if (startedJobs.length === 0) {
			const failureText = `Failed to start background task jobs: ${failedSchedules.map(entry => `${entry.task.id}: ${entry.message}`).join("; ")}`;
			return {
				content: [{ type: "text", text: failureText }],
				details: { projectAgentsDir: null, results: scheduleFailureReceipts, totalDurationMs: 0 },
			};
		}

		const asyncState = completedJobs === taskItems.length ? (failedJobs > 0 ? "failed" : "completed") : "running";
		emitAsyncUpdate(
			asyncState,
			asyncState === "running"
				? `Launching ${startedJobs.length} background ${startedJobs.length === 1 ? "task" : "tasks"}...`
				: asyncState === "completed"
					? `Background task batch complete: ${completedJobs}/${taskItems.length} finished.`
					: `Background task batch complete with failures: ${failedJobs} failed.`,
		);

		const scheduleFailureSummary =
			failedSchedules.length > 0
				? ` Failed to schedule ${failedSchedules.length} task${failedSchedules.length === 1 ? "" : "s"}.`
				: "";

		const ircEnabled = hasAvailableIrcTool(session);
		const taskIdByItemId = new Map<string, string>();
		for (let i = 0; i < taskItems.length; i++) {
			taskIdByItemId.set(taskItems[i].id, uniqueIds[i]);
		}
		const startedListing = startedJobs
			.map(({ taskId, jobId }) => {
				const id = taskIdByItemId.get(taskId) ?? taskId;
				const desc = progressByTaskId.get(taskId)?.description;
				const prefix = `- \`${id}\` (job \`${jobId}\`)`;
				return desc ? `${prefix} — ${desc}` : prefix;
			})
			.join("\n");
		const coordinationHint = ircEnabled
			? ` DM these ids via \`irc\` to coordinate while they run. Use \`subagent\` to list, inspect, or await with a timeout; a timeout only bounds your wait and is never a cancellation reason. Cancel only when the subagent has actually failed, gone off-track, or become unrecoverably wrong; \`job\` remains available for generic background jobs.`
			: ` Use \`subagent\` to list, inspect, or await with a timeout; a timeout only bounds your wait and is never a cancellation reason. Cancel only when the subagent has actually failed, gone off-track, or become unrecoverably wrong; \`job\` remains available for generic background jobs.`;

		return {
			content: [
				{
					type: "text",
					text:
						asyncState === "running"
							? `Started ${startedJobs.length} background task job${startedJobs.length === 1 ? "" : "s"} using ${params.agent}.${scheduleFailureSummary} Results will be delivered when complete.\n${startedListing}\n${coordinationHint}`
							: `Background task batch ${asyncState}: ${completedJobs}/${taskItems.length} finished.${scheduleFailureSummary}\n${startedListing}`,
				},
			],
			details: {
				projectAgentsDir: null,
				results: scheduleFailureReceipts,
				totalDurationMs: 0,
				progress: getProgressSnapshot(),
				async: { state: asyncState, jobId: startedJobs[0].jobId, type: "task" },
			},
		};
	}

	async #executeSync(
		_toolCallId: string,
		params: TaskParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TaskToolDetails>,
		preAllocatedIds?: string[],
		prebuiltForkContextSeeds?: ReadonlyMap<string, ForkContextSeed>,
		executionOverrides?: {
			runMode?: "initial" | "resume" | "message";
			resumeMessage?: string;
			asyncJobManager?: AsyncJobManager;
			sessionFiles?: ReadonlyMap<string, string | null>;
			persistence?: TaskArtifactPersistence;
			/**
			 * Set for per-child async runs: the spawnPlan is carried for gate
			 * consistency, but batch-level ROI reconciliation must not be computed
			 * against a single child's receipts.
			 */
			suppressRoiReconciliation?: boolean;
		},
	): Promise<AgentToolResult<TaskToolDetails>> {
		const session = this.session;
		assertIsolationAllowed(session, params);
		const ownedJobManager = executionOverrides?.asyncJobManager ?? this.#resolveOwnedJobManager();
		const startTime = Date.now();
		// Pre-discovery authority: session cwd must still match the capture from create().
		try {
			await assertExecutionRootMatchesRepositoryBinding(session.cwd, this.#sessionRepositoryBinding);
		} catch (error) {
			const message =
				error instanceof RepositoryBindingError
					? error.message
					: error instanceof Error
						? error.message
						: String(error);
			return createTaskModeError(`Session repository binding rejected before task discovery: ${message}`);
		}
		const bindingResolution = await resolveTaskItemsWithRepositoryBindings(session.cwd, params.tasks ?? []);
		this.#assertOwner();
		if (bindingResolution.error) {
			return createTaskModeError(bindingResolution.error);
		}
		const boundParams: TaskParams = { ...params, tasks: bindingResolution.tasks };

		const { agents, projectAgentsDir } = await discoverAgents(session.cwd);
		this.#assertOwner();
		const { agent: agentName, context, schema: outputSchema } = boundParams;
		const simpleMode = session.settings.get("task.simple");
		const { contextEnabled, customSchemaEnabled } = getTaskSimpleModeCapabilities(simpleMode);
		const sharedContext = contextEnabled ? context?.trim() : undefined;
		const isolationMode = session.settings.get("task.isolation.mode");
		const isolationRequested = "isolated" in boundParams ? boundParams.isolated === true : false;
		const isIsolated = isolationMode !== "none" && isolationRequested;
		const mergeMode = session.settings.get("task.isolation.merge");
		const commitStyle = session.settings.get("task.isolation.commits");
		const maxConcurrency = session.settings.get("task.maxConcurrency");
		const taskDepth = session.taskDepth ?? 0;
		const subagentLspEnabled = (session.enableLsp ?? true) && session.settings.get("task.enableLsp");

		if (isolationMode === "none" && "isolated" in boundParams) {
			return {
				content: [
					{
						type: "text",
						text: "Task isolation is disabled.",
					},
				],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: 0,
				},
			};
		}

		// Validate agent exists
		const agent = getAgent(agents, agentName);
		if (!agent) {
			const available =
				callableAgents(agents, session)
					.map(agent => agent.name)
					.join(", ") || "none";
			return {
				content: [
					{
						type: "text",
						text: `Unknown agent "${agentName}". Available: ${available}`,
					},
				],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: 0,
				},
			};
		}

		// Check if agent is disabled in settings
		const disabledAgents = session.settings.get("task.disabledAgents") as string[];
		if (disabledAgents.length > 0 && disabledAgents.includes(agentName)) {
			const enabled = filterVisibleAgents(agents)
				.filter(a => !disabledAgents.includes(a.name))
				.map(a => a.name);
			return {
				content: [
					{
						type: "text",
						text: `Agent "${agentName}" is disabled in settings. Enable it via /agents, or use a different agent type.${enabled.length > 0 ? ` Available: ${enabled.join(", ")}` : ""}`,
					},
				],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: 0,
				},
			};
		}

		const forkContextValidationError = validateForkContextRequests(
			boundParams.tasks ?? [],
			agent,
			session.settings.get("task.forkContext.enabled"),
		);
		if (forkContextValidationError) {
			return createTaskModeError(forkContextValidationError);
		}

		const planModeState = session.getPlanModeState?.();
		const planModeTools = ["read", "search", "find", "lsp", "web_search"];
		const effectiveAgent: typeof agent = planModeState?.enabled
			? {
					...agent,
					systemPrompt: `${planModeSubagentPrompt}\n\n${agent.systemPrompt}`,
					tools: planModeTools,
					spawns: undefined,
				}
			: agent;

		// Apply per-agent model override from settings (highest priority)
		const agentModelOverrides =
			session.getAgentModelOverrides?.() ?? session.settings.get("task.agentModelOverrides");
		const settingsModelOverride = agentModelOverrides[agentName];
		const parentActiveModelPattern = session.getActiveModelString?.();
		// A live active model profile claims persisted agent overrides: bare
		// profile aliases may re-resolve to an equivalent provider variant at
		// dispatch. Manual/direct sessions (no active profile) stay exact.
		const parentActiveModelProfile = (
			session as { getActiveModelProfile?: () => string | undefined }
		).getActiveModelProfile?.();
		// Propagate the parent session's ownership marker when a session-local profile is active.
		const parentModelProfileOwnershipMarker = this.#parentModelProfileOwnershipMarker;
		const parentProfileBindings = this.#parentProfileBindings;
		const parentProfileBinding =
			parentProfileBindings?.agentModelOverrides[
				agentName as keyof typeof parentProfileBindings.agentModelOverrides
			];
		const effectiveRoleBinding = session.getAgentModelOverrides
			? settingsModelOverride
			: (settingsModelOverride ?? parentProfileBinding);
		const effectiveChain = normalizeModelSelectorValue(effectiveRoleBinding);
		const profileChain = normalizeModelSelectorValue(parentProfileBinding);
		const parentOwnedModelProfile =
			!session.hasSessionAgentModelOverride?.(agentName) &&
			effectiveChain.length > 0 &&
			effectiveChain.length === profileChain.length &&
			effectiveChain.every((selector, index) => selector === profileChain[index])
				? parentActiveModelProfile
				: undefined;
		const modelRoleSettings = session.getEffectiveModelRole
			? { getModelRole: (role: string) => session.getEffectiveModelRole?.(role) }
			: session.settings;
		const modelOverride = resolveAgentModelPatterns({
			// Standalone sessions may expose profile bindings only through their
			// registry. A session reader, including an empty map, is authoritative.
			settingsOverride: effectiveRoleBinding,
			agentModel: effectiveAgent.model,
			settings: modelRoleSettings,
			activeModelPattern: parentActiveModelPattern,
			fallbackModelPattern: session.getModelString?.(),
		});
		const thinkingLevelOverride = effectiveAgent.thinkingLevel;

		// Output schema priority: task call > agent frontmatter > inherited parent session.
		// task.simple can disable the task-call override while leaving agent/session schemas intact.
		const effectiveOutputSchema = customSchemaEnabled
			? (outputSchema ?? effectiveAgent.output ?? session.outputSchema)
			: (effectiveAgent.output ?? session.outputSchema);

		// Handle empty or missing tasks
		if (!boundParams.tasks || boundParams.tasks.length === 0) {
			return {
				content: [
					{
						type: "text",
						text: contextEnabled
							? "No tasks provided. Use: { agent, context?, tasks: [{ id, description, assignment }, ...] }"
							: "No tasks provided. Use: { agent, tasks: [{ id, description, assignment }, ...] }",
					},
				],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: 0,
				},
			};
		}

		const tasks = boundParams.tasks;
		const missingTaskIndexes: number[] = [];
		const idIndexes = new Map<string, number[]>();

		for (let i = 0; i < tasks.length; i++) {
			const id = tasks[i]?.id;
			if (typeof id !== "string" || id.trim() === "") {
				missingTaskIndexes.push(i);
				continue;
			}
			const normalizedId = id.toLowerCase();
			const indexes = idIndexes.get(normalizedId);
			if (indexes) {
				indexes.push(i);
			} else {
				idIndexes.set(normalizedId, [i]);
			}
		}

		const duplicateIds: Array<{ id: string; indexes: number[] }> = [];
		for (const [normalizedId, indexes] of idIndexes.entries()) {
			if (indexes.length > 1) {
				duplicateIds.push({
					id: tasks[indexes[0]]?.id ?? normalizedId,
					indexes,
				});
			}
		}

		if (missingTaskIndexes.length > 0 || duplicateIds.length > 0) {
			const problems: string[] = [];
			if (missingTaskIndexes.length > 0) {
				problems.push(`Missing task ids at indexes: ${missingTaskIndexes.join(", ")}`);
			}
			if (duplicateIds.length > 0) {
				const details = duplicateIds.map(entry => `${entry.id} (indexes ${entry.indexes.join(", ")})`).join("; ");
				problems.push(`Duplicate task ids detected (case-insensitive): ${details}`);
			}
			return {
				content: [{ type: "text", text: `Invalid tasks: ${problems.join(". ")}` }],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: 0,
				},
			};
		}

		const batchGateDecision = evaluateSpawnGate({ childCount: tasks.length, plan: params.spawnPlan });
		if (batchGateDecision.outcome === "rejected") {
			return {
				content: [
					{
						type: "text",
						text: `Task spawn gate rejected this batch: ${batchGateDecision.reason}. Batches with more than ${DEFAULT_SPAWN_THRESHOLD} tasks require spawnPlan fields: ${batchGateDecision.missingFields.join(", ")}.`,
					},
				],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: Date.now() - startTime,
				},
			};
		}

		let repoRoot: string | null = null;
		let baseline: WorktreeBaseline | null = null;
		if (isIsolated) {
			try {
				repoRoot = await getRepoRoot(session.cwd);
				baseline = await captureBaseline(repoRoot);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [
						{
							type: "text",
							text: `Isolated task execution requires a git repository. ${message}`,
						},
					],
					details: {
						projectAgentsDir,
						results: [],
						totalDurationMs: Date.now() - startTime,
					},
				};
			}
		}

		const preferredIsolationBackend = parseIsolationMode(isolationMode);

		// File-backed session artifacts, or a session-lifetime durable temp root for
		// in-memory parents. Never use a per-task temp dir that is deleted on return —
		// advertised agent:// URIs must remain readable for the parent session lifetime.
		this.#assertOwner();
		const { effectiveArtifactsDir, parentArtifactManager } = executionOverrides?.persistence
			? this.#resolveAdmittedArtifactPersistence(executionOverrides.persistence)
			: await this.#resolveEffectiveArtifactsDir();
		this.#assertOwner();
		const hasDurableOutputBacking = Boolean(effectiveArtifactsDir);

		// Share the parent session's local:// root with subagents so they read/write the same scratch space
		const localProtocolOptions: LocalProtocolOptions = {
			getAgentDir: () => session.getSessionAgentDir?.() ?? session.settings.getAgentDir(),
			getArtifactsDir: () => {
				this.#assertOwner();
				return this.session.getArtifactsDir?.() ?? null;
			},
			isManagedDestination: session.isManagedSessionDestination,
			getSessionId: session.getSessionId ?? (() => null),
		};

		// Subagents adopt the parent's ArtifactManager (including session-lifetime
		// durable managers) so artifact IDs are unique and agent:// resolves under
		// scoped authorization for the whole tree.

		// Initialize progress tracking
		const progressMap = new Map<number, AgentProgress>();
		const isolatedPatchBytes = new Map<string, Buffer>();
		const branchCommits = new Map<string, string>();
		const branchWorktreeCleanupFailures: Array<{ taskId: string; cleanupFailure: string }> = [];

		// Update callback
		const emitProgress = () => {
			const progress = Array.from(progressMap.values()).sort((a, b) => a.index - b.index);
			onUpdate?.({
				content: [{ type: "text", text: `Running ${tasks.length} agents...` }],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: Date.now() - startTime,
					progress,
				},
			});
		};

		const safeEffectReceipt: TaskSafeEffectReceipt = { appliedBranches: [], failedBranches: [] };
		let successResult: AgentToolResult<TaskToolDetails>;
		try {
			// Check self-recursion prevention
			if (this.#blockedAgent && agentName === this.#blockedAgent) {
				return {
					content: [
						{
							type: "text",
							text: `Cannot spawn ${this.#blockedAgent} agent from within itself (recursion prevention). Use a different agent type.`,
						},
					],
					details: {
						projectAgentsDir,
						results: [],
						totalDurationMs: Date.now() - startTime,
					},
				};
			}

			// Check spawn restrictions from parent
			const parentSpawns = session.getSessionSpawns() ?? "*";
			const allowedSpawns = parentSpawns.split(",").map(s => s.trim());
			const isSpawnAllowed = (): boolean => {
				if (parentSpawns === "") return false; // Empty = deny all
				if (parentSpawns === "*") return true; // Wildcard = allow all
				return allowedSpawns.includes(agentName);
			};

			if (!isSpawnAllowed()) {
				const allowed =
					parentSpawns === ""
						? "none (spawns disabled for this agent)"
						: filterVisibleAgents(agents)
								.filter(candidate => allowedSpawns.includes(candidate.name))
								.map(candidate => candidate.name)
								.join(", ") || "none";
				return {
					content: [{ type: "text", text: `Cannot spawn '${agentName}'. Allowed: ${allowed}` }],
					details: {
						projectAgentsDir,
						results: [],
						totalDurationMs: Date.now() - startTime,
					},
				};
			}

			// Place fork-context handoff material in the session-scoped external local
			// root. Subagent prompts may expose this path to subprocesses, so it must
			// never carry managed transcript/artifact authority.
			const shouldWriteConversationContext = !hasAvailableIrcTool(session);
			const compactContext = shouldWriteConversationContext ? session.getCompactContext?.() : undefined;
			let contextFilePath: string | undefined;
			if (compactContext) {
				await initializeLocalRoot(localProtocolOptions);
				this.#assertOwner();
				contextFilePath = resolveLocalUrlToPath("local://subagents/context.md", localProtocolOptions);
				await fs.mkdir(path.dirname(contextFilePath), { recursive: true, mode: 0o700 });
				this.#assertOwner();
				await Bun.write(contextFilePath, compactContext);
				this.#assertOwner();
			}

			// Build full prompts with context prepended
			// Allocate unique IDs across the session to prevent artifact collisions
			let uniqueIds: string[];
			if (preAllocatedIds && preAllocatedIds.length === tasks.length) {
				uniqueIds = preAllocatedIds;
			} else {
				const outputManager =
					this.session.agentOutputManager ??
					new AgentOutputManager(() => this.session.getArtifactsDir?.() ?? null);
				uniqueIds = await outputManager.allocateBatch(tasks.map(t => t.id));
				this.#assertOwner();
			}
			const tasksWithUniqueIds = tasks.map((t, i) => ({ ...t, id: validateAllocatedTaskId(uniqueIds[i] ?? "") }));

			const isResumedRun = executionOverrides?.runMode === "resume" || executionOverrides?.runMode === "message";
			const routingSettings = isResumedRun ? this.#ownerSession.settings : session.settings;
			const effectiveAutorouting = routingSettings.getEffectiveAutorouting();
			const disabledProviders = new Set(
				routingSettings.get("disabledProviders").map(provider => provider.toLowerCase()),
			);
			const registry = session.modelRegistry as
				| {
						getAvailable?: () => Model[];
						getAll?: () => Model[];
						getApiKey?: (model: Model, credentialSessionId?: string) => Promise<string | undefined>;
				  }
				| undefined;
			const routingSnapshot = registry?.getAll?.() ?? registry?.getAvailable?.();
			const availableRoutingSnapshot = routingSnapshot?.filter(
				model => !disabledProviders.has(model.provider.toLowerCase()),
			);
			const routingByIndex = new Map<number, RoutingOutcome>();
			const routingCandidatesByIndex = new Map<number, string[]>();
			const routingSkipsByIndex = new Map<number, Array<{ selector: string; code: AutoroutingReasonCode }>>();
			const routingPreflightErrorsByIndex = new Map<number, Map<string, unknown>>();
			for (let i = 0; i < tasksWithUniqueIds.length; i++) {
				const task = tasksWithUniqueIds[i];
				const outcome = routingSnapshot
					? resolveTaskRouting({
							effectiveAutorouting,
							requestedTier: task.tier,
							availableModels: availableRoutingSnapshot,
						})
					: effectiveAutorouting.active
						? {
								kind: "manual-fallback" as const,
								tier: task.tier ?? "balanced",
								requestedTier: task.tier,
								...(task.tier === undefined ? { defaultTierApplied: true as const } : {}),
								attemptedSelectorCount: 0,
								reason: "tier_unmatched" as const,
							}
						: { kind: "disabled" as const };

				routingByIndex.set(i, outcome);
				if (outcome.kind === "disabled" || !routingSnapshot || !effectiveAutorouting.active) continue;

				// Enumerate every configured selector before choosing a routed or manual
				// outcome. This keeps AC12 evidence complete even when every selector is
				// missing, malformed, or disabled.
				const configured = effectiveAutorouting.map[outcome.tier] ?? [];
				const candidates: string[] = [];
				const skips: Array<{ selector: string; code: AutoroutingReasonCode }> = [];
				for (const selector of configured) {
					const slash = selector.indexOf("/");
					const provider = slash > 0 ? selector.slice(0, slash).toLowerCase() : "";
					// Disabled takes precedence over snapshot presence: a disabled provider
					// that is also absent must remain truthfully classified as disabled.
					if (disabledProviders.has(provider)) {
						skips.push({ selector, code: "provider_disabled" });
						continue;
					}
					const normalized = normalizeTierSelector(selector, routingSnapshot);
					if (!("pinned" in normalized)) {
						skips.push({
							selector,
							code: "rejected" in normalized ? "selector_not_provider_qualified" : "snapshot_missing",
						});
						continue;
					}
					candidates.push(normalized.pinned);
				}
				routingCandidatesByIndex.set(i, candidates);
				routingSkipsByIndex.set(i, skips);
			}
			const resolveAutoroutingCandidates = async (
				index: number,
				stopAfterFirstAuthenticatedCandidate = false,
			): Promise<{
				candidates: string[];
				skips: Array<{ selector: string; code: AutoroutingReasonCode }>;
				preflightErrors: Map<string, unknown>;
			}> => {
				const candidates = [...(routingCandidatesByIndex.get(index) ?? [])];
				const skips = [...(routingSkipsByIndex.get(index) ?? [])];
				const preflightErrors = new Map<string, unknown>();
				if (!registry?.getApiKey || !routingSnapshot) return { candidates, skips, preflightErrors };
				const authenticated: string[] = [];
				for (const selector of candidates) {
					const model = findRoutingSnapshotModel(selector, routingSnapshot);
					if (!model) {
						skips.push({ selector, code: "snapshot_missing" });
						continue;
					}
					try {
						const key = await registry.getApiKey(
							model,
							session.getCredentialSessionId?.() ?? session.getSessionId?.() ?? undefined,
						);
						if (key) {
							authenticated.push(selector);
							if (stopAfterFirstAuthenticatedCandidate) break;
						} else skips.push({ selector, code: "credential_unavailable" });
					} catch (error) {
						// Preserve lookup errors for executor terminalization; only a returned
						// undefined value means this candidate may be skipped.
						preflightErrors.set(selector, error);
						authenticated.push(selector);
						if (stopAfterFirstAuthenticatedCandidate) break;
					}
				}
				return { candidates: authenticated, skips, preflightErrors };
			};
			if (isResumedRun) {
				for (const [index, outcome] of routingByIndex) {
					if (outcome.kind !== "routed") continue;
					const { candidates, skips, preflightErrors } = await resolveAutoroutingCandidates(index, true);
					routingSkipsByIndex.set(index, skips);
					const pinnedSelector = candidates[0];
					if (pinnedSelector) {
						routingCandidatesByIndex.set(index, [pinnedSelector]);
						if (preflightErrors.size > 0) routingPreflightErrorsByIndex.set(index, preflightErrors);
						routingByIndex.set(index, { ...outcome, pinnedSelector });
						continue;
					}
					routingPreflightErrorsByIndex.delete(index);
					routingCandidatesByIndex.set(index, []);
				}
			}
			const effectivePatterns = (index: number): string | string[] => {
				const outcome = routingByIndex.get(index);
				return outcome?.kind === "routed" ? [outcome.pinnedSelector] : modelOverride;
			};
			const routeEvidenceForSynthetic = (outcome: RoutingOutcome | undefined): TaskRoutingEvidence | undefined => {
				if (!outcome || outcome.kind === "disabled") return undefined;
				return {
					tier: outcome.tier,
					requestedTier: outcome.requestedTier,
					defaultTierApplied: outcome.defaultTierApplied,
					requestedSelector: outcome.kind === "routed" ? outcome.pinnedSelector : "manual-model-chain",
					notExecuted: true,
					substitutions: [],
					manualFallbackReason: outcome.kind === "manual-fallback" ? outcome.reason : undefined,
					note: `${outcome.tier}; ${outcome.kind === "manual-fallback" ? outcome.reason : "not-executed"}`,
				};
			};

			const availableSkills = [...(session.skills ?? [])];
			// Resolve autoload skills from agent definition against available skills
			const resolvedAutoloadSkills =
				agent.autoloadSkills?.length && availableSkills.length > 0
					? agent.autoloadSkills
							.map(name => availableSkills.find(s => s.name === name))
							.filter((s): s is NonNullable<typeof s> => s !== undefined)
					: [];
			const contextFiles = session.contextFiles?.filter(
				file => path.basename(file.path).toLowerCase() !== "agents.md",
			);
			const promptTemplates = session.promptTemplates;
			const parentMcpManager = session.getMcpManager?.();
			// Exact-config tools-only managers belong to the top-level ACP session and cannot be reused by sub-sessions.
			const reusableParentMcpManager = parentMcpManager?.isToolsOnly() ? undefined : parentMcpManager;

			// Initialize progress for all tasks
			for (let i = 0; i < tasksWithUniqueIds.length; i++) {
				const taskItem = tasksWithUniqueIds[i];
				const assignment = taskItem.assignment.trim();
				progressMap.set(i, {
					index: i,
					id: taskItem.id,
					agent: agentName,
					agentSource: agent.source,
					status: "pending",
					task: renderTaskAssignment(assignment, simpleMode),
					assignment,
					recentTools: [],
					recentOutput: [],
					toolCount: 0,
					tokens: 0,
					cost: 0,
					durationMs: 0,
					modelOverride: effectivePatterns(i),
					description: taskItem.description,
				});
			}
			emitProgress();

			const buildForkContextSeed = async (task: (typeof tasksWithUniqueIds)[number]) => {
				if (!requestsForkContext(task)) return undefined;
				if (!session.buildForkContextSeed) {
					throw new Error("Current session cannot build fork-context seeds.");
				}
				const configuredMaxMessages = session.settings.has("task.forkContext.maxMessages")
					? session.settings.get("task.forkContext.maxMessages")
					: undefined;
				const configuredMaxTokens = session.settings.get("task.forkContext.maxTokens");
				const params = resolveForkSeedParamsForMode(
					task.inheritContext,
					configuredMaxMessages,
					configuredMaxTokens,
					session.model,
				);
				if (!params) return undefined;
				return await session.buildForkContextSeed({
					...params,
					signal,
				});
			};

			const runTask = async (
				task: (typeof tasksWithUniqueIds)[number],
				index: number,
				overrides?: {
					runMode?: "initial" | "resume" | "message";
					resumeMessage?: string;
					sessionFile?: string | null;
				},
			) => {
				const forkContextSeed = prebuiltForkContextSeeds?.get(task.id) ?? (await buildForkContextSeed(task));
				// The session's ENDPOINT-owned manager (resolved once per task so
				// model metadata and live handles land in the SAME manager the
				// job runs in — review thread P1).
				const manager = ownedJobManager;
				const forkContext = requestsForkContext(task)
					? { mode: task.inheritContext, clonedTokens: forkContextSeed?.metadata.approximateTokens ?? 0 }
					: undefined;
				// Advisory-only recommendation (logged on the receipt); never overrides
				// the caller's explicit inheritContext mode.
				const advisory = adviseForkContextMode({
					assignment: task.assignment,
					context: sharedContext,
					explicitMode: task.inheritContext,
				});
				const forkContextAdvisory = {
					recommendedMode: advisory.recommendedMode,
					reasons: advisory.reasons,
				};
				let retainedPersistence: TaskArtifactPersistence = { effectiveArtifactsDir, parentArtifactManager };
				const managedPersistence = parentArtifactManager?.getManagedStore()
					? createManagedTaskPersistence(
							parentArtifactManager,
							task.id,
							() => {
								this.#assertOwner();
								retainedPersistence = this.#resolveAdmittedArtifactPersistence(retainedPersistence);
								if (!retainedPersistence.parentArtifactManager)
									throw new Error("Managed Task storage authority is unavailable");
								return retainedPersistence.parentArtifactManager;
							},
							() => {
								this.#assertOwner();
								return this.#ownerSession.captureArtifactPublication?.();
							},
						)
					: undefined;

				const routingOutcome = routingByIndex.get(index);

				const routeEvidence = (
					outcome: RoutingOutcome | undefined,
					freshOnResume = false,
				): TaskRoutingEvidence | undefined => {
					if (!outcome || outcome.kind === "disabled") return undefined;
					const noteParts = [
						`${outcome.tier}${outcome.defaultTierApplied ? " (default)" : ""}`,
						outcome.kind === "manual-fallback" ? outcome.reason : undefined,
						freshOnResume ? "freshOnResume" : undefined,
					].filter((part): part is string => part !== undefined);
					return {
						tier: outcome.tier,
						requestedTier: outcome.requestedTier,
						defaultTierApplied: outcome.defaultTierApplied,
						requestedSelector: outcome.kind === "routed" ? outcome.pinnedSelector : "manual-model-chain",
						effectiveModel: outcome.kind === "routed" ? outcome.pinnedSelector : "manual-model-chain",
						substitutions: [],
						manualFallbackReason: outcome.kind === "manual-fallback" ? outcome.reason : undefined,
						freshOnResume: freshOnResume ? true : undefined,
						note: noteParts.join("; "),
					};
				};

				const effectiveRunMode = overrides?.runMode ?? executionOverrides?.runMode;
				const autoroutingInitial =
					routingOutcome?.kind === "routed" && (effectiveRunMode ?? "initial") === "initial";
				const includeAutoroutingResolution =
					autoroutingInitial || effectiveRunMode === "resume" || effectiveRunMode === "message";
				const autoroutingData =
					(effectiveRunMode ?? "initial") === "initial" && routingOutcome && routingOutcome.kind !== "disabled"
						? routingOutcome.kind === "routed"
							? await resolveAutoroutingCandidates(index)
							: {
									candidates: undefined,
									skips: [...(routingSkipsByIndex.get(index) ?? [])],
									preflightErrors: new Map(),
								}
						: {
								candidates:
									includeAutoroutingResolution && routingOutcome?.kind === "routed"
										? [...(routingCandidatesByIndex.get(index) ?? [])]
										: undefined,
								skips: [...(routingSkipsByIndex.get(index) ?? [])],
								preflightErrors: routingPreflightErrorsByIndex.get(index) ?? new Map(),
							};
				const routingForRun = routeEvidence(
					routingOutcome,
					effectiveRunMode === "resume" || effectiveRunMode === "message",
				);
				if (routingForRun && autoroutingData.skips)
					Object.assign(routingForRun, buildBoundedRoutingSkips(autoroutingData.skips));
				const taskSessionFile = managedPersistence
					? null
					: (overrides?.sessionFile ?? executionOverrides?.sessionFiles?.get(task.id) ?? null);
				const taskRepositoryBinding = repositoryBindingFromTask(task) ?? this.#sessionRepositoryBinding;
				// Declared paths (relativeSubdir) must stay under the bound root before spawn.
				if (taskRepositoryBinding.relativeSubdir) {
					assertPathUnderRepositoryBinding(taskRepositoryBinding, ".");
				}
				if (!isIsolated) {
					await assertExecutionRootMatchesRepositoryBinding(session.cwd, taskRepositoryBinding);
					if (session.filesystemRoot && (await directoryEscapesWorkspace(session.filesystemRoot, session.cwd))) {
						throw new Error(`Task cwd escapes the confined session root (${session.filesystemRoot}).`);
					}
					this.#assertOwner();
					const result = await this.#runSubprocess({
						cwd: session.cwd,
						parentFilesystemRoot: session.filesystemRoot,
						parentConfineNetworkMode: session.confineNetworkMode,
						agent: effectiveAgent,
						task: renderTaskAssignment(task.assignment, simpleMode),
						assignment: task.assignment.trim(),
						executionMode: task.executionMode,
						context: sharedContext,
						description: task.description,
						index,
						id: task.id,
						runMode: effectiveRunMode,

						resumeMessage: overrides?.resumeMessage ?? executionOverrides?.resumeMessage,
						subagentId: task.id,
						asyncJobManager: manager,
						taskDepth,
						modelOverride: effectivePatterns(index),
						parentActiveModelPattern,
						parentActiveModelProfile: parentOwnedModelProfile,
						parentModelProfileOwnershipMarker: parentModelProfileOwnershipMarker as any,
						parentSessionId: session.getSessionId?.() ?? undefined,
						parentCredentialSessionId:
							session.getCredentialSessionId?.() ?? session.getSessionId?.() ?? undefined,
						thinkingLevel: thinkingLevelOverride,
						outputSchema: effectiveOutputSchema,
						sessionFile: taskSessionFile,
						persistArtifacts: hasDurableOutputBacking,
						artifactsDir: effectiveArtifactsDir,
						managedPersistence,
						assertOwner: this.#assertOwner,
						hostSessionStorage: session.getHostSessionStorage?.(),
						contextFile: contextFilePath,
						ircAvailable: hasAvailableIrcTool(session),
						enableLsp: subagentLspEnabled,
						signal,
						eventBus: session.eventBus,
						routing: routingForRun,
						autoroutingCandidates: includeAutoroutingResolution ? autoroutingData.candidates : undefined,
						autoroutingSkips: includeAutoroutingResolution ? autoroutingData.skips : undefined,
						autoroutingPreflightErrors: includeAutoroutingResolution
							? autoroutingData.preflightErrors
							: undefined,
						autoroutingPreflight: autoroutingInitial,

						onProgress: progress => {
							progressMap.set(index, {
								...structuredClone(progress),
							});
							ownedJobManager?.recordSubagentProgress(task.id, progress);
							emitProgress();
						},
						authStorage: session.authStorage,
						modelRegistry: session.modelRegistry,
						agentRegistry: session.agentRegistry,
						settings: session.settings,
						agentDir: session.getSessionAgentDir?.() ?? session.settings.getAgentDir(),
						profileAuthority: session.profileAuthority,
						inheritedServiceTier: session.serviceTier,
						...inheritedSubagentApproval(session),
						...inheritedPlanMode(session),
						...inheritedBashRestriction(session),
						contextFiles,
						skills: availableSkills,
						autoloadSkills: resolvedAutoloadSkills,
						workspaceTree: session.workspaceTree,
						promptTemplates,
						localProtocolOptions,
						parentArtifactManager,
						parentHindsightSessionState: session.getHindsightSessionState?.(),
						parentTelemetry: session.getTelemetry?.(),
						parentMcpManager: reusableParentMcpManager,
						parentEnableMcpAutoload: session.enableMcpAutoload,
						parentTaskPool: session.getTaskPool?.(),
						forkContextSeed,
					});
					return {
						...result,
						...(forkContext ? { forkContext } : {}),
						forkContextAdvisory,
						repositoryBinding: publicRepositoryBinding(taskRepositoryBinding),
					};
				}

				const taskStart = Date.now();
				let isolationHandle: IsolationHandle | undefined;
				try {
					if (!repoRoot || !baseline) {
						throw new Error("Isolated task execution not initialized.");
					}
					const taskBaseline = structuredClone(baseline);

					isolationHandle = await ensureIsolation(repoRoot, task.id, preferredIsolationBackend);
					const isolationDir = isolationHandle.mergedDir;
					// Isolated worktrees must preserve the source repository identity (#2901).
					await assertExecutionRootMatchesRepositoryBinding(isolationDir, taskRepositoryBinding);
					if (session.filesystemRoot && (await directoryEscapesWorkspace(session.filesystemRoot, isolationDir))) {
						throw new Error(`Task worktree escapes the confined session root (${session.filesystemRoot}).`);
					}
					this.#assertOwner();

					const result = await this.#runSubprocess({
						cwd: session.cwd,
						worktree: isolationDir,
						parentFilesystemRoot: session.filesystemRoot,
						parentConfineNetworkMode: session.confineNetworkMode,
						agent: effectiveAgent,
						task: renderTaskAssignment(task.assignment, simpleMode),
						assignment: task.assignment.trim(),
						executionMode: task.executionMode,
						context: sharedContext,
						description: task.description,
						index,
						id: task.id,
						runMode: effectiveRunMode,

						resumeMessage: overrides?.resumeMessage ?? executionOverrides?.resumeMessage,
						subagentId: task.id,
						asyncJobManager: manager,
						taskDepth,
						modelOverride: effectivePatterns(index),
						parentActiveModelPattern,
						parentActiveModelProfile: parentOwnedModelProfile,
						parentModelProfileOwnershipMarker: parentModelProfileOwnershipMarker as any,
						parentSessionId: session.getSessionId?.() ?? undefined,
						parentCredentialSessionId:
							session.getCredentialSessionId?.() ?? session.getSessionId?.() ?? undefined,
						thinkingLevel: thinkingLevelOverride,
						outputSchema: effectiveOutputSchema,
						sessionFile: taskSessionFile,
						persistArtifacts: hasDurableOutputBacking,
						artifactsDir: effectiveArtifactsDir,
						managedPersistence,
						assertOwner: this.#assertOwner,
						hostSessionStorage: session.getHostSessionStorage?.(),
						contextFile: contextFilePath,
						ircAvailable: hasAvailableIrcTool(session),
						enableLsp: subagentLspEnabled,
						signal,
						eventBus: session.eventBus,
						routing: routingForRun,
						autoroutingCandidates: includeAutoroutingResolution ? autoroutingData.candidates : undefined,
						autoroutingSkips: includeAutoroutingResolution ? autoroutingData.skips : undefined,
						autoroutingPreflightErrors: includeAutoroutingResolution
							? autoroutingData.preflightErrors
							: undefined,
						autoroutingPreflight: autoroutingInitial,
						onProgress: progress => {
							progressMap.set(index, {
								...structuredClone(progress),
							});
							ownedJobManager?.recordSubagentProgress(task.id, progress);
							emitProgress();
						},
						authStorage: session.authStorage,
						modelRegistry: session.modelRegistry,
						agentRegistry: session.agentRegistry,
						settings: session.settings,
						agentDir: session.getSessionAgentDir?.() ?? session.settings.getAgentDir(),
						profileAuthority: session.profileAuthority,
						inheritedServiceTier: session.serviceTier,
						...inheritedSubagentApproval(session),
						...inheritedPlanMode(session),
						...inheritedBashRestriction(session),
						contextFiles,
						skills: availableSkills,
						autoloadSkills: resolvedAutoloadSkills,
						workspaceTree: session.workspaceTree,
						promptTemplates,
						localProtocolOptions,
						parentArtifactManager,
						parentHindsightSessionState: session.getHindsightSessionState?.(),
						parentTelemetry: session.getTelemetry?.(),
						parentMcpManager: reusableParentMcpManager,
						parentEnableMcpAutoload: session.enableMcpAutoload,
						parentTaskPool: session.getTaskPool?.(),
						forkContextSeed,
					});
					this.#assertOwner();
					let capturedResult = {
						...result,
						...(forkContext ? { forkContext } : {}),
						forkContextAdvisory,
						repositoryBinding: publicRepositoryBinding(taskRepositoryBinding),
					};
					const taskSucceeded =
						capturedResult.exitCode === 0 &&
						!capturedResult.error &&
						!capturedResult.aborted &&
						!capturedResult.paused;
					if (mergeMode === "branch" && taskSucceeded) {
						try {
							this.#assertOwner();
							throwIfAborted(signal);
							const commitMsg =
								commitStyle === "ai" && session.modelRegistry
									? async (diff: string) => {
											return generateCommitMessage(
												diff,
												session.modelRegistry!,
												session.settings,
												session.getCredentialSessionId?.() ?? session.getSessionId?.() ?? undefined,
											);
										}
									: undefined;
							const commitResult = await commitToBranch(
								isolationDir,
								taskBaseline,
								task.id,
								task.description,
								commitMsg,
								this.#assertOwner,
								signal,
							);
							if (commitResult?.cleanupFailure) {
								branchWorktreeCleanupFailures.push({
									taskId: task.id,
									cleanupFailure: commitResult.cleanupFailure,
								});
							}
							if (commitResult?.branchName) {
								if (commitResult.commitSha) branchCommits.set(commitResult.branchName, commitResult.commitSha);
								safeEffectReceipt.publishedBranches ??= [];
								const published = safeEffectReceipt.publishedBranches;
								if (!published.some(entry => entry.branchName === commitResult.branchName)) {
									published.push({
										branchName: commitResult.branchName,
										...(commitResult.commitSha ? { commitSha: commitResult.commitSha } : {}),
									});
								}
							}
							const producedChanges = Boolean(commitResult?.branchName || commitResult?.nestedPatches.length);
							capturedResult = {
								...capturedResult,
								branchName: commitResult?.branchName,
								nestedPatches: commitResult?.nestedPatches,
								producedChanges,
							};
						} catch (mergeErr) {
							this.#assertOwner();
							// commitToBranch only removes the exact ref it created; never
							// force-delete a pre-existing Task branch from this catch path.
							const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
							capturedResult = { ...capturedResult, error: `Merge failed: ${msg}` };
						}
					}
					this.#assertOwner();
					try {
						const delta = await captureDeltaPatch(isolationDir, taskBaseline);
						this.#assertOwner();
						await initializeLocalRoot(localProtocolOptions);
						this.#assertOwner();
						const artifactId = validateAllocatedTaskId(task.id);
						const patchUri = `local://subagents/${artifactId}-${Snowflake.next()}.patch`;
						const patchPath = resolveLocalUrlToPath(patchUri, localProtocolOptions);
						const rootPatchBytes = Buffer.from(delta.rootPatch, "utf8");
						const recoveryBytes = Buffer.from(serializeRecoveryPatchBundle(delta), "utf8");
						await fs.mkdir(path.dirname(patchPath), { recursive: true, mode: 0o700 });
						this.#assertOwner();
						await Bun.write(patchPath, recoveryBytes);
						this.#assertOwner();
						isolatedPatchBytes.set(patchPath, rootPatchBytes);
						const producedChanges = Boolean(
							delta.rootPatch.trim() || delta.nestedPatches.length || delta.captureErrors?.length,
						);
						const recoveryRef =
							recoveryBytes.byteLength > 0
								? {
										uri: patchUri,
										sizeBytes: recoveryBytes.byteLength,
										sha256: createHash("sha256").update(recoveryBytes).digest("hex"),
										durability: "session" as const,
									}
								: undefined;
						const captureError = delta.captureErrors?.length
							? `Patch capture incomplete: ${delta.captureErrors.join("; ")}`
							: undefined;
						const resultError = captureError
							? `${capturedResult.error ? `${capturedResult.error}; ` : ""}${captureError}`
							: capturedResult.error;
						return {
							...capturedResult,
							...(resultError ? { error: resultError } : {}),
							patchPath,
							nestedPatches: delta.nestedPatches,
							producedChanges,
							recoveryRef,
						};
					} catch (patchErr) {
						const msg = patchErr instanceof Error ? patchErr.message : String(patchErr);
						const existingError = capturedResult.error ? `${capturedResult.error}; ` : "";
						return { ...capturedResult, error: `${existingError}Patch capture failed: ${msg}` };
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const assignment = task.assignment.trim();
					return {
						index,
						id: task.id,
						agent: agent.name,
						agentSource: agent.source,
						task: renderTaskAssignment(assignment, simpleMode),
						assignment,
						description: task.description,
						exitCode: 1,
						output: "",
						stderr: message,
						truncated: false,
						durationMs: Date.now() - taskStart,
						tokens: 0,
						modelOverride: effectivePatterns(index),
						routing: routeEvidenceForSynthetic(routingByIndex.get(index)),

						forkContext,
						error: message,
					};
				} finally {
					if (isolationHandle) {
						await cleanupIsolation(isolationHandle);
					}
				}
			};

			// Execute in parallel with concurrency limit
			const { results: partialResults, aborted } = await mapWithConcurrencyLimit(
				tasksWithUniqueIds,
				maxConcurrency,
				runTask,
				signal,
			);

			// Fill in skipped tasks (undefined entries from abort) with placeholder results
			const results: SingleResult[] = partialResults.map((result, index) => {
				if (result !== undefined) {
					return result;
				}
				const task = tasksWithUniqueIds[index];
				const assignment = task.assignment.trim();
				return {
					index,
					id: task.id,
					agent: agentName,
					agentSource: agent.source,
					task: renderTaskAssignment(assignment, simpleMode),
					assignment,
					description: task.description,
					exitCode: 1,
					output: "",
					stderr: "Skipped (cancelled before start)",
					truncated: false,
					durationMs: 0,
					tokens: 0,
					modelOverride: effectivePatterns(index),
					routing: routeEvidenceForSynthetic(routingByIndex.get(index)),
					error: "Cancelled before start",
					aborted: true,
					abortReason: "Cancelled before start",
				};
			});
			// Only advertise agent:// when outputs land on durable backing (file-backed
			// session artifacts or the session-lifetime durable temp root). Ephemeral
			// or failed allocation must not emit dead URIs (#3471 / #295).
			if (!hasDurableOutputBacking) {
				for (const result of results) {
					delete result.outputMeta;
					delete result.outputPath;
				}
			}

			const forkContextClonedTokens = results.reduce(
				(total, result) => total + (result.forkContext?.clonedTokens ?? 0),
				0,
			);

			// Aggregate usage from executor results (already accumulated incrementally)
			const aggregatedUsage = createUsageTotals();
			let hasAggregatedUsage = false;

			for (const result of results) {
				if (result.usage) {
					addUsageTotals(aggregatedUsage, result.usage);
					hasAggregatedUsage = true;
				}
			}

			const patchPaths: string[] = [];
			for (const result of results) {
				if (result.patchPath) {
					patchPaths.push(result.patchPath);
				}
			}

			let mergeSummary = "";
			let changesApplied: boolean | null = null;
			let hadAnyChanges = false;
			let rootPatchPhysicalApplied = false;
			let rootPatchApplyUncertain = false;
			let rootPatchTexts: string[] = [];
			let mergedBranchesForNestedPatches: Set<string> | null = null;
			let mergedBranchesForPersistence: Set<string> | null = null;
			let mergePhaseFailed = false;
			const setRecoveryAvailable = (result: SingleResult): void => {
				if (!result.recoveryRef) return;
				result.persistence = {
					outcome: "recovery_available",
					ownerWorktreeApplied: false,
					recoveryRef: result.recoveryRef,
				};
			};
			if (isIsolated && repoRoot) {
				try {
					this.#assertOwner();
					throwIfAborted(signal);
					if (mergeMode === "branch") {
						// Branch mode: merge task branches sequentially
						const branchEntries = results
							.filter(r => r.branchName && r.exitCode === 0 && !r.error && !r.aborted && !r.paused)
							.map(r => ({
								branchName: r.branchName!,
								commitSha: branchCommits.get(r.branchName!),
								taskId: r.id,
								description: r.description,
							}));

						if (branchEntries.length === 0) {
							changesApplied = true;
							hadAnyChanges = false;
							const branchErrors = results
								.map(result => result.error)
								.filter((error): error is string => Boolean(error));
							mergeSummary =
								branchErrors.length > 0
									? `\n\n<system-notification>No branches were applied.</system-notification>${frameMergeDiagnostics([`Branch error diagnostics:\n${branchErrors.join("; ")}`])}`
									: "\n\nNo changes to apply.";
						} else {
							this.#assertOwner();
							throwIfAborted(signal);
							const mergeResult = await mergeTaskBranches(repoRoot, branchEntries, this.#assertOwner, signal);
							const restoreConflict = mergeResult.restoreConflict;
							safeEffectReceipt.appliedBranches = [...mergeResult.merged];
							safeEffectReceipt.failedBranches = [...mergeResult.failed];
							if (mergeResult.stashUnverified) {
								safeEffectReceipt.stashUnverified = {
									marker: mergeResult.stashUnverified.marker,
									...(mergeResult.stashUnverified.oid ? { oid: mergeResult.stashUnverified.oid } : {}),
								};
							}
							if (mergeResult.stashRestore) {
								safeEffectReceipt.stashRestore = {
									applied: mergeResult.stashRestore.applied,
									dropped: mergeResult.stashRestore.dropped,
									failed: Boolean(restoreConflict || !mergeResult.stashRestore.applied),
									...(mergeResult.stashRestore.cleanupFailure ? { cleanupUnconfirmed: true } : {}),
									...(mergeResult.stashRestore.preserved
										? {
												preserved: {
													oid: mergeResult.stashRestore.preserved.oid,
													message: mergeResult.stashRestore.preserved.message,
												},
											}
										: {}),
								};
							} else if (restoreConflict || mergeResult.stashPreserved) {
								safeEffectReceipt.stashRestore = {
									applied: Boolean(!restoreConflict && mergeResult.stashPreserved),
									dropped: false,
									failed: Boolean(restoreConflict),
									...(mergeResult.stashPreserved
										? {
												preserved: {
													oid: mergeResult.stashPreserved.oid,
													message: mergeResult.stashPreserved.message,
												},
											}
										: {}),
								};
							}
							const stashCleanupFailure = mergeResult.stashRestore?.cleanupFailure;
							const preservedStash = mergeResult.stashPreserved;
							const mergeDiagnostics: string[] = [];
							const preservedPart =
								preservedStash && !restoreConflict
									? stashCleanupFailure
										? `\n\nStash entry preserved: ${preservedStash.oid} (${preservedStash.message}). The stash was already applied, but cleanup was not confirmed. Do not re-apply this entry; verify this exact OID in the stash list and remove it manually only after verifying the restored changes.`
										: `\n\nStash entry preserved: ${preservedStash.oid} (${preservedStash.message}). Verify this exact OID in the stash list; remove it manually only after verifying the restored changes.`
									: "";
							if (preservedStash && !restoreConflict && stashCleanupFailure) {
								mergeDiagnostics.push(`Stash cleanup diagnostics:\n${stashCleanupFailure}`);
							}
							const mergedBranchNames = new Set(
								mergeResult.merged.filter(branchName => !mergeResult.failed.includes(branchName)),
							);
							// A cherry-picked commit stays applied even when stash restoration
							// conflicts or ownership is lost afterward. Nested patches remain
							// gated until their own apply and verification proof succeeds.
							mergedBranchesForPersistence = mergedBranchNames;
							mergedBranchesForNestedPatches = restoreConflict ? new Set() : mergedBranchNames;
							changesApplied = mergeResult.failed.length === 0 && !restoreConflict;
							hadAnyChanges = changesApplied && mergeResult.merged.length > 0;

							if (changesApplied) {
								mergeSummary =
									(hadAnyChanges
										? `\n\nMerged ${mergeResult.merged.length} branch${mergeResult.merged.length === 1 ? "" : "es"}: ${mergeResult.merged.join(", ")}`
										: "\n\nNo changes to apply.") +
									preservedPart +
									frameMergeDiagnostics(mergeDiagnostics);
							} else {
								const summaryLines: string[] = [
									mergeResult.failed.length === 0 && !mergeResult.conflict
										? "Branch merge applied; stash restoration needs manual resolution."
										: "Branch merge failed.",
								];
								if (mergeResult.merged.length > 0) {
									summaryLines.push(`Merged: ${mergeResult.merged.join(", ")}.`);
								}
								if (mergeResult.failed.length > 0) {
									summaryLines.push(`Failed: ${mergeResult.failed.join(", ")}.`);
								}
								if (mergeResult.conflict) {
									if (mergeResult.stashUnverified) {
										summaryLines.push(
											"Conflict: stash push did not complete cleanly; no task branches were cherry-picked.",
										);
										const oid = mergeResult.stashUnverified.oid
											? `; stash OID: ${mergeResult.stashUnverified.oid}`
											: "";
										summaryLines.push(`Recovery marker: ${mergeResult.stashUnverified.marker}${oid}.`);
									} else {
										summaryLines.push(
											"Conflict: task branch application did not complete cleanly. Inspect the worktree and resolve conflicts before retrying.",
										);
									}
									mergeDiagnostics.push(`Merge conflict diagnostics:\n${mergeResult.conflict}`);
								}
								if (restoreConflict) {
									const preserved = mergeResult.stashPreserved ?? mergeResult.stashRestore?.preserved;
									const stashRef = preserved
										? `${preserved.oid} (${preserved.message})`
										: "the preserved stash entry";
									summaryLines.push(
										`Stash restore conflict: restoration was not confirmed; changes may be partially applied. Your saved changes remain in stash ${stashRef}. Inspect \`git status\` and the index, verify this exact OID in the stash list, and resolve conflicts before retrying. Do not blindly re-apply the stash.`,
									);
									if (!mergeResult.conflict?.includes(restoreConflict)) {
										mergeDiagnostics.push(`Stash restore diagnostics:\n${restoreConflict}`);
									}
								}
								const skippedNestedTaskIds = restoreConflict
									? results
											.filter(result =>
												Boolean(
													result.branchName &&
														mergedBranchNames.has(result.branchName) &&
														result.nestedPatches?.length,
												),
											)
											.map(result => result.id)
									: [];
								if (skippedNestedTaskIds.length > 0) {
									summaryLines.push(
										`Nested repository patches not applied (recovery-only): ${skippedNestedTaskIds.join(", ")}.`,
									);
								}
								if (mergeResult.failed.length > 0) {
									summaryLines.push("Unmerged branches remain for manual resolution.");
								}
								mergeSummary = `\n\n<system-notification>${summaryLines.join("\n")}${preservedPart}</system-notification>${frameMergeDiagnostics(mergeDiagnostics)}`;
							}
						}

						for (const result of results) {
							const hasChanges = Boolean(
								result.branchName || result.nestedPatches?.length || result.recoveryRef,
							);
							if (!hasChanges) {
								if (result.exitCode === 0 && !result.error && !result.aborted && !result.paused) {
									result.persistence = { outcome: "no_changes", ownerWorktreeApplied: true };
								}
								continue;
							}
							const branchApplied = Boolean(
								result.branchName &&
									mergedBranchesForPersistence?.has(result.branchName) &&
									result.exitCode === 0 &&
									!result.error &&
									!result.aborted &&
									!result.paused,
							);
							// A branch with nested patches is only fully applied after the nested
							// block below applies and verifies them. Until then it stays recovery-only.
							if (branchApplied && !result.nestedPatches?.length) {
								result.persistence = {
									outcome: "applied",
									ownerWorktreeApplied: true,
									recoveryRef: result.recoveryRef,
								};
							} else {
								setRecoveryAvailable(result);
							}
						}

						// Separate temporary branch cleanup from confirmed application
						// receipts: cleanup failure or cancellation must not downgrade
						// branches that already applied, and only remaining refs are
						// reported for manual removal.
						if (changesApplied && branchEntries.length > 0) {
							let cleanup: TaskBranchCleanupResult | undefined;
							let cleanupError: string | undefined;
							try {
								cleanup = await cleanupTaskBranches(repoRoot, branchEntries, this.#assertOwner, signal);
							} catch (err) {
								cleanupError = err instanceof Error ? err.message : String(err);
							}
							const remaining = cleanup?.preserved ?? [];
							const removed = new Set(cleanup?.removed ?? []);
							if (removed.size > 0 && safeEffectReceipt.publishedBranches) {
								safeEffectReceipt.publishedBranches = safeEffectReceipt.publishedBranches.filter(
									entry => !removed.has(entry.branchName),
								);
							}
							if (remaining.length > 0) {
								const reasons = new Map(remaining.map(entry => [entry.branchName, entry.reason]));
								const published = safeEffectReceipt.publishedBranches ?? [];
								const tracked = new Set(published.map(entry => entry.branchName));
								safeEffectReceipt.publishedBranches = [
									...published.map(entry => {
										const reason = reasons.get(entry.branchName);
										return reason ? { ...entry, reason: safeBranchCleanupReason(reason) } : entry;
									}),
									...remaining
										.filter(entry => !tracked.has(entry.branchName))
										.map(entry => ({
											branchName: entry.branchName,
											reason: safeBranchCleanupReason(entry.reason),
										})),
								];
								const refs = remaining
									.map(entry => `${entry.branchName} (${safeBranchCleanupReason(entry.reason)})`)
									.join(", ");
								mergeSummary += `\n\n<system-notification>Applied task branches remain in the repository because cleanup did not remove them: ${refs}.</system-notification>`;
							} else if (cleanupError) {
								if (safeEffectReceipt.publishedBranches?.length) {
									safeEffectReceipt.publishedBranches = safeEffectReceipt.publishedBranches.map(entry =>
										entry.reason ? entry : { ...entry, reason: "branch ref cleanup failed" },
									);
								}
								mergeSummary += `\n\n<system-notification>Applied task branches were persisted but temporary branch cleanup failed. Remaining temporary branch refs may require manual removal.</system-notification>${frameMergeDiagnostics([`Branch cleanup diagnostics:\n${cleanupError}`])}`;
							}
						}
						if (branchWorktreeCleanupFailures.length > 0) {
							const taskIds = branchWorktreeCleanupFailures.map(entry => entry.taskId).join(", ");
							mergeSummary += `\n\n<system-notification>Temporary task branch worktree cleanup failed after branch publication for: ${taskIds}.</system-notification>${frameMergeDiagnostics(
								branchWorktreeCleanupFailures.map(entry => `${entry.taskId}: ${entry.cleanupFailure}`),
							)}`;
						}
					} else {
						// Patch mode: combine and apply only successful task patches. Failed/interrupted patches remain recovery-only.
						const successfulPatchResults = results.filter(
							result => result.exitCode === 0 && !result.error && !result.aborted && !result.paused,
						);
						const patchesInOrder = successfulPatchResults
							.map(result => result.patchPath)
							.filter(Boolean) as string[];
						const missingPatch = successfulPatchResults.some(result => !result.patchPath);
						if (missingPatch) {
							changesApplied = false;
							hadAnyChanges = false;
						} else {
							const patchStats = patchesInOrder.map(patchPath => ({
								patchPath,
								size: isolatedPatchBytes.get(patchPath)?.byteLength ?? -1,
							}));
							if (patchStats.some(patch => patch.size < 0)) {
								throw new Error("Captured isolated patch bytes are unavailable");
							}
							const nonEmptyPatches = patchStats.filter(patch => patch.size > 0).map(patch => patch.patchPath);
							if (nonEmptyPatches.length === 0) {
								changesApplied = true;
								hadAnyChanges = false;
							} else {
								rootPatchTexts = nonEmptyPatches.map(patchPath =>
									isolatedPatchBytes.get(patchPath)!.toString("utf8"),
								);
								const combinedPatch = rootPatchTexts
									.map(text => (text.endsWith("\n") ? text : `${text}\n`))
									.join("");
								if (!combinedPatch.trim()) {
									changesApplied = true;
									hadAnyChanges = false;
								} else {
									throwIfAborted(signal);
									changesApplied = await git.patch.canApplyText(repoRoot, combinedPatch);
									if (changesApplied) {
										this.#assertOwner();
										throwIfAborted(signal);
										let rootPatchEffectStarted = false;
										try {
											await git.patch.applyText(repoRoot, combinedPatch, {
												assertOwner: this.#assertOwner,
												signal,
												onEffectStart: () => {
													rootPatchEffectStarted = true;
												},
											});
											rootPatchPhysicalApplied = true;
											hadAnyChanges = true;
											// Keep the physical effect visible even if post-apply proof throws or
											// later ownership loss occurs before verification completes.
											safeEffectReceipt.rootPatches = { outcome: "applied_unverified", hadChanges: true };
										} catch {
											changesApplied = false;
											hadAnyChanges = false;
											if (rootPatchEffectStarted) {
												rootPatchApplyUncertain = true;
												safeEffectReceipt.rootPatches = { outcome: "apply_uncertain" };
											} else {
												safeEffectReceipt.rootPatches = { outcome: "not_applied" };
											}
											this.#assertOwner();
											throwIfAborted(signal);
										}
									} else {
										safeEffectReceipt.rootPatches = { outcome: "not_applied" };
									}
								}
							}
						}

						if (changesApplied && rootPatchTexts.length > 0 && baseline) {
							changesApplied = await verifyRootPatchesApplied(repoRoot, baseline, rootPatchTexts);
						}
						safeEffectReceipt.rootPatches = rootPatchPhysicalApplied
							? changesApplied
								? { outcome: "applied", hadChanges: hadAnyChanges }
								: { outcome: "applied_unverified", hadChanges: hadAnyChanges }
							: rootPatchApplyUncertain
								? { outcome: "apply_uncertain" }
								: changesApplied
									? { outcome: "applied", hadChanges: hadAnyChanges }
									: { outcome: "not_applied" };

						for (const result of results) {
							const patchBytes = result.patchPath ? isolatedPatchBytes.get(result.patchPath) : undefined;
							const hasChanges = Boolean(
								patchBytes?.toString("utf8").trim() ||
									(result.nestedPatches && result.nestedPatches.length > 0) ||
									result.recoveryRef,
							);
							if (!hasChanges) {
								if (result.exitCode === 0 && !result.error && !result.aborted && !result.paused) {
									result.persistence = {
										outcome: "no_changes",
										ownerWorktreeApplied: true,
									};
								}
								continue;
							}
							if (
								changesApplied &&
								patchBytes &&
								result.exitCode === 0 &&
								!result.error &&
								!result.aborted &&
								!result.paused
							) {
								result.persistence = {
									outcome: "applied",
									ownerWorktreeApplied: true,
									recoveryRef: result.recoveryRef,
								};
							} else {
								result.persistence = {
									outcome: "recovery_available",
									ownerWorktreeApplied: false,
									recoveryRef: result.recoveryRef,
								};
							}
						}

						if (changesApplied) {
							mergeSummary = hadAnyChanges ? "\n\nApplied patches: yes" : "\n\nNo changes to apply.";
						} else {
							const notification = rootPatchPhysicalApplied
								? "<system-notification>Patches were applied but verification failed; check the owner worktree before retrying. Affected tasks remain recovery-only.</system-notification>"
								: rootPatchApplyUncertain
									? "<system-notification>Patch application did not finish cleanly; changes may remain in the owner worktree. Inspect the worktree before retrying. Affected tasks remain recovery-only.</system-notification>"
									: "<system-notification>Patches were not applied and must be handled manually.</system-notification>";
							const patchList =
								patchPaths.length > 0
									? `\n\nPatch artifacts: ${patchPaths.length} preserved for internal merge recovery.`
									: "";
							mergeSummary = `\n\n${notification}${patchList}`;
						}
					}
				} catch (mergeErr) {
					const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
					changesApplied = false;
					hadAnyChanges = false;
					mergePhaseFailed = true;
					for (const result of results) {
						if (result.producedChanges || result.recoveryRef || result.nestedPatches?.length) {
							setRecoveryAvailable(result);
						}
					}
					mergeSummary = `\n\n<system-notification>Merge phase failed. Task outputs are preserved. Check the worktree for partially applied changes before retrying.</system-notification>${frameMergeDiagnostics([`Merge phase diagnostics:\n${msg}`])}`;
				}
			}

			// Apply nested repo patches (separate from parent git)
			if (isIsolated && repoRoot && !mergePhaseFailed && (mergeMode === "branch" || changesApplied !== false)) {
				const allNestedPatches = results
					.filter(r => {
						if (
							!r.nestedPatches ||
							r.nestedPatches.length === 0 ||
							r.exitCode !== 0 ||
							r.error ||
							r.aborted ||
							r.paused
						) {
							return false;
						}
						if (mergeMode !== "branch") {
							return true;
						}
						if (!r.branchName) {
							return true;
						}
						if (!mergedBranchesForNestedPatches) {
							return false;
						}
						return mergedBranchesForNestedPatches.has(r.branchName);
					})
					.flatMap(r => r.nestedPatches!);
				if (allNestedPatches.length > 0) {
					let nestedApplyCompleted = false;
					try {
						this.#assertOwner();
						throwIfAborted(signal);
						await applyNestedPatches(repoRoot, allNestedPatches, this.#assertOwner, signal);
						nestedApplyCompleted = true;
						if (!baseline || !(await verifyNestedPatchesApplied(repoRoot, baseline, allNestedPatches))) {
							throw new Error("Nested repository persistence proof failed");
						}
						safeEffectReceipt.nestedPatches = { outcome: "applied" };
						for (const result of results) {
							const rootApplied =
								mergeMode !== "branch"
									? changesApplied !== false
									: !result.branchName || Boolean(mergedBranchesForNestedPatches?.has(result.branchName));
							if (
								result.nestedPatches?.length &&
								result.exitCode === 0 &&
								!result.error &&
								!result.aborted &&
								!result.paused &&
								rootApplied
							) {
								result.persistence = {
									outcome: "applied",
									ownerWorktreeApplied: true,
									recoveryRef: result.recoveryRef,
								};
							}
						}
					} catch (nestedErr) {
						changesApplied = false;
						const rollbackFailed = nestedApplyCompleted
							? undefined
							: nestedErr instanceof NestedPatchApplyError && nestedErr.rollbackFailures.length > 0
								? [...nestedErr.rollbackFailures]
								: undefined;
						const nestedReceipt: NonNullable<TaskSafeEffectReceipt["nestedPatches"]> = nestedApplyCompleted
							? { outcome: "applied_unverified" }
							: rollbackFailed
								? { outcome: "rollback_failed", rollbackFailed }
								: { outcome: "not_applied" };
						safeEffectReceipt.nestedPatches = nestedReceipt;
						const nestedOutcome = nestedReceipt.outcome;
						for (const result of results) {
							if (result.nestedPatches?.length) setRecoveryAvailable(result);
						}
						const nestedNotification =
							nestedOutcome === "rollback_failed"
								? "Some nested repository patch rollback failed; changes may remain in the owner worktree and affected tasks remain recovery-only."
								: nestedOutcome === "applied_unverified"
									? "Some nested repository patches were applied but verification failed; check the owner worktree before retrying. Affected tasks remain recovery-only."
									: "Some nested repository patches failed to apply; affected tasks remain recovery-only.";
						mergeSummary += `\n\n<system-notification>${nestedNotification}</system-notification>`;
						this.#assertOwner();
						if (signal?.aborted) mergeSummary += "\nOperation aborted";
					}
				}
			}

			// Build final output - match plugin format
			const totalDuration = Date.now() - startTime;
			const receipts = results.map(buildTaskReceipt);
			const cancelledCount = receipts.filter(r => r.status === "aborted").length;
			const successCount = receipts.filter(r => r.status === "completed").length;
			const roiSummary = buildTaskRoiSummary(receipts);
			const roiReconciliation = executionOverrides?.suppressRoiReconciliation
				? undefined
				: reconcileSpawnRoi(params.spawnPlan, receipts);
			const summaries = receipts.map(r => {
				const status = r.status === "merge_failed" ? "merge failed" : r.status;
				return {
					agent: r.agent,
					status,
					id: r.id,
					synopsis: r.preview,
					outputUri: r.outputRef?.uri,
					meta: r.outputRef
						? {
								lineCount: r.outputRef.lineCount,
								charSize: formatBytes(r.outputRef.sizeBytes),
							}
						: undefined,
					routing: projectRoutingForSummary(r.routing),
				};
			});

			const summary = prompt.render(taskSummaryTemplate, {
				successCount,
				totalCount: results.length,
				cancelledCount,
				hasCancelledNote: aborted && cancelledCount > 0,
				duration: formatDuration(totalDuration),
				summaries,
				agentName,
				mergeSummary,
			});

			// Session-lifetime durable dirs must outlive this return so parent +
			// same-session descendants can resolve agent://. Do not rm them here.

			const details: TaskToolDetails = {
				projectAgentsDir,
				results: receipts,
				totalDurationMs: totalDuration,
				usage: hasAggregatedUsage ? aggregatedUsage : undefined,
				usageCostBreakdownComplete:
					hasAggregatedUsage && hasCompleteAggregateUsageCostBreakdown(results) ? true : undefined,
				forkContextClonedTokens: forkContextClonedTokens > 0 ? forkContextClonedTokens : undefined,
				roiSummary,
				roiReconciliation,
			};
			assertNoRawTaskFields(details, "task.return.details");
			successResult = {
				content: [{ type: "text", text: summary }],
				details,
			};
		} catch (err) {
			const ownershipReceipt = formatOwnershipLossReceipt(err, safeEffectReceipt);
			const failureText = ownershipReceipt
				? `Task execution failed: ${ownershipReceipt}`
				: `Task execution failed: ${err}`;
			return {
				content: [{ type: "text", text: failureText }],
				details: {
					projectAgentsDir,
					results: [],
					totalDurationMs: Date.now() - startTime,
				},
			};
		}
		try {
			this.#assertOwner();
		} catch (err) {
			const ownershipReceipt = formatOwnershipLossReceipt(err, safeEffectReceipt);
			if (ownershipReceipt) throw new ToolError(ownershipReceipt);
			throw err;
		}
		return successResult;
	}
}
