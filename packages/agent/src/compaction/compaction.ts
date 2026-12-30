/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import * as os from "node:os";
import {
	type AnthropicCompactionPayload,
	type AssistantMessage,
	type Context,
	clampThinkingLevelForModel,
	Effort,
	isLocalDispatchRefusalError,
	type Message,
	type MessageAttribution,
	type Model,
	type ProviderSessionState,
	type SimpleStreamOptions,
	type Usage,
} from "@gajae-code/ai/core";
import { assertEndpointConfiguration, type EndpointConfiguration, logger, prompt } from "@gajae-code/utils";
import { normalizeMessagesForProvider, normalizeTools } from "../agent-loop";
import { type AgentTelemetry, instrumentedCompleteSimple } from "../telemetry";
import type { AgentMessage, AgentTool } from "../types";
import type { AdaptiveCompactionDecisionState, AdaptiveCompactionOptions } from "./adaptive";
import {
	getAnthropicNativeCompactionProviderPayload,
	requestAnthropicNativeCompaction,
	shouldUseAnthropicNativeCompaction,
	withAnthropicNativeCompactionPreserveData,
} from "./anthropic";
import type { CompactionEntry, SessionEntry } from "./entries";
import { isSummarizationRefusalResponse, SummarizationProviderError, SummarizationRefusedError } from "./errors";
import {
	type CompactionSummaryMessage,
	type ConvertToLlm,
	convertToLlm,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "./messages";
import {
	buildOpenAiNativeHistory,
	getPreservedOpenAiRemoteCompactionData,
	type OpenAiRemoteCompactionResponse,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
	shouldUseOpenAiRemoteCompaction,
	withOpenAiRemoteCompactionPreserveData,
} from "./openai";
import autoHandoffThresholdFocusPrompt from "./prompts/auto-handoff-threshold-focus.md" with { type: "text" };
import compactionAdditionalFocusPrompt from "./prompts/compaction-additional-focus.md" with { type: "text" };
import compactionNativeInstructionsPrompt from "./prompts/compaction-native-instructions.md" with { type: "text" };
import compactionSummaryPrompt from "./prompts/compaction-summary.md" with { type: "text" };
import compactionTurnPrefixPrompt from "./prompts/compaction-turn-prefix.md" with { type: "text" };
import compactionUpdateSummaryPrompt from "./prompts/compaction-update-summary.md" with { type: "text" };
import handoffDocumentPrompt from "./prompts/handoff-document.md" with { type: "text" };
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	forEachSerializedConversationPart,
	IMAGE_TOKEN_ESTIMATE,
	SUMMARIZATION_SYSTEM_PROMPT,
	stripLegacyThinkingParts,
	upsertFileOperations,
} from "./utils";

export { IMAGE_TOKEN_ESTIMATE } from "./utils";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
	reExpandedCompaction?: CompactionEntry,
): FileOperations {
	const fileOps = createFileOps();

	// Re-expansion must also carry cumulative details whose source is now kept.
	for (const prevCompaction of [
		prevCompactionIndex >= 0 ? (entries[prevCompactionIndex] as CompactionEntry) : undefined,
		reExpandedCompaction,
	]) {
		if (prevCompaction && !prevCompaction.fromExtension && prevCompaction.details) {
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessageFromEntry(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message;
	}
	if (entry.type === "custom_message") {
		return createCustomMessage(
			entry.customType,
			entry.content,
			entry.display,
			entry.details,
			entry.timestamp,
			entry.attribution,
		);
	}
	if (entry.type === "branch_summary") {
		return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
	}
	return undefined;
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	/** Short PR-style summary for display purposes. */
	shortSummary?: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Hook-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Hook-provided data to persist alongside compaction entry. */
	preserveData?: Record<string, unknown>;
}

// ============================================================================
// Types
// ============================================================================

export interface CompactionSettings {
	enabled: boolean;
	strategy?: "context-full" | "handoff" | "off";
	thresholdPercent?: number;
	thresholdTokens?: number;
	adaptive?: AdaptiveCompactionOptions;
	adaptiveState?: AdaptiveCompactionDecisionState;
	reserveTokens: number;
	keepRecentTokens: number;
	autoContinue?: boolean;
	remoteEnabled?: boolean;
	remoteEndpoint?: string;
	/** Send `maxTokens` to the configured generic remote endpoint (opt-in). */
	remoteEndpointMaxTokens?: boolean;
}

export type RemoteCompactionFallbackHealthEvent =
	| { kind: "success"; model: string; provider: string }
	| { kind: "fallback"; model: string; provider: string; error: string };

export interface RemoteCompactionFallbackHealthHooks {
	recordRemoteCompactionFallback(event: RemoteCompactionFallbackHealthEvent): void;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

export const DEFAULT_AUTO_THRESHOLD_CEILING_TOKENS = 300_000;

export function isDefaultAutoThresholdCeilingApplied(contextWindow: number, settings: CompactionSettings): boolean {
	const thresholdTokens = settings.thresholdTokens;
	if (typeof thresholdTokens === "number" && Number.isFinite(thresholdTokens) && thresholdTokens > 0) return false;
	const thresholdPercent = settings.thresholdPercent;
	if (typeof thresholdPercent === "number" && Number.isFinite(thresholdPercent) && thresholdPercent > 0) return false;
	if (settings.adaptive?.enabled) return false;
	return contextWindow - effectiveReserveTokens(contextWindow, settings) > DEFAULT_AUTO_THRESHOLD_CEILING_TOKENS;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	strategy: "context-full",
	thresholdPercent: -1,
	thresholdTokens: -1,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
	autoContinue: true,
	remoteEnabled: true,
};

export function computeAdaptiveThresholdPercent(
	basePercent: number,
	contextTokens: number,
	contextWindow: number,
	state: AdaptiveCompactionDecisionState | undefined,
	options: AdaptiveCompactionOptions | undefined,
): number {
	const clampedBasePercent = Number.isFinite(basePercent) ? Math.min(99, Math.max(1, basePercent)) : 85;
	if (!options?.enabled) return basePercent;
	if (!state || !Number.isFinite(contextWindow) || contextWindow <= 0) return clampedBasePercent;
	if (!Number.isFinite(options.turnWindow) || options.turnWindow <= 0) return clampedBasePercent;

	const safeContextTokens = Number.isFinite(contextTokens) ? Math.max(0, contextTokens) : 0;
	const fillRatio = safeContextTokens / contextWindow;
	const baseRatio = clampedBasePercent / 100;
	if (fillRatio < baseRatio * 0.7) return clampedBasePercent;

	const turnsSinceCompact = Number.isFinite(state.turnsSinceCompact) ? Math.max(0, state.turnsSinceCompact) : 0;
	const callsInWindow = Number.isFinite(state.callsInWindow) ? Math.max(0, state.callsInWindow) : 0;
	if (turnsSinceCompact <= 3) return clampedBasePercent;
	const windowTurns = Math.max(1, options.turnWindow * 4);
	const intensity = Math.min(1, callsInWindow / windowTurns);
	const aggression = Number.isFinite(options.aggression) ? Math.min(1, Math.max(0, options.aggression)) : 0;
	const configuredMinThresholdPercent = options.minThresholdPercent;
	const minThresholdPercent = Math.min(
		clampedBasePercent,
		typeof configuredMinThresholdPercent === "number" && Number.isFinite(configuredMinThresholdPercent)
			? Math.max(1, configuredMinThresholdPercent)
			: clampedBasePercent * 0.5,
	);
	const loweredPercent = clampedBasePercent - (clampedBasePercent - minThresholdPercent) * aggression * intensity;
	return Math.max(1, Math.min(99, Math.round(loweredPercent)));
}

// ============================================================================
// Token calculation
// ============================================================================

/**
 * Calculate total context tokens from usage.
 * Uses the native totalTokens field when available, falls back to computing from components.
 */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

export function calculatePromptTokens(usage: Usage): number {
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	if (promptTokens > 0) {
		return promptTokens;
	}
	return calculateContextTokens(usage);
}

/**
 * Get usage from an assistant message if available.
 * Skips aborted and error messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (assistantMsg.stopReason !== "aborted" && assistantMsg.stopReason !== "error" && assistantMsg.usage) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/**
 * Find the last non-aborted assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

/**
 * Effective reserve: the largest of 15% of the context window, the configured floor,
 * and the model's reserved completion budget (`maxOutputTokens`).
 *
 * Reserving `maxOutputTokens` keeps the safe input/prompt-packing budget below the
 * *total* context window for models whose completion reservation exceeds the 15%
 * floor (e.g. a 400K-context model with 128K max output reserves 128K, not 60K, so
 * input is capped near 272K instead of 340K).
 */
export function effectiveReserveTokens(
	contextWindow: number,
	settings: CompactionSettings,
	maxOutputTokens = 0,
): number {
	return Math.max(Math.floor(contextWindow * 0.15), settings.reserveTokens, Math.max(0, maxOutputTokens));
}

/**
 * Check if compaction should trigger based on context usage.
 *
 * `maxOutputTokens` is the model's reserved completion budget; it is excluded from
 * the safe input budget so prompt + reserved output cannot exceed the total window.
 */
export function shouldCompact(
	contextTokens: number,
	contextWindow: number,
	settings: CompactionSettings,
	maxOutputTokens = 0,
): boolean {
	if (!settings.enabled || settings.strategy === "off" || contextWindow <= 0) return false;
	const thresholdTokens = resolveThresholdTokens(contextWindow, settings, maxOutputTokens, contextTokens);
	return contextTokens > thresholdTokens;
}

/** Reason a compaction was triggered. `token` is the normal user-configurable path; the rest are emergency floors. */
export type CompactionTriggerReason =
	| "token"
	| "heap"
	| "retainedMemory"
	| "providerBytes"
	| "messageCount"
	| "imageBytes";

/** A point-in-time resource sample. Supplied by an injectable sampler so tests never read real RSS. */
export interface EmergencyCompactionSample {
	/** Resident heap bytes (e.g. process.memoryUsage().heapUsed). */
	heapUsedBytes: number;
	/** Approximate serialized provider-context bytes. */
	providerBytes: number;
	/** Provider-visible message count. */
	messageCount: number;
	/** Approximate inline image bytes in the provider context. */
	imageBytes: number;
	/** Bytes retained by session resident image sentinels; separate from provider-visible bytes. */
	sessionResidentImageBytes?: number;
	/** Bytes retained by non-provider materialized/session-local caches. */
	materializedResidentBytes?: number;
	/** Number of live TUI chat-container children. */
	tuiChatChildren?: number;
	/** Bytes retained by TUI render caches. */
	tuiCachedRenderBytes?: number;
}

export interface EmergencyCompactionLimits {
	heapUsedBytes: number;
	providerBytes: number;
	messageCount: number;
	imageBytes: number;
	retainedMemoryBytes?: number;
	retainedMemoryDiagnosticBytes?: number;
	tuiChatChildren?: number;
	tuiChatChildrenDiagnostic?: number;
}

const MAX_EMERGENCY_HEAP_FLOOR_BYTES = 1_536 * 1024 * 1024; // 1.5 GiB resident heap
const EMERGENCY_RETAINED_MEMORY_BYTES = 128 * 1024 * 1024;
const DIAGNOSTIC_RETAINED_MEMORY_BYTES = 64 * 1024 * 1024;
const EMERGENCY_TUI_CHAT_CHILDREN = 1000;
const DIAGNOSTIC_TUI_CHAT_CHILDREN = 700;
let retainedMemoryDiagnosticActive = false;
let tuiChatChildrenDiagnosticActive = false;

export function resetEmergencyRetainedMemoryDiagnosticsForTests(): void {
	retainedMemoryDiagnosticActive = false;
	tuiChatChildrenDiagnosticActive = false;
}

export function resolveEmergencyCompactionLimits(totalMemoryBytes: number = os.totalmem()): EmergencyCompactionLimits {
	// Invalid or non-positive total memory (bad injection, exotic platform)
	// must never disable the heap floor — fall back to the fixed 1.5 GiB cap.
	const safeTotal =
		Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0 ? totalMemoryBytes : Number.POSITIVE_INFINITY;
	return {
		heapUsedBytes: Math.min(MAX_EMERGENCY_HEAP_FLOOR_BYTES, Math.floor(0.5 * safeTotal)),
		providerBytes: 24 * 1024 * 1024, // 24 MiB serialized provider context
		messageCount: 4000,
		imageBytes: 64 * 1024 * 1024, // 64 MiB inline image bytes
		retainedMemoryBytes: EMERGENCY_RETAINED_MEMORY_BYTES,
		retainedMemoryDiagnosticBytes: DIAGNOSTIC_RETAINED_MEMORY_BYTES,
		tuiChatChildren: EMERGENCY_TUI_CHAT_CHILDREN,
		tuiChatChildrenDiagnostic: DIAGNOSTIC_TUI_CHAT_CHILDREN,
	};
}

/**
 * Non-disableable emergency floors. These sit well above normal usage and exist so a
 * long session on weak hardware compacts before OOM even when token-based compaction is
 * disabled or its threshold is set too high. They are NOT user-tunable down to zero.
 */
export const DEFAULT_EMERGENCY_COMPACTION_LIMITS: EmergencyCompactionLimits = resolveEmergencyCompactionLimits();

/**
 * Returns the first emergency limit exceeded (heap > retainedMemory > providerBytes > imageBytes > messageCount),
 * or null when none is. Pure apart from retained-memory diagnostics; the caller routes the result through the
 * normal pair-safe `compact()` cut logic so a tool_use/tool_result pair is never split.
 */
export function emergencyCompactionReason(
	sample: EmergencyCompactionSample,
	limits: EmergencyCompactionLimits = resolveEmergencyCompactionLimits(),
): CompactionTriggerReason | null {
	const retainedMemoryBytes = (sample.materializedResidentBytes ?? 0) + (sample.tuiCachedRenderBytes ?? 0);
	const tuiChatChildren = sample.tuiChatChildren ?? 0;
	const retainedDiagnostic =
		retainedMemoryBytes >= (limits.retainedMemoryDiagnosticBytes ?? DIAGNOSTIC_RETAINED_MEMORY_BYTES);
	const childDiagnostic = tuiChatChildren >= (limits.tuiChatChildrenDiagnostic ?? DIAGNOSTIC_TUI_CHAT_CHILDREN);
	if (retainedDiagnostic && !retainedMemoryDiagnosticActive) {
		logger.warn("Emergency compaction retained-memory diagnostic threshold crossed", {
			retainedMemoryBytes,
			limitBytes: limits.retainedMemoryDiagnosticBytes ?? DIAGNOSTIC_RETAINED_MEMORY_BYTES,
		});
	}
	if (childDiagnostic && !tuiChatChildrenDiagnosticActive) {
		logger.warn("Emergency compaction TUI chat-child diagnostic threshold crossed", {
			tuiChatChildren,
			limit: limits.tuiChatChildrenDiagnostic ?? DIAGNOSTIC_TUI_CHAT_CHILDREN,
		});
	}
	retainedMemoryDiagnosticActive = retainedDiagnostic;
	tuiChatChildrenDiagnosticActive = childDiagnostic;

	if (sample.heapUsedBytes > limits.heapUsedBytes) return "heap";
	if (
		retainedMemoryBytes >= (limits.retainedMemoryBytes ?? EMERGENCY_RETAINED_MEMORY_BYTES) ||
		tuiChatChildren >= (limits.tuiChatChildren ?? EMERGENCY_TUI_CHAT_CHILDREN)
	)
		return "retainedMemory";
	if (sample.providerBytes > limits.providerBytes) return "providerBytes";
	if (sample.imageBytes > limits.imageBytes) return "imageBytes";
	if (sample.messageCount > limits.messageCount) return "messageCount";
	return null;
}

export function resolveThresholdTokens(
	contextWindow: number,
	settings: CompactionSettings,
	maxOutputTokens = 0,
	contextTokens?: number,
): number {
	// Fixed token limit takes priority over percentage
	const thresholdTokens = settings.thresholdTokens;
	if (typeof thresholdTokens === "number" && Number.isFinite(thresholdTokens) && thresholdTokens > 0) {
		// Clamp to [1, contextWindow - 1] so there's always room
		return Math.min(contextWindow - 1, Math.max(1, thresholdTokens));
	}

	// Percentage-based threshold
	const thresholdPercent = settings.thresholdPercent;
	if (typeof thresholdPercent !== "number" || !Number.isFinite(thresholdPercent) || thresholdPercent <= 0) {
		if (!settings.adaptive?.enabled) {
			return Math.min(
				contextWindow - effectiveReserveTokens(contextWindow, settings, maxOutputTokens),
				DEFAULT_AUTO_THRESHOLD_CEILING_TOKENS,
			);
		}
		const adaptiveBasePercent = Number.isFinite(settings.adaptive.baseThresholdPercent)
			? Math.min(99, Math.max(1, settings.adaptive.baseThresholdPercent))
			: 85;
		const adaptiveThresholdPercent = computeAdaptiveThresholdPercent(
			adaptiveBasePercent,
			adaptiveContextTokens(contextTokens, settings.adaptiveState?.lastContextTokens),
			contextWindow,
			settings.adaptiveState,
			settings.adaptive,
		);
		return Math.floor(contextWindow * (adaptiveThresholdPercent / 100));
	}
	const clampedThresholdPercent = Math.min(99, Math.max(1, thresholdPercent));
	const adaptiveThresholdPercent = computeAdaptiveThresholdPercent(
		settings.adaptive?.baseThresholdPercent ?? clampedThresholdPercent,
		adaptiveContextTokens(contextTokens, settings.adaptiveState?.lastContextTokens),
		contextWindow,
		settings.adaptiveState,
		settings.adaptive,
	);
	const effectiveThresholdPercent = settings.adaptive?.enabled ? adaptiveThresholdPercent : clampedThresholdPercent;
	return Math.floor(contextWindow * (effectiveThresholdPercent / 100));
}

function adaptiveContextTokens(contextTokens: number | undefined, lastContextTokens: number | undefined): number {
	if (contextTokens !== undefined && Number.isFinite(contextTokens)) return Math.max(0, contextTokens);
	if (typeof lastContextTokens === "number" && Number.isFinite(lastContextTokens))
		return Math.max(0, lastContextTokens);
	return 0;
}

// ============================================================================
// Cut point detection
// ============================================================================

/**
 * Estimate tokens for collected message fragments using the native-free
 * heuristic. Provider usage is the authoritative anchor for context-changing
 * decisions (see {@link calculatePromptTokens}); this chars/4 estimate covers
 * only unsent/trailing deltas and per-entry budgeting, and callers add a
 * conservative inflation factor where threshold safety requires it.
 */
function countCollectedMessageFragments(collected: { fragments: string[]; extra: number }): number {
	return estimateTextTokensHeuristic(collected.fragments) + collected.extra;
}

/**
 * Average bytes per token for the cheap heuristic. ~4 bytes/token is the
 * conventional approximation for English/code text under modern BPE
 * vocabularies; it intentionally errs slightly low-precision in exchange for
 * never touching the native tokenizer (and its ~50MB BPE table).
 */
const HEURISTIC_BYTES_PER_TOKEN = 4;

/**
 * Token-dense character weight for the script-aware heuristic.
 *
 * Common-BMP CJK blocks (Hangul, unified/compat Han, Kana, CJK punctuation,
 * full-width forms) tokenize at ~0.6–1.0 tokens per character under
 * o200k-class BPE vocabularies (measured o200k_base: Hangul prose 0.604,
 * spaceless Hangul 0.964, Han 0.793, Kana 0.740 tokens/char — versus the
 * 0.25 the chars/4 heuristic assumes). Each such character is charged 1
 * token: an upper bound for these measured blocks whose only failure mode is
 * compacting slightly early, while undercounting risks overflowing the
 * provider window.
 *
 * Surrogate code units are charged 0.5 each, i.e. 1 token per supplementary
 * code point (supplementary Han extensions, emoji, and other astral chars).
 * That is a floor rather than an upper bound — rare ideographs and emoji can
 * cost several tokens — but it is strictly safer than the 0.5-per-pair the
 * plain chars/4 rule produced.
 */
function tokenDenseCharWeight(text: string): { weight: number; units: number } {
	let weight = 0;
	let units = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (
			(c >= 0x1100 && c <= 0x11ff) || // Hangul Jamo
			(c >= 0x3000 && c <= 0x303f) || // CJK symbols & punctuation
			(c >= 0x3040 && c <= 0x30ff) || // Hiragana & Katakana
			(c >= 0x3130 && c <= 0x318f) || // Hangul compatibility Jamo
			(c >= 0x3400 && c <= 0x4dbf) || // CJK ideographs extension A
			(c >= 0x4e00 && c <= 0x9fff) || // CJK unified ideographs
			(c >= 0xac00 && c <= 0xd7af) || // Hangul syllables
			(c >= 0xf900 && c <= 0xfaff) || // CJK compatibility ideographs
			(c >= 0xff00 && c <= 0xffef) // Half/full-width forms
		) {
			weight += 1;
			units += 1;
		} else if (c >= 0xd800 && c <= 0xdfff) {
			// Surrogate half: a supplementary code point contributes two units.
			weight += 0.5;
			units += 1;
		}
	}
	return { weight, units };
}

/**
 * Script-aware native-free token estimate for a plain string fragment:
 * token-dense characters cost ~1 token each, everything else chars/4.
 */
function estimateFragmentTokensHeuristic(fragment: string): { dense: number; otherChars: number } {
	const { weight, units } = tokenDenseCharWeight(fragment);
	return { dense: weight, otherChars: fragment.length - units };
}

/**
 * Native-free token estimate for a message. This is the only message
 * token estimator: provider usage (see {@link calculatePromptTokens}) anchors
 * the already-sent context, and this covers unsent/trailing deltas, per-entry
 * budgeting, and display surfaces. Callers add a conservative inflation factor
 * where compaction-threshold safety requires it.
 */
export function estimateMessageTokensHeuristic(message: AgentMessage): number {
	const { fragments, extra } = collectMessageFragments(message);
	return extra + estimateTextTokensHeuristic(fragments);
}

/**
 * Script-aware native-free token estimate for plain string fragments.
 * Fragment-level counterpart of {@link estimateMessageTokensHeuristic}.
 */
export function estimateTextTokensHeuristic(fragments: string | readonly string[]): number {
	const list = typeof fragments === "string" ? [fragments] : fragments;
	let dense = 0;
	let otherChars = 0;
	for (const fragment of list) {
		const counts = estimateFragmentTokensHeuristic(fragment);
		dense += counts.dense;
		otherChars += counts.otherChars;
	}
	return Math.ceil(dense + Math.max(0, otherChars) / HEURISTIC_BYTES_PER_TOKEN);
}

/** Shared content walk for both the native and heuristic estimators. */
function collectMessageFragments(message: AgentMessage): { fragments: string[]; extra: number } {
	const fragments: string[] = [];
	let extra = 0;
	if ((message as { role?: string }).role === "bashExecution") {
		const bash = message as { command?: unknown; output?: unknown };
		if (typeof bash.command === "string") fragments.push(bash.command);
		if (typeof bash.output === "string") fragments.push(bash.output);
		return { fragments, extra };
	}

	switch (message.role) {
		case "user":
		case "custom": {
			const content = (message as { content: string | Array<{ type: string; text?: string }> }).content;
			if (typeof content === "string") {
				fragments.push(content);
			} else if (Array.isArray(content)) {
				for (const block of content) {
					if (block.type === "text" && block.text) {
						fragments.push(block.text);
					}
				}
			}
			break;
		}
		case "assistant": {
			const assistant = message as AssistantMessage;
			for (const block of assistant.content) {
				if (block.type === "text") {
					fragments.push(block.text);
				} else if (block.type === "thinking") {
					fragments.push(block.thinking);
				} else if (block.type === "toolCall") {
					fragments.push(block.name);
					// `arguments` is typed non-null, but persisted history can carry a
					// null/undefined payload from an aborted or malformed tool call;
					// JSON.stringify returns undefined for those, and the token
					// fingerprint below requires string fragments.
					fragments.push(JSON.stringify(block.arguments) ?? "null");
				}
			}
			break;
		}
		case "hookMessage":
		case "toolResult": {
			if (typeof message.content === "string") {
				fragments.push(message.content);
			} else {
				for (const block of message.content) {
					if (block.type === "text" && block.text) {
						fragments.push(block.text);
					} else if (block.type === "image") {
						extra += IMAGE_TOKEN_ESTIMATE;
					}
				}
			}
			break;
		}
		case "branchSummary":
		case "compactionSummary": {
			fragments.push(message.summary);
			break;
		}
		default:
			break;
	}

	return { fragments, extra };
}

function entryTokenFingerprint(
	entry: SessionEntry,
	message: AgentMessage,
	collected: { fragments: string[]; extra: number },
): string {
	const maybePruned = message as { prunedAt?: unknown };
	let fingerprint = `${entry.type.length}:${entry.type}${(entry.id ?? "").length}:${entry.id ?? ""}${message.role.length}:${message.role}${String(collected.extra).length}:${String(collected.extra)}${collected.fragments.length}:`;
	for (const fragment of collected.fragments) fingerprint += `${fragment.length}:${fragment}`;
	if (maybePruned.prunedAt !== undefined) {
		const prunedAt = String(maybePruned.prunedAt);
		fingerprint += `prunedAt${prunedAt.length}:${prunedAt}`;
	}
	return fingerprint;
}

const entryTokenCache = new WeakMap<SessionEntry, { fingerprint: string; tokens: number }>();

export function estimateEntryTokens(entry: SessionEntry): number {
	const msg = getMessageFromEntry(entry);
	if (!msg) return 0;
	const collected = collectMessageFragments(msg);
	const fingerprint = entryTokenFingerprint(entry, msg, collected);
	const cached = entryTokenCache.get(entry);
	if (cached?.fingerprint === fingerprint) return cached.tokens;
	const tokens = countCollectedMessageFragments(collected);
	entryTokenCache.set(entry, { fingerprint, tokens });
	return tokens;
}

export function estimateEntriesTokens(entries: SessionEntry[], startIndex: number, endIndex: number): number {
	let total = 0;
	for (let i = startIndex; i < endIndex; i++) {
		total += estimateEntryTokens(entries[i]);
	}
	return total;
}

/**
 * Find valid cut points: indices of user, assistant, custom, or bashExecution messages.
 * Never cut at tool results (they must follow their tool call).
 * When we cut at an assistant message with tool calls, its tool results follow it
 * and will be kept.
 * BashExecutionMessage is treated like a user message (user-initiated context).
 */
function findValidCutPoints(entries: SessionEntry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		switch (entry.type) {
			case "message": {
				const role = entry.message.role as string;
				switch (role) {
					case "bashExecution":
					case "hookMessage":
					case "branchSummary":
					case "compactionSummary":
					case "user":
					case "assistant":
						cutPoints.push(i);
						break;
					case "toolResult":
						break;
				}
				break;
			}
			case "thinking_level_change":
			case "model_change":
			case "compaction":
			case "branch_summary":
			case "custom":
			case "custom_message":
			case "label":
		}
		// branch_summary and custom_message are user-role messages, valid cut points
		if (entry.type === "branch_summary" || entry.type === "custom_message") {
			cutPoints.push(i);
		}
	}
	return cutPoints;
}

/**
 * Find the user message (or bashExecution) that starts the turn containing the given entry index.
 * Returns -1 if no turn start found before the index.
 * BashExecutionMessage is treated like a user message for turn boundaries.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		const entry = entries[i];
		// branch_summary and custom_message are user-role messages, can start a turn
		if (entry.type === "branch_summary" || entry.type === "custom_message") {
			return i;
		}
		if (entry.type === "message") {
			const role = entry.message.role as string;
			if (role === "user" || role === "bashExecution") {
				return i;
			}
		}
	}
	return -1;
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * Find the cut point in session entries that keeps approximately `keepRecentTokens`.
 *
 * Algorithm: Walk backwards from newest, accumulating estimated message sizes.
 * Stop when we've accumulated >= keepRecentTokens. Cut at that point.
 *
 * Can cut at user OR assistant messages (never tool results). When cutting at an
 * assistant message with tool calls, its tool results come after and will be kept.
 *
 * Returns CutPointResult with:
 * - firstKeptEntryIndex: the entry index to start keeping from
 * - turnStartIndex: if cutting mid-turn, the user message that started that turn
 * - isSplitTurn: whether we're cutting in the middle of a turn
 *
 * Only considers entries between `startIndex` and `endIndex` (exclusive).
 */
export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints = findValidCutPoints(entries, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	// Walk backwards from newest, accumulating estimated message sizes
	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]; // Default: keep from first message (not header)

	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		// Estimate this message's size
		const messageTokens = estimateEntryTokens(entry);
		accumulatedTokens += messageTokens;

		// Check if we've exceeded the budget
		if (accumulatedTokens >= keepRecentTokens) {
			// Find the closest valid cut point at or after this entry
			let foundCutPoint = false;
			for (let c = 0; c < cutPoints.length; c++) {
				if (cutPoints[c] >= i) {
					cutIndex = cutPoints[c];
					foundCutPoint = true;
					break;
				}
			}
			if (!foundCutPoint) {
				cutIndex = cutPoints[cutPoints.length - 1];
			}
			break;
		}
	}

	// Scan backwards from cutIndex to include any non-message entries (bash, settings, etc.)
	while (cutIndex > startIndex) {
		const prevEntry = entries[cutIndex - 1];
		// Stop at session header or compaction boundaries
		if (prevEntry.type === "compaction") {
			break;
		}
		if (prevEntry.type === "message") {
			// Stop if we hit any message
			break;
		}
		// Include this non-message entry (bash, settings change, etc.)
		cutIndex--;
	}

	// Determine if this is a split turn
	const cutEntry = entries[cutIndex];
	const isUserMessage = cutEntry.type === "message" && cutEntry.message.role === "user";
	const turnStartIndex = isUserMessage ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !isUserMessage && turnStartIndex !== -1,
	};
}

// ============================================================================
// Summarization
// ============================================================================

const VERIFIED_FINDINGS_TOKEN_SHARE = 0.25;

/**
 * Token share reserved for `Verified findings` in a summary budget. The same number is rendered
 * into the summary prompts and used by the safety-net trimming so prompt and code agree.
 */
function verifiedFindingsTokenBudget(summaryTokenBudget: number): number {
	if (!Number.isFinite(summaryTokenBudget) || summaryTokenBudget <= 0) return 0;
	return Math.floor(summaryTokenBudget * VERIFIED_FINDINGS_TOKEN_SHARE);
}

interface SummaryPromptLimits {
	summaryTokens: number;
	verifiedFindingsTokens: number;
}

function summaryPromptLimits(summaryTokens: number): SummaryPromptLimits {
	return { summaryTokens, verifiedFindingsTokens: verifiedFindingsTokenBudget(summaryTokens) };
}

const ADDITIONAL_FOCUS_SLOT = "\uE000";
const ADDITIONAL_CONTEXT_SLOT = "\uE001";
const RECORDED_USER_LANGUAGE_SLOT = "\uE002";

const ADDITIONAL_FOCUS_CLAUSE = prompt.render(compactionAdditionalFocusPrompt, {
	customInstructions: ADDITIONAL_FOCUS_SLOT,
});

/**
 * Base summary instructions for one compaction request: the caller's prompt
 * override wins; otherwise a previous summary gets the update prompt, which
 * preserves its content (the discarded turns exist only there), and a first
 * compaction gets the plain prompt. The caller's focus follows as the
 * `Additional focus` clause. Shared by the local and the native path so the two
 * cannot diverge in prompt selection or in the wording of the clause.
 */
function baseSummaryPrompt(
	previousSummary: string | undefined,
	promptOverride: string | undefined,
	customInstructions: string | undefined,
	limits: SummaryPromptLimits,
): string {
	const base =
		promptOverride ||
		prompt.render(previousSummary ? compactionUpdateSummaryPrompt : compactionSummaryPrompt, {
			summaryTokenBudget: limits.summaryTokens,
			verifiedFindingsTokenBudget: limits.verifiedFindingsTokens,
		});
	if (!customInstructions) return base;
	// Template rendering normalizes whitespace and table rows, which would rewrite the caller's
	// focus, so the template is rendered around a slot and the focus goes in verbatim.
	return `${base}\n\n${ADDITIONAL_FOCUS_CLAUSE.replace(ADDITIONAL_FOCUS_SLOT, () => customInstructions)}`;
}

const HANDOFF_DOCUMENT_PROMPT = prompt.render(handoffDocumentPrompt);

export const AUTO_HANDOFF_THRESHOLD_FOCUS = prompt.render(autoHandoffThresholdFocusPrompt);

function escapeAdditionalContextLine(line: string): string {
	// Neutralize the fence's own tags so external context cannot close the block
	// and continue as if it were trusted instructions.
	return line.replace(/<\/?\s*additional-context(?=[\s>/]|$)/gi, tag => `&lt;${tag.slice(1)}`);
}

function escapeRecordedUserLanguageLine(line: string): string {
	// Summary-derived text is untrusted; prevent it from closing its own data fence.
	return line.replace(/<\/?\s*recorded-user-language(?=[\s>/]|$)/gi, tag => `&lt;${tag.slice(1)}`);
}

function formatAdditionalContext(context: string[] | undefined): string {
	if (!context || context.length === 0) return "";
	const lines = context.map(line => `- ${escapeAdditionalContextLine(line)}`).join("\n");
	return `<additional-context>\n${lines}\n</additional-context>\n\n`;
}

/**
 * Generate a summary of the conversation using the LLM.
 * If previousSummary is provided, uses the update prompt to merge.
 */
export interface SummaryOptions {
	/** Opaque captured endpoint routing shared with the originating request. */
	endpointConfiguration?: EndpointConfiguration;
	promptOverride?: string;
	extraContext?: string[];
	remoteEndpoint?: string;
	/** Send `maxTokens` to `remoteEndpoint`; off by default to preserve the legacy request shape. */
	remoteEndpointMaxTokens?: boolean;
	remoteInstructions?: string;
	/** Live turn system prompt fallback when buildProviderContext is not supplied. */
	remoteSystemPrompt?: string[];
	/**
	 * Builds the provider context a live turn would send for the summarized and
	 * retained messages, so provider-native compaction shares the live system
	 * prompt, tools and serializer.
	 */
	buildProviderContext?: (
		summarized: AgentMessage[],
		retained: AgentMessage[],
		signal: AbortSignal | undefined,
		model: Model,
		messageEntryIds?: ReadonlyMap<AgentMessage, string>,
	) => Promise<CompactionProviderContext>;
	/**
	 * Whether an agent message was authored by the user. Remote Codex compaction
	 * filters with this before serialization when building retained history.
	 */
	isUserAuthored?: (message: AgentMessage) => boolean;
	initiatorOverride?: MessageAttribution;
	/**
	 * Marks this as GJC maintenance work rather than an interactive user turn.
	 * Agent-level providers (e.g. `devin-acp`) refuse maintenance calls they
	 * cannot serve instead of forwarding them to a billed upstream agent.
	 */
	maintenanceCall?: boolean;
	metadata?: Record<string, unknown>;
	convertToLlm?: ConvertToLlm;
	/**
	 * Optional telemetry handle. When provided, every LLM call emitted during
	 * compaction is wrapped in an OTEL chat span tagged with
	 * `pi.gen_ai.oneshot.kind` (`compaction_summary` or `compaction_turn_prefix`).
	 */
	telemetry?: AgentTelemetry;
	authCredentialType?: "api_key" | "oauth";
	/**
	 * Provider session affinity id forwarded to the maintenance LLM call so it
	 * reuses the live turn's provider/WebSocket session (matches the
	 * `providerSessionId ?? sessionId` the agent loop sends for normal turns).
	 */
	sessionId?: string;
	/** Opaque provider conversation identity; never derived from compaction content. */
	providerSessionId?: string;
	/** Shared provider state map so maintenance calls reuse session-scoped transport/session caches. */
	providerSessionState?: Map<string, ProviderSessionState>;
	/** Hint that websocket transport should be preferred when supported by the provider implementation. */
	preferWebsockets?: boolean;
	/** Session-owned health sink for remote-compaction fallback transition logging. */
	remoteCompactionFallbackHealth?: RemoteCompactionFallbackHealthHooks;
	/**
	 * Live agent system prompt. Anthropic on-demand compaction sends the
	 * conversation natively and needs the same system prompt the turns used;
	 * without it, compaction uses local summarization.
	 */
	systemPrompt?: string[];
	/**
	 * Live agent tools. Anthropic on-demand compaction sends them natively;
	 * Codex remote compaction uses them as a fallback when buildProviderContext
	 * is not supplied.
	 */
	tools?: AgentTool<any>[];
	/**
	 * Whether the live agent injects the intent field into tool schemas
	 * (`Agent.intentTracing`). Anthropic on-demand compaction normalizes the tools
	 * with the same function a turn does, because a thinking signature is bound
	 * to the exact tools list.
	 */
	intentTracing?: boolean;
	/**
	 * The live session's full pre-LLM pipeline (context transform, image
	 * blocking, secret obfuscation). Anthropic on-demand compaction converts its
	 * history with it so the replayed messages equal what a turn sends; the
	 * plain `convertToLlm` stays the conversion for local summaries.
	 */
	requestConvertToLlm?: (messages: AgentMessage[], signal?: AbortSignal) => Message[] | Promise<Message[]>;
	/**
	 * The reasoning level the session's ordinary turns send (`undefined` inside
	 * the wrapper means thinking is off), supplied only when the compaction model
	 * is the session's own model. Anthropic includes the effort in the cached
	 * prefix, so a native request at another effort misses the conversation cache
	 * the turns built; without this field the request uses the maintenance level.
	 */
	turnReasoning?: { level: Effort | undefined };
	/**
	 * Payload shaping hook for provider-native compaction requests
	 * (`before_provider_request`): the native Anthropic request and the fully
	 * serialized Codex compaction request both carry the live system prompt and
	 * tools, so configured redaction/replacement must reach them like an ordinary
	 * turn's payload.
	 */
	onPayload?: SimpleStreamOptions["onPayload"];
	/** Neutral per-send dispatch hook for every provider request issued by compaction. */
	onProviderDispatch?: SimpleStreamOptions["onProviderDispatch"];
	/** Reports whether the native compaction history omitted request-scoped prefix context. */
	anthropicNativeCompactionPrefixComplete?: () => boolean;
	/** Obfuscates derived instruction text before it leaves the process. */
	obfuscateText?: (text: string) => string;
}

/**
 * The provider context a live turn would send, plus the retained user turns
 * after the live context transform. Retained history is persisted from these
 * transformed messages so a later replay cannot restore content a context
 * handler rewrote or redacted.
 */
export interface CompactionProviderContext {
	context: Context;
	/** Provider messages for retained user-authored turns, after the live context transform. */
	retainedUserMessages?: Message[];
	/** Session entry ids parallel to `retainedUserMessages`; omitted when provenance is unknown. */
	retainedUserEntryIds?: Array<string | undefined>;
}

/**
 * Cap the serialized conversation fed to a summarization request so the request
 * itself fits inside the model's context window.
 *
 * Without this, summarizing a near-full context serializes (nearly) the entire
 * history back into a single summary request; on strict backends (e.g.
 * OpenAI-code/Codex `context_length_exceeded`) that request itself overflows and
 * throws, so context-overflow recovery cannot produce a summary and the agent
 * fails to compact-and-continue — a non-interactive `gjc -p` run then terminates
 * on the very overflow the recovery was meant to absorb.
 *
 * The budget reserves the summary's own output tokens plus prompt/system/template
 * overhead, and applies a conservative safety factor for estimator error on
 * dense text (the reason the original overflow was missed).
 * Truncation keeps the head (origin/goals) and the tail (most recent state) and
 * elides the middle; it is a last resort that only triggers when the input would
 * otherwise not fit.
 */
export function boundConversationTextForSummary(
	conversationText: string,
	model: Model,
	outputMaxTokens: number,
): string {
	const inputBudgetTokens = summaryInputBudgetTokens(model, outputMaxTokens);
	if (inputBudgetTokens === undefined) return conversationText;
	return boundTextToTokens(conversationText, inputBudgetTokens, "older conversation");
}

/**
 * Input tokens a summarization request may spend on the conversation and the previous summary together,
 * or `undefined` when the model's context window is unknown.
 */
function summaryInputBudgetTokens(model: Model, outputMaxTokens: number): number | undefined {
	const contextWindow = model.contextWindow;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
	return Math.floor(
		(contextWindow - Math.max(0, outputMaxTokens) - SUMMARY_PROMPT_OVERHEAD_TOKENS) * SUMMARY_INPUT_SAFETY_FACTOR,
	);
}

const SUMMARY_PROMPT_OVERHEAD_TOKENS = 4096;
const SUMMARY_INPUT_SAFETY_FACTOR = 0.6;

/**
 * Prompt tokens that are always present in a summarization request, independent of the bounded conversation
 * and previous summary. Used only when the conservative overhead exceeds a small model window.
 */
function summaryPromptOverheadTokens(
	basePrompt: string,
	extraContext: string[] | undefined,
	includesPreviousSummary: boolean,
): number {
	const conversationTags = "<conversation>\n<untrusted-content>\n\n</untrusted-content>\n</conversation>\n\n";
	const previousSummaryTags = includesPreviousSummary
		? "<previous-summary>\n<untrusted-content>\n\n</untrusted-content>\n</previous-summary>\n\n"
		: "";
	return estimateTextTokensHeuristic([
		SUMMARIZATION_SYSTEM_PROMPT,
		conversationTags,
		previousSummaryTags,
		formatAdditionalContext(extraContext),
		basePrompt,
	]);
}

interface SummaryRequestBudgets {
	maxTokens: number;
	inputBudgetTokens: number | undefined;
}

/**
 * Output and input budgets for a summary request, computed together so both normal windows with large
 * variable prompt content and small windows retain room for the history they summarize.
 *
 * Output tokens are `requested`, bounded by the model's finite output cap and never more than half of what
 * the window leaves after the prompt overhead. On the normal path the larger of the conservative overhead
 * and the safety-margined measured prompt size is used; on a small window where the conservative overhead
 * leaves no room, both budgets
 * fall back to the safety-margined measured prompt size. A non-positive output cap would reach
 * `completeSimple` as an unspecified cap and expand to the model's full default max tokens, overflowing
 * a strict context-limited provider. When no positive output and input budget can fit beside the prompt,
 * return `undefined` so the caller fails before dispatch.
 */
function summaryRequestBudgets(
	model: Model,
	requestedOutputTokens: number,
	minimumPromptTokens: number,
): SummaryRequestBudgets | undefined {
	const contextWindow = model.contextWindow;
	const modelOutputCapTokens =
		Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? Math.floor(model.maxTokens) : undefined;
	const baseRequestedTokens = Number.isFinite(requestedOutputTokens)
		? Math.max(1, Math.floor(requestedOutputTokens))
		: 1;
	const requestedTokens =
		modelOutputCapTokens === undefined ? baseRequestedTokens : Math.min(baseRequestedTokens, modelOutputCapTokens);
	if (requestedTokens < 1) return undefined;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
		return { maxTokens: requestedTokens, inputBudgetTokens: undefined };
	}

	const measuredOverheadTokens = Math.ceil(minimumPromptTokens / SUMMARY_INPUT_SAFETY_FACTOR);
	const normalOverheadTokens = Math.max(SUMMARY_PROMPT_OVERHEAD_TOKENS, measuredOverheadTokens);
	const windowCap = Math.floor((contextWindow - normalOverheadTokens) / 2);
	if (windowCap >= 1) {
		const maxTokens = Math.min(requestedTokens, windowCap);
		const inputBudgetTokens = Math.floor(
			(contextWindow - maxTokens - normalOverheadTokens) * SUMMARY_INPUT_SAFETY_FACTOR,
		);
		if (inputBudgetTokens >= 1) return { maxTokens, inputBudgetTokens };
	}

	const availableTokens = contextWindow - measuredOverheadTokens;
	if (availableTokens < 2) return undefined;
	const maxTokens = Math.min(requestedTokens, Math.max(1, Math.floor(availableTokens / 2)));
	const inputBudgetTokens = Math.floor(
		(contextWindow - maxTokens - measuredOverheadTokens) * SUMMARY_INPUT_SAFETY_FACTOR,
	);
	if (inputBudgetTokens < 1) return undefined;
	return { maxTokens, inputBudgetTokens };
}

/**
 * Render the summary prompt with the token limits derived from the request budget. Prompt
 * overhead is measured with the largest budget numbers the request could use, so the added limit
 * text is included in the overhead calculation without a prompt-budget fixed-point loop.
 */
function resolveSummaryPromptAndBudgets(
	buildPrompt: (limits: SummaryPromptLimits) => string,
	measurePromptTokens: (basePrompt: string) => number,
	model: Model,
	requestedOutputTokens: number,
): { basePrompt: string; budgets: SummaryRequestBudgets } | undefined {
	const maxRequestedTokens = Number.isFinite(requestedOutputTokens)
		? Math.max(1, Math.floor(requestedOutputTokens))
		: 1;
	const measurementPrompt = buildPrompt(summaryPromptLimits(maxRequestedTokens));
	const budgets = summaryRequestBudgets(model, requestedOutputTokens, measurePromptTokens(measurementPrompt));
	if (budgets === undefined) return undefined;
	return { basePrompt: buildPrompt(summaryPromptLimits(budgets.maxTokens)), budgets };
}

/**
 * Final safety guard before dispatch: verify the fully assembled summarization request
 * (system prompt + prompt text with safety margin + output cap) fits the model context window.
 */
function assertAssembledSummaryFitsContextWindow(
	model: Model,
	promptText: string,
	maxTokens: number,
	failurePrefix: string,
): void {
	const contextWindow = model.contextWindow;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
	const estimatedInputTokens = estimateTextTokensHeuristic([SUMMARIZATION_SYSTEM_PROMPT, promptText]);
	const budgetedInputTokens = Math.ceil(estimatedInputTokens / SUMMARY_INPUT_SAFETY_FACTOR);
	if (budgetedInputTokens + maxTokens > contextWindow) {
		throw new Error(`${failurePrefix}: assembled summary request exceeds model context window ${contextWindow}`);
	}
}

/**
 * Whether a bounded excerpt still carries any of the original text. A window whose budget cannot fit
 * even a head/tail excerpt returns empty or marker-only text, which must not silently replace history.
 */
function boundedTextPreservesContent(bounded: string, original: string): boolean {
	if (!bounded) return false;
	if (!original.trim()) return true;
	if (bounded === original) return true;
	const markerStart = bounded.indexOf("\n\n[... ");
	if (markerStart < 0) return true;
	const markerEnd = bounded.indexOf(" ...]\n\n", markerStart);
	if (markerEnd < 0) return true;
	return markerStart > 0 || markerEnd + " ...]\n\n".length < bounded.length;
}

/** Cut a single stored line to `maxTokens`, appending an ellipsis when it is shortened. */
function truncateTextToTokens(text: string, maxTokens: number): string {
	if (maxTokens <= 0) return "";
	if (estimateTextTokensHeuristic(text) <= maxTokens) return text;
	const ellipsis = "…";
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = `${text.slice(0, mid)}${ellipsis}`;
		if (estimateTextTokensHeuristic(candidate) <= maxTokens) low = mid;
		else high = mid - 1;
	}
	let end = low;
	const code = end > 0 ? text.charCodeAt(end - 1) : 0;
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	if (end <= 0) return estimateTextTokensHeuristic(ellipsis) <= maxTokens ? ellipsis : "";
	return `${text.slice(0, end)}${ellipsis}`;
}

/**
 * Cut `text` to `inputBudgetTokens`, keeping the head (origin/goals) and the tail (most recent state) and
 * eliding the middle. `what` names the elided part in the marker; `purpose` explains why it was cut.
 */
function boundTextToTokens(
	text: string,
	inputBudgetTokens: number,
	what: string,
	purpose = "so this summarization request fits within the model context window",
): string {
	const conversationText = text;
	const totalEstimatedTokens = estimateTextTokensHeuristic(conversationText);
	const assemble = (head: string, tail: string): string => {
		const elided = conversationText.length - head.length - tail.length;
		return `${head}\n\n[... ${elided} characters of ${what} elided ${purpose} ...]\n\n${tail}`;
	};
	const bareMarker = assemble("", "");
	const fitsBudget = (candidate: string) => estimateTextTokensHeuristic(candidate) <= inputBudgetTokens;
	if (inputBudgetTokens <= 0) {
		// A window this small cannot fit any excerpt (not even the marker).
		// Fail closed with an empty excerpt rather than submitting text into a
		// request that is guaranteed to overflow.
		return "";
	}
	if (totalEstimatedTokens <= inputBudgetTokens) return conversationText;

	// Derive the character budget from the text's own measured token density
	// instead of assuming 4 chars/token: a CJK-heavy conversation runs near
	// 1 token/char, and a fixed 4-chars/token cut would overshoot the budget
	// by up to ~4x — re-overflowing the very request this bound protects.
	// Verify the complete assembled candidate (elision marker included)
	// against the estimator and shrink until it fits.
	const charsPerToken = conversationText.length / totalEstimatedTokens;
	let budgetChars = Math.floor(inputBudgetTokens * charsPerToken);
	for (let attempt = 0; attempt < 12 && budgetChars > 0; attempt++) {
		const headChars = Math.floor(budgetChars * 0.35);
		const tailChars = Math.max(0, budgetChars - headChars);
		const head = conversationText.slice(0, headChars);
		const tail = tailChars > 0 ? conversationText.slice(conversationText.length - tailChars) : "";
		const assembled = assemble(head, tail);
		if (fitsBudget(assembled)) return assembled;
		budgetChars = Math.floor(budgetChars * 0.8);
	}
	// All attempts overshot (adversarially non-uniform density, or a budget
	// smaller than the marker itself). Fail closed: return the bare marker
	// only when it fits the budget, else an empty excerpt — never an
	// over-budget result.
	return fitsBudget(bareMarker) ? bareMarker : "";
}

/** The `User language:` line a summary records; the update prompt preserves it. */
const RECORDED_USER_LANGUAGE_LINE = /^[ \t]{0,3}(?:[-*][ \t]+)?[*_]*User[ \t]+language[*_]*:(.*)$/i;

/**
 * The turn-prefix prompt tells the model to write this when a prefix has no user-authored message, so it
 * records the absence of language evidence rather than a language. Never let it override an earlier value.
 */
const RECORDED_USER_LANGUAGE_PLACEHOLDER = /^[\s"'`“”‘’*_]*not\s+shown\s+here[\s"'`“”‘’*_.!]*$/i;

const SUMMARY_HEADING = /^[ \t]{0,3}(#{1,6})[ \t]+(.*)$/;
const MARKDOWN_FENCE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const CANONICAL_CONSTRAINTS_HEADING = /^Constraints[ \t]+&[ \t]+Preferences$/i;
const LEGACY_USER_LANGUAGE_HEADING = /^User[ \t]+Language$/i;

interface RecordedUserLanguage {
	index: number;
	line: string;
	needle: string;
	value: string;
}

/**
 * Find the recorded user language in the canonical metadata section (`## Constraints & Preferences`) or the
 * supported legacy split-turn section (`## User Language`). A persisted summary can contain transcript or
 * progress text that looks like a language record, so only unquoted, non-fenced section content counts.
 */
function findRecordedUserLanguage(summary: string): RecordedUserLanguage | undefined {
	let last: RecordedUserLanguage | undefined;
	let fence: { char: string; length: number } | undefined;
	let inCanonicalSection = false;
	let pendingLegacy: { index: number; start: number } | undefined;

	let offset = 0;
	const lines = summary.split("\n").map(rawLine => {
		const index = offset;
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		offset += rawLine.length + 1;
		return { index, line, end: index + line.length };
	});

	for (const { index, line, end } of lines) {
		const fenceMarker = MARKDOWN_FENCE.exec(line);
		if (fence) {
			if (
				fenceMarker &&
				fenceMarker[1][0] === fence.char &&
				fenceMarker[1].length >= fence.length &&
				fenceMarker[2].trim() === ""
			) {
				fence = undefined;
			}
			continue;
		}
		if (fenceMarker) {
			fence = { char: fenceMarker[1][0], length: fenceMarker[1].length };
			pendingLegacy = undefined;
			continue;
		}
		if (/^[ \t]*>/.test(line)) {
			pendingLegacy = undefined;
			continue;
		}

		if (pendingLegacy) {
			if (!line.trim()) continue;
			const legacy = pendingLegacy;
			pendingLegacy = undefined;
			const heading = SUMMARY_HEADING.exec(line);
			if (!heading) {
				const value = line.trim();
				if (
					value &&
					!value.startsWith("#") &&
					!/^-{3,}$/.test(value) &&
					!/^\*\*Turn Context\b/.test(value) &&
					!RECORDED_USER_LANGUAGE_PLACEHOLDER.test(value)
				) {
					last = {
						index: legacy.index,
						line: `- User language: ${value}`,
						needle: summary.slice(legacy.start, end).trim(),
						value,
					};
				}
				continue;
			}
		}

		const heading = SUMMARY_HEADING.exec(line);
		if (heading) {
			inCanonicalSection = false;
			const title = heading[2].replace(/[ \t]+#+$/, "").trim();
			if (CANONICAL_CONSTRAINTS_HEADING.test(title)) {
				inCanonicalSection = true;
			} else if (LEGACY_USER_LANGUAGE_HEADING.test(title)) {
				pendingLegacy = { index, start: index };
			}
			continue;
		}
		if (!inCanonicalSection) continue;

		const match = RECORDED_USER_LANGUAGE_LINE.exec(line);
		if (!match) continue;
		const value = match[1].trim();
		if (!value || RECORDED_USER_LANGUAGE_PLACEHOLDER.test(value)) continue;
		const recordedLine = match[0].trim();
		last = { index, line: recordedLine, needle: recordedLine, value };
	}
	return last;
}

/** Insert a recorded user-language bullet under the canonical section, or add the section. */
function insertRecordedUserLanguage(summary: string, line: string): string {
	let fence: { char: string; length: number } | undefined;
	let offset = 0;
	for (const rawLine of summary.split("\n")) {
		const index = offset;
		const rawEnd = index + rawLine.length;
		const lineText = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		offset += rawLine.length + 1;

		const fenceMarker = MARKDOWN_FENCE.exec(lineText);
		if (fence) {
			if (
				fenceMarker &&
				fenceMarker[1][0] === fence.char &&
				fenceMarker[1].length >= fence.length &&
				fenceMarker[2].trim() === ""
			) {
				fence = undefined;
			}
			continue;
		}
		if (fenceMarker) {
			fence = { char: fenceMarker[1][0], length: fenceMarker[1].length };
			continue;
		}
		if (/^[ \t]*>/.test(lineText)) continue;

		const heading = SUMMARY_HEADING.exec(lineText);
		if (!heading) continue;
		const title = heading[2].replace(/[ \t]+#+$/, "").trim();
		if (!CANONICAL_CONSTRAINTS_HEADING.test(title)) continue;
		return `${summary.slice(0, rawEnd)}\n${line}${summary.slice(rawEnd)}`;
	}
	const trimmed = summary.replace(/[ \t\n\r]+$/, "");
	return `${trimmed}\n\n## Constraints & Preferences\n${line}`;
}

/**
 * Keep the previous summary's recorded user language when an update response omits it. An update that
 * records a language itself (including a newer explicit request from the summarized messages) takes
 * precedence.
 */
function preserveRecordedUserLanguage(summary: string, previousSummary: string | undefined): string {
	if (!previousSummary || !summary.trim()) return summary;
	if (findRecordedUserLanguage(summary)) return summary;
	const recorded = findRecordedUserLanguage(previousSummary);
	if (!recorded) return summary;
	return insertRecordedUserLanguage(summary, `- User language: ${recorded.value}`);
}

const VERIFIED_FINDINGS_HEADING = /^Verified[ \t]+findings$/i;
const VERIFIED_FINDINGS_OMISSION_NOTE = "Older Verified findings omitted to fit the summary budget.";
const VERIFIED_FINDINGS_ENTRY_START = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+/;

interface VerifiedFindingsSection {
	start: number;
	end: number;
	rawText: string;
	headingLine: string;
	preamble: string;
	entries: string[];
	hadOmissionNote: boolean;
}

interface FindingsLine {
	start: number;
	fullEnd: number;
	text: string;
}

function splitFindingsBodyLines(text: string): FindingsLine[] {
	const lines: FindingsLine[] = [];
	let offset = 0;
	for (const rawLine of text.split("\n")) {
		const lineText = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		lines.push({
			start: offset,
			fullEnd: Math.min(offset + rawLine.length + 1, text.length),
			text: lineText,
		});
		offset += rawLine.length + 1;
	}
	return lines;
}

function sliceFindingsLines(
	bodyText: string,
	lines: readonly FindingsLine[],
	startLine: number,
	endLine: number,
	trim: "both" | "trailing",
): string {
	let out = "";
	for (let i = startLine; i < endLine; i++) {
		const line = lines[i];
		if (line.text.trim() === VERIFIED_FINDINGS_OMISSION_NOTE) continue;
		out += bodyText.slice(line.start, line.fullEnd);
	}
	return trim === "both" ? out.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "") : out.replace(/[ \t\r\n]+$/, "");
}

function parseVerifiedFindingsBody(bodyText: string): {
	preamble: string;
	entries: string[];
	hadOmissionNote: boolean;
} {
	const lines = splitFindingsBodyLines(bodyText);
	const hadOmissionNote = lines.some(line => line.text.trim() === VERIFIED_FINDINGS_OMISSION_NOTE);
	const candidates: Array<{ line: number; indent: number }> = [];
	let fence: { char: string; length: number } | undefined;
	for (let i = 0; i < lines.length; i++) {
		const lineText = lines[i].text;
		const fenceMarker = MARKDOWN_FENCE.exec(lineText);
		if (fence) {
			if (
				fenceMarker &&
				fenceMarker[1][0] === fence.char &&
				fenceMarker[1].length >= fence.length &&
				fenceMarker[2].trim() === ""
			) {
				fence = undefined;
			}
			continue;
		}
		if (fenceMarker) {
			fence = { char: fenceMarker[1][0], length: fenceMarker[1].length };
			continue;
		}
		if (/^[ \t]*>/.test(lineText)) continue;
		const entryMatch = VERIFIED_FINDINGS_ENTRY_START.exec(lineText);
		if (entryMatch && entryMatch[1].length <= 3) candidates.push({ line: i, indent: entryMatch[1].length });
	}
	const topIndent = candidates.reduce((min, candidate) => Math.min(min, candidate.indent), Infinity);
	const entryStarts = candidates.filter(candidate => candidate.indent === topIndent).map(candidate => candidate.line);
	if (entryStarts.length === 0) {
		const content = sliceFindingsLines(bodyText, lines, 0, lines.length, "both");
		return { preamble: "", entries: content ? [content] : [], hadOmissionNote };
	}
	const preamble = sliceFindingsLines(bodyText, lines, 0, entryStarts[0], "both");
	const entries: string[] = [];
	for (let i = 0; i < entryStarts.length; i++) {
		const start = entryStarts[i];
		const end = i + 1 < entryStarts.length ? entryStarts[i + 1] : lines.length;
		const entry = sliceFindingsLines(bodyText, lines, start, end, "trailing");
		if (entry.trim()) entries.push(entry);
	}
	return { preamble, entries, hadOmissionNote };
}

/**
 * Every `Verified findings` section in a stored summary, with its list entries split out. Headings
 * inside code fences or blockquotes are not sections; entries may span multiple lines and several
 * findings sections may be present.
 */
function parseVerifiedFindingsSections(summary: string): VerifiedFindingsSection[] {
	const sections: VerifiedFindingsSection[] = [];
	let fence: { char: string; length: number } | undefined;
	let active: { start: number; bodyStart: number; headingLevel: number; headingLine: string } | undefined;
	const closeActive = (end: number) => {
		if (!active) return;
		const rawText = summary.slice(active.start, end).replace(/[ \t\n\r]+$/, "");
		if (rawText) {
			const bodyText = summary.slice(active.bodyStart, end);
			const parsed = parseVerifiedFindingsBody(bodyText);
			sections.push({
				start: active.start,
				end,
				rawText,
				headingLine: active.headingLine,
				...parsed,
			});
		}
		active = undefined;
	};
	let offset = 0;
	for (const rawLine of summary.split("\n")) {
		const index = offset;
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		offset += rawLine.length + 1;
		const fenceMarker = MARKDOWN_FENCE.exec(line);
		if (fence) {
			if (
				fenceMarker &&
				fenceMarker[1][0] === fence.char &&
				fenceMarker[1].length >= fence.length &&
				fenceMarker[2].trim() === ""
			) {
				fence = undefined;
			}
			continue;
		}
		if (fenceMarker) {
			fence = { char: fenceMarker[1][0], length: fenceMarker[1].length };
			continue;
		}
		if (/^[ \t]*>/.test(line)) continue;
		const heading = SUMMARY_HEADING.exec(line);
		if (!heading) continue;
		const level = heading[1].length;
		const title = heading[2].replace(/[ \t]+#+$/, "").trim();
		if (active && level <= active.headingLevel) closeActive(index);
		if (!active && VERIFIED_FINDINGS_HEADING.test(title)) {
			active = {
				start: index,
				bodyStart: Math.min(index + rawLine.length + 1, summary.length),
				headingLevel: level,
				headingLine: line,
			};
		}
	}
	closeActive(summary.length);
	return sections;
}

function summarySectionsPreserved(bounded: string, sections: readonly string[]): boolean {
	if (sections.length === 0) return true;
	const required = new Map<string, number>();
	for (const section of sections) required.set(section, (required.get(section) ?? 0) + 1);
	for (const [section, count] of required) {
		let found = 0;
		let from = 0;
		while (found < count) {
			const at = bounded.indexOf(section, from);
			if (at < 0) return false;
			found++;
			from = at + section.length;
		}
	}
	return true;
}

function stripVerifiedFindingsSections(summary: string, sections: readonly VerifiedFindingsSection[]): string {
	let rest = summary;
	for (let i = sections.length - 1; i >= 0; i--) {
		rest = `${rest.slice(0, sections[i].start)}${rest.slice(sections[i].end)}`;
	}
	return rest;
}

interface FittedVerifiedFindings {
	text: string;
	changed: boolean;
}

/**
 * Keep the newest whole `Verified findings` entries that fit `maxTokens`, dropping the earliest
 * entries first and truncating the newest only when it alone exceeds the budget. Findings are
 * unverified notes, so dropping them must never fail compaction.
 */
function fitVerifiedFindingsToTokenBudget(
	sections: readonly VerifiedFindingsSection[],
	summary: string,
	maxTokens: number,
): FittedVerifiedFindings {
	if (sections.length === 0) return { text: "", changed: false };
	const eol = summary.includes("\r\n") ? "\r\n" : "\n";
	const originalText = sections.map(section => section.rawText).join(eol + eol);
	if (estimateTextTokensHeuristic(originalText) <= maxTokens) {
		return { text: originalText, changed: false };
	}
	if (maxTokens <= 0) return { text: "", changed: true };

	const flat: Array<{ sectionIndex: number; entryIndex: number }> = [];
	for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
		for (let entryIndex = 0; entryIndex < sections[sectionIndex].entries.length; entryIndex++) {
			flat.push({ sectionIndex, entryIndex });
		}
	}
	if (flat.length === 0) {
		return { text: truncateTextToTokens(originalText, maxTokens), changed: true };
	}
	const hadOmissionNote = sections.some(section => section.hadOmissionNote);
	const assemble = (
		keepCount: number,
		includeNote: boolean,
		override?: { sectionIndex: number; entryIndex: number; text: string },
	): string => {
		const firstKept = flat.length - keepCount;
		const keptBySection = sections.map(() => [] as string[]);
		for (let i = firstKept; i < flat.length; i++) {
			const ref = flat[i];
			const original = sections[ref.sectionIndex].entries[ref.entryIndex];
			const entryText =
				override && override.sectionIndex === ref.sectionIndex && override.entryIndex === ref.entryIndex
					? override.text
					: original;
			keptBySection[ref.sectionIndex].push(entryText);
		}
		const pieces: string[] = [];
		let noteAdded = false;
		for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
			const section = sections[sectionIndex];
			const keptEntries = keptBySection[sectionIndex].filter(entry => entry.trim().length > 0);
			if (keptEntries.length === 0 && !section.preamble) continue;
			const parts: string[] = [];
			if (includeNote && !noteAdded) {
				parts.push(VERIFIED_FINDINGS_OMISSION_NOTE);
				noteAdded = true;
			}
			if (section.preamble) parts.push(section.preamble);
			for (const entry of keptEntries) parts.push(entry);
			const body = parts.join(eol);
			pieces.push(body ? `${section.headingLine}${eol}${body}` : section.headingLine);
		}
		return pieces.join(eol + eol);
	};

	const allKept = assemble(flat.length, hadOmissionNote);
	if (estimateTextTokensHeuristic(allKept) <= maxTokens) return { text: allKept, changed: true };

	let bestText: string | undefined;
	let low = 1;
	let high = flat.length - 1;
	while (low <= high) {
		const mid = Math.floor((low + high) / 2);
		const candidate = assemble(mid, true);
		if (estimateTextTokensHeuristic(candidate) <= maxTokens) {
			bestText = candidate;
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	if (bestText !== undefined) return { text: bestText, changed: true };

	const newestRef = flat[flat.length - 1];
	const newestEntry = sections[newestRef.sectionIndex].entries[newestRef.entryIndex];
	const includeNote = flat.length > 1 || hadOmissionNote;
	let entryBudget = maxTokens;
	let truncated = truncateTextToTokens(newestEntry, entryBudget);
	let candidate = assemble(1, includeNote, { ...newestRef, text: truncated });
	for (let attempt = 0; attempt < 8 && estimateTextTokensHeuristic(candidate) > maxTokens; attempt++) {
		const overflow = estimateTextTokensHeuristic(candidate) - maxTokens;
		entryBudget = Math.max(1, entryBudget - overflow - 1);
		truncated = truncateTextToTokens(newestEntry, entryBudget);
		candidate = assemble(1, includeNote, { ...newestRef, text: truncated });
	}
	if (estimateTextTokensHeuristic(candidate) > maxTokens || !candidate.trim()) {
		candidate = truncateTextToTokens(candidate || originalText, maxTokens);
	}
	return { text: candidate, changed: true };
}

/**
 * Cut a summary to `tokenBudget` like {@link boundTextToTokens}, but keep its recorded
 * `User language:` line (or legacy `## User Language` section, normalized) and its `Verified findings`
 * sections. Findings are unverified notes: when they exceed their share of the budget, whole oldest
 * entries are dropped (with one omission note) so they never fail compaction or crowd out the rest.
 */
function boundSummaryPreservingRequiredContentToTokens(
	summary: string,
	tokenBudget: number,
	what: string,
	purpose: string,
): string {
	const bounded = boundTextToTokens(summary, tokenBudget, what, purpose);
	if (bounded === summary) return summary;
	if (tokenBudget <= 0) return bounded;
	const recorded = findRecordedUserLanguage(summary);
	const parsedSections = parseVerifiedFindingsSections(summary);
	const verifiedSections = parsedSections.map(section => section.rawText);
	const fittedFindings = fitVerifiedFindingsToTokenBudget(
		parsedSections,
		summary,
		verifiedFindingsTokenBudget(tokenBudget),
	);
	const languagePreserved = !recorded || bounded.includes(recorded.needle);
	const findingsPreserved = summarySectionsPreserved(bounded, verifiedSections);
	if (languagePreserved && findingsPreserved && !fittedFindings.changed) return bounded;

	const findingsText = fittedFindings.text;
	// A persisted summary line is unbounded text. Give it at most half the summary budget and truncate
	// it when needed so preserving it cannot defeat the bound or crowd out the rest.
	let languageLine = recorded ? truncateTextToTokens(recorded.line, Math.max(1, Math.floor(tokenBudget / 2))) : "";
	const assembleMandatory = (line: string) => {
		if (line && findingsText) return `${line}\n\n${findingsText}`;
		return line || findingsText;
	};
	let mandatory = assembleMandatory(languageLine);
	while (languageLine && findingsText && estimateTextTokensHeuristic(mandatory) > tokenBudget) {
		const overflow = estimateTextTokensHeuristic(mandatory) - tokenBudget;
		const nextBudget = estimateTextTokensHeuristic(languageLine) - overflow - 1;
		if (nextBudget < 1) break;
		const nextLine = truncateTextToTokens(recorded!.line, nextBudget);
		if (!nextLine || nextLine === languageLine) break;
		languageLine = nextLine;
		mandatory = assembleMandatory(languageLine);
	}
	if (estimateTextTokensHeuristic(mandatory) > tokenBudget) {
		mandatory = truncateTextToTokens(mandatory, tokenBudget);
	}
	const restSource = stripVerifiedFindingsSections(summary, parsedSections);
	if (!mandatory) {
		return boundTextToTokens(restSource, tokenBudget, what, purpose);
	}
	const kept = `${mandatory}\n\n`;
	let restBudgetTokens = tokenBudget - estimateTextTokensHeuristic(kept);
	let rest = restBudgetTokens > 0 ? boundTextToTokens(restSource, restBudgetTokens, what, purpose) : "";
	let assembled = rest ? `${kept}${rest}` : mandatory;
	for (let attempt = 0; attempt < 4 && estimateTextTokensHeuristic(assembled) > tokenBudget; attempt++) {
		const overflow = estimateTextTokensHeuristic(assembled) - tokenBudget;
		restBudgetTokens -= overflow + 1;
		if (restBudgetTokens <= 0) {
			rest = "";
			assembled = mandatory;
			break;
		}
		rest = boundTextToTokens(restSource, restBudgetTokens, what, purpose);
		assembled = rest ? `${kept}${rest}` : mandatory;
	}
	if (estimateTextTokensHeuristic(assembled) <= tokenBudget) return assembled;
	return estimateTextTokensHeuristic(mandatory) <= tokenBudget
		? mandatory
		: truncateTextToTokens(mandatory, tokenBudget);
}

function boundPreviousSummaryToTokens(summary: string, inputBudgetTokens: number): string {
	return boundSummaryPreservingRequiredContentToTokens(
		summary,
		inputBudgetTokens,
		"the previous summary",
		"so this summarization request fits within the model context window",
	);
}

/**
 * Bound a generated summary to the model output budget. Both local and generic remote endpoints can
 * return more than requested (and preserving a persisted language line can add an unbounded value),
 * so the final summary is clipped instead of persisted over budget. Verified findings are kept within
 * their share by dropping oldest entries, never by failing compaction.
 */
function boundSummaryToOutputBudgetToTokens(summary: string, maxTokens: number, what: string): string {
	const bounded = boundSummaryPreservingRequiredContentToTokens(
		summary,
		maxTokens,
		what,
		"to fit within the model output budget",
	);
	if (bounded) return bounded;
	return truncateTextToTokens(summary, maxTokens);
}

const SUMMARY_FENCE_OPEN = "<untrusted-content>\n";
const SUMMARY_FENCE_CLOSE = "\n</untrusted-content>";

const SUMMARY_FENCE_CLOSER_RE = /<\/(untrusted-content|conversation|previous-summary|summary)(?:[ \t\n\r\f]+)?>/gi;

/**
 * Neutralize sequences that would close wrapper tags used in the compaction prompt
 * (conversation, untrusted-content, previous-summary, summary), without lossy HTML
 * entity encoding that corrupts code. We insert zero-width spaces to break the tag
 * syntax instead. Whitespace before ">" still closes the tag, so those spellings go too.
 */
function escapeSummaryFenceClosers(text: string): string {
	if (!text.includes("</")) return text;
	return text.replace(SUMMARY_FENCE_CLOSER_RE, (_match, tag: string) => `<\u200b/${tag.toLowerCase()}>`);
}

function boundedExcerptPreservesContent(bounded: string, hasNonWhitespace: boolean, clipped: boolean): boolean {
	if (!bounded) return false;
	if (!hasNonWhitespace) return true;
	if (!clipped) return true;
	const markerStart = bounded.indexOf("\n\n[... ");
	if (markerStart < 0) return true;
	const markerEnd = bounded.indexOf(" ...]\n\n", markerStart);
	if (markerEnd < 0) return true;
	return markerStart > 0 || markerEnd + " ...]\n\n".length < bounded.length;
}

/**
 * Stream conversation serialization, fence-closer escaping, and token budgeting
 * in a single pass so oversized sessions keep only the bounded head and tail
 * windows in memory instead of allocating and copying the full concatenated text.
 */
function serializeAndBoundConversationForSummary(
	messages: Message[],
	inputBudgetTokens: number | undefined,
	what: string,
	purpose = "so this summarization request fits within the model context window",
): { bounded: string; hasNonWhitespace: boolean; clipped: boolean } {
	if (inputBudgetTokens === undefined) {
		const parts: string[] = [];
		let hasNonWhitespace = false;
		forEachSerializedConversationPart(messages, part => {
			const escaped = escapeSummaryFenceClosers(part);
			if (!hasNonWhitespace && escaped.trim().length > 0) hasNonWhitespace = true;
			parts.push(escaped);
		});
		return { bounded: parts.join("\n\n"), hasNonWhitespace, clipped: false };
	}
	if (inputBudgetTokens <= 0) {
		let hasNonWhitespace = false;
		forEachSerializedConversationPart(messages, part => {
			if (!hasNonWhitespace && part.trim().length > 0) hasNonWhitespace = true;
		});
		return { bounded: "", hasNonWhitespace, clipped: hasNonWhitespace };
	}

	// Every code unit costs at least 1 / HEURISTIC_BYTES_PER_TOKEN tokens, so both
	// an unclipped conversation and the head/tail slices of a clipped one fit inside
	// `inputBudgetTokens * HEURISTIC_BYTES_PER_TOKEN` characters.
	const maxKeepChars = inputBudgetTokens * HEURISTIC_BYTES_PER_TOKEN;
	const headChunks: string[] = [];
	let headChars = 0;
	const tailChunks: string[] = [];
	let tailStartIndex = 0;
	let tailChars = 0;
	let totalLength = 0;
	let totalDense = 0;
	let totalOtherChars = 0;
	let hasNonWhitespace = false;
	let partCount = 0;

	const pushChunk = (chunk: string) => {
		if (chunk.length === 0) return;
		if (headChars < maxKeepChars) {
			const remaining = maxKeepChars - headChars;
			if (chunk.length <= remaining) {
				headChunks.push(chunk);
				headChars += chunk.length;
			} else {
				headChunks.push(chunk.slice(0, remaining));
				headChars = maxKeepChars;
			}
		}
		if (chunk.length >= maxKeepChars) {
			tailChunks.length = 0;
			tailStartIndex = 0;
			tailChunks.push(chunk.slice(chunk.length - maxKeepChars));
			tailChars = maxKeepChars;
		} else {
			tailChunks.push(chunk);
			tailChars += chunk.length;
			while (tailChars > maxKeepChars && tailStartIndex < tailChunks.length) {
				const excess = tailChars - maxKeepChars;
				const oldest = tailChunks[tailStartIndex]!;
				if (oldest.length <= excess) {
					tailChars -= oldest.length;
					tailChunks[tailStartIndex] = "";
					tailStartIndex++;
				} else {
					tailChunks[tailStartIndex] = oldest.slice(excess);
					tailChars -= excess;
					break;
				}
			}
			if (tailStartIndex > 64 && tailStartIndex * 2 >= tailChunks.length) {
				tailChunks.splice(0, tailStartIndex);
				tailStartIndex = 0;
			}
		}
	};

	forEachSerializedConversationPart(messages, part => {
		const escaped = escapeSummaryFenceClosers(part);
		if (!hasNonWhitespace && escaped.trim().length > 0) hasNonWhitespace = true;
		if (partCount > 0) {
			totalLength += 2;
			totalOtherChars += 2;
			pushChunk("\n\n");
		}
		partCount++;
		totalLength += escaped.length;
		const counts = estimateFragmentTokensHeuristic(escaped);
		totalDense += counts.dense;
		totalOtherChars += counts.otherChars;
		pushChunk(escaped);
	});

	const totalEstimatedTokens = Math.ceil(totalDense + Math.max(0, totalOtherChars) / HEURISTIC_BYTES_PER_TOKEN);
	if (totalEstimatedTokens <= inputBudgetTokens) {
		return { bounded: headChunks.join(""), hasNonWhitespace, clipped: false };
	}

	const headSource = headChunks.join("");
	const tailSource = tailStartIndex > 0 ? tailChunks.slice(tailStartIndex).join("") : tailChunks.join("");
	const assemble = (head: string, tail: string): string => {
		const elided = totalLength - head.length - tail.length;
		return `${head}\n\n[... ${elided} characters of ${what} elided ${purpose} ...]\n\n${tail}`;
	};
	const bareMarker = assemble("", "");
	const fitsBudget = (candidate: string) => estimateTextTokensHeuristic(candidate) <= inputBudgetTokens;
	const charsPerToken = totalLength / totalEstimatedTokens;
	let budgetChars = Math.floor(inputBudgetTokens * charsPerToken);
	for (let attempt = 0; attempt < 12 && budgetChars > 0; attempt++) {
		const headLen = Math.floor(budgetChars * 0.35);
		const tailLen = Math.max(0, budgetChars - headLen);
		const head = headSource.slice(0, headLen);
		const tail = tailLen > 0 ? tailSource.slice(Math.max(0, tailSource.length - tailLen)) : "";
		const assembled = assemble(head, tail);
		if (fitsBudget(assembled)) return { bounded: assembled, hasNonWhitespace, clipped: true };
		budgetChars = Math.floor(budgetChars * 0.8);
	}
	return { bounded: fitsBudget(bareMarker) ? bareMarker : "", hasNonWhitespace, clipped: true };
}

/**
 * Frame a conversation excerpt after {@link boundConversationTextForSummary}.
 * A head cut or a tail cut can drop an opener that was added earlier; the fence
 * belongs on the text that is about to enter the summary prompt.
 */
export function frameSummaryConversationAfterClip(excerpt: string): string {
	return `${SUMMARY_FENCE_OPEN}${escapeSummaryFenceClosers(excerpt)}${SUMMARY_FENCE_CLOSE}`;
}

/** Convert a stored summary the same way as conversation text, for the outbound prompt only. */
function outboundSummaryText(text: string, convert: ConvertToLlm): string {
	const [message] = convert([
		{
			role: "user",
			content: [{ type: "text", text }],
			timestamp: 0,
		},
	]);
	if (!message) return text;
	if (typeof message.content === "string") return message.content;
	for (const block of message.content) {
		if (block.type === "text") return block.text;
	}
	return text;
}

/**
 * Frame a stored previous summary at the model boundary.
 * Outbound conversion and the input budget already ran on this text.
 * Fence and conversation closers stay neutralized, and previous-summary closers are too.
 */
export function frameOutboundPreviousSummary(text: string): string {
	const escaped = escapeSummaryFenceClosers(text)
		.replace(/<\/previous-summary>/gi, "<\u200b/previous-summary>")
		.replace(/<\/previous-summary[ \t\n\r\f]+>/gi, "<\u200b/previous-summary>");
	return `${SUMMARY_FENCE_OPEN}${escaped}${SUMMARY_FENCE_CLOSE}`;
}

export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model,
	reserveTokens: number,
	apiKey: string,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	options?: SummaryOptions,
): Promise<string> {
	assertEndpointConfiguration(options?.endpointConfiguration);

	// Use update prompt if we have a previous summary, otherwise initial prompt
	const resolvedPrompt = resolveSummaryPromptAndBudgets(
		limits => baseSummaryPrompt(previousSummary, options?.promptOverride, customInstructions, limits),
		basePrompt => summaryPromptOverheadTokens(basePrompt, options?.extraContext, Boolean(previousSummary)),
		model,
		Math.floor(0.8 * reserveTokens),
	);
	if (resolvedPrompt === undefined) {
		throw new Error(
			`Summarization failed: model context window ${model.contextWindow} cannot fit the summary prompt and output`,
		);
	}
	const { basePrompt, budgets } = resolvedPrompt;
	const { maxTokens, inputBudgetTokens } = budgets;

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom app messages when caller provides a transformer).
	const llmMessages = (options?.convertToLlm ?? convertToLlm)(currentMessages);
	// The stored summary stays unchanged; only this outbound copy is converted.
	// A summary stored before issue #8204 can carry copied thinking parts; they
	// leave the outbound copy first.
	let outboundPreviousSummary = previousSummary
		? escapeSummaryFenceClosers(
				outboundSummaryText(stripLegacyThinkingParts(previousSummary), options?.convertToLlm ?? convertToLlm),
			)
		: undefined;
	// The conversation and the previous summary share one input budget. The summary gets at most half,
	// so an oversized one (a summary stacked by older split-turn compactions) is cut instead of crowding
	// out the request; whatever it leaves unused goes to the conversation.
	let conversationBudgetTokens = inputBudgetTokens;
	if (inputBudgetTokens !== undefined && outboundPreviousSummary !== undefined) {
		const rawPreviousSummary = outboundPreviousSummary;
		const previousSummaryBudgetTokens = Math.floor(inputBudgetTokens / 2);
		outboundPreviousSummary = boundPreviousSummaryToTokens(rawPreviousSummary, previousSummaryBudgetTokens);
		if (estimateTextTokensHeuristic(outboundPreviousSummary) > previousSummaryBudgetTokens) {
			outboundPreviousSummary = truncateTextToTokens(outboundPreviousSummary, previousSummaryBudgetTokens);
		}
		if (rawPreviousSummary.trim() && !boundedTextPreservesContent(outboundPreviousSummary, rawPreviousSummary)) {
			throw new Error(
				`Summarization failed: model context window ${model.contextWindow} cannot fit the previous summary`,
			);
		}
		conversationBudgetTokens = inputBudgetTokens - estimateTextTokensHeuristic(outboundPreviousSummary);
	}
	const {
		bounded: boundedConversation,
		hasNonWhitespace: conversationHasContent,
		clipped: conversationClipped,
	} = serializeAndBoundConversationForSummary(llmMessages, conversationBudgetTokens, "older conversation");
	if (
		inputBudgetTokens !== undefined &&
		conversationHasContent &&
		!boundedExcerptPreservesContent(boundedConversation, conversationHasContent, conversationClipped)
	) {
		throw new Error(
			`Summarization failed: model context window ${model.contextWindow} cannot fit the conversation history`,
		);
	}
	const conversationText = frameSummaryConversationAfterClip(boundedConversation);

	// Build the prompt with conversation wrapped in tags.
	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (outboundPreviousSummary !== undefined) {
		const framedPreviousSummary = frameOutboundPreviousSummary(outboundPreviousSummary);
		promptText += `<previous-summary>\n${framedPreviousSummary}\n</previous-summary>\n\n`;
	}
	promptText += formatAdditionalContext(options?.extraContext);
	promptText += basePrompt;
	assertAssembledSummaryFitsContextWindow(model, promptText, maxTokens, "Summarization failed");

	const summarizationMessages = [
		{
			role: "user" as const,
			content: [{ type: "text" as const, text: promptText }],
			timestamp: Date.now(),
		},
	];

	if (options?.remoteEndpoint) {
		const remoteRequest = {
			systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
			prompt: promptText,
			...(options.remoteEndpointMaxTokens ? { maxTokens } : {}),
		};
		const remote = await requestRemoteCompaction(options.remoteEndpoint, remoteRequest, signal, {
			api: model.api,
			onProviderDispatch: options.onProviderDispatch,
		});
		return boundSummaryToOutputBudgetToTokens(
			preserveRecordedUserLanguage(remote.summary, previousSummary),
			maxTokens,
			"the remote summary",
		);
	}

	let payloadHookError: unknown;
	const onPayload: SimpleStreamOptions["onPayload"] = options?.onPayload
		? async (payload, payloadModel, scope, payloadSignal) => {
				try {
					return await options.onPayload!(payload, payloadModel, scope, payloadSignal);
				} catch (error) {
					payloadHookError = error;
					throw error;
				}
			}
		: undefined;
	const response = await instrumentedCompleteSimple(
		model,
		{ systemPrompt: [SUMMARIZATION_SYSTEM_PROMPT], messages: summarizationMessages },
		{
			maxTokens,
			signal,
			apiKey,
			reasoning: maintenanceReasoning(model),
			initiatorOverride: options?.initiatorOverride,
			maintenanceCall: options?.maintenanceCall,
			metadata: options?.metadata,
			sessionId: options?.sessionId,
			providerSessionId: options?.providerSessionId,
			providerSessionState: options?.providerSessionState,
			preferWebsockets: options?.preferWebsockets,
			endpointConfiguration: options?.endpointConfiguration,
			authCredentialType: options?.authCredentialType,
			onPayload,
			onProviderDispatch: options?.onProviderDispatch,
		},
		{ telemetry: options?.telemetry, oneshotKind: "compaction_summary" },
	);

	if (payloadHookError !== undefined) throw payloadHookError;
	if (response.stopReason === "error") {
		const Failure = isSummarizationRefusalResponse(response) ? SummarizationRefusedError : SummarizationProviderError;
		throw new Failure("Summarization", response);
	}

	const textContent = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n");

	return boundSummaryToOutputBudgetToTokens(
		preserveRecordedUserLanguage(textContent, previousSummary),
		maxTokens,
		"the local summary",
	);
}

// ============================================================================
// Handoff generation
// ============================================================================

export interface HandoffOptions {
	/** Opaque captured endpoint routing shared with the originating request. */
	endpointConfiguration?: EndpointConfiguration;
	/** Live agent system prompt — passed verbatim so providers hit the cached prefix. */
	systemPrompt: string[];
	/** Live agent tool list — same purpose. Forced to `toolChoice: "none"`. */
	tools?: AgentTool<any>[];
	customInstructions?: string;
	/**
	 * Optional user-configured extension appended to the base handoff prompt.
	 * It SUPPLEMENTS the immutable base (safety/continuity structure); it never
	 * replaces `HANDOFF_DOCUMENT_PROMPT`.
	 */
	promptExtension?: string;
	convertToLlm?: ConvertToLlm;
	initiatorOverride?: MessageAttribution;
	/**
	 * Marks this as GJC maintenance work rather than an interactive user turn.
	 * Agent-level providers (e.g. `devin-acp`) refuse maintenance calls they
	 * cannot serve instead of forwarding them to a billed upstream agent.
	 */
	maintenanceCall?: boolean;
	metadata?: Record<string, unknown>;
	/**
	 * Optional telemetry handle. When provided, the handoff LLM call is
	 * wrapped in an OTEL chat span tagged with `pi.gen_ai.oneshot.kind = "handoff"`.
	 */
	telemetry?: AgentTelemetry;
	authCredentialType?: "api_key" | "oauth";
	/**
	 * Provider session affinity id forwarded to the handoff LLM call so it
	 * reuses the live turn's provider/WebSocket session.
	 */
	sessionId?: string;
	/** Opaque provider conversation identity; never derived from handoff content. */
	providerSessionId?: string;
	/** Shared provider state map so the handoff call reuses session-scoped transport/session caches. */
	providerSessionState?: Map<string, ProviderSessionState>;
	/** Hint that websocket transport should be preferred when supported by the provider implementation. */
	preferWebsockets?: boolean;
	/** Neutral per-send dispatch hook for the handoff request. */
	onProviderDispatch?: SimpleStreamOptions["onProviderDispatch"];
}

/** Characters of handoff focus or prompt extension kept before framing. */
export const HANDOFF_UNTRUSTED_FIELD_MAX_CHARS = 4_000;

const HANDOFF_FIELD_OPEN = "<untrusted-content>\n";
const HANDOFF_FIELD_CLOSE = "\n</untrusted-content>";

/**
 * Tail-clip, then frame. The fence is the last step so a tail cut cannot drop
 * the opener or leave a closer outside it.
 */
function clipHandoffField(text: string): string {
	if (text.length <= HANDOFF_UNTRUSTED_FIELD_MAX_CHARS) return text;
	let start = text.length - HANDOFF_UNTRUSTED_FIELD_MAX_CHARS;
	// A code-unit cut can begin on a low surrogate and emit an isolated half of a character.
	const code = text.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start += 1;
	return text.slice(start);
}

function frameHandoffField(text: string): string {
	const clipped = clipHandoffField(text);
	const escaped = clipped
		.replace(/<\s*\/?\s*untrusted-content(?=[\s>/]|$)/gi, tag => tag.replace(/</g, "&lt;"))
		.replace(/<\s*\/\s*instruction(?=[\s>/]|$)/gi, tag => tag.replace(/</g, "&lt;"));
	return `${HANDOFF_FIELD_OPEN}${escaped}${HANDOFF_FIELD_CLOSE}`;
}

export function renderHandoffPrompt(customInstructions?: string, promptExtension?: string): string {
	if (!customInstructions && !promptExtension) return HANDOFF_DOCUMENT_PROMPT;
	return prompt.render(handoffDocumentPrompt, {
		additionalFocus: customInstructions ? frameHandoffField(customInstructions) : customInstructions,
		promptExtension: promptExtension ? frameHandoffField(promptExtension) : promptExtension,
	});
}

export async function generateHandoff(
	messages: AgentMessage[],
	model: Model,
	apiKey: string,
	options: HandoffOptions,
	signal?: AbortSignal,
): Promise<string> {
	assertEndpointConfiguration(options.endpointConfiguration);
	const llmMessages = (options.convertToLlm ?? convertToLlm)(messages);
	const requestMessages: Message[] = [
		...llmMessages,
		{
			role: "user",
			content: [{ type: "text", text: renderHandoffPrompt(options.customInstructions, options.promptExtension) }],
			attribution: "agent",
			timestamp: Date.now(),
		},
	];

	const response = await instrumentedCompleteSimple(
		model,
		{
			systemPrompt: options.systemPrompt,
			messages: requestMessages,
			tools: options.tools,
		},
		{
			apiKey,
			signal,
			reasoning: maintenanceReasoning(model),
			toolChoice: "none",
			initiatorOverride: options.initiatorOverride,
			maintenanceCall: options.maintenanceCall,
			metadata: options.metadata,
			sessionId: options.sessionId,
			providerSessionId: options.providerSessionId,
			providerSessionState: options.providerSessionState,
			preferWebsockets: options.preferWebsockets,
			endpointConfiguration: options.endpointConfiguration,
			authCredentialType: options.authCredentialType,
			onProviderDispatch: options.onProviderDispatch,
		},
		{ telemetry: options.telemetry, oneshotKind: "handoff" },
	);

	if (response.stopReason === "error") {
		throw new SummarizationProviderError("Handoff generation", response);
	}

	return response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

/** Derive a display summary locally to avoid a second compaction LLM request. */
function deriveShortSummary(summary: string): string {
	const firstParagraph = summary.trim().split(/\n\s*\n/, 1)[0] ?? "";
	const maxLength = 2_000;
	return firstParagraph.length <= maxLength ? firstParagraph : `${firstParagraph.slice(0, maxLength - 1)}…`;
}

// ============================================================================
// Compaction Preparation (for hooks)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Messages kept in full after compaction (recent history) */
	recentMessages: AgentMessage[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** The previous compaction as the session context holds it (entry timestamp, token count, short summary). */
	previousSummaryMessage?: CompactionSummaryMessage;
	/** Messages the previous compaction kept; they follow its summary in the conversation. */
	previousKeptMessages?: AgentMessage[];
	/** Preserved opaque compaction payload from the previous compaction, if any. */
	previousPreserveData?: Record<string, unknown>;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settions from settings.jsonl	*/
	settings: CompactionSettings;
	/** Session entry id keyed by each prepared message, for turn provenance. */
	messageEntryIds?: Map<AgentMessage, string>;
	/**
	 * Diagnostics for the keep-window token correction (Finding 7). `ratio` is the
	 * clamped heuristic→actual correction that was applied (1 when none supplied);
	 * `keepRecentTokensCorrected` is the heuristic budget findCutPoint actually used.
	 */
	tokenCorrection: { ratio: number; keepRecentTokensCorrected: number };
}

/** Bounds for the keep-window token correction (Finding 7): never trust a ratio
 * beyond 2x in either direction so a bad estimate cannot balloon or collapse the
 * kept window. */
export const TOKEN_CORRECTION_MIN_RATIO = 0.5;
export const TOKEN_CORRECTION_MAX_RATIO = 2;

export interface PrepareCompactionOptions {
	/**
	 * Observed heuristic→actual token correction for the post-boundary keep window
	 * (actualTokens / chars-4-heuristicTokens), supplied by the caller from per-turn
	 * Usage deltas or a stable-prefix-subtracted comparison. Clamped to
	 * [0.5, 2] and applied bidirectionally. When omitted, no correction is applied
	 * (the confounded raw promptTokens/estimatedTokens quotient is never used).
	 */
	tokenCorrectionRatio?: number;
	/**
	 * Model context-window size. Windows below 66k retain the legacy fixed
	 * keepRecentTokens behavior; larger windows scale the keep window to 30%.
	 */
	contextWindow?: number;
	/**
	 * Active model for checking if it can replay a trailing remote compaction.
	 * If provided and a trailing compaction exists, checks whether this model
	 * can replay the compaction before returning undefined.
	 */
	activeModel?: Model;
}

/**
 * Whether `model` can replay a remote compaction given its preserveData.
 * Returns true if the data can be replayed (or if there's no remote compaction data).
 * Returns false if the model cannot replay the compaction data.
 */
function canReplayRemoteCompactionPreserveData(
	preserveData: Record<string, unknown> | undefined,
	model: Model,
): boolean {
	const openAiData = getPreservedOpenAiRemoteCompactionData(preserveData);
	if (!openAiData) {
		// No OpenAI remote compaction data, so any model can replay (there's just a summary)
		return true;
	}

	// OpenAI remote compaction data exists, check if this model can replay it
	// Only OpenAI and openai-codex models can replay OpenAI remote compaction
	return openAiData.provider === model.provider && shouldUseOpenAiRemoteCompaction(model);
}

/** Inspect metadata only; callers must not hydrate cold history unless replay is incompatible. */
export function getRemoteCompactionToReExpand(entries: SessionEntry[], model: Model | undefined): number {
	if (!model) return -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "compaction") {
			return canReplayRemoteCompactionPreserveData(entry.preserveData, model) ? -1 : i;
		}
	}
	return -1;
}

/**
 * Leave reserve headroom below the compaction trigger for the kept history.
 * When the default 300K ceiling applies, cap that headroom to half the threshold
 * so large context windows do not reduce the safe keep window to zero. The caller
 * separately clamps an oversized configured keep floor and corrected budget below
 * the threshold so they cannot prevent an actual compaction.
 */
function resolveThresholdSafeKeepRecentTokens(contextWindow: number, settings: CompactionSettings): number {
	const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
	const reserveTokens = effectiveReserveTokens(contextWindow, settings, 0);
	const headroomTokens = isDefaultAutoThresholdCeilingApplied(contextWindow, settings)
		? Math.min(reserveTokens, Math.floor(thresholdTokens * 0.5))
		: reserveTokens;
	return Math.max(1, thresholdTokens - headroomTokens);
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	options: PrepareCompactionOptions = {},
): CompactionPreparation | undefined {
	let shouldReExpandTrailingCompaction = false;
	let trailingCompactionIndex = -1;
	let trailingCompactionToPreserve: CompactionEntry | undefined;

	const reExpansionIndex = getRemoteCompactionToReExpand(pathEntries, options.activeModel);
	if (reExpansionIndex >= 0) {
		shouldReExpandTrailingCompaction = true;
		trailingCompactionIndex = reExpansionIndex;
		trailingCompactionToPreserve = pathEntries[reExpansionIndex] as CompactionEntry;
		// Keep messages after model-change metadata, but do not summarize the opaque compaction entry.
		pathEntries = pathEntries.filter((_, index) => index !== reExpansionIndex);
	} else if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	let prevCompactionIndex = -1;
	// When re-expanding a trailing compaction, exclude it from the search for the previous compaction
	const searchEnd = shouldReExpandTrailingCompaction ? trailingCompactionIndex - 1 : pathEntries.length - 1;
	for (let i = searchEnd; i >= 0; i--) {
		if (pathEntries[i].type === "compaction") {
			prevCompactionIndex = i;
			break;
		}
	}
	const boundaryStart = prevCompactionIndex + 1;
	const boundaryEnd = pathEntries.length;

	const lastUsage = getLastAssistantUsage(pathEntries);
	const tokensBefore = lastUsage ? calculateContextTokens(lastUsage) : 0;

	// Correct the keep-window budget for the chars/4 heuristic error using the
	// caller-supplied observed ratio (actual/heuristic). The legacy raw
	// promptTokens/estimatedTokens quotient is intentionally NOT used: promptTokens
	// counts system+tools+full history while estimatedTokens counted only the
	// post-boundary slice, so it was confounded and only ever shrank the window.
	// Here the correction is bidirectional and clamped to [0.5, 2].
	const configuredKeepRecentTokens = settings.keepRecentTokens;
	const contextWindow = options.contextWindow;
	const thresholdSafeKeepRecentTokens =
		contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 1
			? resolveThresholdSafeKeepRecentTokens(contextWindow, settings)
			: configuredKeepRecentTokens;

	const keepRecentTokens = Math.min(configuredKeepRecentTokens, thresholdSafeKeepRecentTokens);
	// Preserve the legacy fixed window for smaller models. At 66k and above,
	// retain up to 30% of the model context, but never enough to leave the
	// post-compaction prompt immediately above its configured threshold.
	const scaledKeepRecentTokens =
		contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow >= 66_000
			? Math.min(thresholdSafeKeepRecentTokens, Math.max(keepRecentTokens, Math.floor(contextWindow * 0.3)))
			: keepRecentTokens;
	const rawRatio = options.tokenCorrectionRatio;
	const appliedRatio =
		rawRatio !== undefined && Number.isFinite(rawRatio) && rawRatio > 0
			? Math.min(TOKEN_CORRECTION_MAX_RATIO, Math.max(TOKEN_CORRECTION_MIN_RATIO, rawRatio))
			: 1;
	// Preserve an explicit keep floor that already covers the whole history: manual
	// and emergency callers rely on prepareCompaction returning undefined rather
	// than manufacturing a summary with no useful reduction. Otherwise, a scaled
	// window that exceeds a short history falls back to the threshold-safe floor.
	const historyTokens = pathEntries
		.slice(boundaryStart, boundaryEnd)
		.reduce((tokens, entry) => tokens + estimateEntryTokens(entry), 0);
	// Under the default ceiling a configured floor above the threshold-safe window
	// would keep more than the trigger allows (or skip compaction entirely), so the
	// floor is bounded by that window there.
	const keepFloorTokens =
		contextWindow !== undefined && isDefaultAutoThresholdCeilingApplied(contextWindow, settings)
			? keepRecentTokens
			: configuredKeepRecentTokens;
	const effectiveKeepRecentTokens =
		keepFloorTokens > historyTokens
			? keepFloorTokens
			: scaledKeepRecentTokens > keepRecentTokens && scaledKeepRecentTokens > historyTokens
				? keepRecentTokens
				: scaledKeepRecentTokens;
	const correctedKeepRecentTokens = Math.max(1, Math.round(effectiveKeepRecentTokens / appliedRatio));
	const keepRecentTokensCorrected =
		contextWindow !== undefined &&
		Number.isFinite(contextWindow) &&
		isDefaultAutoThresholdCeilingApplied(contextWindow, settings)
			? Math.min(correctedKeepRecentTokens, resolveThresholdTokens(contextWindow, settings) - 1)
			: correctedKeepRecentTokens;

	const cutPoint = findCutPoint(pathEntries, boundaryStart, boundaryEnd, keepRecentTokensCorrected);

	// Get ID of first kept entry
	const firstKeptEntry = pathEntries[cutPoint.firstKeptEntryIndex];
	if (!firstKeptEntry?.id) {
		return undefined; // Session needs migration
	}
	const firstKeptEntryId = firstKeptEntry.id;

	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	const messageEntryIds = new Map<AgentMessage, string>();
	const collectMessages = (start: number, end: number): AgentMessage[] => {
		const collected: AgentMessage[] = [];
		for (let i = start; i < end; i++) {
			const entry = pathEntries[i];
			const msg = getMessageFromEntry(entry);
			if (!msg) continue;
			collected.push(msg);
			if (entry.id) messageEntryIds.set(msg, entry.id);
		}
		return collected;
	};

	// Messages to summarize (will be discarded after summary)
	const messagesToSummarize = collectMessages(boundaryStart, historyEnd);

	// Messages for turn prefix summary (if splitting a turn)
	const turnPrefixMessages = cutPoint.isSplitTurn
		? collectMessages(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
		: [];

	// Messages kept after compaction (recent history)
	const recentMessages = collectMessages(cutPoint.firstKeptEntryIndex, boundaryEnd);
	// Nothing to summarize means compaction would be a no-op.
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
		return undefined;
	}

	// Get previous summary and preserved data for iterative updates
	let previousSummary: string | undefined;
	let previousSummaryMessage: CompactionSummaryMessage | undefined;
	const previousKeptMessages: AgentMessage[] = [];
	let previousPreserveData: Record<string, unknown> | undefined;
	// When re-expanding a trailing compaction, preserve its summary to maintain fidelity
	if (trailingCompactionToPreserve) {
		previousSummary = trailingCompactionToPreserve.summary;
		previousPreserveData = trailingCompactionToPreserve.preserveData;
	} else if (prevCompactionIndex >= 0) {
		const prevCompaction = pathEntries[prevCompactionIndex] as CompactionEntry;
		previousSummary = prevCompaction.summary;
		previousSummaryMessage = createCompactionSummaryMessage(
			prevCompaction.summary,
			prevCompaction.tokensBefore,
			prevCompaction.timestamp,
			prevCompaction.shortSummary,
			getAnthropicNativeCompactionProviderPayload(prevCompaction.preserveData),
		);
		const keptFrom = pathEntries.findIndex(entry => entry.id === prevCompaction.firstKeptEntryId);
		for (let i = keptFrom; i >= 0 && i < prevCompactionIndex; i++) {
			const kept = getMessageFromEntry(pathEntries[i]);
			if (kept) previousKeptMessages.push(kept);
		}
		previousPreserveData = prevCompaction.preserveData;
	}

	// Extract file operations from messages and previous compaction
	const fileOps = extractFileOperations(
		messagesToSummarize,
		pathEntries,
		prevCompactionIndex,
		trailingCompactionToPreserve,
	);

	// Also extract file ops from turn prefix if splitting
	if (cutPoint.isSplitTurn) {
		for (const msg of turnPrefixMessages) {
			extractFileOpsFromMessage(msg, fileOps);
		}
	}

	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		recentMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		previousSummaryMessage,
		previousKeptMessages,
		previousPreserveData,
		fileOps,
		settings,
		tokenCorrection: { ratio: appliedRatio, keepRecentTokensCorrected },
		messageEntryIds,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

const TURN_PREFIX_SUMMARIZATION_PROMPT = prompt.render(compactionTurnPrefixPrompt);

/**
 * Reasoning effort for a maintenance one-shot call (summary, turn-prefix
 * summary, handoff), sized against the model that will actually run it.
 *
 * These calls want `high`, but they must never *demand* it: a
 * reasoning-capable model on a transport without reasoning control (the
 * registry strips `thinking` for a proxied `openai-codex` baseUrl) rejects any
 * explicit effort inside the provider mapper. The agent turn already clamps
 * through this helper; the maintenance calls must not be the one path that
 * still sends a raw effort.
 */
function maintenanceReasoning(model: Model): Effort | undefined {
	return clampThinkingLevelForModel(model, Effort.High);
}

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds id/parentId when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model,
	apiKey: string,
	customInstructions?: string,
	signal?: AbortSignal,
	options?: SummaryOptions,
): Promise<CompactionResult> {
	assertEndpointConfiguration(options?.endpointConfiguration);
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		recentMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		previousPreserveData,
		fileOps,
		settings,
	} = preparation;

	const summaryOptions: SummaryOptions = {
		endpointConfiguration: options?.endpointConfiguration,
		authCredentialType: options?.authCredentialType,
		promptOverride: options?.promptOverride,
		extraContext: options?.extraContext,
		remoteEndpoint: settings.remoteEnabled === false ? undefined : settings.remoteEndpoint,
		remoteEndpointMaxTokens: settings.remoteEndpointMaxTokens === true,
		remoteInstructions: options?.remoteInstructions,
		remoteSystemPrompt: options?.remoteSystemPrompt,
		buildProviderContext: options?.buildProviderContext,
		isUserAuthored: options?.isUserAuthored,
		initiatorOverride: options?.initiatorOverride,
		maintenanceCall: options?.maintenanceCall,
		metadata: options?.metadata,
		convertToLlm: options?.convertToLlm,
		telemetry: options?.telemetry,
		sessionId: options?.sessionId,
		providerSessionId: options?.providerSessionId,
		providerSessionState: options?.providerSessionState,
		preferWebsockets: options?.preferWebsockets,
		remoteCompactionFallbackHealth: options?.remoteCompactionFallbackHealth,
		systemPrompt: options?.systemPrompt,
		tools: options?.tools,
		intentTracing: options?.intentTracing,
		requestConvertToLlm: options?.requestConvertToLlm,
		turnReasoning: options?.turnReasoning,
		onPayload: options?.onPayload,
		onProviderDispatch: options?.onProviderDispatch,
		anthropicNativeCompactionPrefixComplete: options?.anthropicNativeCompactionPrefixComplete,
		obfuscateText: options?.obfuscateText,
	};

	let preserveData = withAnthropicNativeCompactionPreserveData(
		withOpenAiRemoteCompactionPreserveData(previousPreserveData, undefined),
		undefined,
	);
	if (settings.remoteEnabled !== false && shouldUseOpenAiRemoteCompaction(model)) {
		const previousRemoteCompaction = getPreservedOpenAiRemoteCompactionData(previousPreserveData);
		const remoteMessages = [...messagesToSummarize, ...turnPrefixMessages, ...recentMessages];
		const previousReplacementHistory =
			previousRemoteCompaction?.provider === model.provider
				? previousRemoteCompaction.replacementHistory
				: undefined;
		const convertMessages = summaryOptions.convertToLlm ?? convertToLlm;
		const isUserAuthored =
			summaryOptions.isUserAuthored ?? ((message: AgentMessage): boolean => message.role === "user");
		const authoredMessages = model.provider === "openai-codex" ? remoteMessages.filter(isUserAuthored) : [];
		const retainedUserMessages = model.provider === "openai-codex" ? convertMessages(authoredMessages) : undefined;
		const retainedUserTurnIds =
			retainedUserMessages && retainedUserMessages.length === authoredMessages.length
				? authoredMessages.map(message => preparation.messageEntryIds?.get(message))
				: undefined;
		const previousReplacementHistoryEntryIds =
			previousRemoteCompaction?.provider === model.provider
				? previousRemoteCompaction.retainedUserEntryIds
				: undefined;
		const previousReplacementHistoryTruncatedEntryIds =
			previousRemoteCompaction?.provider === model.provider
				? previousRemoteCompaction.truncatedRetainedUserEntryIds
				: undefined;
		const remoteInstructions = summaryOptions.remoteInstructions ?? SUMMARIZATION_SYSTEM_PROMPT;
		const requestOptions = {
			authCredentialType: options?.authCredentialType,
			endpointConfiguration: summaryOptions.endpointConfiguration,
			...(summaryOptions.sessionId ? { sessionId: summaryOptions.sessionId } : {}),
			...(retainedUserMessages ? { retainedUserMessages } : {}),
			...(retainedUserTurnIds ? { retainedUserTurnIds } : {}),
			...(previousReplacementHistory ? { previousReplacementHistory } : {}),
			...(previousReplacementHistoryEntryIds
				? { previousReplacementHistoryEntryIds: previousReplacementHistoryEntryIds }
				: {}),
			...(previousReplacementHistoryTruncatedEntryIds ? { previousReplacementHistoryTruncatedEntryIds } : {}),
			...(summaryOptions.onPayload ? { onPayload: summaryOptions.onPayload } : {}),
			...(summaryOptions.onProviderDispatch ? { onProviderDispatch: summaryOptions.onProviderDispatch } : {}),
			...(summaryOptions.turnReasoning ? { turnReasoning: summaryOptions.turnReasoning } : {}),
		};
		try {
			let remote: OpenAiRemoteCompactionResponse | undefined;
			if (
				model.provider === "openai-codex" &&
				(summaryOptions.buildProviderContext || summaryOptions.remoteSystemPrompt || summaryOptions.tools)
			) {
				const previousSummaryMessage =
					previousSummary !== undefined
						? createCompactionSummaryMessage(
								previousSummary,
								tokensBefore,
								new Date().toISOString(),
								undefined,
								previousReplacementHistory
									? {
											type: "openaiResponsesHistory",
											provider: model.provider,
											items: previousReplacementHistory,
										}
									: undefined,
							)
						: undefined;
				const liveMessages = previousSummaryMessage ? [previousSummaryMessage, ...remoteMessages] : remoteMessages;
				const builtProviderContext = summaryOptions.buildProviderContext
					? await summaryOptions.buildProviderContext(liveMessages, [], signal, model, preparation.messageEntryIds)
					: ({
							context: {
								systemPrompt: summaryOptions.remoteSystemPrompt ?? [remoteInstructions],
								messages: convertMessages(liveMessages),
								tools: summaryOptions.tools as Context["tools"],
							} satisfies Context,
						} satisfies CompactionProviderContext);
				// Retained users come from the transformed context, never the raw messages, so a
				// context handler that rewrote or redacted a kept turn is what replay persists.
				// A builder that omits the optional retention field falls back to transformed
				// user turns, excluding unchanged non-user-authored context items such as hooks.
				let transformedRetainedUsers = builtProviderContext.retainedUserMessages;
				if (!transformedRetainedUsers) {
					const nonAuthoredKeys = new Map<string, number>();
					const contentKey = (message: Message): string =>
						JSON.stringify({ role: message.role, content: message.content });
					const isUserAuthored =
						summaryOptions.isUserAuthored ?? ((message: AgentMessage): boolean => message.role === "user");
					for (const message of liveMessages) {
						if (isUserAuthored(message)) continue;
						for (const converted of convertMessages([message])) {
							const key = contentKey(converted);
							nonAuthoredKeys.set(key, (nonAuthoredKeys.get(key) ?? 0) + 1);
						}
					}
					transformedRetainedUsers = builtProviderContext.context.messages.filter(message => {
						if (message.role !== "user") return false;
						const key = contentKey(message);
						const remaining = nonAuthoredKeys.get(key) ?? 0;
						if (remaining > 0) {
							nonAuthoredKeys.set(key, remaining - 1);
							return false;
						}
						return true;
					});
				}
				// Never infer per-turn provenance from list length: a context handler can
				// reorder same-count messages. Only the provider context's explicit ids count.
				const transformedRetainedEntryIds = builtProviderContext.retainedUserMessages
					? builtProviderContext.retainedUserEntryIds
					: undefined;
				const {
					retainedUserMessages: _rawRetainedUserMessages,
					retainedUserTurnIds: _rawRetainedUserTurnIds,
					...liveRequestOptions
				} = requestOptions;
				if (builtProviderContext.context.messages.length > 0 || (previousReplacementHistory?.length ?? 0) > 0) {
					remote = await requestOpenAiRemoteCompaction(model, apiKey, [], remoteInstructions, signal, {
						...liveRequestOptions,
						providerContext: builtProviderContext.context,
						retainedUserMessages: transformedRetainedUsers,
						...(transformedRetainedEntryIds ? { retainedUserTurnIds: transformedRetainedEntryIds } : {}),
					});
				}
			} else {
				const remoteHistory = buildOpenAiNativeHistory(
					convertMessages(remoteMessages),
					model,
					previousReplacementHistory,
				);
				if (remoteHistory.length > 0) {
					remote = await requestOpenAiRemoteCompaction(
						model,
						apiKey,
						remoteHistory,
						remoteInstructions,
						signal,
						requestOptions,
					);
				}
			}
			if (remote) {
				preserveData = withOpenAiRemoteCompactionPreserveData(preserveData, remote);
				summaryOptions.remoteCompactionFallbackHealth?.recordRemoteCompactionFallback({
					kind: "success",
					model: model.id,
					provider: model.provider,
				});
			}
		} catch (err) {
			if (signal?.aborted || isAbortError(err) || isLocalDispatchRefusalError(err)) throw err;
			const error = err instanceof Error ? err.message : String(err);
			if (summaryOptions.remoteCompactionFallbackHealth) {
				summaryOptions.remoteCompactionFallbackHealth.recordRemoteCompactionFallback({
					kind: "fallback",
					error,
					model: model.id,
					provider: model.provider,
				});
			} else {
				logger.warn("OpenAI remote compaction failed, falling back to local summarization", {
					error,
					model: model.id,
					provider: model.provider,
				});
			}
		}
	}

	const nativeSummary =
		settings.remoteEnabled !== false && !summaryOptions.remoteEndpoint
			? await tryAnthropicNativeSummary(preparation, model, apiKey, customInstructions, signal, summaryOptions)
			: undefined;

	// Generate summaries (can be parallel if both needed) and merge into one
	let summary: string;

	// A single active Codex WebSocket session cannot service two concurrent
	// requests ("websocket request already in progress"). When the maintenance
	// calls use the Codex Responses provider, share one provider session, and
	// websocket transport is not explicitly disabled, run the split-turn history
	// and turn-prefix summaries sequentially. This covers websocket activation
	// from config/env/model defaults too: the provider can select websockets even
	// when `preferWebsockets` is undefined, while non-Codex providers keep the
	// previous parallel behavior.
	const summariesMayShareWebSocketSession = Boolean(
		model.api === "openai-codex-responses" &&
			summaryOptions.providerSessionState &&
			summaryOptions.preferWebsockets !== false,
	);

	if (nativeSummary !== undefined) {
		summary = nativeSummary.summary;
		if (nativeSummary.providerPayload) {
			preserveData = withAnthropicNativeCompactionPreserveData(preserveData, {
				provider: nativeSummary.providerPayload.provider,
				...(nativeSummary.providerPayload.endpoint !== undefined
					? { endpoint: nativeSummary.providerPayload.endpoint }
					: {}),
				block: nativeSummary.providerPayload.block,
				...(nativeSummary.prefixComplete === true ? { prefixComplete: true } : {}),
			});
		}
	} else if (isSplitTurn && turnPrefixMessages.length > 0 && messagesToSummarize.length === 0 && previousSummary) {
		// The turn right after a compaction is being split, so the previous summary is the whole
		// history. Fold the prefix into it through the update format: the result stays one bounded
		// summary, however many turns are split this way, and keeps the recorded user language.
		summary = await generateSummary(
			turnPrefixMessages,
			model,
			settings.reserveTokens,
			apiKey,
			signal,
			customInstructions,
			previousSummary,
			summaryOptions,
		);
		if (!summary.trim()) {
			throw new Error("Summarization failed: empty summary update");
		}
	} else if (isSplitTurn && turnPrefixMessages.length > 0) {
		// With no new history to summarize, the previous summary is still the history: it
		// carries earlier goals and the recorded user language the prefix cannot see.
		const runHistorySummary = (summarySignal: AbortSignal | undefined) =>
			messagesToSummarize.length > 0
				? generateSummary(
						messagesToSummarize,
						model,
						settings.reserveTokens,
						apiKey,
						summarySignal,
						customInstructions,
						previousSummary,
						summaryOptions,
					)
				: Promise.resolve(previousSummary ?? "No prior history.");
		const runTurnPrefixSummary = (summarySignal: AbortSignal | undefined) =>
			generateTurnPrefixSummary(
				turnPrefixMessages,
				model,
				settings.reserveTokens,
				apiKey,
				summarySignal,
				summaryOptions,
			);

		let historyResult: string;
		let turnPrefixResult: string;
		if (summariesMayShareWebSocketSession) {
			// Sequential: avoids concurrent requests on the same provider session.
			historyResult = await runHistorySummary(signal);
			turnPrefixResult = await runTurnPrefixSummary(signal);
		} else {
			[historyResult, turnPrefixResult] = await runSiblingSummaries(signal, runHistorySummary, runTurnPrefixSummary);
		}
		// Merge into single summary
		summary = `${historyResult}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult}`;
	} else if (messagesToSummarize.length > 0) {
		// Generate history summary from messages to summarize
		summary = await generateSummary(
			messagesToSummarize,
			model,
			settings.reserveTokens,
			apiKey,
			signal,
			customInstructions,
			previousSummary,
			summaryOptions,
		);
	} else if (previousSummary) {
		// No new messages to summarize, preserve previous summary
		summary = previousSummary;
	} else {
		// No messages and no previous summary
		summary = "No prior history.";
	}

	// Compute file lists and append to summary
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	summary = upsertFileOperations(summary, readFiles, modifiedFiles);
	const shortSummary = deriveShortSummary(summary);

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no ID - session may need migration");
	}

	return {
		summary,
		shortSummary,
		firstKeptEntryId,
		tokensBefore,
		details: { readFiles, modifiedFiles } as CompactionDetails,
		preserveData,
	};
}

/**
 * Summarize history and turn prefix with Anthropic on-demand compaction when the
 * model supports it and the caller supplied the live system prompt. Returns
 * undefined (after recording why) when no usable summary came back, so the
 * caller runs local summarization instead.
 */
async function tryAnthropicNativeSummary(
	preparation: CompactionPreparation,
	model: Model,
	apiKey: string,
	customInstructions: string | undefined,
	signal: AbortSignal | undefined,
	options: SummaryOptions,
): Promise<{ summary: string; providerPayload?: AnthropicCompactionPayload; prefixComplete?: boolean } | undefined> {
	const {
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		previousSummary,
		previousSummaryMessage,
		previousKeptMessages = [],
		settings,
	} = preparation;
	const systemPrompt = options.systemPrompt;
	if (!systemPrompt || !shouldUseAnthropicNativeCompaction(model)) return undefined;
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

	// The conversation as the model saw it: the previous summary message exactly as the
	// session context holds it, then the summarized turns, converted like a normal request.
	const nativeMessages: AgentMessage[] = [];
	if (previousSummaryMessage) nativeMessages.push(previousSummaryMessage, ...previousKeptMessages);
	nativeMessages.push(...messagesToSummarize, ...turnPrefixMessages);

	const recordedUserLanguage = previousSummary ? findRecordedUserLanguage(previousSummary) : undefined;
	const recordedLanguageLine = recordedUserLanguage
		? truncateTextToTokens((options.obfuscateText ?? (text => text))(recordedUserLanguage.line), 128)
		: undefined;
	const hasRecordedUserLanguage = Boolean(recordedLanguageLine);
	const hasAdditionalContext = Boolean(options.extraContext?.length);
	const wrapper = prompt.render(compactionNativeInstructionsPrompt, {
		system: SUMMARIZATION_SYSTEM_PROMPT,
		splitTurn: isSplitTurn && turnPrefixMessages.length > 0,
		previousSummary: Boolean(previousSummary),
		additionalContext: hasAdditionalContext ? ADDITIONAL_CONTEXT_SLOT : "",
		recordedUserLanguage: hasRecordedUserLanguage ? RECORDED_USER_LANGUAGE_SLOT : "",
	});
	// Keep caller overrides, focus and external context verbatim: template rendering
	// normalizes whitespace and table rows.
	let renderedWrapper = hasAdditionalContext
		? wrapper.replace(ADDITIONAL_CONTEXT_SLOT, () => formatAdditionalContext(options.extraContext).trimEnd())
		: wrapper;
	if (hasRecordedUserLanguage) {
		renderedWrapper = renderedWrapper.replace(RECORDED_USER_LANGUAGE_SLOT, () =>
			escapeRecordedUserLanguageLine(recordedLanguageLine ?? ""),
		);
	}

	try {
		// An update prompt without the summary it updates would let the reply overwrite it.
		if (previousSummary && !previousSummaryMessage) {
			throw new Error("Native compaction needs the previous summary message and the preparation has none");
		}
		const normalizedTools = normalizeTools(options.tools, options.intentTracing === true);
		const resolvedPrompt = resolveSummaryPromptAndBudgets(
			limits => baseSummaryPrompt(previousSummary, options.promptOverride, customInstructions, limits),
			basePrompt => {
				const instructions = `${renderedWrapper}\n\n${basePrompt}`;
				return estimateTextTokensHeuristic([
					...systemPrompt,
					instructions,
					...(normalizedTools ?? []).map(
						tool => `${tool.name}\n${tool.description ?? ""}\n${JSON.stringify(tool.parameters ?? {})}`,
					),
				]);
			},
			model,
			Math.floor(0.8 * settings.reserveTokens),
		);
		// The native request is an ordinary provider call: a zero or missing output cap
		// would resolve to the model default, so derive a positive, model-bounded budget
		// like the local path and leave compaction to it when none can fit.
		if (resolvedPrompt === undefined) {
			throw new Error(
				`Native compaction failed: model context window ${model.contextWindow} cannot fit the summary prompt and output`,
			);
		}
		const { budgets } = resolvedPrompt;
		const instructions = `${renderedWrapper}\n\n${resolvedPrompt.basePrompt}`;
		const { maxTokens } = budgets;
		const native = await requestAnthropicNativeCompaction(
			model,
			{
				systemPrompt,
				messages: normalizeMessagesForProvider(
					await (options.requestConvertToLlm ?? options.convertToLlm ?? convertToLlm)(nativeMessages, signal),
					model,
				),
				tools: normalizedTools,
			},
			instructions,
			{
				maxTokens,
				signal,
				apiKey,
				reasoning: options.turnReasoning ? options.turnReasoning.level : maintenanceReasoning(model),
				initiatorOverride: options.initiatorOverride,
				maintenanceCall: options.maintenanceCall,
				metadata: options.metadata,
				sessionId: options.sessionId,
				providerSessionId: options.providerSessionId,
				providerSessionState: options.providerSessionState,
				preferWebsockets: options.preferWebsockets,
				endpointConfiguration: options.endpointConfiguration,
				authCredentialType: options.authCredentialType,
				onPayload: options.onPayload,
				onProviderDispatch: options.onProviderDispatch,
			},
			options.telemetry,
		);
		const boundedSummary = boundSummaryToOutputBudgetToTokens(
			preserveRecordedUserLanguage(native.summary, previousSummary),
			maxTokens,
			"the native summary",
		);
		options.remoteCompactionFallbackHealth?.recordRemoteCompactionFallback({
			kind: "success",
			model: model.id,
			provider: model.provider,
		});
		return native.providerPayload
			? {
					summary: boundedSummary,
					providerPayload: native.providerPayload,
					...(options.anthropicNativeCompactionPrefixComplete?.() === true ? { prefixComplete: true } : {}),
				}
			: { summary: boundedSummary };
	} catch (err) {
		if (signal?.aborted || isAbortError(err) || isLocalDispatchRefusalError(err)) throw err;
		const error = err instanceof Error ? err.message : String(err);
		if (options.remoteCompactionFallbackHealth) {
			options.remoteCompactionFallbackHealth.recordRemoteCompactionFallback({
				kind: "fallback",
				error,
				model: model.id,
				provider: model.provider,
			});
		} else {
			logger.warn("Anthropic native compaction failed, falling back to local summarization", {
				error,
				model: model.id,
				provider: model.provider,
			});
		}
		return undefined;
	}
}

/**
 * Run the split-turn history and turn-prefix summaries concurrently without
 * letting either outlive a failed `compact()` call.
 *
 * `Promise.all` rejects on the first failure but leaves the sibling request
 * running, so a caller that reacts to the failure (the candidate chain moving
 * to the next model after a refusal, or a retry after a transient error) would
 * overlap a request this call no longer needs. On the first failure the
 * sibling is aborted through a call-local signal and awaited before that
 * failure propagates; the caller's own signal is never aborted here.
 */
async function runSiblingSummaries(
	signal: AbortSignal | undefined,
	runHistorySummary: (signal: AbortSignal) => Promise<string>,
	runTurnPrefixSummary: (signal: AbortSignal) => Promise<string>,
): Promise<[string, string]> {
	const siblingAbort = new AbortController();
	const summarySignal = signal ? AbortSignal.any([signal, siblingAbort.signal]) : siblingAbort.signal;
	let firstFailure: { error: unknown } | undefined;
	const abortSiblingOnFailure = (summary: Promise<string>) =>
		summary.catch((error: unknown) => {
			firstFailure ??= { error };
			siblingAbort.abort();
			throw error;
		});
	const history = abortSiblingOnFailure(runHistorySummary(summarySignal));
	const turnPrefix = abortSiblingOnFailure(runTurnPrefixSummary(summarySignal));
	await Promise.allSettled([history, turnPrefix]);
	if (firstFailure) throw firstFailure.error;
	return [await history, await turnPrefix];
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model,
	reserveTokens: number,
	apiKey: string,
	signal?: AbortSignal,
	options?: SummaryOptions,
): Promise<string> {
	assertEndpointConfiguration(options?.endpointConfiguration);
	const minimumPromptTokens = summaryPromptOverheadTokens(TURN_PREFIX_SUMMARIZATION_PROMPT, undefined, false);
	const budgets = summaryRequestBudgets(model, Math.floor(0.5 * reserveTokens), minimumPromptTokens);
	if (budgets === undefined) {
		throw new Error(
			`Turn prefix summarization failed: model context window ${model.contextWindow} cannot fit the summary prompt and output`,
		);
	}
	const { maxTokens, inputBudgetTokens } = budgets;

	const llmMessages = (options?.convertToLlm ?? convertToLlm)(messages);
	const {
		bounded: boundedConversation,
		hasNonWhitespace: conversationHasContent,
		clipped: conversationClipped,
	} = serializeAndBoundConversationForSummary(llmMessages, inputBudgetTokens, "older conversation");
	if (
		inputBudgetTokens !== undefined &&
		conversationHasContent &&
		!boundedExcerptPreservesContent(boundedConversation, conversationHasContent, conversationClipped)
	) {
		throw new Error(
			`Turn prefix summarization failed: model context window ${model.contextWindow} cannot fit the conversation history`,
		);
	}
	const conversationText = frameSummaryConversationAfterClip(boundedConversation);
	const promptText = `<conversation>\n${conversationText}\n</conversation>\n\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
	assertAssembledSummaryFitsContextWindow(model, promptText, maxTokens, "Turn prefix summarization failed");
	const summarizationMessages = [
		{
			role: "user" as const,
			content: [{ type: "text" as const, text: promptText }],
			timestamp: Date.now(),
		},
	];

	let payloadHookError: unknown;
	const onPayload: SimpleStreamOptions["onPayload"] = options?.onPayload
		? async (payload, payloadModel, scope, payloadSignal) => {
				try {
					return await options.onPayload!(payload, payloadModel, scope, payloadSignal);
				} catch (error) {
					payloadHookError = error;
					throw error;
				}
			}
		: undefined;
	const response = await instrumentedCompleteSimple(
		model,
		{ systemPrompt: [SUMMARIZATION_SYSTEM_PROMPT], messages: summarizationMessages },
		{
			maxTokens,
			signal,
			apiKey,
			reasoning: maintenanceReasoning(model),
			initiatorOverride: options?.initiatorOverride,
			maintenanceCall: options?.maintenanceCall,
			metadata: options?.metadata,
			sessionId: options?.sessionId,
			providerSessionId: options?.providerSessionId,
			providerSessionState: options?.providerSessionState,
			preferWebsockets: options?.preferWebsockets,
			endpointConfiguration: options?.endpointConfiguration,
			authCredentialType: options?.authCredentialType,
			onPayload,
			onProviderDispatch: options?.onProviderDispatch,
		},
		{ telemetry: options?.telemetry, oneshotKind: "compaction_turn_prefix" },
	);

	if (payloadHookError !== undefined) throw payloadHookError;
	if (response.stopReason === "error") {
		const Failure = isSummarizationRefusalResponse(response) ? SummarizationRefusedError : SummarizationProviderError;
		throw new Failure("Turn prefix summarization", response);
	}

	return response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n");
}
