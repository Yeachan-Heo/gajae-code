/**
 * Ask Tool - Interactive user prompting during execution
 *
 * Use this tool when you need to ask the user questions during execution.
 * This allows you to:
 *   1. Gather user preferences or requirements
 *   2. Clarify ambiguous instructions
 *   3. Get decisions on implementation choices as you work
 *   4. Offer choices to the user about what direction to take
 *
 * Usage notes:
 *   - Users will always be able to select "Other" to provide custom text input
 *   - Use multi: true to allow multiple answers to be selected for a question
 *   - Use recommended: <index> to mark the default option; "(Recommended)" suffix is added automatically
 *   - Questions may time out and auto-select the recommended option (configurable, disabled in plan mode)
 */

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { RawArgumentValidationResult } from "@gajae-code/ai/types";
import { validateToolArguments } from "@gajae-code/ai/utils/validation";
import {
	type Component,
	Container,
	Markdown,
	renderInlineMarkdown,
	TERMINAL,
	Text,
	visibleWidth,
	wrapTextWithAnsi,
} from "@gajae-code/tui";
import { logger, untilAborted } from "@gajae-code/utils";
import {
	formatDeepInterviewSelectorPrompt,
	isDeepInterviewAskQuestion,
	renderDeepInterviewAskQuestion,
} from "../deep-interview/render-middleware";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import {
	type AutoresearchHandoffState,
	prepareAutoresearchHandoffState,
	recordAutoresearchHandoffChoice,
} from "../gjc-runtime/autoresearch-runtime";
import { appendOrMergeDeepInterviewRound, syncDeepInterviewRecorderHud } from "../gjc-runtime/deep-interview-recorder";
import {
	assertDeepInterviewCrystalCoversLiveTranscript,
	authoritativeConversationSnapshot,
	deepInterviewStatePath,
} from "../gjc-runtime/deep-interview-runtime";
import {
	assertDeepInterviewInputWithinLimit,
	assertDeepInterviewStructuredResponseWithinLimit,
	MAX_USER_RESPONSE_LENGTH,
} from "../gjc-runtime/deep-interview-state";
import type { ExecutionApprovalAnswerProvenance, ExecutionApprovalPresentation } from "../gjc-runtime/state-runtime";
import {
	captureExecutionApprovalPresentation,
	executionApprovalLineage,
	recordDeepInterviewExecutionApproval,
	recordNonCrystalExecutionApproval,
	revokeDeepInterviewExecutionApproval,
	revokeNonCrystalExecutionApproval,
} from "../gjc-runtime/state-runtime";
import {
	type AskGateQuestion,
	gateAnswerToResult,
	questionToGate,
} from "../modes/shared/agent-wire/deep-interview-gate";

import { getMarkdownTheme, type Theme, theme } from "../modes/theme/theme";
import { askToolDescriptionForSession } from "../tools/session-descriptions";
import { renderStatusLine } from "../tui";
import type {
	AskAnswerRequest,
	AskAnswerSource,
	AskRemoteControl,
	AskRemoteInteraction,
	AskRemoteReceipt,
	AskSettlement,
	AskSettlementResult,
	ToolSession,
} from ".";
import {
	GJC_ASK_TIMEOUT_CODE,
	getInteractiveAskAnswerSource,
	isWorkflowGateBridgingAskSource,
} from "./ask-answer-registry";
import {
	type AskParametersSchema,
	type AskToolInput,
	askSchema,
	type DeepInterviewMeta,
	intentContract,
	intentReview,
	recoverRoundZeroIntentContract,
	selectAskParameters,
} from "./ask-contract";
import { openPendingAsk, type PendingAskHandle } from "./pending-asks";

export { askSchema } from "./ask-contract";

/**
 * AskTool instances built by `AskTool.createIf`. Membership is the only proof of
 * a built-in `ask`: the set is module-private, so no property, method, or name a
 * tool carries can claim it.
 */
const builtinAskTools = new WeakSet<AskTool>();

/**
 * Whether `tool` is the built-in AskTool implementation itself. A facade must be
 * resolved to its implementation first (`LazyAgentTool.implementationOf`).
 */
export function isBuiltinAskTool(tool: unknown): boolean {
	return tool instanceof AskTool && builtinAskTools.has(tool);
}

import {
	recordUltragoalHumanBlockedAskAnswered,
	recordUltragoalHumanBlockedAskReleased,
	recordUltragoalHumanBlockedAskReserved,
} from "../gjc-runtime/ultragoal-runtime";
import { formatErrorMessage, formatMeta, formatTitle } from "./render-utils";
import { ToolAbortError, ToolError } from "./tool-errors";
import { assertUltragoalAskAllowed, isHumanBlockedAskReceiptCurrent } from "./ultragoal-ask-guard";

// =============================================================================
// Types
// =============================================================================

/** Result for a single question */
export interface QuestionResult {
	id: string;
	question: string;
	options: string[];
	multi: boolean;
	selectedOptions: string[];
	customInput?: string;
	clarificationQuestion?: string;
}

export interface AskToolDetails {
	question?: string;
	options?: string[];
	multi?: boolean;
	selectedOptions?: string[];
	customInput?: string;
	clarificationQuestion?: string;
	/** Set when the selection came from the `ask.timeout` deadline, not from the user. */
	timedOut?: boolean;
	/** Multi-part question mode */
	results?: QuestionResult[];
}

// =============================================================================
// Constants
// =============================================================================

export const OTHER_OPTION = "Other (type your own)";
export const ASK_CLARIFICATION_OPTION = "Ask about these choices";
export const RECOMMENDED_SUFFIX = " (Recommended)";
/**
 * Environment override bounding how long a headless ask waits for its answer, in
 * milliseconds. Unset, empty, non-positive, non-integer, or larger than
 * {@link MAX_ASK_ANSWER_DEADLINE_MS} disables the bound.
 */
export const GJC_ASK_ANSWER_DEADLINE_MS_ENV = "GJC_ASK_ANSWER_DEADLINE_MS";
/**
 * Largest deadline the runtime timer can represent. `setTimeout` silently clamps
 * a longer delay to one millisecond, which would invert the contract and abort a
 * headless ask almost immediately, so a value beyond this is not a usable bound
 * and is treated as disabled exactly like any other invalid value.
 */
export const MAX_ASK_ANSWER_DEADLINE_MS = 2_147_483_647;
/** How long a pending workflow-gate ask waits for an answer channel to return before it is revoked. */
export const ASK_ANSWER_CHANNEL_RECONNECT_GRACE_MS = 60_000;

/**
 * How long a headless ask may wait for an answer before it gives up.
 *
 * A headless ask has no local selector, so it is answered only by a remote
 * answer source or by a workflow gate waiting for a remote responder. Neither
 * channel reports that the question was taken up, so the only observable event
 * is the answer itself: this is an answer deadline, not an acknowledgement.
 * `GJC_ASK_ANSWER_DEADLINE_MS` arms it. It stays disabled by default: an
 * attended remote responder may legitimately answer arbitrarily late, and
 * silently cutting such a wait short would corrupt a real answer into an abort.
 */
export function resolveAskAnswerDeadlineMs(env: Record<string, string | undefined> = process.env): number | null {
	const raw = env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
	if (raw === undefined) return null;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_ASK_ANSWER_DEADLINE_MS ? parsed : null;
}
const REMOTE_NAVIGATION_FORWARD = "\u0000ask-navigation-forward";
const HEADLESS_CHECKBOX_CHECKED = "[x]";
const HEADLESS_CHECKBOX_UNCHECKED = "[ ]";
const DEEP_INTERVIEW_SELECTOR_SCROLL_TITLE_ROWS = Number.MAX_SAFE_INTEGER;
const DEEP_INTERVIEW_RECORDER_AWAIT_TIMEOUT_MS = 250;
export const MAX_EMPTY_CUSTOM_ATTEMPTS = 3;
const EMPTY_CUSTOM_RETRY_MESSAGE = "Custom input cannot be empty. Enter text or cancel the ask.";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function nonEmptyCustomInput(value: string | undefined): string | undefined {
	return value !== undefined && value.trim().length > 0 ? value : undefined;
}

function normalizedOptionLabel(label: string): string {
	return label
		.trim()
		.replace(/\s*\(Recommended\)\s*$/i, "")
		.trim()
		.toLowerCase();
}

/**
 * Generate a compact artifact identifier that fits within downstream workflow-gate
 * option label bounds (256 bytes). Uses run-id directory + basename to identify
 * the artifact clearly, with middle-ellipsis truncation if needed to stay under 256 bytes.
 */
function compactArtifactIdentifier(artifactPath: string, runId?: string | null): string {
	const basename = path.basename(artifactPath);
	// If we have a run-id, prefer showing run-id/basename for better identification
	if (runId && typeof runId === "string" && runId.trim()) {
		const compact = `${runId}/${basename}`;
		const maxBytes = 256;
		const bytes = Buffer.byteLength(compact, "utf8");
		if (bytes <= maxBytes) return compact;
		// Truncate with middle ellipsis to fit in 256 bytes
		const maxId = Math.max(1, Math.floor((maxBytes - 10) / 2));
		const truncatedId = truncateWithMiddleEllipsis(runId, maxId);
		return `${truncatedId}/${basename}`;
	}
	return basename;
}

/**
 * Truncate a string to fit within a byte limit using middle-ellipsis (...)
 * to preserve both prefix and suffix for path identification.
 */
function truncateWithMiddleEllipsis(str: string, maxBytes: number): string {
	const bytes = Buffer.byteLength(str, "utf8");
	if (bytes <= maxBytes) return str;
	const ellipsis = "...";
	const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
	const availableBytes = maxBytes - ellipsisBytes;
	const prefixBytes = Math.ceil(availableBytes / 2);
	const suffixBytes = availableBytes - prefixBytes;
	let prefix = "";
	let prefixByteLength = 0;
	for (const char of str) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (prefixByteLength + charBytes > prefixBytes) break;
		prefix += char;
		prefixByteLength += charBytes;
	}
	let suffix = "";
	let suffixByteLength = 0;
	for (let i = str.length - 1; i >= 0; i--) {
		const char = str[i];
		const charBytes = Buffer.byteLength(char, "utf8");
		if (suffixByteLength + charBytes > suffixBytes) break;
		suffix = char + suffix;
		suffixByteLength += charBytes;
	}
	return `${prefix}${ellipsis}${suffix}`;
}

/**
 * Runtime-owned text for the option carrying `is_approval_option`. The model
 * chooses which option grants execution, but the user always reads this fixed
 * statement of the effect and the exact artifact it executes.
 *
 * Uses a compact artifact identifier to stay within downstream workflow-gate
 * option label bounds (256 bytes maximum). The full artifact path is displayed
 * separately in the question text.
 */
export function executionApprovalOptionLabel(
	stage: "ralplan" | "deep-interview",
	presentation: Pick<ExecutionApprovalPresentation, "artifact_path" | "run_id" | "state_path" | "state_revision">,
	_languageInstruction?: string,
): string {
	const artifact = stage === "ralplan" ? "final plan" : "spec";
	const compactId = compactArtifactIdentifier(presentation.artifact_path, presentation.run_id);
	return `Approve: start ultragoal execution of the ${artifact} (${compactId})`;
}

/**
 * Replaces the marked option's label with the runtime-owned approval text.
 * Selections reach the runtime as labels, so every option label on a marked
 * gate must stay distinct after the selector's own normalization; otherwise an
 * unmarked choice could be read back as the approval choice.
 */
export function withExecutionApprovalOptionLabel<T extends { label: string; is_approval_option?: boolean }>(
	options: readonly T[],
	stage: "ralplan" | "deep-interview",
	presentation:
		| Pick<ExecutionApprovalPresentation, "artifact_path" | "run_id" | "state_path" | "state_revision">
		| undefined,
	_languageInstruction?: string,
): T[] {
	if (!options.some(option => option.is_approval_option === true)) return [...options];
	if (!presentation)
		throw new ToolAbortError("Execution approval publication could not be authenticated before consent");
	const approvalLabel = executionApprovalOptionLabel(stage, presentation);
	const labeled = options.map(option =>
		option.is_approval_option === true ? { ...option, label: approvalLabel } : option,
	);
	assertDistinctApprovalOptionLabels(labeled.map(option => option.label));
	return labeled;
}

function assertDistinctApprovalOptionLabels(labels: readonly string[]): void {
	const seen = new Set<string>();
	for (const label of labels) {
		const normalized = normalizedOptionLabel(label);
		if (seen.has(normalized))
			throw new ToolError(
				"Invalid approval gate: option labels must be distinct from each other and from the runtime approval option",
			);
		seen.add(normalized);
	}
}

function approvalStageOf(q: { workflowGate?: { stage: string } }): "ralplan" | "deep-interview" {
	return q.workflowGate?.stage === "ralplan" ? "ralplan" : "deep-interview";
}

function deepInterviewExecutionTarget(
	selectedOptions: readonly string[],
	options: readonly { label: string; is_approval_option?: boolean }[],
	stage: "ralplan" | "deep-interview",
	presentation: ExecutionApprovalPresentation | undefined,
): "ultragoal" | undefined {
	if (selectedOptions.length !== 1) return undefined;
	// On a marked gate only the runtime-labelled option grants execution; the
	// labels are distinct, so the label identifies exactly that option.
	if (options.some(option => option.is_approval_option === true))
		return presentation && selectedOptions[0] === executionApprovalOptionLabel(stage, presentation)
			? "ultragoal"
			: undefined;
	const normalized = normalizedOptionLabel(selectedOptions[0] ?? "");
	return normalized === "approve execution via ultragoal" ||
		/^execute with ultragoal(?: \(only when spec is already implementation-ready and really simple\))?$/.test(
			normalized ?? "",
		) ||
		normalized === "ultragoal" ||
		normalized === "/skill:ultragoal" ||
		normalized === "gjc ultragoal"
		? "ultragoal"
		: undefined;
}

function isAskTimeoutError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === GJC_ASK_TIMEOUT_CODE;
}

async function awaitDeepInterviewRecorderPersistence(persistence: Promise<void>, required: boolean): Promise<void> {
	if (required) {
		await persistence;
		return;
	}
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			persistence,
			new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`timed out after ${DEEP_INTERVIEW_RECORDER_AWAIT_TIMEOUT_MS}ms`)),
					DEEP_INTERVIEW_RECORDER_AWAIT_TIMEOUT_MS,
				);
			}),
		]);
	} catch (error) {
		logger.warn(`ask: deep-interview round recording failed: ${errorMessage(error)}`);
		if (required) throw error;
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function getDoneOptionLabel(): string {
	const success = theme?.status?.success;
	return success ? `${success} Done selecting` : "Done selecting";
}

export function validRecommendedIndex(recommended: number | undefined, optionCount: number): number | undefined {
	if (optionCount <= 1) return undefined;
	return typeof recommended === "number" &&
		Number.isFinite(recommended) &&
		Number.isInteger(recommended) &&
		recommended >= 0 &&
		recommended < optionCount
		? recommended
		: undefined;
}

/** Add "(Recommended)" suffix to the option at the given index if not already present */
function addRecommendedSuffix(labels: string[], recommendedIndex?: number): string[] {
	if (recommendedIndex === undefined || recommendedIndex < 0 || recommendedIndex >= labels.length) {
		return labels;
	}
	return labels.map((label, i) => {
		if (i === recommendedIndex && !label.endsWith(RECOMMENDED_SUFFIX)) {
			return label + RECOMMENDED_SUFFIX;
		}
		return label;
	});
}

function getAutoSelectionOnTimeout(optionLabels: string[], recommended?: number): string[] {
	if (optionLabels.length === 0) return [];
	if (typeof recommended === "number" && recommended >= 0 && recommended < optionLabels.length) {
		return [optionLabels[recommended]];
	}
	return [optionLabels[0]];
}

/** Strip "(Recommended)" suffix from a label */
function stripRecommendedSuffix(label: string): string {
	return label.endsWith(RECOMMENDED_SUFFIX) ? label.slice(0, -RECOMMENDED_SUFFIX.length) : label;
}

function formatNumberedOptionLabel(label: string, index: number): string {
	if (/^\s*\d+[.)]\s+/.test(label)) {
		return label;
	}
	return `${index + 1}. ${label}`;
}

function numberOptionLabels(labels: string[]): string[] {
	return labels.map(formatNumberedOptionLabel);
}

/** The only remote navigation control; labels are presentation, never protocol. */
export function askRemoteControls(input: {
	multi: boolean;
	questionIndex: number;
	questionCount: number;
	selectedCount: number;
	hasNonWhitespaceCustom: boolean;
}): readonly AskRemoteControl[] {
	if (!input.multi) return [];
	const final = input.questionIndex === input.questionCount - 1;
	return [
		{
			id: "navigation_forward",
			kind: "navigation",
			label: input.questionCount > 1 && !final ? "Next" : "Done",
			enabled: input.questionCount > 1 || input.selectedCount > 0 || input.hasNonWhitespaceCustom,
		},
	];
}

/** Classify remote input without looking at option labels used for controls. */
export function classifyAskRemoteInteraction(input: {
	interaction: AskRemoteInteraction;
	options: readonly string[];
	controls: readonly AskRemoteControl[];
	multi: boolean;
	selectedCount: number;
	customInput?: string;
	clarification?: boolean;
}): AskSettlement {
	const interaction = input.interaction;
	if (interaction.kind === "control") {
		const control = input.controls.find(candidate => candidate.id === interaction.controlId);
		if (!control?.enabled || !input.multi) return { kind: "invalid", reason: "invalid_control" };
		return input.selectedCount > 0 || (input.customInput?.trim().length ?? 0) > 0
			? { kind: "commit" }
			: { kind: "resolve_without_commit", reason: "empty_navigation" };
	}
	if (input.clarification) {
		return interaction.value.trim().length > 0
			? { kind: "resolve_without_commit", reason: "clarification_submitted" }
			: { kind: "invalid", reason: "empty_clarification" };
	}
	if (input.options.includes(interaction.value))
		return input.multi ? { kind: "resolve_without_commit", reason: "toggle" } : { kind: "commit" };
	return interaction.value.trim().length > 0 ? { kind: "commit" } : { kind: "invalid", reason: "empty_custom" };
}

/** A one-shot local receipt used to normalize legacy string answer sources. */
export function legacyAskReceipt(value: string): {
	source: "remote";
	interaction: AskRemoteInteraction;
	settle(settlement: AskSettlement): Promise<AskSettlementResult>;
} {
	let settled: Promise<AskSettlementResult> | undefined;
	return {
		interaction: { kind: "value", value },
		source: "remote",
		settle(settlement) {
			if (!settled) {
				settled = Promise.resolve(
					settlement.kind === "commit"
						? { kind: "committed", ack: { status: "failed", reason: "unsupported" } }
						: settlement.kind === "invalid"
							? { kind: "invalid_closed" }
							: { kind: "resolved_without_commit" },
				);
			}
			return settled;
		},
	};
}

// =============================================================================
// Question Selection Logic
// =============================================================================

interface SelectionResult {
	selectedOptions: string[];
	customInput?: string;
	clarificationQuestion?: string;
	executionGateId?: string;
	executionPresentation?: ExecutionApprovalPresentation;
	timedOut: boolean;
	navigation?: "back" | "forward";
	cancelled?: boolean;
}

interface NavigationControls {
	allowBack: boolean;
	allowForward: boolean;
	progressText?: string;
}
interface AskSingleQuestionOptions {
	recommended?: number;
	timeout?: number;
	signal?: AbortSignal;
	initialSelection?: Pick<SelectionResult, "selectedOptions" | "customInput">;
	navigation?: NavigationControls;
	scrollTitleRows?: number;
	otherOptionLabel?: string;
	clarificationOptionLabel?: string;
	autoSelectOnTimeout?: boolean;
	executionPresentation?: ExecutionApprovalPresentation;
	onRemoteState?: (state: {
		interaction: "selector" | "custom_editor" | "clarification_editor";
		selectedCount: number;
		/** Currently selected option labels, so a remote transport can render the selection. */
		selectedOptions: readonly string[];
		hasNonWhitespaceCustom: boolean;
	}) => void;
}

interface UIContext {
	select(
		prompt: string,
		options: string[],
		options_?: {
			initialIndex?: number;
			timeout?: number;
			signal?: AbortSignal;
			outline?: boolean;
			wrapFocused?: boolean;
			scrollTitleRows?: number;
			onTimeout?: () => void;
			onLeft?: () => void;
			onRight?: () => void;
			helpText?: string;
			customInput?: { optionLabel: string; onSubmit: (text: string) => void; allowEmpty?: boolean };
			clarificationInput?: { optionLabel: string; onSubmit: (text: string) => void; allowEmpty?: boolean };
			onInputModeChange?: (mode: "selector" | "custom_editor" | "clarification_editor") => void;
		},
	): Promise<string | undefined>;
	editor(
		title: string,
		prefill?: string,
		dialogOptions?: { signal?: AbortSignal },
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined>;
}

async function askSingleQuestion(
	ui: UIContext,
	question: string,
	optionLabels: string[],
	multi: boolean,
	options: AskSingleQuestionOptions = {},
): Promise<SelectionResult> {
	const {
		recommended: requestedRecommended,
		timeout,
		signal,
		initialSelection,
		navigation,
		scrollTitleRows,
		autoSelectOnTimeout = true,
	} = options;
	const recommended = validRecommendedIndex(requestedRecommended, optionLabels.length);
	const doneLabel = getDoneOptionLabel();
	const otherOptionLabel = options.otherOptionLabel ?? OTHER_OPTION;
	const clarificationOptionLabel = options.clarificationOptionLabel;
	let selectedOptions = [...(initialSelection?.selectedOptions ?? [])];
	let customInput = initialSelection?.customInput;
	let timedOut = false;

	const selectOption = async (
		prompt: string,
		optionsToShow: string[],
		initialIndex?: number,
	): Promise<{
		choice: string | undefined;
		timedOut: boolean;
		navigation?: "back" | "forward";
		inlineInput?: string;
		inlineClarification?: string;
	}> => {
		let timeoutTriggered = false;
		const onTimeout = () => {
			timeoutTriggered = true;
		};
		// Inline custom/clarification input: the TUI selector keeps the question
		// and option list on screen and collects text below the list, instead of
		// swapping to a separate editor screen that hides the question.
		let inlineInput: string | undefined;
		let inlineClarification: string | undefined;
		let navigationAction: "back" | "forward" | undefined;
		const baseHelpText = navigation
			? "up/down navigate  enter select  ←/→ question  esc cancel"
			: "up/down navigate  enter select  esc cancel";
		const helpText =
			scrollTitleRows === undefined
				? baseHelpText
				: navigation
					? "↑/↓ select  enter  ←/→ question  esc  PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript"
					: "↑/↓ select  enter  esc  PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript";
		const dialogOptions = {
			initialIndex,
			timeout,
			signal,
			outline: true,
			wrapFocused: true,
			scrollTitleRows,
			onTimeout,
			helpText,
			customInput: {
				optionLabel: otherOptionLabel,
				allowEmpty: false,
				onSubmit: (text: string) => {
					inlineInput = text;
				},
			},
			clarificationInput: clarificationOptionLabel
				? {
						optionLabel: clarificationOptionLabel,
						allowEmpty: false,
						onSubmit: (text: string) => {
							inlineClarification = text;
						},
					}
				: undefined,
			onLeft: navigation?.allowBack
				? () => {
						navigationAction = "back";
					}
				: undefined,
			onRight: navigation?.allowForward
				? () => {
						navigationAction = "forward";
					}
				: undefined,
		};
		const startMs = Date.now();
		let choice: string | undefined;
		try {
			choice = signal
				? await untilAborted(signal, () => ui.select(prompt, optionsToShow, dialogOptions))
				: await ui.select(prompt, optionsToShow, dialogOptions);
		} catch (error) {
			// A remote source signals its own timeout with the marked error; a
			// genuine cancellation (even past the deadline) is not a timeout and
			// must not auto-select.
			if (!signal?.aborted && isAskTimeoutError(error)) {
				timeoutTriggered = true;
				choice = undefined;
			} else {
				throw error;
			}
		}
		if (!timeoutTriggered && choice === undefined && typeof timeout === "number") {
			timeoutTriggered = Date.now() - startMs >= timeout;
		}
		return { choice, timedOut: timeoutTriggered, navigation: navigationAction, inlineInput, inlineClarification };
	};

	// Fallback for UI contexts that don't support inline custom input (they
	// resolve the "Other" label without invoking customInput.onSubmit).
	const promptForCustomInput = async (): Promise<{ input: string | undefined }> => {
		const dialogOptions = signal ? { signal } : undefined;
		const showCustomInput = () => {
			options.onRemoteState?.({
				interaction: "custom_editor",
				selectedCount: selectedOptions.length,
				selectedOptions: [...selectedOptions],
				hasNonWhitespaceCustom: (customInput?.trim().length ?? 0) > 0,
			});
			return ui.editor("Enter your response:", undefined, dialogOptions, { promptStyle: true });
		};
		const input = signal ? await untilAborted(signal, showCustomInput) : await showCustomInput();
		return { input };
	};
	const promptForClarificationInput = async (): Promise<{ input: string | undefined }> => {
		const dialogOptions = signal ? { signal } : undefined;
		const showClarificationInput = () => {
			options.onRemoteState?.({
				interaction: "clarification_editor",
				selectedCount: selectedOptions.length,
				selectedOptions: [...selectedOptions],
				hasNonWhitespaceCustom: false,
			});
			return ui.editor("Ask a clarification question:", undefined, dialogOptions, { promptStyle: true });
		};
		const input = signal ? await untilAborted(signal, showClarificationInput) : await showClarificationInput();
		return { input: input !== undefined && input.trim() === "" ? undefined : input };
	};

	const promptWithProgress = navigation?.progressText ? `${question} (${navigation.progressText})` : question;
	if (multi) {
		const selected = new Set<string>(selectedOptions);
		const checkedCheckbox = theme?.checkbox?.checked ?? HEADLESS_CHECKBOX_CHECKED;
		const uncheckedCheckbox = theme?.checkbox?.unchecked ?? HEADLESS_CHECKBOX_UNCHECKED;
		let cursorIndex = Math.min(Math.max(recommended ?? 0, 0), Math.max(optionLabels.length - 1, 0));
		const firstSelected = selectedOptions[0];
		if (firstSelected) {
			const selectedIndex = optionLabels.indexOf(firstSelected);
			if (selectedIndex >= 0) cursorIndex = selectedIndex;
		}
		while (true) {
			const opts: string[] = [];

			for (const opt of optionLabels) {
				const checkbox = selected.has(opt) ? checkedCheckbox : uncheckedCheckbox;
				opts.push(`${checkbox} ${opt}`);
			}

			if (selected.size > 0) {
				opts.push(doneLabel);
			}
			opts.push(otherOptionLabel);
			if (clarificationOptionLabel) {
				opts.push(clarificationOptionLabel);
			}

			options.onRemoteState?.({
				interaction: "selector",
				selectedCount: selected.size,
				selectedOptions: [...selected],
				hasNonWhitespaceCustom: (customInput?.trim().length ?? 0) > 0,
			});
			const prefix = selected.size > 0 ? `(${selected.size} selected) ` : "";
			const {
				choice,
				timedOut: selectTimedOut,
				navigation: arrowNavigation,
				inlineInput,
				inlineClarification,
			} = await selectOption(`${prefix}${promptWithProgress}`, opts, cursorIndex);

			if (arrowNavigation) {
				return { selectedOptions: Array.from(selected), customInput, timedOut, navigation: arrowNavigation };
			}
			if (choice === undefined) {
				if (selectTimedOut) {
					timedOut = true;
					break;
				}
				return { selectedOptions: Array.from(selected), customInput, timedOut, cancelled: true };
			}
			if (choice === REMOTE_NAVIGATION_FORWARD) {
				return { selectedOptions: Array.from(selected), customInput, timedOut, navigation: "forward" };
			}

			if (choice === doneLabel) break;

			if (choice === otherOptionLabel) {
				if (selectTimedOut) {
					timedOut = true;
					break;
				}
				const input = nonEmptyCustomInput(
					inlineInput !== undefined ? inlineInput : (await promptForCustomInput()).input,
				);
				if (input === undefined) {
					break;
				}
				customInput = input;
				break;
			}
			if (clarificationOptionLabel && choice === clarificationOptionLabel) {
				if (selectTimedOut) {
					timedOut = true;
					break;
				}
				const input =
					inlineClarification !== undefined ? inlineClarification : (await promptForClarificationInput()).input;
				if (input === undefined) {
					break;
				}
				return { selectedOptions: [], clarificationQuestion: input, timedOut };
			}

			const selectedIdx = opts.indexOf(choice);
			if (selectedIdx >= 0) {
				cursorIndex = selectedIdx;
			}

			const checkedPrefix = `${checkedCheckbox} `;
			const uncheckedPrefix = `${uncheckedCheckbox} `;
			let opt: string | undefined;
			if (choice.startsWith(checkedPrefix)) {
				opt = choice.slice(checkedPrefix.length);
			} else if (choice.startsWith(uncheckedPrefix)) {
				opt = choice.slice(uncheckedPrefix.length);
			} else if (optionLabels.includes(choice)) {
				// A headless remote source (e.g. the ACP permission bridge) returns
				// the raw label without checkbox prefixes.
				opt = choice;
			}
			if (opt) {
				if (selected.has(opt)) {
					selected.delete(opt);
				} else {
					selected.add(opt);
				}
			}
			if (!opt && choice.trim().length > 0) {
				customInput = choice;
				break;
			}

			if (selectTimedOut) {
				timedOut = true;
				break;
			}
		}
		selectedOptions = Array.from(selected);
	} else {
		const displayLabels = addRecommendedSuffix(optionLabels, recommended);
		const optionsWithNavigation = clarificationOptionLabel
			? [...displayLabels, otherOptionLabel, clarificationOptionLabel]
			: [...displayLabels, otherOptionLabel];

		let initialIndex = recommended;
		const previouslySelected = selectedOptions[0];
		if (previouslySelected) {
			const selectedIndex = optionLabels.indexOf(previouslySelected);
			if (selectedIndex >= 0) initialIndex = selectedIndex;
		} else if (customInput !== undefined) {
			initialIndex = displayLabels.length;
		}
		if (initialIndex !== undefined) {
			const maxIndex = Math.max(optionsWithNavigation.length - 1, 0);
			initialIndex = Math.max(0, Math.min(initialIndex, maxIndex));
		}

		options.onRemoteState?.({
			interaction: "selector",
			selectedCount: selectedOptions.length,
			selectedOptions: [...selectedOptions],
			hasNonWhitespaceCustom: (customInput?.trim().length ?? 0) > 0,
		});
		const {
			choice,
			timedOut: selectTimedOut,
			navigation: arrowNavigation,
			inlineInput,
			inlineClarification,
		} = await selectOption(promptWithProgress, optionsWithNavigation, initialIndex);
		timedOut = selectTimedOut;

		if (arrowNavigation) {
			return { selectedOptions, customInput, timedOut, navigation: arrowNavigation };
		}
		if (choice === REMOTE_NAVIGATION_FORWARD) {
			return { selectedOptions, customInput, timedOut, navigation: "forward" };
		}
		if (choice === undefined) {
			if (!timedOut) {
				return { selectedOptions, customInput, timedOut, cancelled: true };
			}
		} else if (choice === otherOptionLabel) {
			if (!selectTimedOut) {
				const input = nonEmptyCustomInput(
					inlineInput !== undefined ? inlineInput : (await promptForCustomInput()).input,
				);
				if (input !== undefined) {
					customInput = input;
					selectedOptions = [];
				}
				// If input was dismissed (undefined), keep prior selectedOptions/customInput intact
			}
		} else if (clarificationOptionLabel && choice === clarificationOptionLabel) {
			if (!selectTimedOut) {
				const input =
					inlineClarification !== undefined ? inlineClarification : (await promptForClarificationInput()).input;
				if (input !== undefined) {
					return { selectedOptions: [], clarificationQuestion: input, timedOut };
				}
				// If input was dismissed (undefined), keep prior selectedOptions/customInput intact
			}
		} else {
			// Prefer the exact displayed label so an option whose own text ends with
			// the recommended suffix is not rewritten into a different option.
			const exactDisplayIndex = displayLabels.indexOf(choice);
			const stripped = stripRecommendedSuffix(choice);
			const optionIndex = exactDisplayIndex >= 0 ? exactDisplayIndex : optionLabels.indexOf(stripped);
			if (optionIndex >= 0) {
				selectedOptions = [optionLabels[optionIndex]!];
				customInput = undefined;
			} else {
				// A remote answer (e.g. a typed Telegram reply) that is not one of the
				// listed options is the "provide my own" custom input — recorded the same
				// as picking Other and typing it. The local selector can only ever return
				// a listed entry, so this branch is reached only for free-text answers.
				customInput = choice;
				selectedOptions = [];
			}
		}
		if (timedOut && !autoSelectOnTimeout) {
			return {
				selectedOptions: [],
				customInput: undefined,
				timedOut,
				...(navigation?.allowForward ? { navigation: "forward" as const } : {}),
			};
		}
		if (navigation?.allowForward) {
			return { selectedOptions, customInput, timedOut, navigation: "forward" };
		}
	}

	if (timedOut && !autoSelectOnTimeout) {
		return { selectedOptions: [], customInput: undefined, timedOut };
	}
	if (timedOut && selectedOptions.length === 0 && customInput === undefined && autoSelectOnTimeout) {
		selectedOptions = getAutoSelectionOnTimeout(optionLabels, recommended);
	}

	return { selectedOptions, customInput, timedOut };
}

function formatQuestionResult(result: QuestionResult): string {
	if (result.clarificationQuestion !== undefined) {
		return `${result.id}: clarification requested: ${result.clarificationQuestion}`;
	}
	if (result.customInput !== undefined) {
		return `${result.id}: "${result.customInput}"`;
	}
	if (result.selectedOptions.length > 0) {
		return result.multi
			? `${result.id}: [${result.selectedOptions.join(", ")}]`
			: `${result.id}: ${result.selectedOptions[0]}`;
	}
	return `${result.id}: (cancelled)`;
}

// =============================================================================
// Tool Class
// =============================================================================

type AskParams = AskToolInput;

/**
 * Ask tool for interactive user prompting during execution.
 *
 * Allows gathering user preferences, clarifying instructions, and getting decisions
 * on implementation choices as the agent works.
 */
/** Human-blocked ask admissions that are open, or answered without a durable spend row, keyed by session and classification. */
const humanBlockedAsksInFlight = new Set<string>();

const STANDING_EXIT_SCORE_SUFFIX = /\s*[（(]\s*(\d+(?:\.\d+)?)\s*[%％]\s*[)）]\s*$/u;
const INTERVIEW_ROUND_HEADER = /^\s*Round\s+(\d+)\s*\|/im;
const INTERVIEW_AMBIGUITY_HEADER = /^\s*Round\s+\d+\s*\|.*?\bAmbiguity:\s*(\d+(?:\.\d+)?)\s*[%％]/im;

// The standing early-exit option is only offered on positive interview rounds
// (never the Round 0 topology gate or a review/approval gate), and its score
// suffix always mirrors the round's displayed ambiguity. Requiring all three
// facts positively identifies that option so semantic gate labels that happen
// to carry percentages stay part of the pending decision identity.
function interviewStandingExitScorePercent(question: {
	question: string;
	deepInterview?: DeepInterviewMeta;
}): number | undefined {
	if (question.deepInterview) {
		if ("intent_contract" in question.deepInterview || "intent_review" in question.deepInterview) return undefined;
		if (question.deepInterview.round < 1) return undefined;
	}
	const roundMatch = INTERVIEW_ROUND_HEADER.exec(question.question);
	if (roundMatch) {
		if (Number(roundMatch[1]) < 1) return undefined;
	} else if (!question.deepInterview) {
		return undefined;
	}
	const headerMatch = INTERVIEW_AMBIGUITY_HEADER.exec(question.question);
	if (headerMatch) return Number(headerMatch[1]);
	if (question.deepInterview && Number.isFinite(question.deepInterview.ambiguity)) {
		return Math.round(question.deepInterview.ambiguity * 10000) / 100;
	}
	return undefined;
}

function normalizeInterviewOptionLabel(
	label: string,
	index: number,
	total: number,
	standingExitScorePercent: number | undefined,
): string {
	const normalized = label.trim();
	if (index !== total - 1) return normalized;
	const suffix = STANDING_EXIT_SCORE_SUFFIX.exec(normalized);
	if (!suffix || standingExitScorePercent === undefined) return normalized;
	const labelScore = Number(suffix[1]);
	if (!Number.isFinite(labelScore) || Math.abs(labelScore - standingExitScorePercent) > 1e-6) return normalized;
	return normalized.slice(0, suffix.index).trimEnd();
}

/**
 * Normalize a raw deep-interview prompt as published to a headless workflow
 * gate: keep all reader-visible text (including lines before the Round header),
 * but ignore blank-line formatting and the scoring metadata that is not part of
 * the pending decision identity.
 */
function normalizeInterviewGatePrompt(prompt: string): string {
	return prompt
		.replaceAll("\r\n", "\n")
		.split("\n")
		.map(line => line.trimEnd())
		.filter(line => line.trim().length > 0)
		.map(line =>
			line.replace(
				/^(\s*Round\s+\d+\s*\|.*?\bAmbiguity:\s*)\d+(?:\.\d+)?(\s*[%％])?/i,
				(_match, prefix: string, percent: string | undefined) => `${prefix}<ambiguity>${percent ?? ""}`,
			),
		)
		.join("\n")
		.trim();
}

async function readDeepInterviewGuardScope(
	cwd: string,
	sessionId: string | null | undefined,
): Promise<{ stateRoot: string; generation: number }> {
	const trimmedSessionId = sessionId?.trim();
	let stateRoot = path.resolve(cwd);
	if (trimmedSessionId) {
		try {
			stateRoot = deepInterviewStatePath(cwd, trimmedSessionId);
		} catch {
			// Fall back to the resolved cwd; the key still cannot cross state roots.
		}
	}
	if (!trimmedSessionId) return { stateRoot, generation: 0 };
	try {
		const parsed: unknown = JSON.parse(await Bun.file(stateRoot).text());
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { stateRoot, generation: 0 };
		const generation = (parsed as Record<string, unknown>).interview_generation;
		return {
			stateRoot,
			generation:
				typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0 ? generation : 0,
		};
	} catch {
		return { stateRoot, generation: 0 };
	}
}

function isAutoresearchHandoffQuestion(q: {
	requireExplicitAnswer?: boolean;
	options: ReadonlyArray<{ label: string; handoff_choice?: unknown }>;
}): boolean {
	return (
		q.requireExplicitAnswer === true &&
		q.options.length > 0 &&
		q.options.every(option => option.handoff_choice !== undefined)
	);
}

export class AskTool implements AgentTool<AskParametersSchema, AskToolDetails> {
	readonly name = "ask";
	readonly label = "Ask";
	readonly summary = "Ask the user a clarifying question";
	get parameters(): AskParametersSchema {
		return selectAskParameters(this.session.getDeepInterviewAskStage?.());
	}
	readonly rawArgumentValidation = (arguments_: Record<string, unknown>): RawArgumentValidationResult =>
		recoverRoundZeroIntentContract(arguments_, this.session.getDeepInterviewAskStage?.());
	readonly strict = true;
	/**
	 * Display-only fields: question text and option labels render to the user
	 * and carry no executable or persisted meaning, so `\uXXXX`-escaped
	 * non-ASCII text inside them degrades to a warning instead of failing the
	 * run (issue #4983). Ids, workflow-gate metadata, and deep-interview
	 * records stay load-bearing and keep the fail-closed rejection.
	 */
	readonly displaySafeEscapedArgFields = ["questions.question", "questions.options.label"] as const;
	readonly loadMode = "discoverable";
	// Use a getter to dynamically render the session-aware description,
	// preserving answer-channel availability even after tool materialization.
	get description(): string {
		return askToolDescriptionForSession(this.session);
	}
	#interviewOtherKeys = new Set<string>();
	#interviewAsksInFlight = new Set<string>();
	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): AskTool | null {
		if (!(session.hasUI || session.workflowGateEligible || session.getWorkflowGateEmitter?.())) return null;
		const tool = new AskTool(session);
		// Only this factory vouches for an instance. The constructor is public, so
		// vouching there would also cover a subclass that overrides `execute` and
		// skips the durable one-question settlement.
		builtinAskTools.add(tool);
		return tool;
	}

	/** Send terminal notification when ask tool is waiting for input */
	#sendAskNotification(): void {
		const method = this.session.settings.get("ask.notify");
		if (method === "off") return;
		TERMINAL.sendNotification("Waiting for input");
	}

	/**
	 * Record a resolved deep-interview round when the question carries structured
	 * metadata. The runtime owns durable record/merge semantics; this tool is only the
	 * caller. Best-effort: a state-write hiccup must not break the user's answer flow.
	 */
	async #recordDeepInterviewRound(
		q: AskParams["questions"][number],
		selectedOptions: string[],
		customInput: string | undefined,
	): Promise<void> {
		const meta = q.deepInterview;
		if (customInput !== undefined && (meta || isDeepInterviewAskQuestion(q.question)))
			assertDeepInterviewInputWithinLimit(customInput, MAX_USER_RESPONSE_LENGTH, "user_response");
		if (!meta) return;
		if (this.session.getDeepInterviewAskStage?.() === undefined) return;
		if (q.workflowGate && (q.workflowGate.stage !== "deep-interview" || q.workflowGate.kind !== "question")) return;
		const cwd = this.session.cwd;
		const sessionId = this.session.getSessionId?.() ?? undefined;
		const statePath = deepInterviewStatePath(cwd, sessionId);
		await awaitDeepInterviewRecorderPersistence(
			appendOrMergeDeepInterviewRound(
				cwd,
				statePath,
				{
					round: meta.round,
					round_id: meta.round_id,
					questionId: q.id,
					questionText: q.question,
					component: meta.component,
					dimension: meta.dimension,
					ambiguity: meta.ambiguity,
					selectedOptions,
					customInput,
					intent_contract: intentContract(meta),
					intent_review: intentReview(meta),
				},
				{ sessionId },
			).then(async () => {
				await syncDeepInterviewRecorderHud(cwd, statePath, sessionId);
			}),
			intentContract(meta) !== undefined || intentReview(meta) !== undefined,
		);
	}

	/**
	 * Record an explicit verdict-handoff selection from structured option metadata
	 * into trusted mission state. The Ask tool owns this write so model-facing
	 * answer text is never the only copy of the selected restriction.
	 */
	async #captureAutoresearchHandoffState(
		q: AskParams["questions"][number],
	): Promise<AutoresearchHandoffState | undefined> {
		if (!isAutoresearchHandoffQuestion(q)) return undefined;
		const sessionId = this.session.getSessionId?.() ?? this.session.getActiveSkillState?.()?.session_id;
		if (!sessionId) return undefined;
		return await prepareAutoresearchHandoffState(this.session.cwd, sessionId);
	}

	async #recordAutoresearchHandoffChoice(
		q: AskParams["questions"][number],
		selectedOptions: string[],
		customInput: string | undefined,
		options: {
			timedOut?: boolean;
			clarificationQuestion?: string;
			openedState?: AutoresearchHandoffState;
		} = {},
	): Promise<void> {
		if (!isAutoresearchHandoffQuestion(q)) return;
		// Only an explicit, non-timed-out answer to a metadata-marked handoff
		// question can authorize a post-verdict workflow choice. Canonical labels
		// alone are model-controlled text and never trusted provenance.
		if (options.clarificationQuestion !== undefined || options.timedOut === true) return;
		// A fixed-choice handoff answer must map to one declared option target.
		// Free-text Other input is not persisted as a synthetic "custom" choice:
		// leaving the mission uncommitted requires an explicit supported target.
		if (customInput !== undefined || selectedOptions.length !== 1) return;
		const openedState = options.openedState;
		if (!openedState?.missionExists || !openedState.verdictIssued) return;
		const selectedOption = selectedOptions[0]!;
		const chosen = q.options.find(option => option.label === selectedOption && option.handoff_choice !== undefined);
		if (!chosen?.handoff_choice) return;
		const target = chosen.handoff_choice.target;
		const executionBoundary = chosen.handoff_choice.execution_boundary;
		const sessionId = this.session.getSessionId?.() ?? this.session.getActiveSkillState?.()?.session_id;
		if (!sessionId) {
			throw new ToolError("autoresearch handoff choice requires a session id");
		}
		const expectedMissionId = openedState.missionId;
		if (!expectedMissionId) {
			throw new ToolError("autoresearch handoff choice requires a bound mission generation");
		}
		try {
			await recordAutoresearchHandoffChoice({
				cwd: this.session.cwd,
				sessionId,
				expectedMissionId,
				target,
				...(executionBoundary ? { executionBoundary } : {}),
				selectedOption,
			});
		} catch (error) {
			throw new ToolError(
				`autoresearch handoff choice could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * The Deep Interview execution choice is the only ask answer that can mint
	 * execution authority.  The runtime records only the redacted answer hash;
	 * the subsequent CLI action must consume that record before it can approve
	 * the canonical Crystal.
	 */
	async #recordDeepInterviewExecutionApproval(
		q: AskParams["questions"][number],
		selectedOptions: string[],
		customInput: string | undefined,
		toolCallId: string,
		executionGateId?: string,
		executionPresentation?: ExecutionApprovalPresentation,
		answerProvenance?: ExecutionApprovalAnswerProvenance,
	): Promise<void> {
		const deepInterviewExecution = q.workflowGate?.stage === "deep-interview" && q.workflowGate.kind === "execution";
		const ralplanApproval = q.workflowGate?.stage === "ralplan" && q.workflowGate.kind === "approval";
		if (!deepInterviewExecution && !ralplanApproval) return;
		const target = deepInterviewExecutionTarget(
			selectedOptions,
			q.options,
			ralplanApproval ? "ralplan" : "deep-interview",
			executionPresentation,
		);
		const sessionId = this.session.getSessionId?.();
		if (!target || customInput !== undefined) {
			if (sessionId) {
				await revokeDeepInterviewExecutionApproval(this.session.cwd, sessionId);
				await revokeNonCrystalExecutionApproval(
					this.session.cwd,
					sessionId,
					ralplanApproval ? "ralplan" : "deep-interview",
				);
			}
			return;
		}
		if (!sessionId) throw new ToolAbortError("Deep Interview execution approval requires a session");
		if (!executionPresentation)
			throw new ToolAbortError("Execution approval publication could not be authenticated before consent");
		if (answerProvenance !== "interactive-ui" && answerProvenance !== "sdk-human-approval")
			throw new ToolAbortError("Execution approval requires authenticated human-origin answer provenance");
		const approvalStage = ralplanApproval ? "ralplan" : "deep-interview";
		const lineage = await executionApprovalLineage(this.session.cwd, sessionId, approvalStage);
		const transcriptEvidence =
			lineage === "crystal"
				? await assertDeepInterviewCrystalCoversLiveTranscript(this.session.cwd, sessionId, deepInterviewExecution)
				: await authoritativeConversationSnapshot(this.session.cwd, sessionId);
		const recordApproval =
			lineage === "crystal" ? recordDeepInterviewExecutionApproval : recordNonCrystalExecutionApproval;
		await recordApproval({
			cwd: this.session.cwd,
			sessionId,
			questionId: q.id,
			gateId: executionGateId ?? q.id,
			toolCallId,
			target,
			selectedOptions,
			transcriptPath: transcriptEvidence.transcriptPath,
			transcriptSha256: transcriptEvidence.transcriptSha256,
			approvalStage,
			answerProvenance,
			presentation: executionPresentation,
		});
		// Ralplan approval is consumed by the subsequent handoff, after the agent
		// persists this Ask tool result. Consuming here would validate the boundary
		// before the matching provider toolResult exists in the transcript.
	}

	async execute(
		_toolCallId: string,
		params: AskParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AskToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<AskToolDetails>> {
		const admission = await assertUltragoalAskAllowed(
			this.session.cwd,
			{
				sessionId: this.session.getSessionId?.() ?? null,
				skipProjectSettings:
					this.session.settings?.skipsProjectSettings === true || this.session.filesystemRoot !== undefined,
			},
			this.session.getSessionAgentDir?.() ?? this.session.settings.getAgentDir(),
			params,
		);
		const receipt = admission?.humanBlockedReceipt;
		if (!receipt) return this.#ask(_toolCallId, params, signal, _onUpdate, context);
		// The pause verdict is recorded through the session's own CLI authority, so
		// it is not independent proof by itself. Only an attended interactive UI puts
		// a human in front of the question; headless answer sources stay refused.
		if (context?.hasUI !== true || !context.ui) {
			throw new ToolError(
				"Ultragoal ask guard: a human-only blocker admits an ask only in an interactive session. Record the blocker with `gjc ultragoal record-review-blockers` instead.",
			);
		}
		// A verified human-only blocker admits one answered ask. Parallel asks in
		// one turn all pass the guard before any of them is answered, so the
		// admission is reserved here; it is spent only once the question returned
		// an answer. A cancelled ask throws and leaves it usable.
		const reservation = `${receipt.sessionId}:${receipt.classificationEventId}`;
		if (humanBlockedAsksInFlight.has(reservation)) {
			throw new ToolError(
				"Ultragoal ask guard: the single ask for this human-only blocker is already open or was already answered.",
			);
		}
		humanBlockedAsksInFlight.add(reservation);
		let release = true;
		try {
			let reserved: boolean;
			try {
				reserved = await recordUltragoalHumanBlockedAskReserved({ cwd: this.session.cwd, ...receipt }, () =>
					isHumanBlockedAskReceiptCurrent(this.session.cwd, receipt),
				);
			} catch (error) {
				throw new ToolError(
					`Ultragoal ask guard: the single ask for this human-only blocker could not be reserved, so it was not opened: ${errorMessage(error)}`,
				);
			}
			if (!reserved) {
				throw new ToolError(
					"Ultragoal ask guard: the single ask for this human-only blocker is already open or was already answered.",
				);
			}
			let result: AgentToolResult<AskToolDetails>;
			let userAnswered = false;
			try {
				// Human-blocked asks must not be settled through remote/programmatic answer
				// sources; only attended interactive UI is permitted. Mark this context so the
				// ask handler can enforce it.
				const humanBlockedContext = { ...context, isHumanBlockedAsk: true };
				result = await this.#ask(_toolCallId, params, signal, _onUpdate, humanBlockedContext);
				// Determine if the user provided input (not just timeout or clarification)
				userAnswered = !(result.details?.timedOut === true || result.details?.clarificationQuestion !== undefined);
			} catch (error) {
				// Distinguish between user cancellation and other errors:
				// - ToolAbortError: user cancelled -> should release
				// - Other errors: might be recorder failure after user answered -> should NOT release
				if (error instanceof ToolAbortError) {
					// User cancelled before or during questioning: hand the admission back
					try {
						await recordUltragoalHumanBlockedAskReleased({ cwd: this.session.cwd, ...receipt });
					} catch (releaseError) {
						release = false;
						logger.warn(`ask: releasing the cancelled human-blocked ask failed: ${errorMessage(releaseError)}`);
					}
				}
				// Either way, propagate the error so the caller knows asking failed
				throw error;
			}

			// Now we know the result. Determine if we should release or record as answered.
			if (!userAnswered) {
				// User didn't provide input (timeout or clarification): hand the admission back
				// so the question can be asked again.
				try {
					await recordUltragoalHumanBlockedAskReleased({ cwd: this.session.cwd, ...receipt });
				} catch (error) {
					release = false;
					logger.warn(`ask: releasing the unanswered human-blocked ask failed: ${errorMessage(error)}`);
				}
				return result;
			}

			// User answered: record the answer (even if recording fails, the answer was accepted)
			try {
				await recordUltragoalHumanBlockedAskAnswered({ cwd: this.session.cwd, ...receipt });
			} catch (error) {
				// The user already answered, so the answer is returned. The durable
				// reservation keeps the admission closed, including across restarts.
				release = false;
				logger.warn(`ask: recording the human-blocked ask answer failed: ${errorMessage(error)}`);
			}
			return result;
		} finally {
			if (release) humanBlockedAsksInFlight.delete(reservation);
		}
	}

	async #ask(
		_toolCallId: string,
		params: AskParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AskToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<AskToolDetails>> {
		assertDeepInterviewStructuredResponseWithinLimit(params);
		// Recheck at execution time as well: direct SDK callers and a phase change
		// after tool-call validation must not open an unrecordable interview ask.
		const stage = this.session.getDeepInterviewAskStage?.();
		params = askSchema.parse(
			validateToolArguments(
				{
					name: this.name,
					description: this.description,
					parameters: stage === undefined ? askSchema : selectAskParameters(stage),
					rawArgumentValidation: arguments_ => recoverRoundZeroIntentContract(arguments_, stage),
				},
				{ type: "toolCall", id: _toolCallId, name: this.name, arguments: params },
			),
		);
		let activeRemoteReceipt: AskRemoteReceipt | undefined;
		let activeRemoteRequest: AskAnswerRequest | undefined;
		let activeAskRoute: "workflow_gate" | "remote" | undefined;
		let remoteGeneration = 0;
		type RemoteRaceResult = {
			winner: "remote";
			value: string;
			receipt: AskRemoteReceipt;
			settlement?: AskSettlement;
		};
		const ignoreRemoteAnswerFailure = (error: unknown): Promise<never> => {
			if (!(error instanceof Error && error.name === "AbortError")) {
				logger.warn("Ask remote answer source failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return new Promise<never>(() => {});
		};
		const settleActiveRemote = async (settlement: AskSettlement): Promise<void> => {
			const receipt = activeRemoteReceipt;
			activeRemoteReceipt = undefined;
			if (receipt) await receipt.settle(settlement);
		};
		const gateEmitter = this.session.getWorkflowGateEmitter?.();
		// A durable workflow-gate emitter now exists for every session, and its
		// supportsRemoteGateAnswers() is always true, so it can no longer signal
		// "no local UI". The workflow gate is only the headless (non-TUI) answer
		// path: when a real interactive UI is present, prefer it — otherwise
		// attended TUI asks would route to emitGate() and hang forever waiting on
		// a remote responder.
		const hasInteractiveUi = context?.hasUI === true && !!context.ui;
		if (signal?.aborted) throw new ToolAbortError("Ask input was cancelled");
		const humanBlockedAsk = context?.isHumanBlockedAsk === true;
		// Human-blocked asks keep protocol/programmatic sources disabled to preserve
		// human-origin provenance, but an attended interactive session's notifications
		// source still presents the prompt on chat surfaces (Telegram/Slack/Discord).
		// Select the interactive source directly so a protocol-priority winner cannot
		// suppress notification delivery.
		const answerSource = (): AskAnswerSource | undefined => {
			if (humanBlockedAsk) return getInteractiveAskAnswerSource(this.session.getSessionId?.());
			return this.session.getAskAnswerSource?.();
		};
		const withAskProvenance = (request: AskAnswerRequest): AskAnswerRequest =>
			humanBlockedAsk ? { ...request, humanBlocked: true } : request;
		const initialAnswerSource = answerSource();
		// Only sources that explicitly bridge workflow gates are answered through the
		// durable gate instead of their own interactive path. Protocol bridges own
		// their answers instead.
		const canUseWorkflowGate =
			!hasInteractiveUi &&
			(!initialAnswerSource ||
				isWorkflowGateBridgingAskSource(this.session.getSessionId?.(), initialAnswerSource)) &&
			gateEmitter?.supportsRemoteGateAnswers() === true &&
			gateEmitter.hasRemoteGateAnswerChannel?.() === true;
		// Routing can change while an ask is suspended (e.g. an earlier question or
		// an approval preflight is awaiting): a newly registered protocol source
		// takes priority over the durable gate and owns the answer.
		const shouldUseWorkflowGate = (): boolean => {
			if (
				!gateEmitter ||
				hasInteractiveUi ||
				gateEmitter.supportsRemoteGateAnswers() !== true ||
				gateEmitter.hasRemoteGateAnswerChannel?.() !== true
			)
				return false;
			const source = answerSource();
			return !source || isWorkflowGateBridgingAskSource(this.session.getSessionId?.(), source);
		};
		// Headless fallback: an SDK answer source or workflow gate is the non-TUI answer path.
		// Human-blocked asks cannot use headless mode; they require interactive UI.
		if (!hasInteractiveUi && !initialAnswerSource && !canUseWorkflowGate) {
			context?.abort();
			throw new ToolAbortError("Ask tool requires interactive mode");
		}
		if (context?.isHumanBlockedAsk === true && !hasInteractiveUi) {
			context?.abort();
			throw new ToolError(
				"Ultragoal ask guard: a human-blocked ask requires interactive UI. This should have been caught by the guard earlier.",
			);
		}

		// Only a headless ask needs an answer deadline: an interactive UI answers
		// locally, and its own `ask.timeout` already applies there.
		const askAnswerDeadlineMs = hasInteractiveUi ? null : resolveAskAnswerDeadlineMs();
		const askDeadlineExpired = Symbol("ask-deadline-expired");
		/**
		 * Bound one headless answer wait. No answer source reports that it has taken
		 * the question, so the only observable event is the answer itself; on expiry
		 * the ask must fail with a distinguishable origin instead of degrading into
		 * the empty answer the model would otherwise read as "the user declined",
		 * and the enclosing turn is aborted so the stall cannot outlive the call.
		 */
		const awaitAskAnswer = async <T>(work: () => Promise<T>): Promise<T> => {
			if (askAnswerDeadlineMs === null) return await work();
			const expired = Promise.withResolvers<typeof askDeadlineExpired>();
			const timer = setTimeout(() => expired.resolve(askDeadlineExpired), askAnswerDeadlineMs);
			try {
				const settled = await Promise.race([work(), expired.promise]);
				if (settled !== askDeadlineExpired) return settled;
				logger.warn("ask_answer_deadline_exceeded", {
					sessionId: this.session.getSessionId?.() ?? null,
					answerSource: activeAskRoute ?? (shouldUseWorkflowGate() ? "workflow_gate" : "remote"),
					deadlineMs: askAnswerDeadlineMs,
				});
				await settleActiveRemote({ kind: "resolve_without_commit", reason: "aborted" });
				activeRemoteRequest = undefined;
				context?.abort();
				throw new ToolAbortError(
					`Ask was aborted: no answer was received within ${askAnswerDeadlineMs / 1000}s of the headless ask answer deadline`,
				);
			} finally {
				clearTimeout(timer);
			}
		};

		const extensionUi = context?.ui;
		const logicalQuestionIds = params.questions.map(() => randomUUID());
		let logicalQuestionId: string | undefined;
		// A human-blocked ask never publishes a public pending ask (SDK control cannot
		// settle it), but an interactive notifications source still races the attended
		// local UI for both the selector and the custom-input/clarification editors.
		const publicSessionId = hasInteractiveUi && !humanBlockedAsk ? this.session.getSessionId?.() : undefined;
		const invokeLocal = <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return work();
			} catch (error) {
				return Promise.reject(error);
			}
		};
		const awaitRemoteAnswer = (
			request: AskAnswerRequest,
			remoteSignal: AbortSignal,
			legacy: { question: string; options: string[] },
			onOpen?: (handle: PendingAskHandle) => void,
			onShutdown?: () => void,
		) => {
			request = withAskProvenance(request);
			const source = answerSource();
			if (publicSessionId) {
				if (!logicalQuestionId) throw new ToolError("Ask interaction has no logical question binding");
				const handle = openPendingAsk(
					publicSessionId,
					{ ...request, questionId: logicalQuestionId },
					source,
					remoteSignal,
					onShutdown,
				);
				onOpen?.(handle);
				return handle.promise;
			}
			if (humanBlockedAsk && source) {
				if (!logicalQuestionId) throw new ToolError("Ask interaction has no logical question binding");
				const sessionId = this.session.getSessionId?.();
				if (!sessionId) throw new ToolError("Ask interaction has no session binding");
				// Private handle: the attended interactive source races the local UI and
				// can be replaced on inline editor entry, but no SDK pending ask is published.
				const handle = openPendingAsk(
					sessionId,
					{ ...request, questionId: logicalQuestionId },
					source,
					remoteSignal,
					onShutdown,
					{ publish: false },
				);
				onOpen?.(handle);
				return handle.promise;
			}
			if (!source) throw new ToolAbortError("Ask tool requires an answer source");
			return source.awaitAnswerRequest
				? source.awaitAnswerRequest(request, remoteSignal)
				: source.awaitAnswer(legacy.question, legacy.options, remoteSignal);
		};
		const throwRemoteCancellation = (remoteSignal: AbortSignal, toolSignal?: AbortSignal): never => {
			// A headless remote answer source owns the only interactive surface. When it
			// explicitly closes the ask, abort the enclosing turn as well; otherwise the
			// tool throws while the foreground prompt keeps running and the next client
			// prompt is rejected as already active. An abort already initiated by the
			// caller must not be reported as a second, remote cancellation.
			if (!extensionUi && !remoteSignal.aborted && !toolSignal?.aborted) context?.abort();
			throw new ToolAbortError("Ask was cancelled by the remote client");
		};
		const ui: UIContext = {
			select: (prompt, options, dialogOptions) => {
				let pendingAsk: PendingAskHandle | undefined;
				const selectorRequest = activeRemoteRequest;
				let inlineMode: "custom_editor" | "clarification_editor" | undefined;
				if (!publicSessionId && !answerSource()) {
					if (!extensionUi) throw new ToolAbortError("Ask tool requires interactive mode");
					return extensionUi.select(prompt, options, dialogOptions);
				}
				// Race the local UI against a remote answer (e.g. an SDK reply) so asks
				// can be answered without local UI interaction. The first valid answer
				// wins; the loser is aborted so neither side is left hanging:
				//   - local wins  -> abort the remote source (marks the action resolved-locally)
				//   - remote wins -> abort the local selector so the TUI dialog actually closes
				const remoteController = new AbortController();
				const localController = new AbortController();
				const generation = ++remoteGeneration;
				const cancelled = Promise.withResolvers<never>();
				let raceCancelled = false;
				let raceClosed = false;
				let observedReceipt: AskRemoteReceipt | undefined;
				let receiptTransferred = false;
				let receiptSettled = false;
				// Propagate external cancellation to both race legs and invalidate late replies.
				const toolSignal = dialogOptions?.signal;
				const abortRace = () => {
					raceCancelled = true;
					cancelled.reject(new ToolAbortError("Ask input was cancelled"));
					if (generation === remoteGeneration) remoteGeneration++;
					localController.abort();
					remoteController.abort();
				};
				if (toolSignal) {
					if (toolSignal.aborted) abortRace();
					else toolSignal.addEventListener("abort", abortRace, { once: true });
				}
				const remote = awaitRemoteAnswer(
					activeRemoteRequest ?? { question: prompt, options, interaction: "selector", controls: [] },
					remoteController.signal,
					{ question: prompt, options },
					handle => {
						pendingAsk = handle;
					},
					abortRace,
				)
					.then((answer): RemoteRaceResult | Promise<RemoteRaceResult> => {
						if (answer === undefined) {
							if (!extensionUi) return throwRemoteCancellation(remoteController.signal, toolSignal);
							return new Promise<never>(() => {});
						}
						const receipt = typeof answer === "string" ? legacyAskReceipt(answer) : answer;
						observedReceipt = receipt;
						if (raceClosed || generation !== remoteGeneration) {
							receiptSettled = true;
							return receipt
								.settle({ kind: "resolve_without_commit", reason: "aborted" })
								.then(() => new Promise<never>(() => {}));
						}
						const remoteValue = receipt.interaction.kind === "value" ? receipt.interaction.value : undefined;
						if (inlineMode && remoteValue !== undefined) {
							const input =
								inlineMode === "custom_editor" ? dialogOptions?.customInput : dialogOptions?.clarificationInput;
							return { winner: "remote", value: input!.optionLabel, receipt };
						}
						const value = remoteValue ?? REMOTE_NAVIGATION_FORWARD;
						const checkboxPrefixes = theme?.checkbox
							? [theme.checkbox.checked, theme.checkbox.unchecked].filter(
									(prefix): prefix is string => typeof prefix === "string",
								)
							: [HEADLESS_CHECKBOX_CHECKED, HEADLESS_CHECKBOX_UNCHECKED];
						const selectedValue =
							remoteValue === undefined
								? value
								: (options.find(
										option =>
											option === remoteValue ||
											checkboxPrefixes.some(prefix => option === `${prefix} ${remoteValue}`),
									) ?? value);
						const checkboxPrefix = checkboxPrefixes.find(prefix => remoteValue?.startsWith(`${prefix} `));
						const normalizedRemoteValue =
							remoteValue !== undefined && checkboxPrefix
								? remoteValue.slice(checkboxPrefix.length + 1)
								: remoteValue;
						const semanticRemoteValue = normalizedRemoteValue?.replace(/^\s*\d+[.)]\s+/, "");
						const transitionReason =
							semanticRemoteValue === OTHER_OPTION
								? "other_transition"
								: semanticRemoteValue === ASK_CLARIFICATION_OPTION
									? "clarification_transition"
									: undefined;
						if (transitionReason) {
							return {
								winner: "remote" as const,
								value: selectedValue,
								receipt,
								settlement: { kind: "resolve_without_commit", reason: transitionReason },
							};
						}
						if (
							remoteValue !== undefined &&
							activeRemoteRequest?.interaction === "selector" &&
							activeRemoteRequest.controls.length > 0 &&
							activeRemoteRequest.options.includes(remoteValue)
						) {
							return {
								winner: "remote" as const,
								value: selectedValue,
								receipt,
								settlement: { kind: "resolve_without_commit", reason: "toggle" },
							};
						}
						return { winner: "remote" as const, value: selectedValue, receipt };
					})
					.catch(error => {
						if (!extensionUi) throw error;
						return ignoreRemoteAnswerFailure(error);
					});

				const local = extensionUi
					? invokeLocal(() =>
							extensionUi.select(prompt, options, {
								...dialogOptions,
								signal: localController.signal,
								onInputModeChange: mode => {
									dialogOptions?.onInputModeChange?.(mode);
									if (!selectorRequest) return;
									// The terminal permanently stops its countdown on inline editor entry.
									const nextRequest: AskAnswerRequest =
										mode === "selector"
											? { ...selectorRequest, timeoutMs: undefined }
											: {
													...selectorRequest,
													interaction: mode,
													options: [],
													controls: [],
													timeoutMs: undefined,
													recommendedIndex: undefined,
													transitionCount: undefined,
													editor: {
														title:
															mode === "custom_editor"
																? "Enter your response:"
																: "Ask a clarification question:",
														prefill: "",
													},
												};
									if (pendingAsk && !pendingAsk.update(withAskProvenance(nextRequest))) return;
									activeRemoteRequest = nextRequest;
									inlineMode = mode === "selector" ? undefined : mode;
								},
							}),
						)
							.then(answer => {
								if (generation === remoteGeneration) remoteGeneration++;
								remoteController.abort();
								return { winner: "local" as const, value: answer };
							})
							.catch(error => {
								if (generation === remoteGeneration) remoteGeneration++;
								remoteController.abort();
								throw error;
							})
					: new Promise<never>(() => {});
				// The losing selector may reject when aborted after the race already settled;
				// swallow that so it is not an unhandled rejection (the race result is unaffected).
				void local.catch(() => undefined);
				return awaitAskAnswer(() =>
					Promise.race([cancelled.promise, local, remote])
						.then(async result => {
							if (raceCancelled) throw new ToolAbortError("Ask input was cancelled");
							if (result.winner === "remote") {
								if (inlineMode && result.receipt.interaction.kind === "value") {
									const input =
										inlineMode === "custom_editor"
											? dialogOptions?.customInput
											: dialogOptions?.clarificationInput;
									input?.onSubmit(result.receipt.interaction.value);
								}
								localController.abort();
								if (result.settlement) await result.receipt.settle(result.settlement);
								else activeRemoteReceipt = result.receipt;
								receiptTransferred = true;
							}
							return result.value;
						})
						.finally(async () => {
							raceClosed = true;
							localController.abort();
							remoteController.abort();
							toolSignal?.removeEventListener("abort", abortRace);
							if (!receiptTransferred && !receiptSettled && observedReceipt) {
								receiptSettled = true;
								await observedReceipt.settle({ kind: "resolve_without_commit", reason: "aborted" });
							}
						}),
				);
			},
			editor: (title, prefill, dialogOptions, editorOptions) => {
				if (!publicSessionId && !answerSource()) {
					if (!extensionUi) throw new ToolAbortError("Ask tool requires interactive mode");
					return extensionUi.editor(title, prefill, dialogOptions, editorOptions);
				}
				// Race the local editor against a remote free-text answer so "Other / type
				// your own" custom input can be provided remotely (e.g. a typed Telegram
				// reply) instead of blocking on the local-only editor. Mirrors `select`.
				const remoteController = new AbortController();
				const localController = new AbortController();
				const generation = ++remoteGeneration;
				const cancelled = Promise.withResolvers<never>();
				let raceCancelled = false;
				let raceClosed = false;
				let observedReceipt: AskRemoteReceipt | undefined;
				let receiptTransferred = false;
				let receiptSettled = false;
				const toolSignal = dialogOptions?.signal;
				const abortRace = () => {
					raceCancelled = true;
					cancelled.reject(new ToolAbortError("Ask input was cancelled"));
					if (generation === remoteGeneration) remoteGeneration++;
					localController.abort();
					remoteController.abort();
				};
				if (toolSignal) {
					if (toolSignal.aborted) abortRace();
					else toolSignal.addEventListener("abort", abortRace, { once: true });
				}
				const remote = awaitRemoteAnswer(
					{
						...(activeRemoteRequest ?? {
							question: title,
							options: [],
							interaction: "custom_editor",
							controls: [],
						}),
						editor: { title, prefill: prefill ?? "" },
					},
					remoteController.signal,
					{ question: title, options: [] },
					undefined,
					abortRace,
				)
					.then((answer): RemoteRaceResult | Promise<RemoteRaceResult> => {
						if (answer === undefined) {
							if (!extensionUi) return throwRemoteCancellation(remoteController.signal, toolSignal);
							return new Promise<never>(() => {});
						}
						const receipt = typeof answer === "string" ? legacyAskReceipt(answer) : answer;
						observedReceipt = receipt;
						if (raceClosed || generation !== remoteGeneration) {
							receiptSettled = true;
							return receipt
								.settle({ kind: "resolve_without_commit", reason: "aborted" })
								.then(() => new Promise<never>(() => {}));
						}
						const value =
							receipt.interaction.kind === "control" ? REMOTE_NAVIGATION_FORWARD : receipt.interaction.value;
						return { winner: "remote" as const, value, receipt };
					})
					.catch(error => {
						if (!extensionUi) throw error;
						return ignoreRemoteAnswerFailure(error);
					});
				const local = extensionUi
					? invokeLocal(() =>
							extensionUi.editor(
								title,
								prefill,
								{ ...(dialogOptions ?? {}), signal: localController.signal },
								editorOptions,
							),
						)
							.then(answer => {
								if (generation === remoteGeneration) remoteGeneration++;
								remoteController.abort();
								return { winner: "local" as const, value: answer };
							})
							.catch(error => {
								if (generation === remoteGeneration) remoteGeneration++;
								remoteController.abort();
								throw error;
							})
					: new Promise<never>(() => {});
				void local.catch(() => undefined);
				return awaitAskAnswer(() =>
					Promise.race([cancelled.promise, local, remote])
						.then(result => {
							if (raceCancelled) throw new ToolAbortError("Ask input was cancelled");
							if (result.winner === "remote") {
								activeRemoteReceipt = result.receipt;
								receiptTransferred = true;
								localController.abort();
							}
							return result.value;
						})
						.finally(async () => {
							raceClosed = true;
							localController.abort();
							remoteController.abort();
							toolSignal?.removeEventListener("abort", abortRace);
							if (!receiptTransferred && !receiptSettled && observedReceipt) {
								receiptSettled = true;
								await observedReceipt.settle({ kind: "resolve_without_commit", reason: "aborted" });
							}
						}),
				);
			},
		};

		// Determine timeout based on settings and plan mode
		const planModeEnabled = this.session.getPlanModeState?.()?.enabled ?? false;
		// Settings.get("ask.timeout") returns seconds (0 = disabled), convert to ms
		const timeoutSeconds = this.session.settings.get("ask.timeout");
		const settingsTimeout = timeoutSeconds === 0 ? null : timeoutSeconds * 1000;
		const timeout = planModeEnabled ? null : settingsTimeout;

		// Send notification if waiting and not suppressed
		this.#sendAskNotification();

		if (
			params.questions.filter(
				question =>
					(question.workflowGate?.stage === "deep-interview" && question.workflowGate.kind === "execution") ||
					(question.workflowGate?.stage === "ralplan" && question.workflowGate.kind === "approval"),
			).length > 1
		)
			throw new ToolError("Ask accepts at most one execution-authorizing workflow gate per invocation");
		const askQuestion = async (
			q: AskParams["questions"][number],
			options?: {
				previous?: QuestionResult;
				navigation?: NavigationControls;
				emptyCustomAttempt?: number;
			},
		) => {
			let rawOptionLabels = q.options.map(o => o.label);
			const recommended = validRecommendedIndex(q.recommended, rawOptionLabels.length);
			const questionIndex = params.questions.indexOf(q);
			logicalQuestionId = logicalQuestionIds[questionIndex];
			const emptyCustomAttempt = options?.emptyCustomAttempt ?? 0;
			const isExecutionApprovalQuestion =
				(q.workflowGate?.stage === "deep-interview" && q.workflowGate.kind === "execution") ||
				(q.workflowGate?.stage === "ralplan" && q.workflowGate.kind === "approval");
			if (isExecutionApprovalQuestion && !hasInteractiveUi) {
				const currentSource = this.session.getAskAnswerSource?.();
				const approvalGateAvailable =
					gateEmitter?.hasExecutionApprovalAnswerChannel?.() === true &&
					(!currentSource || isWorkflowGateBridgingAskSource(this.session.getSessionId?.(), currentSource));
				if (!approvalGateAvailable)
					throw new ToolError(
						"Execution approval requires interactive UI or an authenticated human-approval responder.",
					);
			}
			const captureApprovalPresentation = async (): Promise<ExecutionApprovalPresentation | undefined> => {
				if (!isExecutionApprovalQuestion) return undefined;
				const sessionId = this.session.getSessionId?.();
				if (!sessionId) throw new ToolAbortError("Execution approval requires a session");
				try {
					return await captureExecutionApprovalPresentation(
						this.session.cwd,
						sessionId,
						q.workflowGate?.stage === "ralplan" ? "ralplan" : "deep-interview",
					);
				} catch (error) {
					throw new ToolAbortError(
						error instanceof Error
							? `Execution approval publication could not be authenticated: ${error.message}`
							: "Execution approval publication could not be authenticated",
					);
				}
			};
			const emitWorkflowGate = async (executionPresentation: ExecutionApprovalPresentation | undefined) => {
				if (!gateEmitter) throw new ToolError("Workflow gate emitter is unavailable");
				activeAskRoute = "workflow_gate";
				const gateOptions = isExecutionApprovalQuestion
					? withExecutionApprovalOptionLabel(q.options, approvalStageOf(q), executionPresentation)
					: q.options;
				rawOptionLabels = gateOptions.map(o => o.label);
				const gateQuestion: AskGateQuestion = {
					id: q.id,
					question: q.question,
					options: gateOptions,
					multi: q.multi,
					recommended,
					deepInterview: q.deepInterview,
					workflowGate: q.workflowGate,
					allowEmpty: q.multi === true && params.questions.length > 1,
					navigationLabel: questionIndex === params.questions.length - 1 ? "Done" : "Next",
				};
				let executionGateId: string | undefined = isExecutionApprovalQuestion
					? `interactive-${randomUUID()}`
					: undefined;
				const stopGateObservation = gateEmitter.onGateEmitted?.(gate => {
					const stageState = gate.context?.stage_state;
					if (
						gate.stage === q.workflowGate?.stage &&
						gate.kind === q.workflowGate?.kind &&
						((gate.stage === "deep-interview" && gate.kind === "execution") ||
							(gate.stage === "ralplan" && gate.kind === "approval")) &&
						stageState?.question_id === q.id
					)
						executionGateId = gate.gate_id;
				});
				let answer: unknown;
				// The emitter revokes this ask's gate when the ask fails, so a late
				// answer cannot advance it. The answer deadline aborts it too.
				const revokeGate = new AbortController();
				let answerChannelLost = false;
				let channelLossTimer: NodeJS.Timeout | undefined;
				const hasAnswerChannel = (): boolean => {
					if (
						gateEmitter.hasRemoteGateAnswerChannel?.() === true &&
						(!isExecutionApprovalQuestion || gateEmitter.hasExecutionApprovalAnswerChannel?.() === true)
					)
						return true;
					const source = answerSource();
					return source !== undefined && isWorkflowGateBridgingAskSource(this.session.getSessionId?.(), source);
				};
				// A submitting client may disconnect and a responder may reconnect while the
				// question is pending, so only a loss that outlasts the grace period ends it.
				const stopAnswerChannelWatch = gateEmitter.onGateAnswerChannelChanged?.(() => {
					if (hasAnswerChannel()) {
						clearTimeout(channelLossTimer);
						channelLossTimer = undefined;
						return;
					}
					channelLossTimer ??= setTimeout(() => {
						channelLossTimer = undefined;
						if (hasAnswerChannel()) return;
						answerChannelLost = true;
						revokeGate.abort();
					}, ASK_ANSWER_CHANNEL_RECONNECT_GRACE_MS);
				});
				try {
					// Recheck immediately before opening the gate: the channel might have been closed
					// between the initial workflow-gate availability check and this point.
					if (!gateEmitter.hasRemoteGateAnswerChannel?.()) {
						throw new ToolAbortError("Ask could not open: no active workflow-gate answer channel");
					}
					const gateAnswer = gateEmitter.emitGate(questionToGate(gateQuestion), {
						signal: signal ? AbortSignal.any([signal, revokeGate.signal]) : revokeGate.signal,
					});
					answer = await awaitAskAnswer(() => untilAborted(signal, gateAnswer));
				} catch (error) {
					revokeGate.abort();
					if (answerChannelLost) {
						throw new ToolAbortError("Ask could not continue: no active workflow-gate answer channel remained");
					}
					if (error instanceof Error && error.name === "AbortError") {
						throw new ToolAbortError("Ask input was cancelled");
					}
					throw error;
				} finally {
					stopAnswerChannelWatch?.();
					clearTimeout(channelLossTimer);
					stopGateObservation?.();
				}
				const decoded = gateAnswerToResult(gateQuestion, answer);
				const brokerOrigin =
					isExecutionApprovalQuestion && executionGateId
						? gateEmitter.resolutionOriginForGate?.(executionGateId)
						: undefined;
				const executionApprovalProvenance: ExecutionApprovalAnswerProvenance | undefined =
					brokerOrigin?.kind === "human_approval" && brokerOrigin.channel === "sdk"
						? "sdk-human-approval"
						: undefined;
				return {
					optionLabels: rawOptionLabels,
					selectedOptions: decoded.selectedOptions,
					customInput: decoded.customInput,
					clarificationQuestion: decoded.clarificationQuestion,
					executionGateId,
					executionPresentation,
					executionApprovalProvenance,
					navigation: undefined as NavigationControls | undefined,
					cancelled: false,
					timedOut: false,
				};
			};
			// Route headless asks through the SDK workflow-gate emitter; a connected
			// SDK responder supplies the durable answer instead of an interactive UI.
			const useWorkflowGate = shouldUseWorkflowGate();
			activeAskRoute = useWorkflowGate ? "workflow_gate" : "remote";
			if (gateEmitter && useWorkflowGate) {
				const executionPresentation = await captureApprovalPresentation();
				// Cancellation can land during an awaited preflight; never publish a gate
				// that would be revoked as soon as it opens. Re-check the selected answer
				// source too: a protocol bridge may have registered during the preflight.
				if (signal?.aborted) throw new ToolAbortError("Ask input was cancelled");
				if (shouldUseWorkflowGate()) return await emitWorkflowGate(executionPresentation);
				activeAskRoute = "remote";
			}
			try {
				const executionPresentation = await captureApprovalPresentation();
				// A protocol source that registered during the first preflight can be
				// disposed before the remote path uses it; a re-evaluation after this
				// await keeps the ask on the still-available durable gate, reusing the
				// already captured presentation instead of stranding headless callers.
				if (shouldUseWorkflowGate() && gateEmitter) {
					if (signal?.aborted) throw new ToolAbortError("Ask input was cancelled");
					return await emitWorkflowGate(executionPresentation);
				}
				if (isExecutionApprovalQuestion && !hasInteractiveUi)
					throw new ToolError(
						"Execution approval requires interactive UI or an authenticated human-approval responder.",
					);
				if (isExecutionApprovalQuestion)
					rawOptionLabels = withExecutionApprovalOptionLabel(
						q.options,
						approvalStageOf(q),
						executionPresentation,
					).map(o => o.label);
				const executionGateId: string | undefined = isExecutionApprovalQuestion
					? `interactive-${randomUUID()}`
					: undefined;
				const deepInterviewPrompt = formatDeepInterviewSelectorPrompt(q.question);
				const isDeepInterviewQuestion = deepInterviewPrompt !== null || q.deepInterview !== undefined;
				const baseDisplayQuestion = deepInterviewPrompt ?? q.question;
				const displayQuestion =
					emptyCustomAttempt > 0
						? `${baseDisplayQuestion}\n\n${EMPTY_CUSTOM_RETRY_MESSAGE} (attempt ${emptyCustomAttempt + 1} of ${MAX_EMPTY_CUSTOM_ATTEMPTS})`
						: baseDisplayQuestion;
				const shouldNumberOptions = isDeepInterviewQuestion || isDeepInterviewAskQuestion(q.question);
				const optionLabels = shouldNumberOptions ? numberOptionLabels(rawOptionLabels) : rawOptionLabels;
				const clarificationOptionLabel = shouldNumberOptions
					? formatNumberedOptionLabel(ASK_CLARIFICATION_OPTION, optionLabels.length + 1)
					: undefined;
				const otherOptionLabel = shouldNumberOptions
					? formatNumberedOptionLabel(OTHER_OPTION, optionLabels.length)
					: OTHER_OPTION;
				if (isExecutionApprovalQuestion)
					assertDistinctApprovalOptionLabels([
						...optionLabels,
						otherOptionLabel,
						...(clarificationOptionLabel ? [clarificationOptionLabel] : []),
					]);
				const remoteSelectorOptions = [
					...optionLabels,
					otherOptionLabel,
					...(clarificationOptionLabel ? [clarificationOptionLabel] : []),
				];
				const rawOptionByNumberedLabel =
					shouldNumberOptions && isExecutionApprovalQuestion
						? new Map(optionLabels.map((label, index) => [label, rawOptionLabels[index]!] as const))
						: undefined;
				const initialSelection =
					shouldNumberOptions && options?.previous
						? {
								...options.previous,
								selectedOptions: options.previous.selectedOptions.map(selected => {
									const rawIndex = rawOptionLabels.indexOf(selected);
									return rawIndex >= 0 ? (optionLabels[rawIndex] ?? selected) : selected;
								}),
							}
						: options?.previous;
				activeRemoteRequest = {
					question: displayQuestion,
					options: remoteSelectorOptions,
					interaction: "selector",
					...(recommended === undefined ? {} : { recommendedIndex: recommended }),
					...(q.requireExplicitAnswer !== true && timeout !== undefined && timeout !== null
						? { timeoutMs: timeout }
						: {}),
					...(clarificationOptionLabel ? { transitionCount: 2 } : { transitionCount: 1 }),
					multi: q.multi === true,
					selectedOptions: [...(initialSelection?.selectedOptions ?? [])],
					controls: askRemoteControls({
						multi: q.multi === true,
						questionIndex,
						questionCount: params.questions.length,
						selectedCount: initialSelection?.selectedOptions.length ?? 0,
						hasNonWhitespaceCustom: (initialSelection?.customInput?.trim().length ?? 0) > 0,
					}),
				};

				const {
					selectedOptions: displaySelectedOptions,
					customInput,
					clarificationQuestion,
					navigation,
					cancelled,
					timedOut,
				} = await askSingleQuestion(ui, displayQuestion, optionLabels, q.multi ?? false, {
					recommended,
					timeout: q.requireExplicitAnswer === true ? undefined : (timeout ?? undefined),
					signal,
					initialSelection,
					navigation: options?.navigation,
					scrollTitleRows: DEEP_INTERVIEW_SELECTOR_SCROLL_TITLE_ROWS,
					otherOptionLabel,
					autoSelectOnTimeout:
						q.requireExplicitAnswer !== true &&
						!intentContract(q.deepInterview) &&
						!intentReview(q.deepInterview) &&
						(q.workflowGate === undefined || q.workflowGate.kind === "question"),
					clarificationOptionLabel,
					executionPresentation,
					onRemoteState: state => {
						activeRemoteRequest = {
							question: displayQuestion,
							options: state.interaction === "selector" ? remoteSelectorOptions : [],
							interaction: state.interaction,
							...(state.interaction === "selector" && recommended !== undefined
								? { recommendedIndex: recommended }
								: {}),
							...(state.interaction === "selector" &&
							q.requireExplicitAnswer !== true &&
							timeout !== undefined &&
							timeout !== null
								? { timeoutMs: timeout }
								: {}),
							...(state.interaction === "selector"
								? clarificationOptionLabel
									? { transitionCount: 2 }
									: { transitionCount: 1 }
								: {}),
							multi: q.multi === true,
							selectedOptions: [...state.selectedOptions],
							controls:
								state.interaction === "selector"
									? askRemoteControls({
											multi: q.multi === true,
											questionIndex,
											questionCount: params.questions.length,
											selectedCount: state.selectedCount,
											hasNonWhitespaceCustom: state.hasNonWhitespaceCustom,
										})
									: [],
						};
					},
				});
				if (timedOut && q.requireExplicitAnswer === true) {
					await settleActiveRemote({ kind: "resolve_without_commit", reason: "timed_out" });
					context?.abort();
					throw new ToolAbortError("Ask timed out without an explicit user answer");
				}
				const selectedOptions = shouldNumberOptions
					? displaySelectedOptions.map(selected => {
							const rawOption = rawOptionByNumberedLabel?.get(selected);
							if (rawOption !== undefined) return rawOption;
							const displayIndex = optionLabels.indexOf(selected);
							return displayIndex >= 0 ? (rawOptionLabels[displayIndex] ?? selected) : selected;
						})
					: displaySelectedOptions;
				if ((isDeepInterviewQuestion || isDeepInterviewAskQuestion(q.question)) && customInput !== undefined)
					assertDeepInterviewInputWithinLimit(customInput, MAX_USER_RESPONSE_LENGTH, "user_response");
				if (activeRemoteReceipt) {
					const settlement: AskSettlement =
						clarificationQuestion !== undefined
							? { kind: "resolve_without_commit", reason: "clarification_submitted" }
							: customInput !== undefined && customInput.trim().length === 0
								? { kind: "invalid", reason: "empty_custom" }
								: cancelled
									? { kind: "resolve_without_commit", reason: "cancelled" }
									: timedOut
										? { kind: "resolve_without_commit", reason: "timed_out" }
										: navigation === "back"
											? { kind: "resolve_without_commit", reason: "back_navigation" }
											: navigation === "forward" &&
													selectedOptions.length === 0 &&
													(customInput === undefined || customInput.trim().length === 0)
												? { kind: "resolve_without_commit", reason: "empty_navigation" }
												: selectedOptions.length > 0 || (customInput?.trim().length ?? 0) > 0
													? { kind: "commit" }
													: { kind: "resolve_without_commit", reason: "cancelled" };
					await settleActiveRemote(settlement);
					activeRemoteRequest = undefined;
					if (settlement.kind === "invalid") {
						if (emptyCustomAttempt + 1 >= MAX_EMPTY_CUSTOM_ATTEMPTS) {
							return {
								optionLabels: rawOptionLabels,
								selectedOptions: [] as string[],
								customInput: undefined,
								clarificationQuestion: undefined,
								navigation: undefined,
								cancelled: true,
								timedOut: false,
							};
						}
						// A remote source may resolve synchronously. Yield to a timer queue
						// between retries so repeated invalid answers cannot starve the
						// event loop indefinitely.
						await Bun.sleep(1);
						return askQuestion(q, {
							...options,
							emptyCustomAttempt: emptyCustomAttempt + 1,
						});
					}
				}
				activeRemoteRequest = undefined;
				return {
					optionLabels: rawOptionLabels,
					selectedOptions,
					customInput,
					clarificationQuestion,
					executionGateId,
					executionPresentation,
					executionApprovalProvenance:
						isExecutionApprovalQuestion && hasInteractiveUi ? ("interactive-ui" as const) : undefined,
					navigation,
					cancelled,
					timedOut,
				};
			} catch (error) {
				await settleActiveRemote(
					error instanceof Error && error.message.includes("exceeds max length")
						? { kind: "invalid", reason: "invalid_structured_answer" }
						: {
								kind: "resolve_without_commit",
								reason: error instanceof Error && error.name === "AbortError" ? "aborted" : "exception",
							},
				);
				activeRemoteRequest = undefined;
				if (error instanceof Error && error.name === "AbortError") {
					throw new ToolAbortError("Ask input was cancelled");
				}
				throw error;
			}
		};

		if (params.questions.length === 1) {
			const [q] = params.questions;
			// Compare the displayed decision, selection mode, and ordered selector labels,
			// not regenerated ids, raw label numbering, or scoring metadata. The interview
			// generation keeps a deliberate reset from inheriting an old Other guard.
			const isInterviewQuestion = Boolean(q.deepInterview || isDeepInterviewAskQuestion(q.question));
			let interviewKey: string | undefined;
			if (isInterviewQuestion) {
				const sessionId = this.session.getSessionId?.();
				const selectorLabels = numberOptionLabels(q.options.map(o => o.label));
				const standingExitScorePercent = interviewStandingExitScorePercent(q);
				const guardScope = await readDeepInterviewGuardScope(this.session.cwd, sessionId);
				// Key on the prompt the selected answer path publishes: the interactive/
				// remote selector renders the parsed decision prompt, while the headless
				// workflow gate publishes the raw question (including any lead-in text).
				const guardPrompt = shouldUseWorkflowGate()
					? normalizeInterviewGatePrompt(q.question)
					: (formatDeepInterviewSelectorPrompt(q.question, { includeAmbiguity: false }) ?? q.question).trim();
				interviewKey = JSON.stringify([
					sessionId,
					guardScope.stateRoot,
					guardScope.generation,
					guardPrompt,
					q.multi === true,
					selectorLabels.map((label, index) =>
						normalizeInterviewOptionLabel(label, index, selectorLabels.length, standingExitScorePercent),
					),
				]);
			}
			const assertInterviewNotRepeated = () => {
				if (interviewKey && this.#interviewOtherKeys.has(interviewKey)) {
					throw new ToolError(
						"The user replied via Other. Address their question or correction, then rephrase the decision instead of repeating the same interview prompt. Only a listed confirmation can approve intent.",
					);
				}
			};
			assertInterviewNotRepeated();
			if (interviewKey && this.#interviewAsksInFlight.has(interviewKey)) {
				throw new ToolError(
					"An identical interview prompt is already open. Wait for its answer before repeating it.",
				);
			}
			if (interviewKey) this.#interviewAsksInFlight.add(interviewKey);
			try {
				const handoffState = await this.#captureAutoresearchHandoffState(q);
				const {
					optionLabels,
					selectedOptions,
					customInput,
					clarificationQuestion,
					executionGateId,
					executionPresentation,
					executionApprovalProvenance,
					cancelled,
					timedOut,
				} = await askQuestion(q);

				if (
					!timedOut &&
					(cancelled ||
						(selectedOptions.length === 0 && customInput === undefined && clarificationQuestion === undefined))
				) {
					context?.abort();
					throw new ToolAbortError("Ask tool was cancelled by the user");
				}
				assertInterviewNotRepeated();
				// An ordinary ask keeps the `ask.timeout` auto-selection as its result. A
				// human-blocked ask exists to get the user's own answer, so there a timeout
				// is no answer: nothing is recorded as a round or reported as a selection.
				const unanswered = timedOut && context?.isHumanBlockedAsk === true;
				if (
					clarificationQuestion === undefined &&
					!unanswered &&
					!(timedOut && (intentContract(q.deepInterview) || intentReview(q.deepInterview)))
				) {
					await this.#recordDeepInterviewRound(q, selectedOptions, customInput);
				}
				await this.#recordDeepInterviewExecutionApproval(
					q,
					selectedOptions,
					customInput,
					_toolCallId,
					executionGateId,
					executionPresentation,
					executionApprovalProvenance,
				);
				await this.#recordAutoresearchHandoffChoice(q, selectedOptions, customInput, {
					timedOut,
					clarificationQuestion,
					openedState: handoffState,
				});
				if (interviewKey && customInput?.trim() && !timedOut) {
					this.#interviewOtherKeys.add(interviewKey);
				}
				const details: AskToolDetails = {
					question: q.question,
					options: optionLabels,
					multi: q.multi ?? false,
					selectedOptions,
					customInput,
					clarificationQuestion,
					...(timedOut ? { timedOut: true } : {}),
				};

				const responseParts: string[] = [];
				if (clarificationQuestion !== undefined) {
					responseParts.push(
						clarificationQuestion.includes("\n")
							? `User asked a clarification question about the choices:\n${clarificationQuestion
									.split("\n")
									.map(line => `  ${line}`)
									.join("\n")}`
							: `User asked a clarification question about the choices: ${clarificationQuestion}`,
					);
				}
				if (selectedOptions.length > 0 && !unanswered) {
					responseParts.push(
						q.multi ? `User selected: ${selectedOptions.join(", ")}` : `User selected: ${selectedOptions[0]}`,
					);
				}
				if (customInput !== undefined) {
					responseParts.push(
						customInput.includes("\n")
							? `User provided custom input:\n${customInput
									.split("\n")
									.map(line => `  ${line}`)
									.join("\n")}`
							: `User provided custom input: ${customInput}`,
					);
				}
				const responseText =
					responseParts.length > 0
						? responseParts.join("\n")
						: unanswered
							? "Ask timed out without user response"
							: "User cancelled the selection";

				return { content: [{ type: "text" as const, text: responseText }], details };
			} finally {
				if (interviewKey) this.#interviewAsksInFlight.delete(interviewKey);
			}
		}

		const resultsByIndex: Array<QuestionResult | undefined> = Array.from({ length: params.questions.length });
		const executionGateIdsByIndex: Array<string | undefined> = Array.from({ length: params.questions.length });
		const executionPresentationsByIndex: Array<ExecutionApprovalPresentation | undefined> = Array.from({
			length: params.questions.length,
		});
		const executionProvenancesByIndex: Array<ExecutionApprovalAnswerProvenance | undefined> = Array.from({
			length: params.questions.length,
		});
		let questionIndex = 0;
		while (questionIndex < params.questions.length) {
			const q = params.questions[questionIndex]!;
			const handoffState = await this.#captureAutoresearchHandoffState(q);
			const previous = resultsByIndex[questionIndex];
			const navigation: NavigationControls = {
				allowBack: questionIndex > 0,
				allowForward: true,
				progressText: `${questionIndex + 1}/${params.questions.length}`,
			};
			const {
				optionLabels,
				selectedOptions,
				customInput,
				clarificationQuestion,
				executionGateId,
				executionPresentation,
				executionApprovalProvenance,
				navigation: navAction,
				cancelled,
				timedOut,
			} = await askQuestion(q, { previous, navigation });

			if (cancelled && !timedOut) {
				context?.abort();
				throw new ToolAbortError("Ask tool was cancelled by the user");
			}

			resultsByIndex[questionIndex] = {
				id: q.id,
				question: q.question,
				options: optionLabels,
				multi: q.multi ?? false,
				selectedOptions,
				customInput,
				clarificationQuestion,
			};
			executionGateIdsByIndex[questionIndex] = executionGateId;
			executionPresentationsByIndex[questionIndex] = executionPresentation;
			executionProvenancesByIndex[questionIndex] = executionApprovalProvenance;

			if (
				clarificationQuestion === undefined &&
				!(timedOut && (intentContract(q.deepInterview) || intentReview(q.deepInterview)))
			) {
				await this.#recordDeepInterviewRound(q, selectedOptions, customInput);
			}
			await this.#recordAutoresearchHandoffChoice(q, selectedOptions, customInput, {
				timedOut,
				clarificationQuestion,
				openedState: handoffState,
			});

			if (navAction === "back") {
				questionIndex = Math.max(0, questionIndex - 1);
				continue;
			}
			questionIndex += 1;
		}

		const results = resultsByIndex.map((result, index) => {
			if (result) return result;
			const q = params.questions[index]!;
			return {
				id: q.id,
				question: q.question,
				options: q.options.map(o => o.label),
				multi: q.multi ?? false,
				selectedOptions: [],
			};
		});

		const details: AskToolDetails = { results };
		for (const [index, result] of results.entries())
			await this.#recordDeepInterviewExecutionApproval(
				params.questions[index]!,
				result.selectedOptions,
				result.customInput,
				_toolCallId,
				executionGateIdsByIndex[index],
				executionPresentationsByIndex[index],
				executionProvenancesByIndex[index],
			);
		const responseLines = results.map(formatQuestionResult);
		const responseText = `User answers:\n${responseLines.join("\n")}`;

		return { content: [{ type: "text" as const, text: responseText }], details };
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface AskRenderArgs {
	question?: string;
	options?: Array<{ label: string }>;
	multi?: boolean;
	questions?: Array<{
		id: string;
		question: string;
		options: Array<{ label: string }>;
		multi?: boolean;
	}>;
}

/** Render custom input as a single block with continuation lines (not one entry per line) */
function renderCustomInput(
	uiTheme: Theme,
	prefix: string,
	customInput: string,
	isLastEntry: boolean,
	includeLeadingNewline = true,
): string {
	const lines = customInput.split("\n");
	const branch = isLastEntry ? uiTheme.tree.last : uiTheme.tree.branch;
	const firstLine = lines[0] ?? "";
	let text = `${includeLeadingNewline ? "\n" : ""}${prefix}${uiTheme.fg("dim", branch)} ${uiTheme.styledSymbol("status.success", "success")} ${uiTheme.fg("toolOutput", firstLine)}`;
	const continuationIndent = isLastEntry ? "   " : `${uiTheme.fg("dim", uiTheme.tree.vertical)}  `;
	for (let i = 1; i < lines.length; i++) {
		text += `\n${prefix}${continuationIndent}   ${uiTheme.fg("toolOutput", lines[i])}`;
	}
	return text;
}

interface RenderOptionListEntry {
	prefix: string;
	label: string;
}

class AskOptionList implements Component {
	constructor(private readonly entries: RenderOptionListEntry[]) {}

	render(width: number): string[] {
		const lines: string[] = [];
		for (const entry of this.entries) {
			const prefixWidth = visibleWidth(entry.prefix);
			const availableWidth = Math.max(1, width - prefixWidth);
			const wrapped = wrapTextWithAnsi(entry.label, availableWidth);
			const continuation = " ".repeat(prefixWidth);
			for (let i = 0; i < wrapped.length; i++) {
				lines.push(`${i === 0 ? entry.prefix : continuation}${wrapped[i]}`);
			}
		}
		return lines;
	}

	invalidate(): void {}
}

export const askToolRenderer = {
	renderCall(args: AskRenderArgs, _options: RenderResultOptions, uiTheme: Theme): Component {
		const label = formatTitle("Ask", uiTheme);
		const mdTheme = getMarkdownTheme();
		const accentStyle = { color: (t: string) => uiTheme.fg("accent", t) };

		// Multi-part questions
		if (args.questions && args.questions.length > 0) {
			const container = new Container();
			container.addChild(new Text(`${label} ${uiTheme.fg("muted", `${args.questions.length} questions`)}`, 0, 0));

			for (let i = 0; i < args.questions.length; i++) {
				const q = args.questions[i];
				const isLastQ = i === args.questions.length - 1;
				const qBranch = isLastQ ? uiTheme.tree.last : uiTheme.tree.branch;
				const continuation = isLastQ ? " " : uiTheme.tree.vertical;

				const meta: string[] = [];
				if (q.multi) meta.push("multi");
				if (q.options?.length) meta.push(`options:${q.options.length}`);
				const metaStr = meta.length > 0 ? uiTheme.fg("dim", ` · ${meta.join(" · ")}`) : "";

				container.addChild(
					new Text(` ${uiTheme.fg("dim", qBranch)} ${uiTheme.fg("dim", `[${q.id}]`)}${metaStr}`, 0, 0),
				);
				const deepInterviewQuestion = renderDeepInterviewAskQuestion(q.question, uiTheme);
				container.addChild(deepInterviewQuestion ?? new Markdown(q.question, 3, 0, mdTheme, accentStyle));

				const qOptions = q.options;
				if (qOptions?.length) {
					const entries = qOptions.map((opt, j) => {
						const isLastOpt = j === qOptions.length - 1;
						const optBranch = isLastOpt ? uiTheme.tree.last : uiTheme.tree.branch;
						const shouldNumberOption = deepInterviewQuestion !== null || isDeepInterviewAskQuestion(q.question);
						const displayLabel = shouldNumberOption ? formatNumberedOptionLabel(opt.label, j) : opt.label;
						const optLabel = renderInlineMarkdown(displayLabel, mdTheme, t => uiTheme.fg("muted", t));
						return {
							prefix: ` ${uiTheme.fg("dim", continuation)}   ${uiTheme.fg("dim", optBranch)} ${uiTheme.fg("dim", uiTheme.checkbox.unchecked)} `,
							label: optLabel,
						};
					});
					container.addChild(new AskOptionList(entries));
				}
			}
			return container;
		}

		// Single question
		if (!args.question) {
			return new Text(formatErrorMessage("No question provided", uiTheme), 0, 0);
		}
		const question = args.question;

		const container = new Container();
		const meta: string[] = [];
		if (args.multi) meta.push("multi");
		if (args.options?.length) meta.push(`options:${args.options.length}`);
		container.addChild(new Text(`${label}${formatMeta(meta, uiTheme)}`, 0, 0));
		const deepInterviewQuestion = renderDeepInterviewAskQuestion(question, uiTheme);
		container.addChild(deepInterviewQuestion ?? new Markdown(question, 1, 0, mdTheme, accentStyle));

		const options = args.options;
		if (options?.length) {
			const entries = options.map((opt, i) => {
				const isLast = i === options.length - 1;
				const branch = isLast ? uiTheme.tree.last : uiTheme.tree.branch;
				const shouldNumberOption = deepInterviewQuestion !== null || isDeepInterviewAskQuestion(question);
				const displayLabel = shouldNumberOption ? formatNumberedOptionLabel(opt.label, i) : opt.label;
				const optLabel = renderInlineMarkdown(displayLabel, mdTheme, t => uiTheme.fg("muted", t));
				return {
					prefix: ` ${uiTheme.fg("dim", branch)} ${uiTheme.fg("dim", uiTheme.checkbox.unchecked)} `,
					label: optLabel,
				};
			});
			container.addChild(new AskOptionList(entries));
		}

		return container;
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: AskToolDetails },
		_options: RenderResultOptions,
		uiTheme: Theme,
	): Component {
		const { details } = result;
		const mdTheme = getMarkdownTheme();
		const accentStyle = { color: (t: string) => uiTheme.fg("accent", t) };

		if (!details) {
			const txt = result.content[0];
			const fallback = txt?.type === "text" && txt.text ? txt.text : "";
			const header = renderStatusLine({ icon: "warning", title: "Ask" }, uiTheme);
			return new Text(`${header}\n${uiTheme.fg("dim", fallback)}`, 0, 0);
		}

		// Multi-part results
		if (details.results && details.results.length > 0) {
			const hasAnySelection = details.results.some(
				r =>
					r.clarificationQuestion !== undefined ||
					r.customInput !== undefined ||
					(r.selectedOptions && r.selectedOptions.length > 0),
			);
			const header = renderStatusLine(
				{
					icon: hasAnySelection ? "success" : "warning",
					title: "Ask",
					meta: [`${details.results.length} questions`],
				},
				uiTheme,
			);
			const container = new Container();
			container.addChild(new Text(header, 0, 0));

			for (let i = 0; i < details.results.length; i++) {
				const r = details.results[i];
				const isLastQuestion = i === details.results.length - 1;
				const branch = isLastQuestion ? uiTheme.tree.last : uiTheme.tree.branch;
				const continuation = isLastQuestion ? "   " : `${uiTheme.fg("dim", uiTheme.tree.vertical)}  `;
				const hasSelection =
					r.clarificationQuestion !== undefined || r.customInput !== undefined || r.selectedOptions.length > 0;
				const statusIcon = hasSelection
					? uiTheme.styledSymbol("status.success", "success")
					: uiTheme.styledSymbol("status.warning", "warning");

				container.addChild(
					new Text(` ${uiTheme.fg("dim", branch)} ${statusIcon} ${uiTheme.fg("dim", `[${r.id}]`)}`, 0, 0),
				);
				container.addChild(
					renderDeepInterviewAskQuestion(r.question, uiTheme) ??
						new Markdown(r.question, 3, 0, mdTheme, accentStyle),
				);

				const answerLines: string[] = [];
				for (let j = 0; j < r.selectedOptions.length; j++) {
					const isLast =
						j === r.selectedOptions.length - 1 &&
						r.customInput === undefined &&
						r.clarificationQuestion === undefined;
					const optBranch = isLast ? uiTheme.tree.last : uiTheme.tree.branch;
					const selectedLabel = renderInlineMarkdown(r.selectedOptions[j], mdTheme, t =>
						uiTheme.fg("toolOutput", t),
					);
					answerLines.push(
						`${continuation}${uiTheme.fg("dim", optBranch)} ${uiTheme.fg("success", uiTheme.checkbox.checked)} ${selectedLabel}`,
					);
				}
				if (answerLines.length > 0) {
					container.addChild(new Text(answerLines.join("\n"), 0, 0));
				}
				if (r.customInput !== undefined) {
					container.addChild(new Text(renderCustomInput(uiTheme, continuation, r.customInput, true, false), 0, 0));
				} else if (r.clarificationQuestion !== undefined) {
					container.addChild(
						new Text(
							renderCustomInput(uiTheme, continuation, `Clarification: ${r.clarificationQuestion}`, true, false),
							0,
							0,
						),
					);
				} else if (r.selectedOptions.length === 0) {
					container.addChild(
						new Text(
							`${continuation}${uiTheme.fg("dim", uiTheme.tree.last)} ${uiTheme.styledSymbol("status.warning", "warning")} ${uiTheme.fg("warning", "Cancelled")}`,
							0,
							0,
						),
					);
				}
			}
			return container;
		}

		// Single question result
		if (!details.question) {
			const txt = result.content[0];
			const fallback = txt?.type === "text" && txt.text ? txt.text : "";
			return new Text(fallback, 0, 0);
		}

		const hasSelection =
			details.clarificationQuestion !== undefined ||
			details.customInput !== undefined ||
			(details.selectedOptions && details.selectedOptions.length > 0);
		const header = renderStatusLine({ icon: hasSelection ? "success" : "warning", title: "Ask" }, uiTheme);
		const container = new Container();
		container.addChild(new Text(header, 0, 0));
		container.addChild(
			renderDeepInterviewAskQuestion(details.question, uiTheme) ??
				new Markdown(details.question, 1, 0, mdTheme, accentStyle),
		);

		const answerLines: string[] = [];
		if (details.selectedOptions && details.selectedOptions.length > 0) {
			for (let i = 0; i < details.selectedOptions.length; i++) {
				const isLast =
					i === details.selectedOptions.length - 1 &&
					details.customInput === undefined &&
					details.clarificationQuestion === undefined;
				const branch = isLast ? uiTheme.tree.last : uiTheme.tree.branch;
				const selectedLabel = renderInlineMarkdown(details.selectedOptions[i], mdTheme, t =>
					uiTheme.fg("toolOutput", t),
				);
				answerLines.push(
					` ${uiTheme.fg("dim", branch)} ${uiTheme.fg("success", uiTheme.checkbox.checked)} ${selectedLabel}`,
				);
			}
		}
		if (answerLines.length > 0) {
			container.addChild(new Text(answerLines.join("\n"), 0, 0));
		}
		if (details.customInput !== undefined) {
			container.addChild(new Text(renderCustomInput(uiTheme, " ", details.customInput, true, false), 0, 0));
		} else if (details.clarificationQuestion !== undefined) {
			container.addChild(
				new Text(
					renderCustomInput(uiTheme, " ", `Clarification: ${details.clarificationQuestion}`, true, false),
					0,
					0,
				),
			);
		} else if (!details.selectedOptions || details.selectedOptions.length === 0) {
			container.addChild(
				new Text(
					` ${uiTheme.fg("dim", uiTheme.tree.last)} ${uiTheme.styledSymbol("status.warning", "warning")} ${uiTheme.fg("warning", "Cancelled")}`,
					0,
					0,
				),
			);
		}

		return container;
	},
};
