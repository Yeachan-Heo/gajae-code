/**
 * In-process execution for subagents.
 *
 * Runs each subagent on the main thread and forwards AgentEvents for progress tracking.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import type {
	AgentEvent,
	AgentIdentity,
	AgentMessage,
	AgentTelemetryConfig,
	ThinkingLevel,
} from "@gajae-code/agent-core";
import { recordHandoff, resolveTelemetry } from "@gajae-code/agent-core";
import { estimateMessageTokensHeuristic } from "@gajae-code/agent-core/compaction";
import {
	type AssistantMessage,
	type ImageContent,
	isFastModeEffectiveForProvider,
	type Message,
	type Model,
	modelSupportsServiceTier,
	type ServiceTier,
} from "@gajae-code/ai/core";
import {
	classifyFallbackTrigger,
	type TransportFailureFacts,
	transportFailureFacts,
} from "@gajae-code/ai/utils/fallback-transport";
import { type JsonSchemaValidationIssue, validateJsonSchemaValue } from "@gajae-code/ai/utils/schema";
import * as canonicalSdk from "@gajae-code/coding-agent/sdk";
import { logger, prompt, resolveEquivalentPath, untilAborted } from "@gajae-code/utils";
import { AsyncJobManager } from "../async";
import { AUTOROUTING_SELECTOR_MAX_LENGTH, type AutoroutingReasonCode } from "../config/autorouting-contract";
import type { ModelProfileOwnershipMarker } from "../config/model-profile-ownership";
import { ModelRegistry } from "../config/model-registry";
import {
	formatModelString,
	isExplicitProviderModelOverride,
	refreshMissingQualifiedModelProviders,
	resolveModelOverrideWithAuthFallback,
} from "../config/model-resolver";
import type { PromptTemplate } from "../config/prompt-templates";
import { Settings } from "../config/settings";
import { SETTINGS_SCHEMA, type SettingPath } from "../config/settings-schema";
import { runExtensionCompact, runExtensionSetModel } from "../extensibility/extensions/compact-handler";
import { getSessionSlashCommands } from "../extensibility/extensions/get-commands-handler";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import { buildAgentSubskillInjection, renderAgentPromptAdditions } from "../extensibility/gjc-plugins";
import { buildSkillPromptMessage, type Skill } from "../extensibility/skills";
import { sessionRoot } from "../gjc-runtime/session-layout";
import type { HindsightSessionState } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import type { PlanModeState } from "../plan-mode/state";
import subagentSystemPromptTemplate from "../prompts/system/subagent-system-prompt.md" with { type: "text" };
import subagentUserPromptTemplate from "../prompts/system/subagent-user-prompt.md" with { type: "text" };
import submitReminderTemplate from "../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import { AgentRegistry } from "../registry/agent-registry";
import { discoverAuthStorage } from "../sdk";
import { availableTaskAgentId } from "../sdk/agent-registration";
import type { AgentSession, AgentSessionEvent, ForkContextSeed } from "../session/agent-session";
import type { ArtifactManager } from "../session/artifacts";
import type { AuthStorage } from "../session/auth-storage";
import type { ClientBridge } from "../session/client-bridge";
import { type HostSessionStorage, resolveConfiguredHostSessionStorageModule } from "../session/host-session-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";
import { type SessionArtifactPublication, SessionManager, type SessionMemoryMode } from "../session/session-manager";
import { FileSessionStorage, type SessionStorage } from "../session/session-storage";
import { truncateTail } from "../session/streaming-output";
import { isCanonicalGjcWorkflowSkillFilesystemAlias } from "../skill-state/canonical-skills";
// Ensure mandatory subagent result extraction is available even when a session is mocked.
import "../tools/yield";
import type { ContextFileEntry } from "../tools";
import type { BashRestrictionProfile } from "../tools/bash-allowed-prefixes";
import type { ConfineNetworkMode } from "../tools/confine-sandbox";
import { jtdToJsonSchema, normalizeSchema } from "../tools/jtd-to-json-schema";
import { mergeReportMetric, type ReportMetricDetails } from "../tools/report-metric";
import type { ReportFindingDetails } from "../tools/review";
import { ToolAbortError } from "../tools/tool-errors";
import { directoryEscapesWorkspace } from "../tools/workspace-confine";
import type { EventBus } from "../utils/event-bus";
import { buildNamedToolChoiceResult } from "../utils/tool-choice";
import type { WorkspaceTree } from "../workspace-tree";
import { validateAllocatedTaskId } from "./id";
import { classifyProviderRetryFromTransport, providerNameFromModel } from "./provider-retry-status";
import { containSubagentRoleBody } from "./role-body";
import { subprocessToolRegistry } from "./subprocess-tool-registry";
import type { SessionTaskPool } from "./task-pool";
import { persistTaskTokenLog, taskTokenLogFromUsage } from "./token-log";
import {
	type AgentDefinition,
	type AgentProgress,
	type AgentSource,
	type AutoroutingAttempt,
	type AutoroutingAttemptCode,
	type AutoroutingPreflightFailure,
	assertRoutingEvidenceInvariant,
	createLocalErrorSummary,
	createSetupFailureSummary,
	hasCompleteUsageCostBreakdown,
	isAssistantLocalErrorKind,
	type LocalErrorSummary,
	MAX_OUTPUT_BYTES,
	MAX_OUTPUT_LINES,
	type ModelSubstitutionWarning,
	type ReviewFindingsArtifactRef,
	type SetupFailureSummary,
	type SingleResult,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	type TaskRoutingEvidence,
	type TaskToolDetails,
} from "./types";

export type { AutoroutingPreflightFailure } from "./types";

import { type ExecutorExecutionMode, resolveUltragoalRedTeamActivation } from "./ultragoal-redteam-activation";

/** Agent event types to forward for progress tracking. */
const agentEventTypes = new Set<AgentEvent["type"]>([
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

const providerStreamingUpdateTypes = new Set<string>([
	"text_start",
	"text_delta",
	"text_end",
	"thinking_start",
	"thinking_delta",
	"thinking_end",
	"reasoning_summary_start",
	"reasoning_summary_delta",
	"reasoning_summary_end",
	"toolcall_start",
	"toolcall_delta",
	"toolcall_end",
]);

const isAgentEvent = (event: AgentSessionEvent): event is AgentEvent =>
	agentEventTypes.has(event.type as AgentEvent["type"]);

function normalizeModelPatterns(value: string | string[] | undefined): string[] {
	if (!value) return [];
	if (Array.isArray(value)) {
		return value.map(entry => entry.trim()).filter(Boolean);
	}
	return value
		.split(",")
		.map(entry => entry.trim())
		.filter(Boolean);
}

function getSubagentCanonicalScope(parentSessionId: string | undefined, subagentId: string): string | undefined {
	if (!parentSessionId) return undefined;
	return JSON.stringify(["subagent-canonical", parentSessionId, subagentId]);
}

function renderIrcPeerRoster(agentRegistry: AgentRegistry, selfId: string): string {
	const peers = agentRegistry
		.list()
		.filter(ref => ref.id !== selfId && (ref.status === "running" || ref.status === "idle"));
	if (peers.length === 0) return "- (no other live agents)";
	return peers.map(peer => `- \`${peer.id}\` — ${peer.displayName} (${peer.kind}, ${peer.status})`).join("\n");
}

function getReportFindingKey(value: unknown): string | null {
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	const title = typeof record.title === "string" ? record.title : null;
	const filePath = typeof record.file_path === "string" ? record.file_path : null;
	const lineStart = typeof record.line_start === "number" ? record.line_start : null;
	const lineEnd = typeof record.line_end === "number" ? record.line_end : null;
	const priority = typeof record.priority === "string" ? record.priority : null;
	if (!title || !filePath || lineStart === null || lineEnd === null) {
		return null;
	}
	return `${filePath}:${lineStart}:${lineEnd}:${priority ?? ""}:${title}`;
}

const FORK_CONTEXT_MINIMUM_RESERVED_OUTPUT_TOKENS = 4_096;
const FORK_CONTEXT_FIXED_PROMPT_AND_TOOL_OVERHEAD_TOKENS = 4_096;

export function trimForkContextSeedForModel(seed: ForkContextSeed, model: Model | undefined): ForkContextSeed {
	const contextWindow = model?.contextWindow;
	if (!contextWindow || contextWindow <= 0) return seed;
	const reservedOutputTokens = Math.max(
		FORK_CONTEXT_MINIMUM_RESERVED_OUTPUT_TOKENS,
		model && Number.isFinite(model.maxTokens) ? Math.max(0, Math.trunc(model.maxTokens)) : 0,
	);
	const ceiling = Math.max(
		0,
		Math.trunc(contextWindow) - reservedOutputTokens - FORK_CONTEXT_FIXED_PROMPT_AND_TOOL_OVERHEAD_TOKENS,
	);
	const maxTokens = Math.min(seed.metadata.maxTokens, ceiling);
	const skippedReasons = { ...seed.metadata.skippedReasons };
	let skippedMessages = seed.metadata.skippedMessages;
	let approximateTokens = 0;
	const messages: Message[] = [];
	for (let i = seed.messages.length - 1; i >= 0; i--) {
		const message = seed.messages[i]!;
		const tokens = estimateMessageTokensHeuristic(message);
		if (maxTokens <= 0 || approximateTokens + tokens > maxTokens) {
			skippedMessages++;
			skippedReasons["child-context-ceiling"] = (skippedReasons["child-context-ceiling"] ?? 0) + 1;
			continue;
		}
		messages.unshift(message);
		approximateTokens += tokens;
	}
	return {
		...seed,
		messages,
		agentMessages: messages.map(message => structuredClone(message) as AgentMessage),
		metadata: {
			...seed.metadata,
			includedMessages: messages.length,
			skippedMessages,
			approximateTokens,
			maxTokens,
			skippedReasons,
		},
	};
}

/**
 * A repository agent may preload an ordinary skill. Bundled workflow names stay
 * on the interactive skill path. User and bundled agents still preload those names.
 */
export function projectAgentMayPreloadSkill(source: AgentSource, skillName: string): boolean {
	return source !== "project" || !isCanonicalGjcWorkflowSkillFilesystemAlias(skillName);
}

/**
 * Not an approved command word. Paired with the read-only profile, a quoted
 * form of this word is rejected too. An empty overlap must stay distinct from
 * an unrestricted child, which has no profile and no prefixes.
 */
const CHILD_BASH_EMPTY_OVERLAP_PREFIX = ";";

function normalizedBashPrefixes(prefixes: readonly string[] | undefined): string[] {
	const unique: string[] = [];
	for (const prefix of prefixes ?? []) {
		const trimmed = prefix.trim();
		if (trimmed.length === 0 || unique.includes(trimmed)) continue;
		unique.push(trimmed);
	}
	return unique;
}

function bashPrefixWords(prefix: string): string[] {
	return prefix
		.trim()
		.split(/\s+/u)
		.filter(word => word.length > 0);
}

/** True when every command matched by `specific` is also matched by `broader`. */
function bashPrefixCovers(broader: string, specific: string): boolean {
	const left = bashPrefixWords(broader);
	const right = bashPrefixWords(specific);
	if (left.length === 0 || left.length > right.length) return false;
	return left.every((word, index) => word === right[index]);
}

/**
 * Bash posture for a task child. An unrestricted parent keeps the child agent's
 * allowlist. A restricted parent is copied, and a child allowlist can only narrow it.
 * An empty overlap is read-only with a prefix the bash gate cannot approve.
 */
export function resolveChildBashRestriction(input: {
	parentProfile?: BashRestrictionProfile;
	parentPrefixes?: readonly string[];
	childPrefixes?: readonly string[];
}): { bashRestrictionProfile?: BashRestrictionProfile; bashAllowedPrefixes?: string[] } {
	const parentPrefixes = normalizedBashPrefixes(input.parentPrefixes);
	const childPrefixes = normalizedBashPrefixes(input.childPrefixes);
	if (input.parentProfile === undefined && parentPrefixes.length === 0) {
		return childPrefixes.length > 0 ? { bashAllowedPrefixes: childPrefixes } : {};
	}
	let bashAllowedPrefixes: string[] | undefined;
	if (parentPrefixes.length === 0) {
		bashAllowedPrefixes = childPrefixes.length > 0 ? childPrefixes : undefined;
	} else if (childPrefixes.length === 0) {
		bashAllowedPrefixes = parentPrefixes;
	} else {
		const merged: string[] = [];
		for (const parentPrefix of parentPrefixes) {
			for (const childPrefix of childPrefixes) {
				if (bashPrefixCovers(childPrefix, parentPrefix)) merged.push(parentPrefix);
				else if (bashPrefixCovers(parentPrefix, childPrefix)) merged.push(childPrefix);
			}
		}
		const unique = normalizedBashPrefixes(merged);
		if (unique.length === 0) {
			return {
				bashRestrictionProfile: "read-only",
				bashAllowedPrefixes: [CHILD_BASH_EMPTY_OVERLAP_PREFIX],
			};
		}
		bashAllowedPrefixes = unique;
	}
	return {
		...(input.parentProfile ? { bashRestrictionProfile: input.parentProfile } : {}),
		...(bashAllowedPrefixes ? { bashAllowedPrefixes } : {}),
	};
}

/** Options for subagent execution */
export interface ExecutorOptions {
	cwd: string;
	worktree?: string;
	parentFilesystemRoot?: string;
	/** The parent session's confined network mode; a confined task child inherits it. */
	parentConfineNetworkMode?: ConfineNetworkMode;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	/**
	 * Typed executor execution mode. When set, overrides assignment-text heuristics
	 * for ultragoal red-team prompt injection (#2698 / #2456).
	 */
	executionMode?: ExecutorExecutionMode;
	context?: string;
	description?: string;
	routing?: TaskRoutingEvidence;
	/** Ordered, normalized autorouting candidates for the cross-phase preflight ledger. */
	autoroutingCandidates?: string[];
	autoroutingSkips?: Array<{ selector: string; code: AutoroutingReasonCode }>;
	autoroutingPreflightErrors?: Map<string, unknown>;
	autoroutingPreflight?: boolean;
	autoroutingAttemptId?: string;
	preflightProbe?: boolean;
	preflightDurable?: boolean;
	preflightFenceCallback?: () => void;

	index: number;
	id: string;
	modelOverride?: string | string[];
	/** Require this exact provider/model before prompt dispatch and for all maintenance calls. */
	requiredModel?: string;
	runMode?: "initial" | "resume" | "message";
	resumeMessage?: string;
	subagentId?: string;
	/**
	 * Active model selector of the parent session, used as an auth-aware fallback
	 * if the resolved subagent model has no working credentials. See #985.
	 */
	parentActiveModelPattern?: string;
	/**
	 * Whether the live parent session has an active model profile. When set,
	 * persisted `task.agentModelOverrides` may resolve through preset-equivalent
	 * aliases (bare profile aliases re-resolve to an equivalent provider variant).
	 * Manual/direct parents (no active profile) keep exact resolution.
	 */
	parentActiveModelProfile?: string;
	/** Parent session's model profile ownership marker for propagating to subagent sessions. */
	parentModelProfileOwnershipMarker?: ModelProfileOwnershipMarker;
	parentSessionId?: string;
	parentCredentialSessionId?: string;
	thinkingLevel?: ThinkingLevel;
	outputSchema?: unknown;
	/** Parent task recursion depth (0 = top-level, 1 = first child, etc.) */
	taskDepth?: number;
	enableLsp?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	sessionFile?: string | null;
	persistArtifacts?: boolean;
	artifactsDir?: string;
	/**
	 * Re-proves the launching owner before publishing direct output files.
	 * Explicit paths bypass managed binding, so a path retired during execution
	 * must fail before its body or metadata sidecar is written.
	 */
	assertOwner?: () => void;
	/** Path to parent conversation context file */
	contextFile?: string;
	/** Whether the parent runtime actually exposes IRC coordination. */
	ircAvailable?: boolean;
	eventBus?: EventBus;
	contextFiles?: ContextFileEntry[];
	skills?: Skill[];
	promptTemplates?: PromptTemplate[];
	workspaceTree?: WorkspaceTree;
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	/** Parent session's selected agent directory and immutable resolver-owned authority. */
	agentDir?: string;
	profileAuthority?: "default" | "custom";
	/** Parent session's registry; shared by child sessions for IRC routing and roster visibility. */
	agentRegistry?: AgentRegistry;
	/**
	 * Parent service-tier intent captured when the child is spawned. Used when
	 * `task.serviceTier === "inherit"` so request serialization and reporting use
	 * the same immutable child settings snapshot.
	 */
	inheritedServiceTier?: ServiceTier;
	/**
	 * Parent ACP/SDK approval mode. `deny` and `prompt` replace the child
	 * default (`allow`) before the first prompt. `allow` is that default.
	 */
	sdkPermissionMode?: "prompt" | "allow" | "deny";
	/** Parent SDK approval provider, without terminal or filesystem capabilities. */
	sdkPermissionProvider?: ClientBridge["requestPermission"];
	/**
	 * Parent plan-mode state. Copied onto the child before the first prompt so
	 * `enforcePlanModeWrite` still refuses product-file writes.
	 */
	planModeState?: PlanModeState;
	/**
	 * Parent bash posture. Applied before the child prompt so a read-only or
	 * workflow allowlist cannot be cleared by spawn. A child allowlist may only narrow it.
	 */
	bashRestrictionProfile?: BashRestrictionProfile;
	parentBashAllowedPrefixes?: string[];
	/**
	 * Parent client bridge. Only `requestPermission` is copied onto the child.
	 * Terminal, filesystem, and deferAgentInitiatedTurns stay on the parent.
	 */
	clientBridge?: ClientBridge;
	/** Override local:// protocol options so subagent shares parent's local:// root */
	localProtocolOptions?: LocalProtocolOptions;
	/**
	 * Parent session's ArtifactManager. Subagent adopts it so artifact IDs are
	 * unique across the whole agent tree and all artifacts land in the parent's
	 * artifacts directory (no per-subagent subdir).
	 */
	parentArtifactManager?: ArtifactManager;
	managedPersistence?: ManagedTaskPersistence;
	/** Host-supplied transcript storage propagated from the parent session, when configured. */
	hostSessionStorage?: HostSessionStorage;
	/**
	 * The parent session's ENDPOINT-owned AsyncJobManager (resolved by the
	 * TaskTool via its opaque async endpoint accessor, then the process-global
	 * fallback). Model metadata and
	 * live-handle state for THIS subagent are recorded in the SAME manager the
	 * task job runs in — with concurrent top-level sessions the process-global
	 * instance belongs to a different session and would surface this subagent
	 * under the wrong session's record (review thread P1).
	 */
	asyncJobManager?: AsyncJobManager;
	parentHindsightSessionState?: HindsightSessionState;
	/**
	 * Parent agent's OpenTelemetry configuration. When defined, the subagent's
	 * loop is started with the same tracer/hooks but its own agent identity
	 * stamped, so its `invoke_agent` / `chat` / `execute_tool` spans appear as
	 * a sub-tree under the parent's active `execute_tool task` span. A
	 * `handoff` span is emitted on dispatch to mark the parent → subagent
	 * transition explicitly.
	 */
	parentTelemetry?: AgentTelemetryConfig;
	/** Skills to autoload via sendCustomMessage before the first prompt */
	autoloadSkills?: Skill[];
	forkContextSeed?: ForkContextSeed;
	/** Inline extensions registered on the child session (e.g. caller-owned `tool_call` guards). */
	extensions?: ExtensionFactory[];
	/** The child's `find` leaves symlinks out of its results instead of classifying them by their targets' metadata. */
	findSkipsSymlinks?: boolean;
	/** The child's tools read no ignore file; see `ToolSession.skipIgnoreFiles`. */
	skipIgnoreFiles?: boolean;
	/** Images attached to the initial task prompt. Ignored for resume and message runs. */
	taskImages?: ImageContent[];
	/** Replace every image the child would send its model, including tool-returned ones, with a text placeholder. */
	blockImages?: boolean;
	/**
	 * Use the trusted role prompt and literal assignment without discovered or inherited
	 * prompt context. Keep only the role's tool list and caller-owned inline extensions;
	 * disable URL reads and memory.
	 */
	trustedPromptOnly?: boolean;
	/**
	 * W6b: the parent's scope-held MCP facade, forwarded so the subagent inherits
	 * always-on MCP tools without the removed process-global singleton.
	 */
	parentMcpManager?: import("../runtime-mcp/manager").MCPManager;
	/** The parent's conventional MCP autoload setting; `false` (`--no-mcp`) keeps a child without an inherited manager out of MCP-only discovery. */
	parentEnableMcpAutoload?: boolean;
	/** Parent session's task pool for nested sessions; shared to enforce session-tree-wide concurrency limits. */
	parentTaskPool?: SessionTaskPool;
}

function requireManagedTaskStore(manager: ArtifactManager) {
	const store = manager.getManagedStore();
	if (!store) throw new Error("Managed task persistence authority is unavailable");
	return store;
}

// A namespace manager hides its writable store. Its directory is not an
// alternative destination for legacy child transcripts or output sidecars.
export function assertTaskArtifactAuthority(manager: ArtifactManager | null | undefined): void {
	if (manager?.getManagedRootAuthority()) requireManagedTaskStore(manager);
}

export class ManagedTaskPersistence {
	readonly #taskId: string;
	readonly #getArtifacts: () => ArtifactManager;
	readonly #publication?: () => SessionArtifactPublication | undefined;

	constructor(
		artifacts: ArtifactManager,
		taskId: string,
		getArtifacts: () => ArtifactManager = () => artifacts,
		publication?: () => SessionArtifactPublication | undefined,
	) {
		this.#taskId = validateAllocatedTaskId(taskId);
		this.#getArtifacts = getArtifacts;
		this.#publication = publication;
		requireManagedTaskStore(artifacts);
	}

	async openSession(
		cwd: string,
		sessionMemoryMode: SessionMemoryMode = "shadow",
		filesystemScope?: "cwd",
	): Promise<SessionManager> {
		const artifacts = this.#getArtifacts();
		const store = requireManagedTaskStore(artifacts);
		artifacts.assertManagedBinding();
		const sessionFile = path.join(artifacts.dir, `${this.#taskId}.jsonl`);
		const session = await SessionManager.openNestedManaged(
			sessionFile,
			SessionManager.nestedManagedDestination(store, artifacts.dir),
			store,
			undefined,
			cwd,
			sessionMemoryMode,
			filesystemScope,
		);
		artifacts.assertManagedBinding();
		session.registerManagedTranscriptRelocationResolver(this.#getArtifacts);
		return session;
	}
	async openStagedSession(cwd: string, attemptId?: string, filesystemScope?: "cwd"): Promise<SessionManager> {
		const open = async (parentPublicationHeld: boolean) => {
			const artifacts = this.#getArtifacts();
			const store = requireManagedTaskStore(artifacts);
			artifacts.assertManagedBinding();
			const sessionFile = path.join(artifacts.dir, `${this.#taskId}.jsonl`);
			const session = await SessionManager.stagedNestedManaged(
				sessionFile,
				SessionManager.nestedManagedDestination(store, artifacts.dir),
				store,
				undefined,
				attemptId,
				filesystemScope,
				cwd,
				artifacts,
				this.#getArtifacts,
				parentPublicationHeld,
			);
			artifacts.assertManagedBinding();
			return session;
		};
		const publication = this.#publication?.();
		if (!publication?.withPublication) return open(false);
		return publication.withPublication(() => open(true));
	}

	async publishOutput(rawOutput: string, metadata: Uint8Array): Promise<void> {
		const publish = async () => {
			const artifacts = this.#getArtifacts();
			requireManagedTaskStore(artifacts);
			artifacts.assertManagedBinding();
			const assertPublicationOwner = () => {
				const current = this.#getArtifacts();
				if (current !== artifacts) throw new Error("Managed Task publication owner changed");
				current.assertManagedBinding();
			};
			await withArtifactManagerFinalizationTurn(artifacts, () => {
				assertPublicationOwner();
				return artifacts.publishManagedOutputGeneration(
					`${this.#taskId}.md.selector.json`,
					`${this.#taskId}.md`,
					Buffer.from(rawOutput, "utf8"),
					metadata,
					{ assertPublicationOwner },
				);
			});
		};
		const publication = this.#publication?.();
		if (!publication?.withPublication) return publish();
		return publication.withPublication(publish);
	}

	async publishReviewFindings(findings: ReportFindingDetails[]): Promise<ReviewFindingsArtifactRef> {
		const publish = async () => {
			const artifacts = this.#getArtifacts();
			requireManagedTaskStore(artifacts);
			artifacts.assertManagedBinding();
			const assertPublicationOwner = () => {
				const current = this.#getArtifacts();
				if (current !== artifacts) throw new Error("Managed Task publication owner changed");
				current.assertManagedBinding();
			};
			return publishReviewFindingsArtifact(artifacts, this.#taskId, findings, assertPublicationOwner);
		};
		const publication = this.#publication?.();
		if (!publication?.withPublication) return publish();
		return publication.withPublication(publish);
	}
}

export function createManagedTaskPersistence(
	artifacts: ArtifactManager,
	taskId: string,
	getArtifacts?: () => ArtifactManager,
	publication?: () => SessionArtifactPublication | undefined,
): ManagedTaskPersistence {
	return new ManagedTaskPersistence(artifacts, taskId, getArtifacts, publication);
}

const MAX_REVIEW_FINDINGS_ARTIFACT_BYTES = 16 * 1024 * 1024;
const REVIEW_FINDINGS_ARTIFACT_FAILURE = "Review findings artifact publication failed.";
const artifactManagerFinalizationTails = new WeakMap<ArtifactManager, Promise<void>>();

interface ReviewFindingsArtifactPayload {
	version: 1;
	kind: "review-findings";
	taskId: string;
	findingCount: number;
	findings: ReportFindingDetails[];
}

async function withArtifactManagerFinalizationTurn<T>(
	manager: ArtifactManager,
	operation: () => Promise<T>,
): Promise<T> {
	const priorTail = artifactManagerFinalizationTails.get(manager);
	const turn = Promise.withResolvers<void>();
	artifactManagerFinalizationTails.set(manager, turn.promise);

	try {
		await priorTail?.catch(() => undefined);
		return await operation();
	} finally {
		turn.resolve();
		if (artifactManagerFinalizationTails.get(manager) === turn.promise) {
			artifactManagerFinalizationTails.delete(manager);
		}
	}
}

async function publishReviewFindingsArtifact(
	manager: ArtifactManager,
	taskId: string,
	findings: ReportFindingDetails[],
	assertOwner?: () => void,
): Promise<ReviewFindingsArtifactRef> {
	const payload: ReviewFindingsArtifactPayload = {
		version: 1,
		kind: "review-findings",
		taskId,
		findingCount: findings.length,
		findings,
	};
	const serialized = JSON.stringify(payload, null, 2);
	const sizeBytes = Buffer.byteLength(serialized, "utf8");
	if (sizeBytes > MAX_REVIEW_FINDINGS_ARTIFACT_BYTES) throw new Error("review findings artifact exceeds limit");
	const sha256 = createHash("sha256").update(serialized).digest("hex");
	const artifactId = await withArtifactManagerFinalizationTurn(manager, () => {
		assertOwner?.();
		return manager.save(serialized, "review-findings", { maxBytes: sizeBytes, assertOwner });
	});
	return { uri: `artifact://${artifactId}`, sizeBytes, sha256, findingCount: findings.length };
}

export function renderSubagentUserPrompt(assignment: string, independentMode: boolean): string {
	return prompt.render(subagentUserPromptTemplate, { assignment: assignment.trim(), independentMode });
}

function parseStringifiedJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed) return value;
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return value;
	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

interface OutputValidator {
	validate: (value: unknown) => { ok: true } | { ok: false; message: string; missingRequired: string[] };
	requiredFields: string[];
}

function buildOutputValidator(schema: unknown): { validator?: OutputValidator; error?: string } {
	const { normalized, error } = normalizeSchema(schema);
	if (error) return { error };
	if (normalized === undefined) return {};
	const jsonSchema = jtdToJsonSchema(normalized);
	const required = extractRequiredFields(jsonSchema);
	return {
		validator: {
			requiredFields: required,
			validate: value => {
				const result = validateJsonSchemaValue(jsonSchema, value);
				if (result.success) return { ok: true };
				const missing = computeMissingRequired(required, value);
				const message = formatValidationIssue(result.issues[0]) ?? "schema validation failed";
				return { ok: false, message, missingRequired: missing };
			},
		},
	};
}

function extractRequiredFields(jsonSchema: unknown): string[] {
	if (!jsonSchema || typeof jsonSchema !== "object") return [];
	const required = (jsonSchema as { required?: unknown }).required;
	return Array.isArray(required) ? required.filter((k): k is string => typeof k === "string") : [];
}

function computeMissingRequired(required: readonly string[], value: unknown): string[] {
	if (required.length === 0) return [];
	if (value === null || value === undefined) return [...required];
	if (typeof value !== "object" || Array.isArray(value)) return [];
	const record = value as Record<string, unknown>;
	return required.filter(key => !(key in record) || record[key] === undefined);
}

function formatValidationIssue(issue: JsonSchemaValidationIssue | undefined): string | undefined {
	if (!issue) return undefined;
	const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
	return `${path}: ${issue.message}`;
}

function previewOffendingData(value: unknown, maxLength = 500): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(value) ?? "null";
	} catch {
		serialized = String(value);
	}
	return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized;
}
const PLACEHOLDER_YIELD_PATTERNS = [
	/^see (?:the )?message body(?:\b|[\s—:.,-])/i,
	/^(?:complete\s+\w+\s+)?returned inline(?:\b|[\s—:.,-])/i,
	/^leader persists(?:\b|[\s—:.,-])/i,
	/^caller persists(?:\b|[\s—:.,-])/i,
];

const PLACEHOLDER_YIELD_FIELD_NAMES = new Set([
	"artifactmarkdown",
	"finalmarkdown",
	"fullplan",
	"markdown",
	"planmarkdown",
]);

function looksLikePlaceholderYieldString(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > 500) return false;
	return PLACEHOLDER_YIELD_PATTERNS.some(pattern => pattern.test(trimmed));
}

function normalizePlaceholderYieldFieldName(key: string): string {
	return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function findPlaceholderYieldPath(value: unknown, path = "$", depth = 0, inspectStrings = true): string | undefined {
	if (typeof value === "string") {
		return inspectStrings && looksLikePlaceholderYieldString(value) ? path : undefined;
	}
	if (!value || typeof value !== "object" || depth > 4) return undefined;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const found = findPlaceholderYieldPath(value[i], `${path}[${i}]`, depth + 1, false);
			if (found) return found;
		}
		return undefined;
	}
	const record = value as Record<string, unknown>;
	for (const [key, item] of Object.entries(record)) {
		const shouldInspectString = PLACEHOLDER_YIELD_FIELD_NAMES.has(normalizePlaceholderYieldFieldName(key));
		const found = findPlaceholderYieldPath(item, `${path}.${key}`, depth + 1, shouldInspectString);
		if (found) return found;
	}
	return undefined;
}

function tryParseJsonOutput(text: string): unknown | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

function extractCompletionData(parsed: unknown): unknown {
	if (!parsed || typeof parsed !== "object") return parsed;
	const record = parsed as Record<string, unknown>;
	if ("data" in record) {
		return record.data;
	}
	return parsed;
}

function normalizeCompleteData(data: unknown): unknown {
	return parseStringifiedJson(data ?? null);
}

function resolveFallbackCompletion(rawOutput: string, outputSchema: unknown): { data: unknown } | null {
	const parsed = tryParseJsonOutput(rawOutput);
	if (parsed === undefined) return null;
	const candidate = parseStringifiedJson(extractCompletionData(parsed));
	if (candidate === undefined) return null;
	const { validator, error } = buildOutputValidator(outputSchema);
	if (error) return null;
	if (validator && !validator.validate(candidate).ok) return null;
	return { data: candidate };
}

export interface YieldItem {
	data?: unknown;
	status?: "success" | "aborted";
	error?: string;
}

interface FinalizeSubprocessOutputArgs {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	terminalFailure?: boolean;
	doneAborted: boolean;
	signalAborted: boolean;
	yieldItems?: YieldItem[];
	outputSchema: unknown;
}

interface FinalizeSubprocessOutputResult {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	abortedViaYield: boolean;
	hasYield: boolean;
}

export const SUBAGENT_WARNING_NULL_YIELD = "SYSTEM WARNING: Subagent called yield with null data.";
export const SUBAGENT_WARNING_MISSING_YIELD =
	"SYSTEM WARNING: Subagent exited without calling yield tool after 3 reminders.";
export const SUBAGENT_WARNING_PLACEHOLDER_YIELD =
	"SYSTEM WARNING: Subagent yield data contains a placeholder instead of the actual result.";

/** Build a schema_violation outcome — surfaced as a non-zero exit so callers treat it as a failure. */
function buildSchemaViolationOutcome(
	failure: { message: string; missingRequired: string[] },
	data: unknown,
): { rawOutput: string; stderr: string; exitCode: number } {
	const missing = failure.missingRequired;
	const headline =
		missing.length > 0
			? `schema_violation: missing required fields: ${missing.join(", ")}`
			: `schema_violation: ${failure.message}`;
	const dataPreview = previewOffendingData(data);
	const payload = {
		error: "schema_violation",
		message: failure.message,
		missingRequired: missing,
		data,
	};
	let rawOutput: string;
	try {
		rawOutput = JSON.stringify(payload, null, 2);
	} catch {
		rawOutput = `{"error":"schema_violation","message":${JSON.stringify(headline)}}`;
	}
	return { rawOutput, stderr: `${headline}. Offending data preview: ${dataPreview}`, exitCode: 1 };
}

function buildPlaceholderYieldOutcome(
	placeholderPath: string,
	data: unknown,
): { rawOutput: string; stderr: string; exitCode: number } {
	return buildSchemaViolationOutcome(
		{
			message:
				`${SUBAGENT_WARNING_PLACEHOLDER_YIELD} Offending path: ${placeholderPath}. ` +
				"Return the real payload in yield.result.data or persist a durable artifact receipt.",
			missingRequired: [],
		},
		data,
	);
}

export function finalizeSubprocessOutput(args: FinalizeSubprocessOutputArgs): FinalizeSubprocessOutputResult {
	let { rawOutput, exitCode, stderr } = args;
	const { yieldItems, terminalFailure = false, doneAborted, signalAborted, outputSchema } = args;
	let abortedViaYield = false;
	const hasYield = Array.isArray(yieldItems) && yieldItems.length > 0;

	if (hasYield) {
		const lastYield = yieldItems[yieldItems.length - 1];
		if (lastYield?.status === "aborted") {
			abortedViaYield = true;
			exitCode = 0;
			stderr = lastYield.error || "Subagent aborted task";
			try {
				rawOutput = JSON.stringify({ aborted: true, error: lastYield.error }, null, 2);
			} catch {
				rawOutput = `{"aborted":true,"error":"${lastYield.error || "Unknown error"}"}`;
			}
		} else {
			const submitData = lastYield?.data;
			if (submitData === null || submitData === undefined) {
				rawOutput = rawOutput ? `${SUBAGENT_WARNING_NULL_YIELD}\n\n${rawOutput}` : SUBAGENT_WARNING_NULL_YIELD;
			} else {
				const completeData = normalizeCompleteData(submitData);
				const { validator, error: schemaError } = buildOutputValidator(outputSchema);
				if (schemaError) {
					const outcome = buildSchemaViolationOutcome(
						{
							message: `invalid output schema: ${schemaError}`,
							missingRequired: [],
						},
						completeData,
					);
					rawOutput = outcome.rawOutput;
					stderr = outcome.stderr;
					exitCode = outcome.exitCode;
				} else {
					const placeholderPath = findPlaceholderYieldPath(completeData);
					if (placeholderPath) {
						const outcome = buildPlaceholderYieldOutcome(placeholderPath, completeData);
						rawOutput = outcome.rawOutput;
						stderr = outcome.stderr;
						exitCode = outcome.exitCode;
					} else {
						const verdict = validator ? validator.validate(completeData) : { ok: true as const };
						if (!verdict.ok) {
							const outcome = buildSchemaViolationOutcome(verdict, completeData);
							rawOutput = outcome.rawOutput;
							stderr = outcome.stderr;
							exitCode = outcome.exitCode;
						} else {
							try {
								rawOutput = JSON.stringify(completeData, null, 2) ?? "null";
							} catch (err) {
								const errorMessage = err instanceof Error ? err.message : String(err);
								rawOutput = `{"error":"Failed to serialize yield data: ${errorMessage}"}`;
							}
							// A valid yield can preserve policy-safe public review output after a
							// terminal provider failure, but it cannot convert that failed run
							// into a successful subagent result. A normal yield starts with a
							// non-zero provisional exit code, so use the explicit terminal fact
							// rather than the provisional code to distinguish the two cases.
							if (!terminalFailure) {
								exitCode = 0;
								stderr = "";
							}
						}
					}
				}
			}
		}
	} else {
		const allowFallback = exitCode === 0 && !doneAborted && !signalAborted;
		const { normalized: normalizedSchema, error: schemaError } = normalizeSchema(outputSchema);
		const hasOutputSchema = normalizedSchema !== undefined && !schemaError;
		const fallback = allowFallback ? resolveFallbackCompletion(rawOutput, outputSchema) : null;
		if (fallback) {
			const completeData = normalizeCompleteData(fallback.data);
			const { validator } = buildOutputValidator(outputSchema);
			const placeholderPath = findPlaceholderYieldPath(completeData);
			if (placeholderPath) {
				const outcome = buildPlaceholderYieldOutcome(placeholderPath, completeData);
				rawOutput = outcome.rawOutput;
				stderr = outcome.stderr;
				exitCode = outcome.exitCode;
			} else {
				const verdict = validator ? validator.validate(completeData) : { ok: true as const };
				if (!verdict.ok) {
					const outcome = buildSchemaViolationOutcome(verdict, completeData);
					rawOutput = outcome.rawOutput;
					stderr = outcome.stderr;
					exitCode = outcome.exitCode;
				} else {
					try {
						rawOutput = JSON.stringify(completeData, null, 2) ?? "null";
					} catch (err) {
						const errorMessage = err instanceof Error ? err.message : String(err);
						rawOutput = `{"error":"Failed to serialize fallback completion: ${errorMessage}"}`;
					}
					exitCode = 0;
					stderr = "";
				}
			}
		} else if (!hasOutputSchema && allowFallback && rawOutput.trim().length > 0) {
			exitCode = 0;
			stderr = "";
		} else if (exitCode === 0) {
			const hasRawOutput = rawOutput.trim().length > 0;
			rawOutput = rawOutput ? `${SUBAGENT_WARNING_MISSING_YIELD}\n\n${rawOutput}` : SUBAGENT_WARNING_MISSING_YIELD;
			if (hasOutputSchema || !hasRawOutput) {
				exitCode = 1;
				stderr = SUBAGENT_WARNING_MISSING_YIELD;
			}
		}
	}

	return { rawOutput, exitCode, stderr, abortedViaYield, hasYield };
}

/**
 * Extract a short preview from tool args for display.
 */
function extractToolArgsPreview(args: Record<string, unknown>): string {
	// Priority order for preview
	const previewKeys = ["command", "file_path", "path", "pattern", "query", "url", "task", "prompt"];

	for (const key of previewKeys) {
		if (args[key] && typeof args[key] === "string") {
			const value = args[key] as string;
			return value.length > 60 ? `${value.slice(0, 59)}…` : value;
		}
	}

	return "";
}

function getNumberField(record: Record<string, unknown>, key: string): number | undefined {
	if (!Object.hasOwn(record, key)) return undefined;
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstNumberField(record: Record<string, unknown>, keys: string[]): number | undefined {
	for (const key of keys) {
		const value = getNumberField(record, key);
		if (value !== undefined) return value;
	}
	return undefined;
}

/**
 * Tokens for progress display: input + output + cacheWrite per turn.
 *
 * Deliberately excludes cacheRead. With prompt caching, cacheRead in each turn
 * equals the full cached context (potentially hundreds of KB), so summing it
 * across all turns produces a cumulative total that is N×context_size — far
 * larger than the context window and misleading as a "work done" metric.
 * cacheWrite is kept because each byte is written once, not repeated per turn.
 * The cost segment handles billing; dedicated cache_read/cache_write segments
 * handle cache-specific monitoring.
 */
function getUsageTokens(usage: unknown): number {
	if (!usage || typeof usage !== "object") return 0;
	const record = usage as Record<string, unknown>;

	const input = firstNumberField(record, ["input", "input_tokens", "inputTokens"]) ?? 0;
	const output = firstNumberField(record, ["output", "output_tokens", "outputTokens"]) ?? 0;
	const cacheWrite = firstNumberField(record, ["cacheWrite", "cache_write", "cacheWriteTokens"]) ?? 0;
	const computed = input + output + cacheWrite;
	if (computed > 0) return computed;
	// Fallback for providers that only surface a pre-summed total without individual
	// field breakdown. This total includes cacheRead, but returning it is still better
	// than silently showing 0 for those providers.
	return firstNumberField(record, ["totalTokens", "total_tokens"]) ?? 0;
}

export function createSubagentSettings(baseSettings: Settings, inheritedServiceTier?: ServiceTier): Settings {
	const snapshot: Partial<Record<SettingPath, unknown>> = {};
	for (const key of Object.keys(SETTINGS_SCHEMA) as (SettingPath | "legacyFallbackTails")[]) {
		if (key === "legacyFallbackTails") continue;
		snapshot[key] = baseSettings.get(key);
	}
	// Subagent-scoped service-tier override: "inherit" uses the parent session's
	// LIVE intent (so a runtime `/fast on` reaches subagents and a main-model
	// fast-mode auto-disable never clobbers it); any explicit value applies only
	// to subagent sessions and wins over inherited intent.
	const taskServiceTier = baseSettings.get("task.serviceTier");
	if (taskServiceTier === "inherit") {
		snapshot.serviceTier = inheritedServiceTier ?? "none";
	} else {
		snapshot.serviceTier = taskServiceTier;
	}
	return Settings.isolated({
		...snapshot,
		"async.enabled": false,
		"bash.autoBackground.enabled": false,
	});
}

/**
 * Finalize routing evidence at the executor return boundary: the effective
 * model is the terminal provider-reported model when present, otherwise the
 * auth-resolved model; substitution causes are appended in order.
 */
export function finalizeRoutingEvidence(
	routing: TaskRoutingEvidence | undefined,
	state: {
		resolvedModelString: string | undefined;
		lastAssistantModelString: string | undefined;
		authFallbackUsed: boolean;
		assistantModelMismatch: boolean;
	},
): TaskRoutingEvidence | undefined {
	if (!routing) return undefined;
	const terminalModel = state.lastAssistantModelString ?? state.resolvedModelString;
	const effectiveModel = terminalModel === undefined ? undefined : boundedSelector(terminalModel);
	const substitutions: TaskRoutingEvidence["substitutions"] = [];
	if (state.authFallbackUsed) substitutions.push("auth_substituted");
	if (state.assistantModelMismatch) substitutions.push("assistant_model_mismatch");
	if (!effectiveModel) {
		if (!routing.notExecuted && !routing.terminal && !routing.attempts) return undefined;
		const terminalEvidence = { ...routing, substitutions };
		assertRoutingEvidenceInvariant(terminalEvidence);
		return terminalEvidence;
	}
	const evidence = {
		...routing,
		effectiveModel,
		...(state.resolvedModelString && state.resolvedModelString !== terminalModel
			? { authResolvedModel: boundedSelector(state.resolvedModelString) }
			: {}),
		substitutions,
	};
	assertRoutingEvidenceInvariant(evidence);
	return evidence;
}

/**
 * Run a single agent in-process.
 */
class AutoroutingProbeAcceptedError extends Error {
	readonly code = "autorouting_probe_accepted";
	constructor() {
		super("autorouting_probe_accepted");
	}
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function formatExecutionError(error: unknown): string {
	if (error instanceof AggregateError) {
		const causes = error.errors.map(cause => (cause instanceof Error ? cause.message : String(cause))).join("; ");
		return causes ? `${error.message}: ${causes}` : error.message;
	}
	if (!(error instanceof Error)) return String(error);
	const message = error.message;
	const stack = error.stack;
	if (!stack) return message;
	const stackHeadline = stack.split(/\r?\n/u, 1)[0] ?? "";
	if (!message || stackHeadline.includes(message)) return stack;
	return `${error.name || "Error"}: ${message}\n${stack}`;
}

function transportFactsFromError(error: unknown): TransportFailureFacts | undefined {
	if (!error || typeof error !== "object") return undefined;
	const value = error as { transportFailure?: unknown };
	if (!value.transportFailure || typeof value.transportFailure !== "object") return undefined;
	return value.transportFailure as TransportFailureFacts;
}

/**
 * True only for the explicit "no credential found for this candidate" signal thrown at the
 * auth_resolve preflight step, never for an unexpected exception the credential lookup itself
 * raised (keychain access denied, corrupted store, I/O failure). auth_resolve is the one op
 * that always advances to the next candidate regardless of any transient marker, so it must
 * only ever be reached via this explicit, typed signal — not by inferring intent from which
 * preflight phase happened to be executing when an unrelated error was thrown.
 */
function isCredentialMissingSignal(error: unknown): boolean {
	return Boolean(
		error && typeof error === "object" && (error as { credentialMissing?: unknown }).credentialMissing === true,
	);
}

export function classifyAutoroutingPreflightFailure(
	error: unknown,
	op: Extract<AutoroutingPreflightFailure, { kind: "local" }>["op"],
): AutoroutingPreflightFailure {
	const facts = transportFactsFromError(error) ?? transportFailureFacts(error);
	if (facts) return { kind: "transport", class: classifyFallbackTrigger(facts).class };
	const typedTransient =
		error && typeof error === "object" && typeof (error as { transient?: unknown }).transient === "boolean"
			? (error as { transient: boolean }).transient
			: undefined;
	// An exception raised while op is auth_resolve is only the deliberate missing-credential
	// signal when it carries the explicit marker; any other error surfacing during that window
	// (an unexpected keychain/config failure) must fail closed like every other unclassified
	// local error, not silently advance as if credentials were simply absent.
	const resolvedOp = op === "auth_resolve" && !isCredentialMissingSignal(error) ? "preflight_validation" : op;
	return {
		kind: "local",
		op: resolvedOp,
		// Local setup failures are fail-closed: only an explicit transient marker
		// can advance a candidate. Unknown session/tool errors are terminal.
		transient: typedTransient === true,
	};
}

/**
 * Map a preflight failure to the attempt code that is recorded in routing evidence AND whether the
 * ledger may advance to the next candidate. These are two different questions: a
 * `config_invalid_terminal` / `unclassified_terminal` code is recorded *and* stops the ledger, so
 * the caller must never infer "advance" from the mere presence of a code.
 */
function autoroutingAttemptDisposition(failure: AutoroutingPreflightFailure): {
	code: AutoroutingAttemptCode;
	advance: boolean;
} {
	if (failure.kind === "local" && failure.op === "auth_resolve")
		return { code: "credential_unavailable", advance: true };
	if (
		failure.kind === "local" &&
		(failure.op === "session_open" || failure.op === "tool_bootstrap") &&
		failure.transient
	)
		return { code: "spawn_transient_retry", advance: true };
	if (failure.kind === "local" && (!failure.transient || failure.op === "preflight_validation"))
		return { code: "config_invalid_terminal", advance: false };
	return { code: "unclassified_terminal", advance: false };
}

/** Permission callback only. Terminal, filesystem, and defer flags stay on the parent. */
function permissionOnlyBridge(bridge: ClientBridge | undefined): ClientBridge | undefined {
	if (!bridge?.requestPermission || bridge.capabilities.requestPermission !== true) return undefined;
	const requestPermission = bridge.requestPermission.bind(bridge);
	return {
		capabilities: { requestPermission: true },
		requestPermission: (toolCall, options, signal) => requestPermission(toolCall, options, signal),
	};
}

export async function runSubprocessOnce(options: ExecutorOptions): Promise<SingleResult> {
	const {
		cwd,
		agent,
		task,
		assignment,
		index,
		id,
		worktree,
		modelOverride,
		thinkingLevel,
		outputSchema,
		enableLsp,
		signal,
		onProgress,
	} = options;
	const startTime = Date.now();

	// Initialize progress
	const progress: AgentProgress = {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		status: "running",
		task,
		assignment,
		description: options.description,
		lastIntent: undefined,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		modelOverride,
	};

	// Check if already aborted
	if (signal?.aborted) {
		return {
			index,
			id,
			agent: agent.name,
			agentSource: agent.source,
			task,
			assignment,
			description: options.description,
			exitCode: 1,
			output: "",
			stderr: "Cancelled before start",
			truncated: false,
			durationMs: 0,
			tokens: 0,
			modelOverride,
			error: "Cancelled before start",
			aborted: true,
			abortReason: "Cancelled before start",
		};
	}

	assertTaskArtifactAuthority(options.parentArtifactManager);
	// Set up artifact paths and write input file upfront if artifacts dir provided
	let subtaskSessionFile: string | undefined = options.sessionFile ?? undefined;
	if (!subtaskSessionFile && options.artifactsDir) {
		subtaskSessionFile = path.join(options.artifactsDir, `${id}.jsonl`);
	}

	const settings = options.settings ?? Settings.isolated();
	const subagentSettings = createSubagentSettings(settings, options.inheritedServiceTier);
	if (options.trustedPromptOnly || agent.urlReads === "forbidden") {
		// A trusted-prompt or URL-read-denied child reads only local evidence: no URL reads through `read`.
		subagentSettings.set("fetch.enabled", false);
	}
	if (options.trustedPromptOnly) {
		// Its context is the trusted prompt alone: no memory backend starts or injects prior-session memory.
		subagentSettings.set("memory.backend", "off");
		subagentSettings.set("memories.enabled", false);
	}
	if (options.blockImages) {
		subagentSettings.set("images.blockImages", true);
		// Overflow promotion runs before compaction and could forward masked evidence outside the critic chain.
		subagentSettings.set("contextPromotion.enabled", false);
		// Summaries convert the transcript without the image filter. This turns off ordinary compaction;
		// a forced (emergency or overflow-recovery) one still runs, so it must stay local and text-only:
		// remote compaction sends tool-result images.
		subagentSettings.set("compaction.enabled", false);
		subagentSettings.set("compaction.remoteEnabled", false);
	}
	if (options.requiredModel) {
		// Keep ordinary compaction off; forced compaction is restricted by the session's maintenance pin.
		subagentSettings.set("compaction.enabled", false);
	}
	const configuredSubagentServiceTier = subagentSettings.get("serviceTier");
	const subagentServiceTier = configuredSubagentServiceTier === "none" ? undefined : configuredSubagentServiceTier;
	const isFastForModel = (candidate: Model | undefined): boolean =>
		candidate !== undefined &&
		isFastModeEffectiveForProvider(subagentServiceTier, candidate.provider, modelSupportsServiceTier(candidate));
	const maxRecursionDepth = settings.get("task.maxRecursionDepth") ?? 2;
	const maxRuntimeMs = Math.max(0, Math.trunc(Number(settings.get("task.maxRuntimeMs") ?? 0) || 0));
	const parentDepth = options.taskDepth ?? 0;
	const childDepth = parentDepth + 1;
	const atMaxDepth = maxRecursionDepth >= 0 && childDepth >= maxRecursionDepth;

	// Add tools if specified
	let toolNames: string[] | undefined;
	const hasExplicitAgentToolAllowlist = Boolean(agent.tools && agent.tools.length > 0);
	if (agent.tools && agent.tools.length > 0) {
		toolNames = agent.tools;
		// Auto-include task tool if spawns defined but task not in tools
		if (agent.spawns !== undefined && !toolNames.includes("task") && !atMaxDepth) {
			toolNames = [...toolNames, "task"];
		}
	}

	if (atMaxDepth && toolNames?.includes("task")) {
		toolNames = toolNames.filter(name => name !== "task");
	}
	if (toolNames?.includes("exec")) {
		const allowEvalPy = settings.get("eval.py") ?? true;
		const allowEvalJs = settings.get("eval.js") ?? true;
		const expanded = toolNames.filter(name => name !== "exec");
		if (allowEvalPy || allowEvalJs) expanded.push("eval");
		expanded.push("bash");
		toolNames = Array.from(new Set(expanded));
	}
	// A role agent's declared tool list is a strict session allowlist, not merely a
	// built-in selection: inherited/plugin/conventional MCP and custom/extension tools
	// outside the declaration must never register, activate, or dispatch.
	const strictToolAllowlist = hasExplicitAgentToolAllowlist && toolNames ? [...toolNames] : undefined;

	const modelPatterns = normalizeModelPatterns(modelOverride ?? agent.model);
	const sessionFile = subtaskSessionFile ?? null;
	const spawnsEnv = atMaxDepth
		? ""
		: agent.spawns === undefined
			? ""
			: agent.spawns === "*"
				? "*"
				: agent.spawns.join(",");

	const lspEnabled = enableLsp ?? true;
	const agentRegistry = options.agentRegistry ?? AgentRegistry.global();
	const ircEnabled = !options.trustedPromptOnly && options.ircAvailable === true;
	const contextFileForPrompt = ircEnabled ? undefined : options.contextFile;
	const skipPythonPreflight = Array.isArray(toolNames) && !toolNames.includes("eval");

	const outputChunks: string[] = [];
	let hasFinalOutput = false;
	const tracksProgress = Boolean(onProgress || options.eventBus);
	const RECENT_OUTPUT_TAIL_BYTES = 8 * 1024;
	let recentOutputTail = "";
	let recentOutputDirty = false;
	let stderr = "";
	let resolved = false;
	type AbortReason = "signal" | "terminate" | "timeout";
	let abortSent = false;
	let abortReason: AbortReason | undefined;
	let runtimeLimitExceeded = false;
	const listenerController = new AbortController();
	const listenerSignal = listenerController.signal;
	const abortController = new AbortController();
	const abortSignal = abortController.signal;
	let activeSession: AgentSession | null = null;
	let ownedModelRegistry: ModelRegistry | undefined;
	let ownedAuthStorage: AuthStorage | undefined;
	let unsubscribe: (() => void) | null = null;
	let yieldCalled = false;
	let pauseRequested = false;
	let paused = false;
	let modelSubstitutionWarning: ModelSubstitutionWarning | undefined;
	let authFallbackUsed = false;
	let assistantModelMismatch = false;
	let resolvedModelString: string | undefined;
	let lastAssistantModelString: string | undefined;
	let activeProviderModelString: string | undefined;
	let effectiveThinkingLevelForWarning: ThinkingLevel | undefined;
	let lastProviderProgressAtMs: number | undefined;
	let sessionEventOrdinal = 0;
	let retryStartOrdinal = 0;
	const seenAssistantMessages = new WeakSet<AgentMessage>();
	let llmRequestStarted = false;
	let preflightFenceCrossed = false;
	let preflightFailure: AutoroutingPreflightFailure | undefined;
	let preflightCommitFailure = false;
	let lifecycleStarted = false;
	let liveHandleRegistered = false;
	let probeAccepted = false;
	let preflightOperation: Extract<AutoroutingPreflightFailure, { kind: "local" }>["op"] = "preflight_validation";
	const seenAssistantMessageIdentities = new Set<string>();

	// Accumulate usage incrementally from message_end events (no memory for streaming events)
	const accumulatedUsage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let hasUsage = false;
	let usageCostBreakdownComplete = true;

	const requestAbort = (reason: AbortReason) => {
		if (reason === "timeout") {
			runtimeLimitExceeded = true;
		}
		if (abortSent) {
			if (reason === "signal" && abortReason !== "signal" && abortReason !== "timeout") {
				abortReason = "signal";
			}
			return;
		}
		if (resolved) return;
		abortSent = true;
		abortReason = reason;
		abortController.abort();
		if (activeSession) {
			void activeSession.abort();
		}
	};

	// Handle abort signal
	const onAbort = () => {
		if (!resolved) requestAbort("signal");
	};
	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true, signal: listenerSignal });
	}

	// Wall-clock hard limit. Defense-in-depth for the case where a provider stream
	// hang escapes the inference-layer watchdog (see openai-completions
	// `isOpenAICompletionsProgressChunk`). Disabled by default; set
	// `task.maxRuntimeMs > 0` to cap each subagent's lifetime.
	let runtimeTimeoutId: NodeJS.Timeout | undefined;
	if (maxRuntimeMs > 0) {
		runtimeTimeoutId = setTimeout(() => {
			if (!resolved) {
				logger.warn("Subagent runtime limit exceeded; aborting", {
					id,
					agent: agent.name,
					maxRuntimeMs,
				});
				requestAbort("timeout");
			}
		}, maxRuntimeMs);
	}

	const resolveSignalAbortReason = (): string => {
		const reason = signal?.reason;
		if (reason instanceof Error) {
			const message = reason.message.trim();
			if (message.length > 0) return message;
		} else if (typeof reason === "string") {
			const message = reason.trim();
			if (message.length > 0) return message;
		}
		return "Cancelled by caller";
	};
	const resolveAbortReasonText = (): string => {
		if (runtimeLimitExceeded) {
			return `Subagent runtime limit exceeded (task.maxRuntimeMs=${maxRuntimeMs})`;
		}
		return resolveSignalAbortReason();
	};
	const PROGRESS_COALESCE_MS = 150;
	let lastProgressEmitMs = 0;
	let progressTimeoutId: NodeJS.Timeout | null = null;

	const emitProgressNow = () => {
		// Streaming deltas can arrive much faster than we publish snapshots.
		if (recentOutputDirty) {
			const lines = recentOutputTail.split("\n").filter(line => line.trim());
			progress.recentOutput = lines.slice(-8).reverse();
			recentOutputDirty = false;
		}
		progress.durationMs = Date.now() - startTime;
		const progressSnapshot = structuredClone(progress);
		onProgress?.(progressSnapshot);
		if (options.eventBus) {
			options.eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				index,
				agent: agent.name,
				agentSource: agent.source,
				task,
				assignment,
				progress: progressSnapshot,
				sessionFile: sessionFile ?? undefined,
			});
		}
		lastProgressEmitMs = Date.now();
	};

	const scheduleProgress = (flush = false) => {
		if (!tracksProgress) return;
		if (flush) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow();
			return;
		}
		const now = Date.now();
		const elapsed = now - lastProgressEmitMs;
		if (lastProgressEmitMs === 0 || elapsed >= PROGRESS_COALESCE_MS) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow();
			return;
		}
		if (progressTimeoutId) return;
		progressTimeoutId = setTimeout(() => {
			progressTimeoutId = null;
			emitProgressNow();
		}, PROGRESS_COALESCE_MS - elapsed);
	};

	const getMessageContent = (message: unknown): unknown => {
		if (message && typeof message === "object" && "content" in message) {
			return (message as { content?: unknown }).content;
		}
		return undefined;
	};

	const getMessageUsage = (message: unknown): unknown => {
		if (message && typeof message === "object" && "usage" in message) {
			return (message as { usage?: unknown }).usage;
		}
		return undefined;
	};

	const getMessageModelString = (message: unknown): string | undefined => {
		if (!message || typeof message !== "object") return undefined;
		const record = message as { provider?: unknown; model?: unknown };
		return typeof record.provider === "string" && typeof record.model === "string"
			? `${record.provider}/${record.model}`
			: undefined;
	};

	const getAssistantMessageIdentity = (message: AgentMessage): string | undefined => {
		if (message.role !== "assistant") return undefined;
		const model = getMessageModelString(message);
		const timestamp = "timestamp" in message ? message.timestamp : undefined;
		if (!model || typeof timestamp !== "number") return undefined;
		const responseId = "responseId" in message && typeof message.responseId === "string" ? message.responseId : "";
		return JSON.stringify([model, timestamp, responseId]);
	};

	const rememberAssistantMessage = (message: AgentMessage): void => {
		seenAssistantMessages.add(message);
		const identity = getAssistantMessageIdentity(message);
		if (identity) seenAssistantMessageIdentities.add(identity);
	};

	const isProviderAssistantMessage = (message: AgentMessage): message is AssistantMessage =>
		message.role === "assistant" &&
		"stopReason" in message &&
		Array.isArray(message.content) &&
		getMessageModelString(message) !== undefined;

	const isSuccessfulProviderAssistantMessage = (message: AgentMessage): message is AssistantMessage =>
		isProviderAssistantMessage(message) &&
		message.stopReason !== "error" &&
		message.stopReason !== "aborted" &&
		message.errorMessage === undefined &&
		message.errorKind === undefined &&
		message.transportFailure === undefined;

	const hasMatchingActiveProviderModel = (message: AgentMessage): message is AssistantMessage =>
		isProviderAssistantMessage(message) &&
		activeProviderModelString !== undefined &&
		getMessageModelString(message) === activeProviderModelString;

	const isProviderStreamingUpdate = (event: Extract<AgentEvent, { type: "message_update" }>): boolean => {
		const update = event.assistantMessageEvent;
		if (!update || typeof update !== "object" || !providerStreamingUpdateTypes.has(update.type)) return false;
		if (!("partial" in update) || getMessageModelString(update.partial) !== activeProviderModelString) return false;
		switch (update.type) {
			case "text_delta":
			case "thinking_delta":
			case "reasoning_summary_delta":
			case "toolcall_delta":
				return typeof update.delta === "string";
			default:
				return typeof update.contentIndex === "number";
		}
	};

	const getProviderTextDelta = (event: Extract<AgentEvent, { type: "message_update" }>): string | undefined => {
		const update = (event as { assistantMessageEvent?: unknown }).assistantMessageEvent;
		if (!update || typeof update !== "object") return undefined;
		const record = update as { type?: unknown; delta?: unknown };
		return record.type === "text_delta" && typeof record.delta === "string" ? record.delta : undefined;
	};

	const isProviderBackedRecoveryEvent = (
		event: Extract<AgentEvent, { type: "message_start" | "message_update" }>,
		eventOrdinal: number,
	): boolean => {
		const messageIdentity = getAssistantMessageIdentity(event.message);
		if (
			!progress.retryState ||
			eventOrdinal <= retryStartOrdinal ||
			seenAssistantMessages.has(event.message) ||
			(messageIdentity !== undefined && seenAssistantMessageIdentities.has(messageIdentity))
		)
			return false;
		if (!hasMatchingActiveProviderModel(event.message)) return false;
		if (event.type === "message_start") return isSuccessfulProviderAssistantMessage(event.message);
		return isProviderStreamingUpdate(event);
	};

	const appendRecentOutputTail = (text: string) => {
		if (!text) return;
		recentOutputTail += text;
		if (recentOutputTail.length > RECENT_OUTPUT_TAIL_BYTES) {
			recentOutputTail = recentOutputTail.slice(-RECENT_OUTPUT_TAIL_BYTES);
		}
		recentOutputDirty = true;
	};

	const resetRecentOutput = () => {
		recentOutputTail = "";
		recentOutputDirty = false;
		progress.recentOutput.length = 0;
	};

	const forwardSubagentEvent = (
		event: AgentEvent | Extract<AgentSessionEvent, { type: "model_fallback_switched" }>,
	) => {
		if (!options.eventBus) return;
		options.eventBus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
			id,
			index,
			agent: agent.name,
			agentSource: agent.source,
			task,
			assignment,
			event,
		});
	};

	const processEvent = (event: AgentEvent, eventOrdinal: number) => {
		if (resolved) return;

		forwardSubagentEvent(event);

		const now = Date.now();
		progress.lastActivityMs = now;
		let flushProgress = false;
		// A retry is recovered at the first assistant provider event, before the
		// session emits auto_retry_end after message completion.

		switch (event.type) {
			case "message_start": {
				if (event.message.role !== "assistant") break;
				const retryWasActive = Boolean(progress.retryState);
				const recoversRetry = isProviderBackedRecoveryEvent(event, eventOrdinal);
				rememberAssistantMessage(event.message);
				if (recoversRetry || !retryWasActive) {
					lastProviderProgressAtMs = now;
					resetRecentOutput();
				}
				if (recoversRetry) {
					progress.retryState = undefined;
					flushProgress = true;
				}
				break;
			}

			case "tool_execution_start": {
				progress.toolCount++;
				progress.currentTool = event.toolName;
				progress.currentToolArgs = extractToolArgsPreview(
					(event as { toolArgs?: Record<string, unknown> }).toolArgs || event.args || {},
				);
				progress.currentToolStartMs = now;
				const intent = event.intent?.trim();
				if (intent) {
					progress.lastIntent = intent;
				}
				// Reset any prior in-flight task snapshot so we don't show stale
				// nested progress when the agent enters a fresh `task` call.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}
				break;
			}

			case "tool_execution_end": {
				if (progress.currentTool) {
					progress.recentTools.unshift({
						tool: progress.currentTool,
						args: progress.currentToolArgs || "",
						endMs: now,
					});
					// Keep only last 5
					if (progress.recentTools.length > 5) {
						progress.recentTools.pop();
					}
				}
				progress.currentTool = undefined;
				progress.currentToolArgs = undefined;
				progress.currentToolStartMs = undefined;
				// The finalized TaskToolDetails will be captured below into
				// `extractedToolData.task`; drop the in-flight snapshot so the
				// renderer doesn't double-count it against the final entry.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}

				// Check for registered subagent tool handler
				const handler = subprocessToolRegistry.getHandler(event.toolName);
				const eventArgs = (event as { args?: Record<string, unknown> }).args ?? {};
				if (handler) {
					// Extract data using handler
					if (handler.extractData) {
						const data = handler.extractData({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						});
						if (data !== undefined) {
							progress.extractedToolData = progress.extractedToolData || {};
							const existing = progress.extractedToolData[event.toolName] || [];
							if (event.toolName === "report_metric") {
								progress.extractedToolData.report_metric = mergeReportMetric(
									existing,
									data as ReportMetricDetails,
								);
							} else {
								const findingKey = event.toolName === "report_finding" ? getReportFindingKey(data) : null;
								const existingIndex = findingKey
									? existing.findIndex(item => getReportFindingKey(item) === findingKey)
									: -1;
								if (existingIndex >= 0) existing[existingIndex] = data;
								else existing.push(data);
								progress.extractedToolData[event.toolName] = existing;
							}
							if (event.toolName === "yield") {
								yieldCalled = true;
							}
						}
					}

					// Check if handler wants to terminate the session
					if (
						handler.shouldTerminate?.({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						})
					) {
						requestAbort("terminate");
					}
				}
				flushProgress = true;
				break;
			}

			case "tool_execution_update": {
				// Surface nested-subagent progress mid-flight. The child task
				// tool emits incremental `onUpdate` calls carrying its current
				// `TaskToolDetails` (results + progress); we stash the latest
				// snapshot so the parent UI can render the in-flight subtree
				// without waiting for the call to finish.
				if (event.toolName === "task") {
					const partial = (event as { partialResult?: { details?: unknown } }).partialResult;
					const details = partial && typeof partial === "object" ? partial.details : undefined;
					if (details && typeof details === "object" && "results" in (details as TaskToolDetails)) {
						progress.inflightTaskDetails = details as TaskToolDetails;
						flushProgress = true;
					}
				}
				break;
			}

			case "message_update": {
				if (event.message.role !== "assistant") break;
				const retryWasActive = Boolean(progress.retryState);
				const recoversRetry = isProviderBackedRecoveryEvent(event, eventOrdinal);
				if (!retryWasActive) rememberAssistantMessage(event.message);
				if (recoversRetry || !retryWasActive) lastProviderProgressAtMs = now;
				if (recoversRetry) {
					progress.retryState = undefined;
					flushProgress = true;
				}
				if (tracksProgress) {
					const textDelta = getProviderTextDelta(event);
					if (textDelta !== undefined) appendRecentOutputTail(textDelta);
				}
				break;
			}

			case "message_end": {
				// Extract text from assistant and toolResult messages (not user prompts)
				const role = event.message?.role;
				if (role === "assistant") {
					if (isSuccessfulProviderAssistantMessage(event.message)) lastProviderProgressAtMs = now;
					const messageContent =
						getMessageContent(event.message) || (event as AgentEvent & { content?: unknown }).content;
					if (!hasFinalOutput && messageContent && Array.isArray(messageContent)) {
						for (const block of messageContent) {
							if (block.type === "text" && block.text) {
								outputChunks.push(block.text);
							}
						}
					}
					const assistantModel = getMessageModelString(event.message);
					if (assistantModel) {
						lastAssistantModelString = assistantModel;
						activeProviderModelString = assistantModel;
						if (resolvedModelString && assistantModel !== resolvedModelString && !modelSubstitutionWarning) {
							modelSubstitutionWarning = {
								requested: resolvedModelString,
								effective: assistantModel,
								reason: "assistant_model_mismatch",
							};
							assistantModelMismatch = true;

							progress.modelSubstitutionWarning = modelSubstitutionWarning;
							activeSession?.sessionManager.appendModelChange(assistantModel, undefined, {
								previousModel: resolvedModelString,
								reason: modelSubstitutionWarning.reason,
								thinkingLevel: effectiveThinkingLevelForWarning ?? null,
							});
							logger.warn("Subagent assistant response reported a substituted effective model", {
								requested: resolvedModelString,
								effective: assistantModel,
								agent: agent.name,
								id,
							});
						}
					}
				}
				// Extract and accumulate usage (prefer message.usage, fallback to event.usage)
				const messageUsage = getMessageUsage(event.message) || (event as AgentEvent & { usage?: unknown }).usage;
				if (messageUsage && typeof messageUsage === "object") {
					// Only count assistant messages (not tool results, etc.)
					if (role === "assistant") {
						const usageRecord = messageUsage as Record<string, unknown>;
						const costRecord = (messageUsage as { cost?: Record<string, unknown> }).cost;
						hasUsage = true;
						usageCostBreakdownComplete &&= hasCompleteUsageCostBreakdown(usageRecord);
						accumulatedUsage.input += getNumberField(usageRecord, "input") ?? 0;
						accumulatedUsage.output += getNumberField(usageRecord, "output") ?? 0;
						accumulatedUsage.cacheRead += getNumberField(usageRecord, "cacheRead") ?? 0;
						accumulatedUsage.cacheWrite += getNumberField(usageRecord, "cacheWrite") ?? 0;
						accumulatedUsage.totalTokens += getNumberField(usageRecord, "totalTokens") ?? 0;
						if (costRecord) {
							accumulatedUsage.cost.input += getNumberField(costRecord, "input") ?? 0;
							accumulatedUsage.cost.output += getNumberField(costRecord, "output") ?? 0;
							accumulatedUsage.cost.cacheRead += getNumberField(costRecord, "cacheRead") ?? 0;
							accumulatedUsage.cost.cacheWrite += getNumberField(costRecord, "cacheWrite") ?? 0;
							accumulatedUsage.cost.total += getNumberField(costRecord, "total") ?? 0;
							progress.cost = accumulatedUsage.cost.total;
						}
					}
					// Accumulate tokens for progress display
					progress.tokens += getUsageTokens(messageUsage);
					// Track latest per-turn context size so the UI can show
					// "current context", not just cumulative billing volume.
					if (role === "assistant") {
						const perTurnTotal = getNumberField(messageUsage as Record<string, unknown>, "totalTokens");
						if (perTurnTotal !== undefined && perTurnTotal > 0) {
							progress.contextTokens = perTurnTotal;
						}
					}
				}
				break;
			}

			case "agent_end":
				// Extract final content from assistant messages only (not user prompts)
				if (event.messages && Array.isArray(event.messages)) {
					for (const msg of event.messages) {
						if ((msg as { role?: string })?.role !== "assistant") continue;
						const messageContent = getMessageContent(msg);
						if (messageContent && Array.isArray(messageContent)) {
							for (const block of messageContent) {
								if (block.type === "text" && block.text) {
									// The first nonempty final block supersedes all message_end fallback text.
									if (!hasFinalOutput) {
										outputChunks.length = 0;
										hasFinalOutput = true;
									}
									outputChunks.push(block.text);
								}
							}
						}
					}
				}
				paused = (event as { stopReason?: string }).stopReason === "paused";
				flushProgress = true;
				break;
		}

		scheduleProgress(flushProgress);
	};

	const runSubagent = async (): Promise<{
		exitCode: number;
		error?: string;
		localErrorSummary?: LocalErrorSummary;
		aborted?: boolean;
		abortReason?: string;
		setupFailure?: SetupFailureSummary;
		probeAccepted?: boolean;
		preflightFailure?: AutoroutingPreflightFailure;
		preflightFenceCrossed?: boolean;
		preflightCommitFailure?: boolean;
		durationMs: number;
	}> => {
		let openedSessionManager: SessionManager | null = null;
		let postFencePublication: Promise<void> | undefined;
		let finishPublicationCleanup: (() => void) | undefined;
		let liveHandleManager: AsyncJobManager | undefined;
		const liveSubagentId = options.subagentId ?? id;
		const sessionAbortController = new AbortController();
		let exitCode = 0;
		let error: string | undefined;
		let localErrorSummary: LocalErrorSummary | undefined;
		let aborted = false;
		let abortReasonText: string | undefined;
		let setupFailure: SetupFailureSummary | undefined;
		const checkAbort = () => {
			if (abortSignal.aborted) {
				aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
				if (aborted) {
					abortReasonText ??= resolveAbortReasonText();
				}
				exitCode = 1;
				throw new ToolAbortError();
			}
		};
		const awaitAbortable = async <T>(promise: Promise<T>): Promise<T> => {
			checkAbort();
			const { promise: abortPromise, reject } = Promise.withResolvers<never>();
			const onAbort = () => {
				try {
					checkAbort();
				} catch (err) {
					reject(err);
				}
			};
			abortSignal.addEventListener("abort", onAbort, { once: true });
			try {
				return await Promise.race([promise, abortPromise]);
			} finally {
				abortSignal.removeEventListener("abort", onAbort);
			}
		};

		// Cancellation stops observation, not an in-flight filesystem operation.
		// Only the losing acquisition needs a separate owner for its eventual result.
		const awaitIssuance = async <T>(open: () => Promise<T>, retire: (issued: T) => Promise<void>): Promise<T> => {
			checkAbort();
			const jobs = options.asyncJobManager ?? AsyncJobManager.instance();
			const finish = jobs?.beginPublicationCleanup(liveSubagentId);
			let opening: Promise<T> | undefined;
			let deferred = false;
			try {
				opening = open();
				return await awaitAbortable(opening);
			} catch (error) {
				if (abortSignal.aborted && opening) {
					deferred = true;
					void opening
						.then(retire)
						.finally(finish)
						.catch(error => logger.error("Cancelled subagent issuance or cleanup failed", { id, error }));
				}
				throw error;
			} finally {
				if (!deferred) finish?.();
			}
		};
		const retireSession = async (session: SessionManager) => {
			try {
				await session.discardStaged();
			} catch (error) {
				logger.error("Cancelled subagent staging discard failed", { id, error });
			} finally {
				await session.close();
			}
		};

		try {
			checkAbort();
			// Pin authStorage to modelRegistry.authStorage — mirrors the createAgentSession invariant.
			const registryFromParent = options.modelRegistry !== undefined;
			const effectiveAgentDir = options.agentDir ?? settings.getAgentDir();
			const registryAuthStorage =
				options.authStorage ??
				options.modelRegistry?.authStorage ??
				(await awaitAbortable(discoverAuthStorage(effectiveAgentDir)));
			if (options.modelRegistry === undefined && options.authStorage === undefined)
				ownedAuthStorage = registryAuthStorage;
			ownedModelRegistry = options.modelRegistry
				? undefined
				: new ModelRegistry(registryAuthStorage, path.join(effectiveAgentDir, "models.yml"), settings, {
						agentDir: effectiveAgentDir,
						automaticRefresh: false,
					});
			let modelRegistry = options.modelRegistry ?? ownedModelRegistry!;
			const authStorage = modelRegistry.authStorage;
			// Reject if both authStorage and modelRegistry are provided with different instances.
			if (
				options.authStorage !== undefined &&
				options.modelRegistry !== undefined &&
				options.authStorage !== authStorage
			) {
				throw new Error(
					"options.authStorage and options.modelRegistry.authStorage must be the same instance or one must be omitted",
				);
			}
			checkAbort();
			if (!registryFromParent) {
				await awaitAbortable(
					modelRegistry.refresh(
						"online-if-uncached",
						options.parentCredentialSessionId ?? options.parentSessionId,
					),
				);
			} else {
				logger.debug("runSubagent: reusing parent modelRegistry; skipping refresh");
			}
			checkAbort();

			const canonicalChildScope = getSubagentCanonicalScope(options.parentSessionId, options.subagentId ?? id);

			if (options.preflightProbe || options.preflightDurable) preflightOperation = "auth_resolve";
			const resolveConfiguredModel = () =>
				resolveModelOverrideWithAuthFallback(
					modelPatterns,
					options.preflightProbe || options.preflightDurable ? undefined : options.parentActiveModelPattern,
					modelRegistry,
					settings,
					options.parentCredentialSessionId ?? options.parentSessionId,
					{
						managedFallback: true,
						...(options.parentActiveModelProfile ? { aliasIntent: "preset-equivalent" } : {}),
					},
					canonicalChildScope,
				);
			let resolution = await awaitAbortable(resolveConfiguredModel());
			if (
				!resolution.model &&
				registryFromParent &&
				isExplicitProviderModelOverride(modelPatterns) &&
				resolution.skips.some(skip => skip.reason === "unknown_model")
			) {
				ownedModelRegistry = new ModelRegistry(
					registryAuthStorage,
					path.join(effectiveAgentDir, "models.yml"),
					settings,
					{
						agentDir: effectiveAgentDir,
						automaticRefresh: false,
					},
				);
				await awaitAbortable(
					refreshMissingQualifiedModelProviders(
						modelPatterns,
						ownedModelRegistry,
						options.parentCredentialSessionId ?? options.parentSessionId,
					),
				);
				modelRegistry = ownedModelRegistry;
				resolution = await awaitAbortable(resolveConfiguredModel());
			}
			const {
				model,
				thinkingLevel: resolvedThinkingLevel,
				explicitThinkingLevel,
				authFallbackUsed: resolvedAuthFallbackUsed,
				requestedModel,
				fallbackReason,
				activeIndex,
				parentFallbackSelector,
				skips,
			} = resolution;
			if (options.requiredModel && model && formatModelString(model) !== options.requiredModel) {
				throw new Error(
					`Requested model ${options.requiredModel} is no longer available; refusing to substitute it.`,
				);
			}
			if (!model && isExplicitProviderModelOverride(modelPatterns)) {
				const skipReasons = [...new Set(skips.map(skip => skip.reason))];
				if ((options.preflightProbe || options.preflightDurable) && skipReasons.includes("unauthenticated")) {
					preflightOperation = "auth_resolve";
					throw Object.assign(new Error("autorouting credential unavailable"), {
						transient: false,
						credentialMissing: true,
					});
				}
				const reason = skipReasons.includes("unauthenticated")
					? "authentication failed"
					: skipReasons.includes("unknown_model")
						? "is missing from the catalog"
						: "could not be resolved";
				throw new Error(
					`Requested model ${modelPatterns.join(", ")} ${reason}. Explicit provider/model selectors fail closed and do not fall back to the parent session model.`,
				);
			}
			if (
				(options.preflightProbe || options.preflightDurable) &&
				model &&
				typeof modelRegistry.getApiKey === "function"
			) {
				preflightOperation = "auth_resolve";
				const exactKey = await awaitAbortable(
					modelRegistry.getApiKey(model, options.parentCredentialSessionId ?? options.parentSessionId),
				);
				if (!exactKey)
					throw Object.assign(new Error("autorouting credential unavailable"), {
						transient: false,
						// Explicit signal: credentials were looked up successfully and are simply absent for
						// this candidate. Distinguishes the deliberate "advance to next candidate" case from
						// an unexpected error the lookup itself threw (see classifyAutoroutingPreflightFailure).
						credentialMissing: true,
					});
			}
			authFallbackUsed = resolvedAuthFallbackUsed;
			if (model) {
				resolvedModelString = formatModelString(model);
				activeProviderModelString = resolvedModelString;
			}
			progress.fastMode = isFastForModel(model);
			if (authFallbackUsed && model && requestedModel) {
				modelSubstitutionWarning = {
					requested: formatModelString(requestedModel),
					effective: formatModelString(model),
					reason: fallbackReason ?? "auth_unavailable",
				};
				progress.modelSubstitutionWarning = modelSubstitutionWarning;
				logger.warn("Subagent model has no working credentials; falling back to parent session model", {
					requested: modelSubstitutionWarning.requested,
					parentModel: options.parentActiveModelPattern,
					resolvedProvider: model.provider,
					resolvedModel: model.id,
				});
			}
			// Record which model the subagent actually runs on (and any auth fallback,
			// see #985) so the subagent panel can surface it to the user.
			if (model) {
				(options.asyncJobManager ?? AsyncJobManager.instance())?.updateSubagentModel?.(options.subagentId ?? id, {
					requestedModel: modelSubstitutionWarning?.requested ?? resolvedModelString,
					effectiveModel: resolvedModelString,
					modelFellBack: authFallbackUsed === true,
					...(authFallbackUsed === true ? { modelFallbackReason: "no_credentials" } : {}),
					fastMode: progress.fastMode,
				});
			}
			if (model?.contextWindow && model.contextWindow > 0) {
				progress.contextWindow = model.contextWindow;
			}
			const forkContextSeed =
				!options.trustedPromptOnly && options.forkContextSeed
					? trimForkContextSeedForModel(options.forkContextSeed, model)
					: undefined;
			const effectiveThinkingLevel = explicitThinkingLevel
				? resolvedThinkingLevel
				: (thinkingLevel ?? resolvedThinkingLevel);
			effectiveThinkingLevelForWarning = effectiveThinkingLevel;

			preflightOperation = "session_open";
			const childCwd = worktree ?? cwd;
			if (
				options.parentFilesystemRoot &&
				(await directoryEscapesWorkspace(options.parentFilesystemRoot, childCwd))
			) {
				throw new Error(`Task worktree escapes the confined session root (${options.parentFilesystemRoot}).`);
			}
			const persistence = options.managedPersistence;
			const hostSessionStorage = options.hostSessionStorage;
			let configuredHostStorage = false;
			if (!hostSessionStorage) {
				try {
					configuredHostStorage = resolveConfiguredHostSessionStorageModule().kind !== "unset";
				} catch {
					configuredHostStorage = true;
				}
			}
			const providerStorageMode = hostSessionStorage !== undefined || configuredHostStorage;
			const requireFileAlternative = (operation: string): void => {
				if (providerStorageMode)
					throw new Error(
						`Host-provided session storage cannot use FileSessionStorage for ${operation}; refusing to fall back.`,
					);
			};
			const subagentStorage = (): SessionStorage => {
				if (hostSessionStorage) return hostSessionStorage;
				if (configuredHostStorage)
					throw new Error(
						"Host session storage is configured but was not propagated to the subagent; refusing to open its transcript with FileSessionStorage.",
					);
				return new FileSessionStorage();
			};
			let sessionManager: SessionManager;
			if (options.preflightProbe) {
				sessionManager = SessionManager.inMemory(worktree ?? cwd);
			} else if (options.preflightDurable) {
				if (persistence) {
					requireFileAlternative("staged managed publication");
					sessionManager = await awaitIssuance(
						() =>
							persistence.openStagedSession(
								childCwd,
								options.autoroutingAttemptId,
								options.parentFilesystemRoot ? "cwd" : undefined,
							),
						retireSession,
					);
				} else if (sessionFile) {
					requireFileAlternative("staged preflight publication");
					sessionManager = await awaitIssuance(
						() =>
							SessionManager.openStaged(
								sessionFile,
								undefined,
								options.autoroutingAttemptId,
								options.parentFilesystemRoot ? "cwd" : undefined,
								childCwd,
								options.parentArtifactManager,
							),
						retireSession,
					);
				} else {
					sessionManager = SessionManager.inMemory(worktree ?? cwd);
				}
			} else if (options.managedPersistence) {
				requireFileAlternative("managed persistence");
				sessionManager = await awaitAbortable(
					options.managedPersistence.openSession(
						worktree ?? cwd,
						subagentSettings.get("sessionMemory.mode"),
						options.parentFilesystemRoot ? "cwd" : undefined,
					),
				);
			} else if (sessionFile) {
				sessionManager = await awaitAbortable(
					SessionManager.open(
						sessionFile,
						SessionManager.explicitDestination(path.dirname(sessionFile)),
						subagentStorage(),
						subagentSettings.get("session.directoryMigration") === "disabled" ? "disabled" : "copy-retain",
						subagentSettings.get("sessionMemory.mode"),
						// Subagent children claim nothing yet (single-owner design §13 L2).
						"exempt",
						options.parentFilesystemRoot ? "create" : "none",
						options.parentFilesystemRoot ? childCwd : undefined,
					),
				);
			} else {
				sessionManager = SessionManager.inMemory(worktree ?? cwd);
			}
			openedSessionManager = sessionManager;
			if (options.parentFilesystemRoot) {
				const sessionCwd = sessionManager.getCwd();
				if (
					resolveEquivalentPath(sessionCwd) !== resolveEquivalentPath(childCwd) ||
					(await directoryEscapesWorkspace(options.parentFilesystemRoot, sessionCwd))
				) {
					await sessionManager.close().catch(() => {});
					if (openedSessionManager === sessionManager) openedSessionManager = null;
					throw new Error(`Task session root ${sessionCwd} does not match the confined child cwd (${childCwd}).`);
				}
				// Managed, explicit, and staged opens already carry the scope; only an
				// in-memory manager (a parent with no session store persists no child)
				// still needs it, and confineToCwd() rejects a published unconfined transcript.
				if (!sessionManager.isFilesystemConfined()) sessionManager.confineToCwd();
			}
			if (options.parentArtifactManager && !options.preflightProbe && !options.preflightDurable) {
				sessionManager.adoptArtifactManager(options.parentArtifactManager);
			} else if (
				options.preflightDurable &&
				!options.managedPersistence &&
				!sessionFile &&
				options.parentArtifactManager
			) {
				// Only an in-memory session did not go through a staged session factory.
				const parent = options.parentArtifactManager;
				sessionManager.adoptArtifactManager(
					await awaitIssuance(
						() => parent.createAttemptStaging(options.autoroutingAttemptId ?? crypto.randomUUID()),
						attempt => attempt.discardAttemptStaging(),
					),
					parent,
				);
			}

			// Subagents do not inherit or discover MCP runtime tools in the GJC surface.
			const enableMCP = false;

			// Derive subagent-scoped telemetry from the parent's config so the
			// child loop's spans nest under the parent's active execute_tool span
			// (OTEL context propagation handles parent linkage automatically),
			// carry the subagent's own agent identity, and use the subagent's
			// own session id for `gen_ai.conversation.id`.
			const subagentAgentIdentity: AgentIdentity | undefined = options.parentTelemetry
				? { id, name: agent.name, description: agent.description }
				: undefined;
			let subagentTokenTurn = 0;
			const tokenLogDir = options.parentSessionId
				? path.join(sessionRoot(cwd, options.parentSessionId), "token-logs")
				: undefined;
			const subagentTelemetry: AgentTelemetryConfig | undefined =
				options.parentTelemetry && subagentAgentIdentity
					? {
							...options.parentTelemetry,
							agent: subagentAgentIdentity,
							// Clear parent's conversationId; the child loop falls back to
							// its own AgentLoopConfig.sessionId.
							conversationId: undefined,
							// Intentionally REPLACES (does not chain) the parent's onChatUsage:
							// the parent handler attributes turns to subagentId "root", so
							// chaining it here would double-log every subagent turn under root.
							// Subagent turns are attributed to this child's id instead.
							onChatUsage: async event => {
								if (!tokenLogDir) return;
								subagentTokenTurn += 1;
								await persistTaskTokenLog(
									taskTokenLogFromUsage(event.usage, {
										subagentId: id,
										agent: agent.name,
										// Monotonic 1-based sequence per subagent session
										// (event.stepNumber is 0-based and -1 for oneshots).
										turn: subagentTokenTurn,
										at: new Date().toISOString(),
										model: event.model,
										cost: event.cost,
									}),
									{ dir: tokenLogDir },
								);
							},
						}
					: undefined;

			if (options.parentTelemetry && subagentAgentIdentity) {
				const parentTelemetryHandle = resolveTelemetry(
					options.parentTelemetry,
					options.parentTelemetry.conversationId,
				);
				recordHandoff(parentTelemetryHandle, {
					fromAgent: options.parentTelemetry.agent,
					toAgent: subagentAgentIdentity,
				});
			}

			const { normalized: normalizedOutputSchema } = normalizeSchema(outputSchema);

			const forkContextNotice =
				forkContextSeed && forkContextSeed.metadata.includedMessages > 0
					? `This subagent was started with a forked snapshot of the parent conversation. Included ${forkContextSeed.metadata.includedMessages} message(s), skipped ${forkContextSeed.metadata.skippedMessages}, approximately ${forkContextSeed.metadata.approximateTokens} tokens. The snapshot is not live.${ircEnabled ? " Use IRC for live coordination." : " Rely on the explicit assignment and supplied context for coordination."}`
					: "";

			const includeProjectPlugins = !options.parentFilesystemRoot;
			const agentSubskillBlock = options.trustedPromptOnly
				? ""
				: await buildAgentSubskillInjection({
						cwd,
						sessionId: options.parentSessionId,
						agentName: agent.name,
						includeProject: includeProjectPlugins,
					});

			let agentPromptAdditions = { appendix: "", advertisement: "" };
			if (!options.trustedPromptOnly) {
				try {
					agentPromptAdditions = await renderAgentPromptAdditions({
						cwd,
						agentName: agent.name,
						includeProject: includeProjectPlugins,
					});
				} catch (error) {
					logger.warn("Failed to render GJC plugin agent prompt additions", { error });
				}
			}

			if (options.preflightProbe || options.preflightDurable) preflightOperation = "tool_bootstrap";
			const childBash = resolveChildBashRestriction({
				parentProfile: options.bashRestrictionProfile,
				parentPrefixes: options.parentBashAllowedPrefixes,
				childPrefixes: agent.bashAllowedPrefixes,
			});
			// Keep the task/artifact ID stable; only its live registry address can collide.
			const agentId = availableTaskAgentId(agentRegistry, id);
			const { session } = await awaitAbortable(
				canonicalSdk.createAgentSession({
					cwd: worktree ?? cwd,
					agentDir: options.agentDir,
					profileAuthority: options.profileAuthority,
					confineNetwork: options.parentConfineNetworkMode,
					authStorage,
					modelRegistry,
					settings: subagentSettings,
					providerSessionId: canonicalChildScope,
					model,
					requiredMaintenanceModel: options.requiredModel,
					thinkingLevel: effectiveThinkingLevel,
					activeModelProfile: options.parentActiveModelProfile,
					modelProfileOwnershipMarker: options.parentModelProfileOwnershipMarker,
					credentialSessionId: options.parentCredentialSessionId ?? options.parentSessionId,
					modelSubstitution:
						modelSubstitutionWarning?.reason === "auth_unavailable" && requestedModel
							? { requestedModel, reason: modelSubstitutionWarning.reason }
							: undefined,
					toolNames,
					strictToolAllowlist,
					alwaysActiveToolNames: ircEnabled ? ["irc"] : undefined,
					outputSchema,
					requireYieldTool: true,
					trustedPromptOnly: options.trustedPromptOnly,
					contextFiles: options.contextFiles,
					skills: options.skills,
					promptTemplates: options.promptTemplates,
					workspaceTree: options.workspaceTree,
					systemPrompt: defaultPrompt => {
						if (options.trustedPromptOnly) {
							if (defaultPrompt.length !== 0)
								throw new Error("An audit child cannot inherit a default system prompt.");
							return [agent.systemPrompt.trim()];
						}
						const renderedRole = prompt.render(agent.systemPrompt, {
							// Typed executionMode wins; assignment text is compatibility-only (#2698 / #2456).
							ultragoalRedTeam: resolveUltragoalRedTeamActivation({
								executionMode: options.executionMode,
								assignment: options.assignment ?? task,
							}),
						});
						const subagentPrompt = prompt.render(subagentSystemPromptTemplate, {
							agent: containSubagentRoleBody(renderedRole),
							context: options.context?.trim() ?? "",
							worktree: worktree ?? "",
							outputSchema: normalizedOutputSchema,
							contextFile: contextFileForPrompt,
							ircPeers: ircEnabled ? renderIrcPeerRoster(agentRegistry, agentId) : "",
							ircSelfId: ircEnabled ? agentId : "",
							forkContext: forkContextNotice,
						});
						// Order: base agent prompt -> agent appendix -> Tier-1 advertisement -> Tier-2 body.
						const appendixPart = agentPromptAdditions.appendix ? `\n\n${agentPromptAdditions.appendix}` : "";
						const advertPart = agentPromptAdditions.advertisement
							? `\n\n${agentPromptAdditions.advertisement}`
							: "";
						const promptWithSubskills = `${subagentPrompt}${appendixPart}${advertPart}${agentSubskillBlock}`;
						return defaultPrompt.length === 0
							? [promptWithSubskills]
							: [...defaultPrompt.slice(0, -1), promptWithSubskills, defaultPrompt[defaultPrompt.length - 1]];
					},
					sessionManager,
					hasUI: false,
					spawns: spawnsEnv,
					taskDepth: childDepth,
					currentAgentType: agent.name,
					// A trusted-prompt child loads no workspace sub-skill tools.
					gjcSubskillToolContext: options.trustedPromptOnly
						? undefined
						: {
								cwd,
								sessionId: options.parentSessionId,
								parent: agent.name,
								phase: "prompt",
							},
					parentHindsightSessionState: options.parentHindsightSessionState,
					parentTaskPrefix: id,
					inheritedAsyncJobManager: options.asyncJobManager,
					inheritedMcpManager: options.parentMcpManager,
					enableMcpAutoload: options.parentEnableMcpAutoload,
					agentId,
					agentDisplayName: agent.name,
					agentRosterLabel: options.description,
					bashAllowedPrefixes: childBash.bashAllowedPrefixes,
					bashRestrictionProfile: childBash.bashRestrictionProfile,
					enableLsp: lspEnabled,
					skipPythonPreflight,
					enableMCP,
					localProtocolOptions: options.localProtocolOptions,
					telemetry: subagentTelemetry,
					forkContextSeed,
					agentRegistry,
					...(options.extensions ? { extensions: options.extensions } : {}),
					...(options.findSkipsSymlinks ? { findSkipsSymlinks: true } : {}),
					...(options.skipIgnoreFiles ? { skipIgnoreFiles: true } : {}),
					...(options.trustedPromptOnly
						? { rules: [], disableExtensionDiscovery: true, loadGjcPlugins: false }
						: {}),
					parentTaskPool: options.parentTaskPool,
					shouldPause: () => pauseRequested,
				}),
			);

			activeSession = session;
			if (options.trustedPromptOnly && toolNames) {
				// Plugin, sub-skill, and extension tools are always added on top of `toolNames`.
				await session.setActiveToolsByName(toolNames, { persistMCPSelection: false });
			}
			// Plan mode is session state, not a tool-list filter. Copy it before the
			// first prompt so product writes hit the same read-only guard as the parent.
			if (options.planModeState?.enabled) {
				session.setPlanModeState({
					enabled: true,
					planFilePath: options.planModeState.planFilePath,
					...(options.planModeState.workflow ? { workflow: options.planModeState.workflow } : {}),
					...(options.planModeState.reentry !== undefined ? { reentry: options.planModeState.reentry } : {}),
				});
			}
			// `allow` is the child default. deny/prompt must be copied before the first prompt.
			if (options.sdkPermissionMode === "deny" || options.sdkPermissionMode === "prompt") {
				session.setSdkPermissionMode(options.sdkPermissionMode);
			}
			const approvalBridge = permissionOnlyBridge(options.clientBridge);
			if (approvalBridge) session.setClientBridge(approvalBridge);
			if (options.sdkPermissionProvider) session.setSdkPermissionProvider(options.sdkPermissionProvider);
			const configuredChildChain = parentFallbackSelector ? [parentFallbackSelector] : modelPatterns;
			session.setConfiguredModelChain("default", configuredChildChain, "subagent", agent.name, true);
			if (!parentFallbackSelector) {
				session.seedDefaultFallbackResolution(activeIndex ?? 0, skips);
			}
			const liveSubagentId = options.subagentId ?? id;
			const manager = options.asyncJobManager ?? AsyncJobManager.instance();
			liveHandleManager = manager ?? undefined;
			const registerLiveHandle = (): void => {
				if (options.preflightProbe || liveHandleRegistered || !manager) return;
				manager.registerLiveHandle(liveSubagentId, {
					requestPause: () => {
						pauseRequested = true;
					},
					injectMessage: async (content, deliverAs, opts) => {
						if (deliverAs === "nextTurn") {
							await session.prompt(content, { attribution: "agent" });
							return;
						}
						if (deliverAs === "steer") {
							const from = opts?.fromAgentId ?? manager.getSubagentRecord(liveSubagentId)?.ownerId ?? "?";
							session.emitSubagentSteerObservation({ from, to: liveSubagentId, body: content });
						}
						await session.sendUserMessage(content, { deliverAs });
					},
				});
				liveHandleRegistered = true;
			};
			const emitLifecycleStart = (): void => {
				if (options.preflightProbe || lifecycleStarted || !options.eventBus) return;
				options.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
					id,
					agent: agent.name,
					agentSource: agent.source,
					description: options.description,
					status: "started",
					sessionFile: sessionFile ?? undefined,
					index,
				});
				lifecycleStarted = true;
			};
			if (!options.preflightProbe && !options.preflightDurable) {
				registerLiveHandle();
				emitLifecycleStart();
			}

			const subagentToolNames = session.getActiveToolNames();
			const parentOwnedToolNames = new Set(["todo_write"]);
			const filteredSubagentTools = subagentToolNames.filter(name => !parentOwnedToolNames.has(name));
			if (filteredSubagentTools.length !== subagentToolNames.length) {
				await awaitAbortable(
					session.setActiveToolsByName(filteredSubagentTools, { explicit: false, persistMCPSelection: false }),
				);
			}

			if (!options.preflightProbe && !options.preflightDurable) {
				session.sessionManager.appendSessionInit({
					systemPrompt: session.agent.state.systemPrompt.join("\n\n"),
					task,
					tools: session.getActiveToolNames(),
					outputSchema,
					forkContext: options.forkContextSeed?.metadata,
				});
			}

			abortSignal.addEventListener(
				"abort",
				() => {
					void session.abort();
				},
				{ once: true, signal: sessionAbortController.signal },
			);
			// Defensive: if the wall-clock timer (or external signal) fired during
			// the awaited setup above, the listener registration races the dispatch
			// and may not observe the already-fired abort event. Mirror it manually.
			if (abortSignal.aborted) {
				void session.abort();
			}

			const extensionRunner = session.extensionRunner;
			const pendingExtensionMessages: Promise<void>[] = [];
			// Disposable preflight probes execute an in-memory candidate session purely to observe a
			// live model provider; they are discarded at the acceptance fence, so user/session
			// extensions (session_start emits and tool wrappers) must never run against them.
			if (extensionRunner && !options.preflightProbe) {
				extensionRunner.initialize(
					{
						// Extension sends are INDEPENDENT producers (see runtime-init):
						// classify them at the trusted adapter so a terminal abort keeps
						// them rather than dropping them as turn-owned continuations.
						sendMessage: (message, options) => {
							const sendPromise = session
								.sendCustomMessage(message, { ...options, origin: "external" })
								.catch(e => {
									logger.error("Extension sendMessage failed", {
										error: e instanceof Error ? e.message : String(e),
									});
								});
							pendingExtensionMessages.push(sendPromise);
						},
						sendUserMessage: (content, options) => {
							const send = session.sendUserMessage(content, options);
							const observedSend = send.catch(e => {
								logger.error("Extension sendUserMessage failed", {
									error: e instanceof Error ? e.message : String(e),
								});
							});
							pendingExtensionMessages.push(observedSend);
							return send;
						},
						appendEntry: (customType, data) => {
							// A shared-append session refuses the legacy append after its first
							// canonical publication; publish through the session's admitted path.
							void session.appendCustomEntryInBackground(customType, data);
						},
						setLabel: (targetId, label) => {
							void session.appendLabelChangeInBackground(targetId, label);
						},
						getActiveTools: () => session.getActiveToolNames(),
						getAllTools: () => session.getAllToolNames(),
						resolveTool: name => {
							const tool = session.getToolByName(name);
							return tool
								? { safeSummary: tool.safeSummary, safeSummaryFields: tool.safeSummaryFields }
								: undefined;
						},
						setActiveTools: (toolNames: string[]) =>
							session.setActiveToolsByName(toolNames.filter(name => !parentOwnedToolNames.has(name))),
						getCommands: () => getSessionSlashCommands(session),
						setModel: model => runExtensionSetModel(session, model),
						getThinkingLevel: () => session.thinkingLevel,
						setThinkingLevel: (level, persist) => session.setThinkingLevel(level, persist),
						getThinkingVisibility: () => session.getThinkingVisibility(),
						setThinkingVisibility: (visibility, persist) => session.setThinkingVisibility(visibility, persist),
						cycleThinkingLevel: () => session.cycleThinkingLevel(),
						setThinkingLevelForControl: (level, persist) => session.setThinkingLevelForControl(level, persist),
						setThinkingVisibilityForControl: (visibility, persist) =>
							session.setThinkingVisibilityForControl(visibility, persist),
						setModelTemporaryForControl: (model, expectedSessionId, thinkingLevel) =>
							session.setModelTemporaryForControl(model, expectedSessionId, thinkingLevel),
						bindStartupModelForControl: (model, expectedSessionId, thinkingLevel, options) =>
							session.bindStartupModelForControl(model, expectedSessionId, thinkingLevel, options),
						fetchUsageReportsForControl: () => session.fetchUsageReportsForControl(),
						getThinkingScopeForControl: () => session.getThinkingScopeForControl(),
						getSessionName: () => session.sessionManager.getSessionName(),
						setSessionName: async name => {
							await session.sessionManager.setSessionName(name, "user");
						},
					},
					{
						getModel: () => session.model,
						getCredentialSessionId: () => session.credentialSessionId,
						getCanonicalSessionId: () => session.sessionId,
						isIdle: () => !session.isStreaming,
						getActivePromptHandle: () => session.activePromptHandle,
						abort: () => session.abort(),
						abortPromptAndWait: (handle, options) => session.abortPromptAndWait(handle, options),
						hasPendingMessages: () => session.queuedMessageCount > 0,
						getPendingMessageCounts: () => session.pendingMessageCounts,
						getTranscript: () => session.getTranscript(),
						getTranscriptBody: entryId => session.getTranscriptBody(entryId),
						getGoalState: () => session.getGoalModeState(),
						getTodoState: () => session.getTodoPhases(),
						getQueuedMessages: () => session.getQueuedMessageEntries(),
						getActiveTools: () => session.getActiveToolNames(),
						getAllTools: () => session.getAllToolNames(),
						resolveTool: name => {
							const tool = session.getToolByName(name);
							return tool
								? { safeSummary: tool.safeSummary, safeSummaryFields: tool.safeSummaryFields }
								: undefined;
						},
						shutdown: () => {},
						getContextUsage: () => session.getContextUsage(),
						getSystemPrompt: () => session.systemPrompt,
						compact: instructionsOrOptions => runExtensionCompact(session, instructionsOrOptions),
						clearContext: () => session.clearContext(),
					},
				);
				extensionRunner.onError(err => {
					logger.error("Extension error", { path: err.extensionPath, error: err.error });
				});
				await awaitAbortable(extensionRunner.emit({ type: "session_start" }));
				while (pendingExtensionMessages.length > 0) {
					await awaitAbortable(Promise.all(pendingExtensionMessages.splice(0)));
				}
			}

			const MAX_YIELD_RETRIES = 3;
			unsubscribe = session.subscribe(event => {
				sessionEventOrdinal += 1;
				const eventOrdinal = sessionEventOrdinal;
				if (event.type === "auto_retry_start") {
					retryStartOrdinal = eventOrdinal;
					for (const message of session.messages) {
						if (message.role === "assistant") rememberAssistantMessage(message);
					}
					const failedAssistant = session.getLastAssistantMessage();
					progress.retryState = {
						attempt: event.attempt,
						maxAttempts: event.maxAttempts,
						unbounded: event.unbounded,
						kind: classifyProviderRetryFromTransport({
							providerCode: failedAssistant?.transportFailure?.providerCode,
							errorMessage: event.errorMessage,
						}),
						provider: providerNameFromModel(
							activeProviderModelString ?? lastAssistantModelString ?? resolvedModelString,
						),
						lastProviderProgressAtMs,
						delayMs: event.delayMs,
						errorMessage: event.errorMessage,
						startedAtMs: Date.now(),
					};
					progress.retryFailure = undefined;
					scheduleProgress(true);
					return;
				}
				if (event.type === "auto_retry_end") {
					const attempt = progress.retryState?.attempt ?? event.attempt;
					progress.retryState = undefined;
					if (!event.success) {
						const failed = session.getLastAssistantMessage();
						const facts =
							(failed as (AssistantMessage & { transportFailure?: TransportFailureFacts }) | undefined)
								?.transportFailure ?? (failed ? transportFailureFacts(failed) : undefined);
						progress.retryFailure = {
							attempt,
							errorMessage: event.finalError ?? "Auto-retry failed",
							...(facts ? { failureClass: classifyFallbackTrigger(facts).class } : {}),
						};
					}
					scheduleProgress(true);
					return;
				}
				if (event.type === "model_fallback_switched") {
					activeProviderModelString = event.to;
					progress.fastMode = isFastForModel(session.model);
					// Keep the fallback metadata on the SAME manager the initial
					// update used: another session may have become the
					// process-global instance, and writing to it would leave this
					// session's subagent metadata stale or overwrite an unrelated
					// same-ID record (review thread P2).
					(options.asyncJobManager ?? AsyncJobManager.instance())?.updateSubagentModel?.(
						options.subagentId ?? id,
						{
							requestedModel: modelSubstitutionWarning?.requested ?? resolvedModelString,
							effectiveModel: event.to,
							modelFellBack: true,
							modelFallbackReason: event.reason,
							fastMode: progress.fastMode,
						},
					);
					scheduleProgress(true);
					forwardSubagentEvent(event);
					return;
				}
				if (isAgentEvent(event)) {
					try {
						processEvent(event, eventOrdinal);
					} catch (err) {
						logger.error("Subagent event processing failed", {
							error: err instanceof Error ? err.message : String(err),
						});
						requestAbort("terminate");
					}
				}
			});

			checkAbort();
			// Autoload skills via sendCustomMessage (same mechanic as /skill:<name>)
			if (!options.trustedPromptOnly && options.autoloadSkills?.length) {
				for (const skill of options.autoloadSkills) {
					if (!projectAgentMayPreloadSkill(options.agent.source, skill.name)) continue;
					const { message } = await buildSkillPromptMessage(skill, "", {
						includeProject: includeProjectPlugins,
					});
					await session.sendCustomMessage(
						{
							customType: SKILL_PROMPT_MESSAGE_TYPE,
							content: message,
							display: false,
							details: { name: skill.name, path: skill.filePath },
						},
						{ triggerTurn: false },
					);
				}
			}
			if (options.preflightProbe || options.preflightDurable) preflightOperation = "preflight_validation";
			const runMode = options.runMode ?? "initial";
			const publishPostFence = async (): Promise<void> => {
				if (!options.preflightDurable) return;
				if (postFencePublication) return postFencePublication;
				checkAbort();
				finishPublicationCleanup = manager?.beginPublicationCleanup(liveSubagentId);
				postFencePublication = (async () => {
					if (!openedSessionManager) throw new Error("preflight session manager unavailable");
					try {
						// The staged transcript and artifacts become visible only here, at
						// the real provider acceptance fence.
						await openedSessionManager.commitStaged({ deferArtifactFinalize: true });
						checkAbort();
						session.sessionManager.appendSessionInit({
							systemPrompt: session.agent.state.systemPrompt.join("\n\n"),
							task,
							tools: session.getActiveToolNames(),
							outputSchema,
							forkContext: options.forkContextSeed?.metadata,
						});
						await openedSessionManager.refreshStagedCommitSnapshot();
						checkAbort();
						openedSessionManager.assertStagedCommitAuthority();
						openedSessionManager.finalizeStagedCommit();
						// Visibility is irreversible after promotion authority and finalization, including when a lifecycle listener cancels synchronously.
						preflightFenceCrossed = true;
						// Both callbacks are synchronous external surfaces: registration invokes change listeners and start emission invokes lifecycle listeners.
						// Publish only after finalization and the fence, so listener authority changes or registration failures cannot roll back a visible start.
						registerLiveHandle();
						emitLifecycleStart();
						finishPublicationCleanup?.();
						finishPublicationCleanup = undefined;
					} catch (error) {
						preflightCommitFailure = true;
						if (preflightFenceCrossed) throw error;
						try {
							await openedSessionManager.rollbackCommittedStaged();
						} catch (cleanupError) {
							throw new AggregateError(
								[toError(error), toError(cleanupError)],
								"Post-fence publication and cleanup both failed.",
							);
						}
						throw error;
					}
				})();
				return postFencePublication;
			};
			const assertRequiredModel = () => {
				if (
					options.requiredModel &&
					(!session.model || formatModelString(session.model) !== options.requiredModel)
				) {
					throw new Error(`Requested model ${options.requiredModel} changed before dispatch.`);
				}
			};
			const markLlmRequestStarted = async () => {
				assertRequiredModel();
				if (options.preflightProbe) throw new AutoroutingProbeAcceptedError();
				if (options.preflightDurable) await publishPostFence();
				llmRequestStarted = true;
				preflightFenceCrossed = true;
				options.preflightFenceCallback?.();
			};
			const promptOptions = {
				attribution: "agent" as const,
				// A prompt is an LLM request only after AgentSession accepts its
				// preflight fence. Rejections remain setup failures.
				onPreflightAccepted: markLlmRequestStarted,
				onPreflightAcceptCommit: markLlmRequestStarted,
			};
			if (runMode === "message") {
				await awaitAbortable(session.prompt(options.resumeMessage ?? "", promptOptions));
				await awaitAbortable(session.waitForIdle());
			} else if (runMode === "resume") {
				await awaitAbortable(session.prompt("Continue from the paused subagent session state.", promptOptions));
				await awaitAbortable(session.waitForIdle());
			} else {
				if (options.taskImages?.length && !session.model?.input.includes("image")) {
					// Providers drop images a model cannot read; the task would run without evidence it names.
					throw new Error(
						`${session.model ? formatModelString(session.model) : "The resolved model"} does not accept image input, so the ${options.taskImages.length} attached image(s) cannot be read; choose a vision-capable model.`,
					);
				}
				await awaitAbortable(
					session.prompt(
						task,
						options.taskImages?.length ? { ...promptOptions, images: options.taskImages } : promptOptions,
					),
				);
				await awaitAbortable(session.waitForIdle());
			}

			const reminderToolChoiceResult = buildNamedToolChoiceResult("yield", session.model);

			let retryCount = 0;
			while (!paused && !yieldCalled && retryCount < MAX_YIELD_RETRIES && !abortSignal.aborted) {
				// Skip reminders when the model returned a terminal error (e.g.
				// rate-limit cap hit, auth failure). Re-prompting would just
				// hit the same wall, multiplying the failure noise without
				// any chance of producing a yield.
				const lastBeforeReminder = session.getLastAssistantMessage();
				if (lastBeforeReminder?.stopReason === "error") break;
				try {
					retryCount++;
					const reminder = prompt.render(submitReminderTemplate, {
						retryCount,
						maxRetries: MAX_YIELD_RETRIES,
					});

					const isFinalRetry = retryCount >= MAX_YIELD_RETRIES;
					await awaitAbortable(
						session.prompt(reminder, {
							attribution: "agent",
							...(options.requiredModel ? { onPreflightAcceptCommit: assertRequiredModel } : {}),
							...(isFinalRetry && reminderToolChoiceResult.exactNamed && reminderToolChoiceResult.choice
								? { toolChoice: reminderToolChoiceResult.choice }
								: {}),
						}),
					);
					await awaitAbortable(session.waitForIdle());
				} catch (err) {
					// An abort (parent cancel, session shutdown, timeout) rejects
					// awaitAbortable with ToolAbortError — a cancellation, not a prompt
					// failure. Mirror the outer catch's `!abortSignal.aborted` guard so
					// expected cancellations aren't logged at error level.
					if (abortSignal.aborted || err instanceof ToolAbortError) break;
					logger.error("Subagent prompt failed", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}

			await awaitAbortable(session.waitForIdle());
			if (!paused && !yieldCalled && !abortSignal.aborted) {
				exitCode = 0;
			}

			const lastAssistant = session.getLastAssistantMessage();
			if (lastAssistant) {
				if (lastAssistant.stopReason === "aborted") {
					aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
					if (aborted) {
						abortReasonText ??= resolveAbortReasonText();
					}
					exitCode = 1;
				} else if (lastAssistant.stopReason === "error") {
					exitCode = 1;
					error ??= lastAssistant.errorMessage || "Subagent failed";
					// A terminal local (non-provider) failure carries an actionable
					// kind: surface it in the parent receipt instead of the generic
					// "Task failed; error recorded." preview (#4618). Overflow
					// summaries are built ONLY from the structured, identity-checked
					// `bufferOverflow` shape - never the free-form `errorMessage`,
					// which a foreign self-labeled error can fill with arbitrary
					// text. A self-labeled overflow WITHOUT the shape degrades to a
					// neutral sentence instead of forwarding message text.
					if (isAssistantLocalErrorKind(lastAssistant.errorKind)) {
						localErrorSummary = createLocalErrorSummary(
							lastAssistant.errorKind,
							lastAssistant.errorMessage ?? error,
							lastAssistant.bufferOverflow,
						);
					}
				}
				if (options.preflightDurable && preflightFenceCrossed) {
					const facts =
						(lastAssistant as AssistantMessage & { transportFailure?: TransportFailureFacts }).transportFailure ??
						transportFailureFacts(lastAssistant);
					preflightFailure = facts
						? { kind: "transport", class: classifyFallbackTrigger(facts).class }
						: { kind: "transport", class: "other" };
				}
				if (paused) {
					exitCode = 0;
					error = undefined;
				}
			}
			if (lastAssistantModelString && resolvedModelString && lastAssistantModelString !== resolvedModelString) {
				modelSubstitutionWarning ??= {
					requested: resolvedModelString,
					effective: lastAssistantModelString,
					reason: "assistant_model_mismatch",
				};
				progress.modelSubstitutionWarning = modelSubstitutionWarning;
				assistantModelMismatch = true;
			}
		} catch (err) {
			exitCode = 1;
			if (err instanceof AutoroutingProbeAcceptedError) {
				probeAccepted = true;
				exitCode = 0;
				error = undefined;
			} else if (!abortSignal.aborted) {
				error = formatExecutionError(err);
				const postFenceBeforeRequest = options.preflightDurable && preflightFenceCrossed && !llmRequestStarted;
				if (options.preflightDurable && preflightFenceCrossed) {
					// A callback failure after finalized publication does not describe a
					// transport failure; the transcript and artifacts are already visible.
					if (!postFenceBeforeRequest) {
						const facts = transportFactsFromError(err) ?? transportFailureFacts(err);
						preflightFailure = facts
							? { kind: "transport", class: classifyFallbackTrigger(facts).class }
							: { kind: "transport", class: "other" };
					}
				} else if (options.preflightProbe || options.preflightDurable) {
					preflightFailure = classifyAutoroutingPreflightFailure(err, preflightOperation);
				}
				if (!llmRequestStarted && !postFenceBeforeRequest)
					setupFailure = createSetupFailureSummary(err instanceof AggregateError ? error : err);
			}
		} finally {
			// Cancellation cannot interrupt a native move. The publication callback owns rollback;
			// keep its manager alive until it settles, without blocking the abort receipt.
			let deferred = false;
			if (postFencePublication && !preflightFenceCrossed) {
				try {
					await awaitAbortable(postFencePublication);
				} catch (publicationError) {
					if (abortSignal.aborted) {
						deferred = true;
						preflightCommitFailure = true;
					} else if (publicationError instanceof AggregateError) {
						error ??= formatExecutionError(publicationError);
					}
				}
			}
			if (abortSignal.aborted) {
				aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
				if (aborted) {
					abortReasonText ??= resolveAbortReasonText();
				}
				if (exitCode === 0) exitCode = 1;
			}
			sessionAbortController.abort();
			if (liveHandleRegistered) liveHandleManager?.removeLiveHandle(liveSubagentId);
			if (unsubscribe) {
				try {
					unsubscribe();
				} catch {
					// Ignore unsubscribe errors
				}
				unsubscribe = null;
			}
			const cleanup = async () => {
				if (options.preflightDurable && !preflightFenceCrossed && openedSessionManager) {
					try {
						await openedSessionManager.discardStaged();
					} catch (cleanupError) {
						if (deferred) logger.error("Deferred subagent discard failed", { id, error: cleanupError });
						const primary = error ?? "Autorouting preflight candidate failed before acceptance.";
						error = `${primary}\nCleanup failure: ${formatExecutionError(cleanupError)}`;
						setupFailure ??= createSetupFailureSummary(error);
						// Never advance to another candidate over unknown staging residue.
						preflightFailure = { kind: "local", op: "preflight_validation", transient: false };
					}
				}
				if (activeSession) {
					const session = activeSession;
					activeSession = null;
					try {
						// Deferred cleanup already runs outside the cancellation response.
						// Only the job manager may bound its wait; a timeout is not disposal.
						if (deferred) await session.dispose();
						else await untilAborted(AbortSignal.timeout(5000), () => session.dispose());
					} catch (disposeError) {
						if (deferred) logger.error("Deferred subagent disposal failed", { id, error: disposeError });
					}
				}
				ownedModelRegistry?.dispose();
				ownedModelRegistry = undefined;
				ownedAuthStorage?.close();
				ownedAuthStorage = undefined;
			};
			if (deferred && postFencePublication) {
				void postFencePublication
					.catch(error => {
						if (!(error instanceof ToolAbortError)) {
							logger.error("Deferred subagent publication failed", { id, error });
						}
					})
					.finally(cleanup)
					.finally(finishPublicationCleanup)
					.catch(error => logger.error("Deferred subagent cleanup failed", { id, error }));
			} else {
				try {
					await cleanup();
				} finally {
					finishPublicationCleanup?.();
				}
			}
		}

		return {
			exitCode,
			error,
			localErrorSummary,
			aborted,
			abortReason: aborted ? abortReasonText : undefined,
			setupFailure,
			probeAccepted,
			preflightFailure,
			preflightFenceCrossed,
			preflightCommitFailure,
			durationMs: Date.now() - startTime,
		};
	};

	const done = await runSubagent();
	resolved = true;
	listenerController.abort();
	if (runtimeTimeoutId !== undefined) {
		clearTimeout(runtimeTimeoutId);
		runtimeTimeoutId = undefined;
	}

	if (progressTimeoutId) {
		clearTimeout(progressTimeoutId);
		progressTimeoutId = null;
	}

	let exitCode = done.exitCode;
	if (done.error) {
		stderr = done.error;
	}

	let rawOutput = outputChunks.join("");
	const yieldItems = progress.extractedToolData?.yield as YieldItem[] | undefined;
	const reportFindingDetails = progress.extractedToolData?.report_finding as ReportFindingDetails[] | undefined;
	const finalized = finalizeSubprocessOutput({
		rawOutput,
		exitCode,
		stderr,
		terminalFailure: done.error !== undefined || Boolean(done.aborted),
		doneAborted: Boolean(done.aborted),
		signalAborted: Boolean(signal?.aborted),
		yieldItems,
		outputSchema,
	});
	rawOutput = finalized.rawOutput;
	exitCode = finalized.exitCode;
	stderr = finalized.stderr;
	let reviewFindingsRef: ReviewFindingsArtifactRef | undefined;
	let reviewFindingsPublicationFailed = false;
	if (reportFindingDetails && reportFindingDetails.length > 0) {
		try {
			if (options.managedPersistence) {
				reviewFindingsRef = await options.managedPersistence.publishReviewFindings(reportFindingDetails);
			} else {
				const manager = options.parentArtifactManager;
				if (!manager) throw new Error("review findings artifact authority unavailable");
				reviewFindingsRef = await publishReviewFindingsArtifact(
					manager,
					id,
					reportFindingDetails,
					options.assertOwner,
				);
			}
		} catch {
			reviewFindingsPublicationFailed = true;
			exitCode = 1;
			stderr = REVIEW_FINDINGS_ARTIFACT_FAILURE;
			paused = false;
		}
	}
	const lastYield = yieldItems?.[yieldItems.length - 1];
	const yieldAbortReason = lastYield?.status === "aborted" ? lastYield.error || "Subagent aborted task" : undefined;
	const { abortedViaYield, hasYield } = finalized;
	const { content: truncatedOutput, truncated } = truncateTail(rawOutput, {
		maxBytes: MAX_OUTPUT_BYTES,
		maxLines: MAX_OUTPUT_LINES,
	});

	// Write output artifact (input and jsonl already written in real-time)
	// Compute output metadata for agent:// URL integration
	let outputMeta: { lineCount: number; charCount: number; byteSize?: number; sha256?: string } | undefined;
	// Never overwrite the artifact with empty output: a failed/no-op resume leg
	// carries no new information and must preserve the previous retained output.
	if (options.artifactsDir && rawOutput.length > 0) {
		const managedPersistence = options.managedPersistence;
		try {
			const byteSize = Buffer.byteLength(rawOutput, "utf8");
			const lineCount = rawOutput.split("\n").length;
			const sha256 = createHash("sha256").update(rawOutput).digest("hex");
			const createdAt = new Date().toISOString();
			const metadataBytes = Buffer.from(
				JSON.stringify({ id, kind: "agent-output", sizeBytes: byteSize, lineCount, sha256, createdAt }, null, 2),
				"utf8",
			);
			if (managedPersistence) await managedPersistence.publishOutput(rawOutput, metadataBytes);
			else {
				options.assertOwner?.();
				await Bun.write(path.join(options.artifactsDir, `${id}.md`), rawOutput);
				options.assertOwner?.();
				await Bun.write(path.join(options.artifactsDir, `${id}.md.meta.json`), metadataBytes);
			}
			outputMeta = {
				lineCount,
				charCount: rawOutput.length,
				byteSize,
				sha256,
			};
		} catch (error) {
			if (!managedPersistence) {
				// A missing sidecar keeps a partial immutable output invisible to agent://.
				outputMeta = undefined;
			} else {
				const message = error instanceof Error ? error.message : String(error);
				stderr = `${stderr}${stderr ? "\n" : ""}Managed output publication failed: ${message}`;
				exitCode = 1;
				paused = false;
				progress.retryFailure = { attempt: 0, errorMessage: `Managed output publication failed: ${message}` };
			}
		}
	}

	// Update final progress. A wall-clock timeout always wins: if the runtime
	// limit fired we report aborted/failed regardless of whether a yield landed
	// while we were tearing the session down. The yield data is still surfaced
	// to the caller via `progress.extractedToolData`, but the exit status must
	// reflect the timeout so on-call doesn't mistake a stuck run for success.
	if (runtimeLimitExceeded && exitCode === 0) {
		exitCode = 1;
	}
	const wasAborted =
		runtimeLimitExceeded ||
		(!reviewFindingsPublicationFailed &&
			(abortedViaYield || (!hasYield && (done.aborted || signal?.aborted || false))));
	const finalAbortReason = wasAborted
		? runtimeLimitExceeded
			? resolveAbortReasonText()
			: abortedViaYield
				? yieldAbortReason
				: (done.abortReason ?? (signal?.aborted ? resolveSignalAbortReason() : resolveAbortReasonText()))
		: undefined;
	progress.setupFailure = done.setupFailure;
	progress.status = paused ? "paused" : wasAborted ? "aborted" : exitCode === 0 ? "completed" : "failed";
	if (!options.preflightProbe) scheduleProgress(true);

	// Emit lifecycle end event after finalization so yield status is reflected
	if (lifecycleStarted && !options.preflightProbe && options.eventBus) {
		options.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			agent: agent.name,
			agentSource: agent.source,
			description: options.description,
			status: progress.status as "completed" | "failed" | "aborted" | "paused",
			sessionFile: sessionFile ?? undefined,
			index,
		});
	}

	const routingEvidence = finalizeRoutingEvidence(options.routing, {
		resolvedModelString,
		lastAssistantModelString,
		authFallbackUsed,
		assistantModelMismatch,
	});

	return {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		task,
		assignment,
		description: options.description,
		lastIntent: progress.lastIntent,
		exitCode,
		output: truncatedOutput,
		stderr,
		truncated: Boolean(truncated),
		durationMs: Date.now() - startTime,
		tokens: progress.tokens,
		contextTokens: progress.contextTokens,
		routing: routingEvidence,
		contextWindow: progress.contextWindow,
		modelOverride,
		effectiveModel: lastAssistantModelString ?? activeProviderModelString ?? resolvedModelString,
		modelSubstitutionWarning,
		fastMode: progress.fastMode,
		error: exitCode !== 0 && stderr ? stderr : undefined,
		setupFailure: done.setupFailure,
		localErrorSummary: done.localErrorSummary,
		preflightFailure: done.preflightFailure,
		preflightFenceCrossed: done.preflightFenceCrossed,
		preflightCommitFailure: done.preflightCommitFailure,
		preflightProbeAccepted: done.probeAccepted,
		aborted: wasAborted,
		abortReason: finalAbortReason,
		paused,
		usage: hasUsage ? accumulatedUsage : undefined,
		usageCostBreakdownComplete: hasUsage && usageCostBreakdownComplete ? true : undefined,
		outputPath: undefined,
		extractedToolData: progress.extractedToolData,
		retryFailure: progress.retryFailure,
		outputMeta,
		reviewFindingsRef,
	};
}

export function boundedSelector(value: string): string {
	const bounded = value
		.normalize("NFKC")
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, "")
		.slice(0, AUTOROUTING_SELECTOR_MAX_LENGTH);
	return bounded || "<omitted-selector>";
}

export function buildBoundedRoutingSkips(
	skips: ExecutorOptions["autoroutingSkips"],
): Pick<TaskRoutingEvidence, "skips" | "omittedSkipCount" | "omittedByCode"> {
	if (!skips || skips.length === 0) return {};
	const retained = skips.slice(0, 16).map(skip => ({ selector: boundedSelector(skip.selector), code: skip.code }));
	const omitted = skips.slice(16);
	const omittedByCode: NonNullable<TaskRoutingEvidence["omittedByCode"]> = {};
	for (const skip of omitted) omittedByCode[skip.code] = (omittedByCode[skip.code] ?? 0) + 1;
	return {
		skips: retained,
		...(omitted.length > 0 ? { omittedSkipCount: omitted.length, omittedByCode } : {}),
	};
}

function evidenceWithAttempts(
	routing: TaskRoutingEvidence | undefined,
	attempts: readonly AutoroutingAttempt[],
	terminal?: TaskRoutingEvidence["terminal"],
): TaskRoutingEvidence | undefined {
	if (!routing) return undefined;
	const evidence: TaskRoutingEvidence = {
		...routing,
		requestedSelector: boundedSelector(routing.requestedSelector),
		attempts: attempts.map(attempt => ({ ...attempt, selector: boundedSelector(attempt.selector) })),
		...(terminal ? { terminal, notExecuted: true, effectiveModel: undefined } : {}),
	};
	assertRoutingEvidenceInvariant(evidence);
	return evidence;
}

function preflightTerminalResult(
	options: ExecutorOptions,
	attempts: readonly AutoroutingAttempt[],
	terminal: "preflight_exhausted" | "all_candidates_skipped",
	prior?: SingleResult,
): SingleResult {
	const result: SingleResult = prior
		? { ...prior }
		: {
				index: options.index,
				id: options.id,
				agent: options.agent.name,
				agentSource: options.agent.source,
				task: options.task,
				assignment: options.assignment,
				description: options.description,
				exitCode: 1,
				output: "",
				stderr: "Autorouting preflight exhausted.",
				truncated: false,
				durationMs: 0,
				tokens: 0,
			};
	// Preserve a diagnostic from the last attempt so terminalization does not erase why the candidate
	// failed (including an appended pre-fence cleanup failure). It MUST go through
	// createSetupFailureSummary, the established egress sanitizer: it redacts authorization/cookie
	// headers, URL credentials, API-key labels, bare provider tokens and local/Windows absolute paths,
	// collapses all whitespace (so CR/LF/TAB cannot survive for newline injection), and caps length.
	// Never interpolate a raw `error` string here — it may carry a full stack with secrets or paths.
	const rawDiagnostic =
		typeof prior?.error === "string" && prior.error.trim().length > 0
			? prior.error
			: (prior?.setupFailure?.summary ?? "");
	const sanitizedDiagnostic = rawDiagnostic.trim() ? createSetupFailureSummary(rawDiagnostic).summary : "";
	const priorDiagnostic =
		sanitizedDiagnostic && sanitizedDiagnostic !== "Subagent setup failed." ? sanitizedDiagnostic : "";
	result.exitCode = 1;
	result.output = "";
	result.stderr = priorDiagnostic
		? `Autorouting preflight exhausted. Last candidate diagnostic: ${priorDiagnostic}`
		: "Autorouting preflight exhausted.";
	result.error = result.stderr;
	result.setupFailure = {
		summary: priorDiagnostic
			? `Autorouting preflight did not accept a candidate. Last candidate diagnostic: ${priorDiagnostic}`
			: "Autorouting preflight did not accept a candidate.",
	};
	result.routing = evidenceWithAttempts(options.routing, attempts, terminal);
	return result;
}

/** Run routed initial tasks through the bounded probe/durable candidate ledger. */
export async function runSubprocess(options: ExecutorOptions): Promise<SingleResult> {
	// Resume routing resolves credentials before dispatch; do not let an unexpected
	// lookup exception bypass terminalization just because the initial probe ledger is off.
	if (
		(options.runMode ?? "initial") !== "initial" &&
		options.autoroutingCandidates &&
		options.autoroutingPreflightErrors
	) {
		const failedSelector = options.autoroutingCandidates.find(selector =>
			options.autoroutingPreflightErrors?.has(selector),
		);
		if (failedSelector) {
			const preflightError = options.autoroutingPreflightErrors.get(failedSelector);
			const failure = classifyAutoroutingPreflightFailure(preflightError, "auth_resolve");
			const { code } = autoroutingAttemptDisposition(failure);
			const skips = buildBoundedRoutingSkips(options.autoroutingSkips);
			const routedOptions = options.routing ? { ...options.routing, ...skips } : options.routing;
			return preflightTerminalResult(
				{ ...options, routing: routedOptions },
				[{ selector: failedSelector, phase: "probe", code }],
				"preflight_exhausted",
			);
		}
	}
	if ((options.runMode ?? "initial") !== "initial" && options.autoroutingCandidates?.length === 0 && options.routing) {
		const skippedCandidates = options.autoroutingSkips?.filter(skip => skip.code === "credential_unavailable") ?? [];
		return preflightTerminalResult(
			{ ...options, routing: { ...options.routing, ...buildBoundedRoutingSkips(options.autoroutingSkips) } },
			skippedCandidates
				.slice(0, 6)
				.map(skip => ({ selector: skip.selector, phase: "probe", code: "credential_unavailable" })),
			"all_candidates_skipped",
		);
	}
	if (
		!options.autoroutingPreflight ||
		(options.runMode ?? "initial") !== "initial" ||
		!options.autoroutingCandidates
	) {
		return runSubprocessOnce(options);
	}
	// Probe options deliberately strip persistence, so check the parent before spawning one.
	assertTaskArtifactAuthority(options.parentArtifactManager);
	const attempts: AutoroutingAttempt[] = [];
	const consumed = new Set<string>();
	const skips = buildBoundedRoutingSkips(options.autoroutingSkips);
	// Candidates were already validated and pinned against the live model snapshot by
	// normalizeTierSelector before reaching here. boundedSelector is an evidence/telemetry
	// sanitizer (NFKC normalization, control-char stripping, 256-char truncation) meant for
	// text that gets rendered or persisted; running it on the live selector could compose
	// characters differently or truncate a long-but-valid selector, sending execution to a
	// model that never passed preflight. Only bound the copies that reach evidence/telemetry
	// (attempts, skips, requestedSelector), never the selector actually used for modelOverride.
	const candidates = options.autoroutingCandidates.filter(selector => selector.length > 0);
	const durablePublicationAvailable =
		options.managedPersistence !== undefined ||
		(typeof options.sessionFile === "string" && options.sessionFile.length > 0);
	const routedOptions = options.routing ? { ...options.routing, ...skips } : options.routing;
	if (candidates.length === 0)
		return preflightTerminalResult({ ...options, routing: routedOptions }, attempts, "all_candidates_skipped");
	let prior: SingleResult | undefined;
	for (const selector of candidates) {
		if (consumed.has(selector) || consumed.size >= 3) continue;
		consumed.add(selector);
		if (options.autoroutingPreflightErrors?.has(selector)) {
			const preflightError = options.autoroutingPreflightErrors.get(selector);
			const failure = classifyAutoroutingPreflightFailure(preflightError, "auth_resolve");
			const { code } = autoroutingAttemptDisposition(failure);
			attempts.push({ selector, phase: "probe", code });
			return preflightTerminalResult({ ...options, routing: routedOptions }, attempts, "preflight_exhausted");
		}
		const probe = await runSubprocessOnce({
			...options,
			autoroutingPreflight: false,
			preflightProbe: true,
			preflightDurable: false,
			modelOverride: [selector],
			parentActiveModelPattern: undefined,
			autoroutingCandidates: undefined,
			autoroutingSkips: undefined,
			sessionFile: null,
			artifactsDir: undefined,
			persistArtifacts: false,
			managedPersistence: undefined,
			parentArtifactManager: undefined,
			routing: undefined,
		});
		prior = probe;
		if (!probe.preflightProbeAccepted) {
			const failure = probe.preflightFailure ?? { kind: "local", op: "preflight_validation", transient: false };
			const { code, advance } = autoroutingAttemptDisposition(failure);
			attempts.push({ selector, phase: "probe", code });
			if (!advance)
				return preflightTerminalResult(
					{ ...options, routing: routedOptions },
					attempts,
					"preflight_exhausted",
					probe,
				);
			continue;
		}
		attempts.push({ selector, phase: "probe", code: "probe_passed" });
		// Let the staged factory issue a fresh ID unless explicitly supplied. A prior run of
		// this job may still own its attempt directory even after transcript cleanup.
		const durable = await runSubprocessOnce({
			...options,
			autoroutingPreflight: false,
			preflightProbe: false,
			// A synchronous Task may have no child transcript or artifact authority. In
			// that case there is nothing durable to publish at the provider fence, so
			// execute the accepted candidate through the artifact-only path instead of
			// asking an in-memory SessionManager to commit a nonexistent staged session.
			preflightDurable: durablePublicationAvailable,
			modelOverride: [selector],
			parentActiveModelPattern: undefined,
			autoroutingCandidates: undefined,
			autoroutingSkips: undefined,
			routing: routedOptions,
		});
		prior = durable;
		if (durable.preflightCommitFailure) {
			attempts.push({ selector, phase: "durable", code: "post_acceptance_failure" });
			return { ...durable, routing: evidenceWithAttempts(durable.routing ?? routedOptions, attempts) };
		}
		if (durable.preflightFenceCrossed) {
			if (durable.exitCode === 0) {
				attempts.push({ selector, phase: "durable", code: "accepted" });
				return { ...durable, routing: evidenceWithAttempts(durable.routing ?? routedOptions, attempts) };
			}
			attempts.push({ selector, phase: "durable", code: "post_acceptance_failure" });
			return { ...durable, routing: evidenceWithAttempts(durable.routing ?? routedOptions, attempts) };
		}
		const failure = durable.preflightFailure ?? { kind: "local", op: "preflight_validation", transient: false };
		const { code, advance } = autoroutingAttemptDisposition(failure);
		attempts.push({ selector, phase: "durable", code });
		if (!advance)
			return preflightTerminalResult(
				{ ...options, routing: routedOptions },
				attempts,
				"preflight_exhausted",
				durable,
			);
	}
	return preflightTerminalResult({ ...options, routing: routedOptions }, attempts, "preflight_exhausted", prior);
}
