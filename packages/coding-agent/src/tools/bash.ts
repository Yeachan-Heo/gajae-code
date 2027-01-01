import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import type { DecisionCredentialStore } from "@gajae-code/ai/decision-client";
import { search } from "@gajae-code/natives";
import type { Component } from "@gajae-code/tui";
import { getKeybindings, ImageProtocol, TERMINAL, Text, visibleWidth } from "@gajae-code/tui";
import { getProjectDir, getTrustedHomeDir, isEnoent, logger, prompt } from "@gajae-code/utils";
import { projectSafeSpawnEnv, stripProjectSpawnHooks } from "@gajae-code/utils/shell-config";
import * as z from "zod/v4";
import { type AsyncJob, AsyncJobManager, type FoldReason } from "../async";
import { rememberAsyncOutputNotice } from "../async/result-formatting";
import type { Settings } from "../config/settings";
import { type BashArtifactSaveResult, type BashResult, executeBash, shapeBashWithGill } from "../exec/bash-executor";
import { createMaskedStreamBatcher } from "../exec/masked-stream-batcher";
import { NON_INTERACTIVE_ENV } from "../exec/non-interactive-env";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import {
	createOutboundRedactor,
	createOutboundRedactorFromSnapshot,
	gillConfigProof,
	gillTriggerBytes,
	isJsonProtocolText,
	loadOutboundSecretSnapshot,
	mergeOutboundSecretSnapshots,
	type OutboundSecretSnapshot,
	resolveGillConfig,
	resolveGillDecisionConfig,
} from "../gill/config";
import { buildGillCallContext } from "../gill/context";
import { buildExhaustiveProjection } from "../gill/exhaustive";
import { isExhaustiveRequest } from "../gill/intent";
import { GILL_SEARCH_TERMS_FIELD, gillSearchTermsSchema } from "../gill/schema";
import { gillGeneratedOutputNoticeDetails } from "../gill/shape";
import type { GillCallContext, GillDecisionMeta, GillSkipReason } from "../gill/types";
import { withheldGillDecision } from "../gill/withheld";
import { buildGjcRuntimeSessionEnv, GJC_SKIP_PROJECT_SETTINGS_ENV } from "../gjc-runtime/goal-mode-request";
import {
	MANAGED_OWNER_PREDECESSOR_GENERATION_ENV,
	MANAGED_OWNER_PREDECESSOR_INCARNATION_ENV,
	MANAGED_OWNER_PREDECESSOR_RUN_ID_ENV,
	MANAGED_OWNER_PREDECESSOR_TOKEN_ENV,
	MANAGED_OWNER_TRANSCRIPT_PATH_ENV,
} from "../gjc-runtime/managed-owner-admission";
import {
	MANAGED_OWNER_CHILD_TOKEN_ENV,
	MANAGED_OWNER_GENERATION_ENV,
	MANAGED_OWNER_INCARNATION_ENV,
	MANAGED_OWNER_LAUNCH_BASELINE_ENV,
	MANAGED_OWNER_REDACT_COMMAND_ENV,
	MANAGED_OWNER_RUN_ID_ENV,
	MANAGED_OWNER_STATE_DIR_ENV,
} from "../gjc-runtime/managed-owner-supervisor";
import {
	GJC_RALPLAN_ARTIFACT_ENV,
	GJC_RESTRICTED_ROLE_AGENT_BASH_ENV,
} from "../gjc-runtime/restricted-role-agent-bash";
import { GJC_TMUX_OWNER_SERVER_KEY_ENV } from "../gjc-runtime/session-state-sidecar";
import { GJC_TMUX_LAUNCHED_ENV } from "../gjc-runtime/windows-powershell-command";
import { InternalUrlRouter, type LocalProtocolOptions } from "../internal-urls";
import { truncateToVisualLines } from "../modes/components/visual-truncate";
import { highlightCode, type Theme } from "../modes/theme/theme";
import bashDescription from "../prompts/tools/bash.md" with { type: "text" };
import { MASTER_OWNER_SESSION_ENV } from "../sdk/broker/session-scope";
import { renderSpawnTable, runSdkSpawn, type SdkSpawnArgs } from "../sdk/cli/master-cli";
import type {
	ClientBridgeTerminalExitStatus,
	ClientBridgeTerminalHandle,
	ClientBridgeTerminalOutput,
} from "../session/client-bridge";
import type { FoldAdapter } from "../session/fold-coordinator";
import type { SessionArtifactPublication } from "../session/session-manager";
import {
	activeOutputRedactionFailed,
	activeOutputRedactor,
	activeOutputSecretSnapshot,
	awaitBoundedArtifactOperation,
	boundArtifactSaveDiagnostic,
	DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS,
	DEFAULT_ARTIFACT_MAX_BYTES,
	MatchSourceBudget,
	maskActiveSecretsForArtifact,
	ORIGINAL_ARTIFACT_UNAVAILABLE,
	OutputSink,
	type OutputSummary,
	type OutputView,
	TailBuffer,
	type TerminalArtifactPublisher,
	type TerminalArtifactPublishResult,
	truncateHeadBytes,
	truncateTailBytes,
} from "../session/streaming-output";
import {
	lookupOwnedRegistration,
	registerOwnedIfLineaged,
	unregisterOwnedRegistration,
} from "../session/terminal-abort";
import { renderStatusLine } from "../tui";
import { CachedOutputBlock, getOutputBlockContentWidth } from "../tui/output-block";
import { truncateToWidth } from "../tui/utils";
import { getSixelLineMask } from "../utils/sixel";
import type { ToolSession } from ".";
import { captureToolArtifactOwner } from "./artifact-owner";
import { AwaitingInputDetector, type AwaitingInputSignal } from "./awaiting-input";
import {
	checkBashAllowedPrefixes,
	normalizeReadOnlyBashCommand,
	normalizeWorkflowBashCommand,
} from "./bash-allowed-prefixes";
import { applyBashFixups } from "./bash-command-fixup";
import { type BashInteractiveResult, runInteractiveBashPty } from "./bash-interactive";
import { checkBashInterception } from "./bash-interceptor";
import { runBashPreflight } from "./bash-preflight";
import { canUseInteractiveBashPty } from "./bash-pty-selection";
import { expandInternalUrls, type InternalUrlExpansionOptions } from "./bash-skill-urls";
import { longSleepAdvisory } from "./bash-sleep-advisory";
import { checkComposerBashPolicy } from "./composer-bash-policy";
import {
	bashArtifactSaveFailureNotice,
	exhaustivePageableTruncationOptions,
	formatArtifactReference,
	formatOutputNotice,
	formatStyledTruncationWarning,
	gillShapedTruncationMeta,
	type OutputMeta,
	OutputMetaBuilder,
	redactCompletionText,
	resolveBashOutputSinkHeadBytes,
	resolveBashOutputSinkTailBytes,
	resolveGillExhaustiveMaxInlineBytes,
	stripOutputNotice,
} from "./output-meta";
import { pathKindInsideActiveWorkspace, resolveToCwd, runWithWorkspaceConfine } from "./path-utils";
import { formatToolWorkingDirectory, replaceTabs } from "./render-utils";
import { assertCwdInsideWorkspace } from "./restricted-cwd";
import { steerFoldReasonLine, watchSteerForFold } from "./steer-fold";
import { checkTmuxSelfInjection } from "./tmux-self-injection-guard";
import { renderError, ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";
import { directoryEscapesWorkspace, WorkspaceConfinement } from "./workspace-confine";

export { STEER_FOLD_GRACE_MS, steerFoldReasonLine } from "./steer-fold";

function sliceTextAfterUtf8ByteOffset(text: string, offsetBytes: number): string {
	if (offsetBytes <= 0) return text;
	let consumed = 0;
	let index = 0;
	while (index < text.length && consumed < offsetBytes) {
		const codePoint = text.codePointAt(index);
		if (codePoint === undefined) break;
		consumed += Buffer.byteLength(String.fromCodePoint(codePoint), "utf8");
		index += codePoint > 0xffff ? 2 : 1;
	}
	return text.slice(index);
}

import { clampTimeout, TOOL_TIMEOUTS } from "./tool-timeouts";

export const BASH_DEFAULT_PREVIEW_LINES = 10;
const BASH_ERROR_MAX_BYTES = 4096;
const BASH_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MASTER_CAPABILITY_ENV = "GJC_MASTER_CAPABILITY";
// Managed-owner env vars that must be scrubbed from child processes.
// Exported for testing the env scrubbing behavior.
export const MANAGED_OWNER_BASH_ENV = [
	MANAGED_OWNER_STATE_DIR_ENV,
	MANAGED_OWNER_GENERATION_ENV,
	MANAGED_OWNER_RUN_ID_ENV,
	MANAGED_OWNER_INCARNATION_ENV,
	MANAGED_OWNER_LAUNCH_BASELINE_ENV,
	MANAGED_OWNER_CHILD_TOKEN_ENV,
	MANAGED_OWNER_REDACT_COMMAND_ENV,
	MANAGED_OWNER_PREDECESSOR_TOKEN_ENV,
	MANAGED_OWNER_PREDECESSOR_GENERATION_ENV,
	MANAGED_OWNER_PREDECESSOR_RUN_ID_ENV,
	MANAGED_OWNER_PREDECESSOR_INCARNATION_ENV,
	MANAGED_OWNER_TRANSCRIPT_PATH_ENV,
	// The rest of the tmux-owner tuple (tmux-sessions.ts managedEnvironment): leaving
	// either behind makes ownerTerminalContextFromEnvironment() report "invalid" in a
	// nested gjc, because a server key or GJC_TMUX_LAUNCHED=1 without generation/state
	// dir is an incomplete owner context.
	GJC_TMUX_OWNER_SERVER_KEY_ENV,
	GJC_TMUX_LAUNCHED_ENV,
] as const;

const COORDINATOR_ONLY_BASH_ENV = [
	"GJC_COORDINATOR_SESSION_STATE_FILE",
	"GJC_COORDINATOR_SESSION_ID",
	"GJC_COORDINATOR_SESSION_BRANCH",
	"GJC_COORDINATOR_SESSION_LAUNCH_ID",
	"GJC_COORDINATOR_SESSION_READINESS_FILE",
	"GJC_COORDINATOR_SIDECAR_SIGNATURE_REQUIRED",
	"GJC_COORDINATOR_SIDECAR_KEY_ID",
	// A lifecycle child carries this marker. A bash child that still has it adopts
	// GJC_SESSION_ID as its header id (lifecyclePreallocatedSessionId).
	"GJC_LIFECYCLE_REQUEST_ID",
	// Managed-owner env family from managed-owner-supervisor.ts and managed-owner-admission.ts
	...MANAGED_OWNER_BASH_ENV,
] as const;
const DEFAULT_AUTO_BACKGROUND_THRESHOLD_MS = 60_000;
const ACP_RELEASE_TIMEOUT_MS = 1_000;
// Output views need a bounded client capture. Keep the ACP retention cap equal to GJC's
// match-search window and artifact hard cap instead of requesting an unbounded snapshot.
const ACP_OUTPUT_VIEW_BYTE_LIMIT = DEFAULT_ARTIFACT_MAX_BYTES;
const READ_ONLY_BASH_ENV: Record<string, string> = {
	GREP_OPTIONS: "",
	GREP_COLOR: "",
	GREP_COLORS: "",
	RIPGREP_CONFIG_PATH: "",
};

export type BashOriginalArtifactSaveResult = BashArtifactSaveResult;

function failedArtifactSaveDiagnostic(diagnostic: string): string {
	return diagnostic.startsWith("failed:") || diagnostic.startsWith("unavailable:")
		? diagnostic
		: `failed: ${diagnostic}`;
}

function summarizeOriginalArtifactSave(
	artifactId: string,
	originalText: string,
): Extract<BashOriginalArtifactSaveResult, { status: "saved" }> {
	const originalBytes = Buffer.byteLength(originalText, "utf-8");
	if (originalBytes <= DEFAULT_ARTIFACT_MAX_BYTES) {
		return { status: "saved", artifactId, complete: true };
	}
	const retainedBytes = truncateHeadBytes(originalText, DEFAULT_ARTIFACT_MAX_BYTES).bytes;
	return {
		status: "saved",
		artifactId,
		complete: false,
		omittedBytes: originalBytes - retainedBytes,
	};
}

function artifactSaveResultNotice(
	result: BashOriginalArtifactSaveResult,
	hasAlternateCompleteArtifact = false,
): string | undefined {
	if (result.status === "failed") return bashArtifactSaveFailureNotice(result.diagnostic);
	if (result.status === "unavailable" && !hasAlternateCompleteArtifact) {
		return `Bash output artifact unavailable: ${ORIGINAL_ARTIFACT_UNAVAILABLE}`;
	}
	return undefined;
}

function artifactTruncatedBytesForResult(result: BashResult | BashInteractiveResult): number | undefined {
	const bytes = (result as OutputSummary).artifactTruncatedBytes;
	return typeof bytes === "number" && bytes > 0 ? bytes : undefined;
}

function artifactReferenceForResult(result: BashResult | BashInteractiveResult): string | undefined {
	return result.artifactId
		? formatArtifactReference(result.artifactId, artifactTruncatedBytesForResult(result))
		: undefined;
}

function rawArtifactReferenceForSavedResult(
	result: Extract<BashOriginalArtifactSaveResult, { status: "saved" }>,
): string {
	return result.complete
		? `artifact://${result.artifactId}`
		: formatArtifactReference(result.artifactId, result.omittedBytes);
}

function appendRawArtifactFooter(
	summary: OutputSummary,
	result: Extract<BashOriginalArtifactSaveResult, { status: "saved" }>,
): void {
	summary.artifactId = result.artifactId;
	if (!result.complete) summary.artifactTruncatedBytes = result.omittedBytes;
	const separator = summary.output.endsWith("\n") ? "" : "\n";
	summary.output = `${summary.output}${separator}[raw output: ${rawArtifactReferenceForSavedResult(result)}]`;
}

function artifactReferenceIsReachable(text: string, result: BashResult | BashInteractiveResult): boolean {
	if (!result.artifactId || !text.includes(`artifact://${result.artifactId}`)) return false;
	const artifactTruncatedBytes = artifactTruncatedBytesForResult(result);
	return (
		artifactTruncatedBytes === undefined ||
		text.includes(formatArtifactReference(result.artifactId, artifactTruncatedBytes))
	);
}

const LEADING_CD_PATTERN =
	/^cd[ \t]+(?:"([^"\n\r$`\\]*)"|'([^'\n\r]*)'|((?:[^\s;&|<>()$`"'\\*?[]|\\[^\n\r])+))[ \t]*&&[ \t]*/;

/**
 * Lift a leading `cd <dir> &&` into the tool cwd only when `<dir>` is exactly
 * one shell word. Anything else (`cd dir 2>/dev/null && …`, `cd ~ ; cmd && …`)
 * previously leaked redirects or later commands into the cwd and failed with
 * "Working directory does not exist" (issue #5949); such commands now run
 * verbatim so the shell applies its own `cd` semantics.
 */
export function extractLeadingCdCwd(command: string): { cwd: string; command: string } | undefined {
	const match = LEADING_CD_PATTERN.exec(command);
	if (!match) return undefined;
	const cwd = match[1] ?? match[2] ?? match[3]?.replace(/\\(.)/g, "$1");
	if (!cwd) return undefined;
	return { cwd, command: command.slice(match[0].length) };
}

export function suffixPrefixOverlap(source: string, target: string): number {
	if (source.length === 0 || target.length === 0) return 0;
	if (target.startsWith(source)) return source.length;
	const prefix = new Uint32Array(target.length);
	for (let index = 1; index < target.length; index += 1) {
		let length = prefix[index - 1] ?? 0;
		const code = target.charCodeAt(index);
		while (length > 0 && code !== target.charCodeAt(length)) length = prefix[length - 1] ?? 0;
		if (code === target.charCodeAt(length)) length += 1;
		prefix[index] = length;
	}

	let overlap = 0;
	for (let index = 0; index < source.length; index += 1) {
		const code = source.charCodeAt(index);
		while (overlap > 0 && code !== target.charCodeAt(overlap)) overlap = prefix[overlap - 1] ?? 0;
		if (code === target.charCodeAt(overlap)) overlap += 1;
		if (overlap === target.length && index < source.length - 1) overlap = prefix[overlap - 1] ?? 0;
	}
	return overlap;
}

function artifactFailureDiagnosticForResult(result: BashResult | BashInteractiveResult): string | undefined {
	const diagnostic = (result as OutputSummary).artifactFailureDiagnostic;
	return typeof diagnostic === "string" && diagnostic.length > 0 ? diagnostic : undefined;
}

function structuredArtifactFailureNotice(result: BashResult | BashInteractiveResult): string | undefined {
	if (artifactFailureDiagnosticForResult(result) === undefined) return undefined;
	const notice = (result as { artifactFailureNoticeText?: unknown }).artifactFailureNoticeText;
	return typeof notice === "string" && notice.length > 0 ? notice : undefined;
}

function artifactWriterFailureNotice(result: BashResult | BashInteractiveResult): string | undefined {
	const diagnostic = artifactFailureDiagnosticForResult(result);
	if (!diagnostic) return undefined;
	if (diagnostic.startsWith("unavailable:")) {
		return `Bash output artifact unavailable: ${diagnostic.slice("unavailable:".length).trim()}`;
	}
	const normalized = diagnostic.startsWith("failed:") ? diagnostic.slice("failed:".length).trim() : diagnostic;
	return `Bash output artifact writer failed: ${normalized}`;
}

function completeOutputArtifactAvailable(
	result: Pick<OutputSummary, "artifactId" | "artifactTruncatedBytes" | "artifactFailureDiagnostic">,
): boolean {
	return (
		result.artifactId !== undefined &&
		(typeof result.artifactTruncatedBytes !== "number" || result.artifactTruncatedBytes <= 0) &&
		(typeof result.artifactFailureDiagnostic !== "string" || result.artifactFailureDiagnostic.length === 0)
	);
}

function failureStatusCause(
	result: BashResult | BashInteractiveResult,
	text: string,
	explicitCause?: string,
): string | undefined {
	if (explicitCause) return explicitCause;
	const leadingStatus = /^\[(Command (?:timed out(?: after \d+ seconds?)?|cancelled))\]/u.exec(text)?.[1];
	const statusMatches = Array.from(text.matchAll(/Command (?:timed out(?: after \d+ seconds?)?|cancelled|aborted)/gu));
	const lastStatus = statusMatches[statusMatches.length - 1]?.[0];
	if (result.cancelled) return leadingStatus ?? lastStatus ?? "Command cancelled";
	if (isInteractiveResult(result) && result.timedOut) return lastStatus ?? "Command timed out";
	if (result.exitCode === undefined) return "Command failed: missing exit status";
	if (result.exitCode !== 0) return nonZeroExitCause(result);
	return undefined;
}

function nonZeroExitCause(result: BashResult | BashInteractiveResult): string {
	if ("signal" in result && result.signal) {
		return `Command terminated by ${result.signal} (exit code ${result.exitCode})`;
	}
	return `Command exited with code ${result.exitCode}`;
}

function removeTrailingFailureCause(text: string, cause: string | undefined): string {
	if (!cause) return text;
	for (const suffix of [`\n\n${cause}`, `\n${cause}`, cause]) {
		if (text.endsWith(suffix)) return text.slice(0, -suffix.length);
	}
	return text;
}

/** A failing command must keep the output its caller asked for, plus room for notices. */
function bashErrorMaxBytes(viewBytes: number | undefined): number {
	return viewBytes === undefined ? BASH_ERROR_MAX_BYTES : Math.max(BASH_ERROR_MAX_BYTES, viewBytes + 1024);
}

function formatBashFailureMessage(
	result: BashResult | BashInteractiveResult,
	text: string,
	explicitCause?: string,
	artifactFailureNoticeInText = false,
): string {
	const statusCause = failureStatusCause(result, text, explicitCause);
	const bodyText = removeTrailingFailureCause(text, statusCause);
	const suffixParts: string[] = [];
	const reference = artifactReferenceForResult(result);
	if (reference && !artifactReferenceIsReachable(text, result)) suffixParts.push(reference);
	const writerNotice = artifactWriterFailureNotice(result);
	if (writerNotice && !artifactFailureNoticeInText) suffixParts.push(writerNotice);
	if (statusCause) suffixParts.push(statusCause);
	const suffix = suffixParts.join("\n\n");
	const separator = bodyText.length > 0 && suffix.length > 0 ? "\n\n" : "";
	const maxBytes = bashErrorMaxBytes((result as OutputSummary).viewBytes);
	const bodyBudget = Math.max(
		0,
		maxBytes - Buffer.byteLength(suffix, "utf-8") - Buffer.byteLength(separator, "utf-8"),
	);
	const body = truncateTailBytes(bodyText, bodyBudget).text;
	return `${body}${body.length > 0 ? separator : ""}${suffix}`;
}

const sessionMatchSourceBudgets = new WeakMap<ToolSession, MatchSourceBudget>();

function matchSourceBudgetForSession(session: ToolSession): MatchSourceBudget {
	let budget = sessionMatchSourceBudgets.get(session);
	if (!budget) {
		budget = new MatchSourceBudget();
		sessionMatchSourceBudgets.set(session, budget);
	}
	return budget;
}

async function boundClientTerminalOutput(
	output: string,
	alreadyTruncated: boolean,
	settings: ToolSession["settings"],
	view: OutputView | undefined,
	captureProcessedOutput = false,
	matchSourceBudget?: MatchSourceBudget,
): Promise<{
	summary: OutputSummary;
	locallyTruncated: boolean;
	processedOutput?: { text: string; complete: boolean };
}> {
	const tailBytes = resolveBashOutputSinkTailBytes(settings);
	const headBytes = resolveBashOutputSinkHeadBytes(settings);
	const sink = new OutputSink({
		spillThreshold: tailBytes,
		headBytes,
		captureProcessedOutput,
		view,
		sourceTruncated: alreadyTruncated,
		matchSourceBudget,
	});
	try {
		sink.push(output);
		const bounded = await sink.dump();
		return {
			summary: {
				...bounded,
				truncated: alreadyTruncated || bounded.truncated,
			},
			locallyTruncated: bounded.truncated,
			processedOutput: captureProcessedOutput ? sink.peekProcessedOutput() : undefined,
		};
	} finally {
		sink.dispose();
	}
}

interface PreparedClientTerminalOutput {
	current: ClientBridgeTerminalOutput;
	summary: OutputSummary;
	locallyTruncated: boolean;
	artifactSaveResult?: BashOriginalArtifactSaveResult;
	artifactSaveNotice?: string;
	processedOutput?: { text: string; complete: boolean };
}

async function prepareClientTerminalOutput(
	session: ToolSession,
	current: ClientBridgeTerminalOutput,
	artifactPublication: SessionArtifactPublication | undefined,
	job: AsyncJob | undefined,
	view: OutputView | undefined,
	options?: {
		captureProcessedOutput?: boolean;
		snapshot?: OutboundSecretSnapshot;
		admissionFailed?: boolean;
	},
): Promise<PreparedClientTerminalOutput> {
	const { summary, locallyTruncated, processedOutput } = await boundClientTerminalOutput(
		current.output,
		current.truncated,
		session.settings,
		view,
		options?.captureProcessedOutput,
		matchSourceBudgetForSession(session),
	);
	const redacted = await redactCompletionText(session.settings, summary.output, {
		snapshot: options?.snapshot,
		admissionFailed: options?.admissionFailed,
	});
	if (!redacted.ok) {
		delete summary.artifactId;
		delete summary.artifactTruncatedBytes;
		delete summary.artifactFailureDiagnostic;
		summary.output = redacted.message;
		summary.outputLines = 1;
		summary.outputBytes = Buffer.byteLength(redacted.message, "utf-8");
		summary.truncated = false;
	} else if (redacted.text !== summary.output) {
		summary.output = redacted.text;
		summary.outputBytes = Buffer.byteLength(redacted.text, "utf-8");
		// Redaction changed the rendered text after the cut; keep line-range metadata relative to the rendered form.
		summary.viewFiltered = true;
	}
	let artifactSaveResult: BashOriginalArtifactSaveResult | undefined;
	if (locallyTruncated && !current.truncated) {
		artifactSaveResult = await saveBashOriginalArtifact(artifactPublication, current.output, session.settings, {
			snapshot: options?.snapshot,
			admissionFailed: options?.admissionFailed,
		});
		if (artifactSaveResult.status === "saved") {
			appendRawArtifactFooter(summary, artifactSaveResult);
			if (job)
				rememberAsyncOutputNotice(job, `[raw output: ${rawArtifactReferenceForSavedResult(artifactSaveResult)}]`);
		} else if (artifactSaveResult.status === "failed") {
			summary.artifactFailureDiagnostic = failedArtifactSaveDiagnostic(artifactSaveResult.diagnostic);
		} else {
			summary.artifactFailureDiagnostic = `unavailable: ${ORIGINAL_ARTIFACT_UNAVAILABLE}`;
		}
	}
	const artifactSaveNotice = artifactSaveResult
		? artifactSaveResultNotice(artifactSaveResult, completeOutputArtifactAvailable(summary))
		: undefined;
	return { current, summary, locallyTruncated, artifactSaveResult, artifactSaveNotice, processedOutput };
}

function formatClientTerminalAbortFailure(
	prepared: PreparedClientTerminalOutput,
	readDiagnostic?: string,
	pendingNotices: readonly string[] = [],
): string {
	const notices = [
		...pendingNotices,
		...(prepared.current.truncated || prepared.locallyTruncated ? ["(output truncated)"] : []),
		...(prepared.artifactSaveNotice ? [prepared.artifactSaveNotice] : []),
		...(readDiagnostic ? [`Terminal output recovery failed: ${readDiagnostic}`] : []),
	];
	const outputLines = [prepared.summary.output || "(no output)", ...notices].filter(Boolean);
	const outputText = outputLines.join("\n");
	const result: BashResult = {
		...prepared.summary,
		exitCode: undefined,
		cancelled: true,
	};
	return formatBashFailureMessage(result, outputText, "Command aborted", prepared.artifactSaveNotice !== undefined);
}

function formatClientTerminalReadFailure(
	prepared: PreparedClientTerminalOutput,
	readDiagnostic: string,
	pendingNotices: readonly string[] = [],
): string {
	const notices = [
		...pendingNotices,
		...(prepared.current.truncated || prepared.locallyTruncated ? ["(output truncated)"] : []),
		...(prepared.artifactSaveNotice ? [prepared.artifactSaveNotice] : []),
		`Terminal output recovery failed: ${readDiagnostic}`,
	];
	const outputText = [prepared.summary.output || "(no output)", ...notices].filter(Boolean).join("\n");
	const result: BashResult = {
		...prepared.summary,
		exitCode: undefined,
		cancelled: false,
	};
	return formatBashFailureMessage(
		result,
		outputText,
		"Terminal output read failed",
		prepared.artifactSaveNotice !== undefined,
	);
}

function formatClientTerminalWaitFailure(
	prepared: PreparedClientTerminalOutput,
	waitDiagnostic: string,
	readDiagnostic?: string,
	pendingNotices: readonly string[] = [],
): string {
	const notices = [
		...pendingNotices,
		...(prepared.current.truncated || prepared.locallyTruncated ? ["(output truncated)"] : []),
		...(prepared.artifactSaveNotice ? [prepared.artifactSaveNotice] : []),
		`Terminal wait failed: ${waitDiagnostic}`,
		...(readDiagnostic ? [`Terminal output recovery failed: ${readDiagnostic}`] : []),
	];
	const outputText = [prepared.summary.output || "(no output)", ...notices].filter(Boolean).join("\n");
	const result: BashResult = {
		...prepared.summary,
		exitCode: undefined,
		cancelled: false,
	};
	return formatBashFailureMessage(
		result,
		outputText,
		"Terminal wait failed",
		prepared.artifactSaveNotice !== undefined,
	);
}

function formatBashNoticeReserve(notices: readonly string[] | undefined): string {
	const filtered = (notices ?? []).filter(Boolean);
	return filtered.length === 0 ? "" : `\n\n${filtered.join("\n")}`;
}

function countNewlines(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
	return count;
}

interface BashArtifactRedactionContext {
	snapshot?: OutboundSecretSnapshot;
	admissionFailed?: boolean;
}

async function maskArtifactForRedaction(
	text: string,
	settings?: Settings,
	redaction?: BashArtifactRedactionContext,
): Promise<{ ok: true; text: string } | { ok: false; diagnostic: string }> {
	if (activeOutputRedactionFailed() || redaction?.admissionFailed === true) {
		return { ok: false, diagnostic: "failed: secret redaction failed" };
	}
	const snapshot = mergeOutboundSecretSnapshots(redaction?.snapshot, activeOutputSecretSnapshot());
	if (settings && (settings.get("secrets.enabled") === true || (snapshot?.entries.length ?? 0) > 0)) {
		try {
			const redactor = await createOutboundRedactor(settings, snapshot);
			if (!redactor) return { ok: true, text };
			const masked = redactor.redact(text);
			if (countNewlines(masked) !== countNewlines(text)) {
				return { ok: false, diagnostic: "failed: artifact redaction changed line layout" };
			}
			return { ok: true, text: masked };
		} catch {
			return { ok: false, diagnostic: "failed: secret redaction failed" };
		}
	}
	const redactor = activeOutputRedactor();
	if (!redactor) return { ok: true, text };
	const masked = redactor(text);
	if (countNewlines(masked) !== countNewlines(text)) {
		return { ok: false, diagnostic: "failed: artifact redaction changed line layout" };
	}
	return { ok: true, text: masked };
}

function truncateBackgroundLabel(label: string, max = 120): string {
	return label.length > max ? `${label.slice(0, max - 3)}...` : label;
}

interface BashAdmissionRedaction {
	readonly snapshot?: OutboundSecretSnapshot;
	readonly admissionFailed?: boolean;
}

async function redactBashAdmissionText(
	settings: Settings,
	text: string,
	redaction: BashAdmissionRedaction,
): Promise<string> {
	const redacted = await redactCompletionText(settings, text, redaction);
	return redacted.ok ? redacted.text : redacted.message;
}

type MaskableBashResult = Pick<BashResult, "output" | "truncated" | "outputLines" | "outputBytes"> &
	Partial<
		Pick<BashResult, "shaping" | "artifactId" | "artifactTruncatedBytes" | "artifactFailureDiagnostic" | "gill">
	>;

async function maskBashResultForAdmission<T extends MaskableBashResult>(
	result: T,
	settings: Settings,
	redaction: BashAdmissionRedaction,
): Promise<T> {
	const redacted = await redactCompletionText(settings, result.output, redaction);
	if (redacted.ok) {
		return redacted.text === result.output
			? result
			: { ...result, output: redacted.text, outputBytes: Buffer.byteLength(redacted.text, "utf-8") };
	}
	const {
		shaping: _shaping,
		artifactId: _artifactId,
		artifactTruncatedBytes: _artifactTruncatedBytes,
		artifactFailureDiagnostic: _artifactFailureDiagnostic,
		gill,
		...rest
	} = result;
	return {
		...rest,
		...(gill === undefined ? {} : { gill: withheldGillDecision(gill) }),
		output: redacted.message,
		truncated: false,
		outputLines: 1,
		outputBytes: Buffer.byteLength(redacted.message, "utf-8"),
	} as T;
}

async function redactBashErrorForAdmission(
	error: unknown,
	settings: Settings,
	redaction: BashAdmissionRedaction,
): Promise<Error> {
	const redactText = (text: string) => redactBashAdmissionText(settings, text, redaction);
	if (error instanceof ToolError) {
		const rendered = await redactText(renderError(error));
		if (rendered === error.message) {
			if (error.stack) error.stack = await redactText(error.stack);
			return error;
		}
		const next = new ToolError(rendered, error.context);
		if (error.stack) next.stack = await redactText(error.stack);
		return next;
	}
	if (error instanceof ToolAbortError) {
		const rendered = await redactText(error.message);
		if (rendered === error.message) {
			if (error.stack) error.stack = await redactText(error.stack);
			return error;
		}
		const next = new ToolAbortError(rendered);
		if (error.stack) next.stack = await redactText(error.stack);
		return next;
	}
	if (error instanceof Error) {
		const rendered = await redactText(error.message);
		if (rendered !== error.message) error.message = rendered;
		if (error.stack) error.stack = await redactText(error.stack);
		return error;
	}
	return new Error(await redactText(String(error)));
}

async function maskAcpBridgeOutput(
	result: BashResult,
	settings: Settings,
	snapshot: OutboundSecretSnapshot | undefined,
	admissionFailed = false,
): Promise<BashResult> {
	const redacted = await redactCompletionText(settings, result.output, { snapshot, admissionFailed });
	if (redacted.ok) {
		return redacted.text === result.output
			? result
			: { ...result, output: redacted.text, outputBytes: Buffer.byteLength(redacted.text, "utf-8") };
	}
	const {
		shaping: _shaping,
		artifactId: _artifactId,
		artifactTruncatedBytes: _artifactTruncatedBytes,
		artifactFailureDiagnostic: _artifactFailureDiagnostic,
		gill,
		...rest
	} = result;
	return {
		...rest,
		...(gill === undefined ? {} : { gill: withheldGillDecision(gill) }),
		output: redacted.message,
		truncated: false,
		outputLines: 1,
		outputBytes: Buffer.byteLength(redacted.message, "utf-8"),
	};
}

/** Bind only notices generated by Bash, never arbitrary artifact URLs printed by a command. */
function rememberBashOutputNotice(job: AsyncJob | undefined, result: BashResult | BashInteractiveResult): void {
	if (!job) return;
	const shaping = "shaping" in result ? (result as BashResult).shaping : undefined;
	if (shaping) {
		for (const notice of gillGeneratedOutputNoticeDetails(shaping)) {
			const portable = notice.text.replace(
				`artifact://${shaping.artifactId}`,
				"[Output saved in the previous session.]",
			);
			if (portable !== notice.text) rememberAsyncOutputNotice(job, notice.text, portable, notice.occurrence);
			else rememberAsyncOutputNotice(job, notice.text, "[Output saved in the previous session.]", notice.occurrence);
		}
	}
	if (!result.artifactId) return;
	const reference = artifactReferenceForResult(result);
	if (!reference) return;
	if (!artifactReferenceIsReachable(result.output, result)) rememberAsyncOutputNotice(job, reference);
}

function appendArtifactDetails(
	text: string,
	result: BashResult | BashInteractiveResult,
): { text: string; failureNotice?: string } {
	const suffixParts: string[] = [];
	const reference = artifactReferenceForResult(result);
	if (reference && !artifactReferenceIsReachable(text, result)) suffixParts.push(reference);
	const existingFailureNotice = structuredArtifactFailureNotice(result);
	const writerNotice = existingFailureNotice ? undefined : artifactWriterFailureNotice(result);
	if (writerNotice) suffixParts.push(writerNotice);
	const failureNotice = existingFailureNotice ?? writerNotice;
	const rendered =
		suffixParts.length > 0 ? `${text}${text.endsWith("\n") ? "" : "\n"}${suffixParts.join("\n\n")}` : text;
	return failureNotice ? { text: rendered, failureNotice } : { text: rendered };
}

/**
 * Bind publication to the invoking session, renewing only after a verified
 * same-session relocation. The owner assertion fences store replacement,
 * revocation, denial, and session identity changes before any publisher runs;
 * callers without owner/identity generations cannot follow a relocation.
 */
function captureBashArtifactPublication(session: ToolSession): SessionArtifactPublication | undefined {
	const initial = session.captureArtifactPublication?.();
	if (!initial) return undefined;
	const assertOwner = captureToolArtifactOwner(session, {
		allowRelocation: true,
		denial: "Session artifact continuation is no longer authorized.",
	});
	// A → B → A also retires the publisher, even though both paths match.
	let currentCwdGeneration = session.getCwdGeneration?.();
	const tracksRelocation =
		session.getArtifactOwnerToken?.() !== undefined &&
		session.getSessionIdentityGeneration?.() !== undefined &&
		currentCwdGeneration !== undefined &&
		session.captureArtifactPublication !== undefined;
	let currentPublication = initial;
	let deniedRelocation: { error: unknown } | undefined;
	const publication: SessionArtifactPublication = async (content, toolType) => {
		assertOwner();
		const cwdGeneration = session.getCwdGeneration?.();
		const relocated =
			tracksRelocation &&
			session.isSessionDisposed?.() !== true &&
			cwdGeneration !== undefined &&
			cwdGeneration !== currentCwdGeneration;
		if (relocated && session.captureArtifactPublication) {
			assertOwner();
			if (deniedRelocation) throw deniedRelocation.error;
			try {
				await currentPublication.awaitMoveSettlement?.();
				assertOwner();
				currentPublication = session.captureArtifactPublication();
			} catch (error) {
				deniedRelocation = { error };
				throw error;
			}
			currentCwdGeneration = session.getCwdGeneration?.() ?? cwdGeneration;
		}
		return currentPublication(content, toolType);
	};
	return publication;
}

function prepareMaskedBashArtifact(
	originalText: string,
): { status: "ready"; text: string } | { status: "failed"; diagnostic: string } {
	const masked = maskActiveSecretsForArtifact(originalText);
	if (masked.status === "failed") return masked;
	if (masked.secretRedactionActive && Buffer.byteLength(masked.content, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES) {
		return {
			status: "failed",
			diagnostic: "artifact withheld because secret-masked output exceeds the artifact size limit",
		};
	}
	return { status: "ready", text: masked.content };
}

async function publishBashOriginalArtifact(
	artifactPublication: SessionArtifactPublication | undefined,
	originalText: string,
	settings: Settings,
	redaction?: BashArtifactRedactionContext,
	job?: AsyncJob,
): Promise<BashOriginalArtifactSaveResult> {
	if (!artifactPublication) return { status: "unavailable" };
	try {
		const masked = await maskArtifactForRedaction(originalText, settings, redaction);
		if (!masked.ok) return { status: "failed", diagnostic: masked.diagnostic };
		const prepared = prepareMaskedBashArtifact(masked.text);
		if (prepared.status === "failed") return { status: "failed", diagnostic: prepared.diagnostic };
		const artifactId = await artifactPublication(prepared.text, "bash-original");
		if (!artifactId) return { status: "unavailable" };
		const saved = summarizeOriginalArtifactSave(artifactId, prepared.text);
		if (job) rememberAsyncOutputNotice(job, `[raw output: ${rawArtifactReferenceForSavedResult(saved)}]`);
		return saved;
	} catch (error) {
		return { status: "failed", diagnostic: boundArtifactSaveDiagnostic(error) };
	}
}

async function saveBashOriginalArtifact(
	artifactPublication: SessionArtifactPublication | undefined,
	originalText: string,
	settings: Settings,
	redaction?: BashArtifactRedactionContext,
): Promise<BashOriginalArtifactSaveResult> {
	if (!artifactPublication) return { status: "unavailable" };
	const masked = await maskArtifactForRedaction(originalText, settings, redaction);
	if (!masked.ok) return { status: "failed", diagnostic: masked.diagnostic };
	const prepared = prepareMaskedBashArtifact(masked.text);
	if (prepared.status === "failed") return { status: "failed", diagnostic: prepared.diagnostic };
	const timeoutMs = DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS;
	const outcome = await awaitBoundedArtifactOperation(() => artifactPublication(prepared.text, "bash-original"));
	if (outcome.status === "timed-out") {
		return { status: "failed", diagnostic: `artifact save timed out after ${timeoutMs}ms` };
	}
	if (outcome.status === "busy") {
		return { status: "failed", diagnostic: "artifact save skipped: pending artifact operation limit reached" };
	}
	if (outcome.status === "failed") {
		return { status: "failed", diagnostic: boundArtifactSaveDiagnostic(outcome.error) };
	}
	const artifactId = outcome.value;
	return artifactId ? summarizeOriginalArtifactSave(artifactId, prepared.text) : { status: "unavailable" };
}

function createBashArtifactPublisher(
	artifactPublication: SessionArtifactPublication | undefined,
	settings: Settings,
	redaction?: BashArtifactRedactionContext,
): TerminalArtifactPublisher {
	return async (content, _info): Promise<TerminalArtifactPublishResult> => {
		if (!artifactPublication) return { status: "unavailable" };
		try {
			const masked = await maskArtifactForRedaction(content, settings, redaction);
			if (!masked.ok) return { status: "failed", diagnostic: masked.diagnostic };
			const artifactId = await artifactPublication(masked.text, "bash");
			if (!artifactId) return { status: "unavailable" };
			const maskedBytes = Buffer.byteLength(masked.text, "utf-8");
			if (maskedBytes <= DEFAULT_ARTIFACT_MAX_BYTES) return { status: "published", artifactId };
			const retainedBytes = truncateHeadBytes(masked.text, DEFAULT_ARTIFACT_MAX_BYTES).bytes;
			return {
				status: "published",
				artifactId,
				omittedBytes: maskedBytes - retainedBytes,
			};
		} catch (error) {
			return { status: "failed", diagnostic: boundArtifactSaveDiagnostic(error) };
		}
	};
}

export async function saveBashOriginalArtifactForTests(
	session: ToolSession,
	originalText: string,
	onResult?: (result: BashOriginalArtifactSaveResult) => void,
): Promise<string | undefined> {
	const artifactPublication = captureBashArtifactPublication(session);
	const result = await saveBashOriginalArtifact(artifactPublication, originalText, session.settings);
	onResult?.(result);
	return result.status === "saved" ? result.artifactId : undefined;
}

/**
 * Model-declared activity metadata for the browser-backend routing contract
 * (`browser.backend: aside`). When that contract routes a browser task through
 * Bash, it requires the call to declare the activity structurally so consumers
 * can project it without parsing the command text. The declaration is
 * model-declared and schema-validated only: nothing here verifies that the
 * command actually invokes Aside, and the executor never inspects `command`.
 */
export type BashActivityProvider = "aside";
export type BashActivityMode = "repl" | "exec";
export interface BashActivityDeclaration {
	kind: "browser";
	provider: BashActivityProvider;
	mode: BashActivityMode;
}

const bashActivityDeclarationSchema = z
	.object({
		kind: z.literal("browser"),
		provider: z.literal("aside"),
		mode: z.enum(["repl", "exec"]),
	})
	.strict();

/**
 * Optional activity declaration. Anything that is not the exact supported
 * shape is dropped rather than failing the call: the declaration is routing
 * metadata, and a malformed value must never make an otherwise valid command
 * unusable. Values are never coerced — `mode: "EXEC"` is dropped, not guessed.
 */
const optionalBashActivity = z
	.preprocess(
		value => (bashActivityDeclarationSchema.safeParse(value).success ? value : undefined),
		bashActivityDeclarationSchema.optional(),
	)
	.describe("declare browser activity for the aside browser backend: repl or exec");

/**
 * Per-call output selection. The ceiling stays under the default
 * `tools.maxInlineResultBytes` so a requested view is not cut a second time.
 */
const BASH_OUTPUT_MAX_KIB = 10;
const bashOutputSchema = z
	.object({
		match: z
			.string()
			.min(1)
			.describe("keep only lines matching this regex; an invalid regex is matched literally")
			.optional(),
		lines: z.number().int().min(1).describe("keep the last N lines, counted after match").optional(),
		kib: z
			.number()
			.min(1)
			.max(BASH_OUTPUT_MAX_KIB)
			.describe(`inline budget in KiB; ${BASH_OUTPUT_MAX_KIB} when only match or lines is set`)
			.optional(),
	})
	.strict()
	.describe("choose which output is returned inline; exit status is unaffected");

export type BashOutputOptions = z.infer<typeof bashOutputSchema>;

function escapeRegexLiteral(pattern: string): string {
	return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveOutputView(output: BashOutputOptions | undefined): OutputView | undefined {
	if (!output || (output.match === undefined && output.lines === undefined && output.kib === undefined))
		return undefined;
	let match = output.match;
	if (match !== undefined) {
		// Resolve before the command runs so a malformed pattern is never rejected after
		// side effects. The native search already falls back to a literal matcher; escape
		// explicitly if it ever reports an error so the documented fallback stays stable.
		const { error } = search("probe\n", { pattern: match, maxCount: 1 });
		if (error) match = escapeRegexLiteral(match);
	}
	return {
		match,
		lines: output.lines,
		maxBytes: Math.floor((output.kib ?? BASH_OUTPUT_MAX_KIB) * 1024),
	};
}

const bashSchemaBase = z.object({
	command: z.string().describe("command to execute"),
	env: z.record(z.string().regex(BASH_ENV_NAME_PATTERN), z.string()).optional().describe("extra env vars"),
	timeout: z.number().default(300).describe("timeout in seconds, NOT milliseconds (30 = 30s)").optional(),
	cwd: z.string().describe("working directory").optional(),
	pty: z.boolean().describe("run in pty mode").optional(),
	output: bashOutputSchema.optional(),
	activity: optionalBashActivity,
});

const bashAsyncFields = {
	async: z.boolean().describe("run in background").optional(),
	await: z
		.boolean()
		.optional()
		.describe("Wait without model polling for all awaited jobs; requires async:true. End the turn after launching."),
};
const awaitRequiresAsync = (input: { await?: boolean; async?: boolean }) => !input.await || input.async === true;
const bashSchemaBaseGill = bashSchemaBase.extend({ [GILL_SEARCH_TERMS_FIELD]: gillSearchTermsSchema });
const bashSchemaWithAsync = bashSchemaBase.extend(bashAsyncFields).refine(awaitRequiresAsync, {
	message: "await:true requires async:true",
	path: ["await"],
});
const bashSchemaWithAsyncGill = bashSchemaBaseGill.extend(bashAsyncFields).refine(awaitRequiresAsync, {
	message: "await:true requires async:true",
	path: ["await"],
});

type BashToolSchema =
	| typeof bashSchemaBase
	| typeof bashSchemaWithAsync
	| typeof bashSchemaBaseGill
	| typeof bashSchemaWithAsyncGill;

export interface BashToolInput {
	command: string;
	env?: Record<string, string>;
	timeout?: number;
	cwd?: string;

	async?: boolean;
	await?: boolean;
	pty?: boolean;
	/** Which output to return inline. */
	output?: BashOutputOptions;
	/** Accepted activity declaration, mirrored into {@link BashToolDetails.activity}. */
	activity?: BashActivityDeclaration;
	/** Optional Gill ranking terms; present in the schema only when Gill is enabled. */
	searchTerms?: string;
}

export interface BashToolDetails {
	meta?: OutputMeta;
	timeoutSeconds?: number;
	requestedTimeoutSeconds?: number;
	terminalId?: string;
	/** Why the foreground wait was folded, when this result is a background-start after a fold. */
	foldReason?: FoldReason;
	/** The accepted model-declared activity declaration, when the call carried one. */
	activity?: BashActivityDeclaration;
	/**
	 * Set on a running (partial) update when the foreground command printed an
	 * interactive auth prompt and then went quiet. Carries only the prompt kind,
	 * never the URL or code.
	 */
	awaitingInput?: AwaitingInputSignal;
	async?: {
		state: "running" | "completed" | "failed";
		jobId: string;
		type: "bash";
	};
}

/** Project only a bare executable name; commands and their output are never notification-safe. */
export function summarizeBashToolActivity(kind: "args" | "result", value: unknown): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (kind === "args") {
		const command = record.command;
		if (typeof command !== "string") return undefined;
		const program = command.trim().match(/^([A-Za-z][A-Za-z0-9_.+-]*)\b/)?.[1];
		if (
			!program ||
			program.length > 80 ||
			/(?:api[-_ ]?key|access[-_ ]?token|bearer|secret|password|\b(?:sk|pk|rk)-)/i.test(program)
		) {
			return undefined;
		}
		return program;
	}

	const output =
		typeof record.output === "string"
			? record.output
			: Array.isArray(record.content)
				? record.content
						.filter(
							(block): block is { type: unknown; text: unknown } =>
								typeof block === "object" && block !== null && "type" in block && "text" in block,
						)
						.filter(block => block.type === "text" && typeof block.text === "string")
						.map(block => block.text as string)
						.join("\n")
				: undefined;
	if (output === undefined) return undefined;
	const exitCode = typeof record.exitCode === "number" ? `exit=${record.exitCode}` : "completed";
	const lines = output.length === 0 ? 0 : output.split("\n").length;
	return `${exitCode}, ${lines} lines, ${Buffer.byteLength(output, "utf-8")} bytes`;
}

export interface BashToolOptions {}

type ManagedBashJobCompletion =
	| {
			kind: "completed";
			result: AgentToolResult<BashToolDetails>;
	  }
	| {
			kind: "failed";
			error: unknown;
			result?: BashResult | BashInteractiveResult;
	  };

// Claim the foreground synchronously, before the manager can enqueue delivery.
// The terminal result stays separate because abort still needs it after cancellation.
type BashForegroundOutcome = { kind: "running"; reason: FoldReason } | { kind: "aborted" } | { kind: "terminal" };

class BashForeground {
	readonly #outcome = Promise.withResolvers<BashForegroundOutcome>();
	readonly promise = this.#outcome.promise;
	#settled = false;

	settle(outcome: BashForegroundOutcome): "resolved" | "already-settled" {
		if (this.#settled) return "already-settled";
		this.#settled = true;
		this.#outcome.resolve(outcome);
		return "resolved";
	}
}

interface ManagedBashJobHandle {
	jobId: string;
	label: string;
	completion: Promise<ManagedBashJobCompletion>;
	getLatestText: () => string;
	setBackgrounded: (backgrounded: boolean) => void;
}

/** The placeholder a folded PTY hands back to its (now finished) foreground call. */
function interactiveResultFromText(text: string): BashInteractiveResult {
	return {
		exitCode: undefined,
		cancelled: false,
		timedOut: false,
		output: text,
		outputBytes: 0,
		outputLines: 0,
		totalBytes: 0,
		totalLines: 0,
		truncated: false,
	};
}

function normalizeResultOutput(result: BashResult | BashInteractiveResult): string {
	return result.output || "";
}

function isInteractiveResult(result: BashResult | BashInteractiveResult): result is BashInteractiveResult {
	return "timedOut" in result;
}

function formatManagedAbortFailure(
	error: unknown,
	result: BashResult | BashInteractiveResult | undefined,
	latestText: string,
	viewBytes?: number,
): string {
	if (result) {
		const output = normalizeResultOutput(result).replace(/\[Command (?:cancelled|aborted)\]\n?/gu, "");
		return formatBashFailureMessage(
			result,
			output || "Command aborted",
			"Command aborted",
			structuredArtifactFailureNotice(result) !== undefined,
		);
	}
	const raw = error instanceof Error ? error.message : String(error);
	const bodyText = raw.replace(/Command cancelled(?: after \d+ seconds?)?/gu, "").trim() || latestText.trim();
	const bodyBudget = Math.max(0, bashErrorMaxBytes(viewBytes) - Buffer.byteLength("Command aborted", "utf-8") - 2);
	const body = truncateTailBytes(bodyText, bodyBudget).text;
	return body.length > 0 ? `${body}\n\nCommand aborted` : "Command aborted";
}

function normalizeBashEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!env || Object.keys(env).length === 0) return undefined;
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (!BASH_ENV_NAME_PATTERN.test(key)) {
			throw new ToolError(`Invalid bash env name: ${key}`);
		}
		normalized[key] = value;
	}
	return normalized;
}

/**
 * Return true only for a direct, shell-syntax-free `gjc sdk spawn` command.
 *
 * Master authority is process-local and must not become ambient state for an
 * arbitrary shell pipeline. Keep a tiny lexer here instead of a prefix check:
 * shell quoting is allowed for ordinary argument values, while operators,
 * expansions, escapes, globbing, and line breaks all refuse the privileged
 * environment injection path.
 */
function strictDirectSdkSpawnTokens(command: string): string[] | undefined {
	if (command.length === 0) return undefined;
	const tokens: string[] = [];
	let token = "";
	let tokenStarted = false;
	let quote: "'" | '"' | undefined;
	for (const character of command) {
		if (quote !== undefined) {
			if (character === quote) {
				quote = undefined;
				tokenStarted = true;
			} else {
				token += character;
				tokenStarted = true;
			}
			continue;
		}
		if (";&|<>()$`\\*?[]{}#!\n\r".includes(character)) return undefined;
		if (character === "'" || character === '"') {
			quote = character;
			tokenStarted = true;
			continue;
		}
		if (/\s/u.test(character)) {
			if (tokenStarted) {
				tokens.push(token);
				token = "";
				tokenStarted = false;
			}
			continue;
		}
		token += character;
		tokenStarted = true;
	}
	if (quote !== undefined) return undefined;
	if (tokenStarted) tokens.push(token);
	return tokens.length >= 3 && tokens[0] === "gjc" && tokens[1] === "sdk" && tokens[2] === "spawn"
		? tokens
		: undefined;
}

export function isStrictDirectSdkSpawnCommand(command: string): boolean {
	return strictDirectSdkSpawnTokens(command) !== undefined;
}

export function parseDirectSdkSpawnArgs(command: string): SdkSpawnArgs {
	const tokens = strictDirectSdkSpawnTokens(command);
	if (tokens === undefined) throw new ToolError("Master spawn command is not a direct shell-safe invocation.");
	const args: SdkSpawnArgs = {};
	for (let index = 3; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token === "--json") {
			args.json = true;
			continue;
		}
		const equals = token.indexOf("=");
		const name = equals < 0 ? token : token.slice(0, equals);
		const value = equals < 0 ? tokens[++index] : token.slice(equals + 1);
		if (value === undefined || value.length === 0) throw new ToolError(`Master spawn flag ${name} requires a value.`);
		switch (name) {
			case "--cwd":
				args.cwd = value;
				break;
			case "--prompt":
				args.prompt = value;
				break;
			case "--model":
				args.model = value;
				break;
			case "--profile":
				args.profile = value;
				break;
			case "--idempotency-key":
				args.idempotencyKey = value;
				break;
			case "--agent-dir":
				throw new ToolError("Master spawn cannot override the session agent directory.");
			default:
				throw new ToolError(`Unsupported master spawn flag: ${name}`);
		}
	}
	return args;
}

export function masterCommandEnvOverrides(
	env: Record<string, string> | undefined,
	directMasterSpawn: boolean,
): Record<string, string> {
	if (directMasterSpawn) return {};
	// The master capability is single-use spawn authority and the owner id is
	// spawn-lineage identity: neither is ambient state for ordinary Bash or a
	// chained/pipelined descendant (issue #5374).
	return Object.fromEntries(
		Object.entries(env ?? {}).filter(([key]) => key !== MASTER_CAPABILITY_ENV && key !== MASTER_OWNER_SESSION_ENV),
	);
}

function escapeBashEnvValueForDisplay(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("\n", "\\n")
		.replaceAll("\r", "\\r")
		.replaceAll("\t", "\\t")
		.replaceAll('"', '\\"')
		.replaceAll("$", "\\$")
		.replaceAll("`", "\\`");
}

function formatBashEnvAssignments(env: Record<string, string> | undefined): string {
	if (!env || Object.keys(env).length === 0) return "";
	return Object.entries(env)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => `${key}="${escapeBashEnvValueForDisplay(value)}"`)
		.join(" ");
}

function unescapePartialJsonString(value: string): string {
	let output = "";
	for (let index = 0; index < value.length; index += 1) {
		const char = value[index];
		if (char !== "\\") {
			output += char;
			continue;
		}
		const next = value[index + 1];
		if (!next) {
			output += "\\";
			break;
		}
		index += 1;
		switch (next) {
			case '"':
				output += '"';
				break;
			case "\\":
				output += "\\";
				break;
			case "/":
				output += "/";
				break;
			case "b":
				output += "\b";
				break;
			case "f":
				output += "\f";
				break;
			case "n":
				output += "\n";
				break;
			case "r":
				output += "\r";
				break;
			case "t":
				output += "\t";
				break;
			case "u": {
				const hex = value.slice(index + 1, index + 5);
				if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
					output += String.fromCharCode(Number.parseInt(hex, 16));
					index += 4;
				} else {
					output += "\\u";
				}
				break;
			}
			default:
				output += next;
		}
	}
	return output;
}

function extractPartialBashEnv(partialJson: string | undefined): Record<string, string> | undefined {
	if (!partialJson) return undefined;
	const envStart = partialJson.search(/"env"\s*:\s*\{/u);
	if (envStart === -1) return undefined;
	const objectStart = partialJson.indexOf("{", envStart);
	if (objectStart === -1) return undefined;
	const envBody = partialJson.slice(objectStart + 1);
	const env: Record<string, string> = {};
	const matcher = /"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/gu;
	for (const match of envBody.matchAll(matcher)) {
		env[match[1]!] = unescapePartialJsonString(match[2]!);
	}
	return Object.keys(env).length > 0 ? env : undefined;
}

function formatTimeoutClampNotice(requestedTimeoutSec: number, effectiveTimeoutSec: number): string | undefined {
	return requestedTimeoutSec !== effectiveTimeoutSec
		? `Timeout clamped to ${effectiveTimeoutSec}s (requested ${requestedTimeoutSec}s; allowed range ${TOOL_TIMEOUTS.bash.min}-${TOOL_TIMEOUTS.bash.max}s).`
		: undefined;
}

/**
 * Bash tool implementation.
 *
 * Executes bash commands with optional timeout and working directory.
 */
/** Remove the owned registration of a FOREGROUND bash job whose delivery was
 *  synchronously acknowledged: the tuple is settled and must not occupy the
 *  registry, otherwise old retained policies are treated as occupied and the
 *  tombstone FIFO fallback can evict a genuinely live work's policy (review
 *  thread P2). */
function unregisterForegroundOwnedBash(
	manager: { getJob?(id: string): { generation?: string } | undefined },
	jobId: string,
	endpointId?: string,
): void {
	const generation = manager.getJob?.(jobId)?.generation;
	if (!generation) return;
	// The endpoint disambiguates concurrent sessions' same job ids (review P1).
	const registration = lookupOwnedRegistration(jobId, generation, endpointId);
	if (registration) unregisterOwnedRegistration(registration);
}

/** Keep local:// root lookups on the initiating call's owner across async expansion. */
function guardLocalProtocolOptions(options: LocalProtocolOptions, assertOwner: () => void): LocalProtocolOptions {
	function guard<T>(getter: (() => T) | undefined): (() => T) | undefined {
		if (!getter) return undefined;
		return () => {
			assertOwner();
			return getter.call(options);
		};
	}
	return {
		getAgentDir: guard(options.getAgentDir),
		getArtifactsDir: guard(options.getArtifactsDir),
		isManagedDestination: guard(options.isManagedDestination),
		getManagedLegacyLocalMigrationSource: guard(options.getManagedLegacyLocalMigrationSource),
		getCredentialSessionId: guard(options.getCredentialSessionId),
		getSessionId: guard(options.getSessionId),
	};
}

export class BashTool implements AgentTool<BashToolSchema, BashToolDetails> {
	readonly name = "bash";
	readonly label = "Bash";
	readonly loadMode = "essential";
	readonly description: string;
	readonly concurrency = "exclusive";
	readonly strict = true;
	readonly safeSummary = summarizeBashToolActivity;
	readonly #asyncEnabled: boolean;
	readonly #autoBackgroundEnabled: boolean;
	readonly #autoBackgroundThresholdMs: number;

	constructor(private readonly session: ToolSession) {
		this.#asyncEnabled = this.session.settings.get("async.enabled");
		this.#autoBackgroundEnabled = this.session.settings.get("bash.autoBackground.enabled");
		this.#autoBackgroundThresholdMs = Math.max(
			0,
			Math.floor(
				this.session.settings.get("bash.autoBackground.thresholdMs") ?? DEFAULT_AUTO_BACKGROUND_THRESHOLD_MS,
			),
		);
		this.description = prompt.render(bashDescription, {
			asyncEnabled: this.#asyncEnabled,
			outputTailKib: resolveBashOutputSinkTailBytes(this.session.settings) / 1024,
			outputHeadKib: resolveBashOutputSinkHeadBytes(this.session.settings) / 1024,
			outputMaxKib: BASH_OUTPUT_MAX_KIB,
			autoBackgroundEnabled: this.#autoBackgroundEnabled,
			foregroundFoldEnabled: this.session.registerForegroundFoldParticipant !== undefined,
			autoBackgroundThresholdSeconds: Math.max(0, Math.floor(this.#autoBackgroundThresholdMs / 1000)),
			hasAstGrep: this.session.settings.get("astGrep.enabled"),
			hasAstEdit: this.session.settings.get("astEdit.enabled"),
			hasSearch: this.session.settings.get("search.enabled"),
			hasFind: this.session.settings.get("find.enabled"),
			restrictedAllowedPrefixes: this.session.bashAllowedPrefixes,
			restrictionProfile: this.session.bashRestrictionProfile,
		});
	}

	get parameters(): BashToolSchema {
		const gillEnabled = this.session.settings.get("gill.enabled") === true;
		if (this.#asyncEnabled && gillEnabled) return bashSchemaWithAsyncGill;
		if (this.#asyncEnabled) return bashSchemaWithAsync;
		if (gillEnabled) return bashSchemaBaseGill;
		return bashSchemaBase;
	}

	#formatResultOutput(result: BashResult | BashInteractiveResult): string {
		const outputText = normalizeResultOutput(result);
		return outputText || "(no output)";
	}

	#buildResultText(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number,
		outputText: string,
		artifactFailureNoticeInText = false,
	): string {
		const trimmedOutput = outputText.trim();
		const renderedOutput =
			trimmedOutput && trimmedOutput !== "(no output)" ? outputText : normalizeResultOutput(result);
		if (result.cancelled) {
			throw new ToolError(
				formatBashFailureMessage(
					result,
					renderedOutput || "Command aborted",
					undefined,
					artifactFailureNoticeInText,
				),
			);
		}
		if (isInteractiveResult(result) && result.timedOut) {
			const timeoutMessage = `Command timed out after ${timeoutSec} seconds`;
			const message = renderedOutput ? `${renderedOutput}\n\n${timeoutMessage}` : timeoutMessage;
			throw new ToolError(formatBashFailureMessage(result, message, undefined, artifactFailureNoticeInText));
		}
		if (result.exitCode === undefined) {
			throw new ToolError(
				formatBashFailureMessage(
					result,
					`${outputText}\n\nCommand failed: missing exit status`,
					undefined,
					artifactFailureNoticeInText,
				),
			);
		}
		if (result.exitCode !== 0) {
			const cause = nonZeroExitCause(result);
			throw new ToolError(
				formatBashFailureMessage(result, `${outputText}\n\n${cause}`, undefined, artifactFailureNoticeInText),
			);
		}
		return outputText;
	}

	#buildCompletedResult(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number,
		options: {
			requestedTimeoutSec?: number;
			notices?: readonly string[];
			terminalId?: string;
			artifactReferenceInBody?: boolean;
			activity?: BashActivityDeclaration;
			artifactFailureNoticeInText?: string;
		} = {},
	): AgentToolResult<BashToolDetails> {
		const shortArtifactInBody = !result.truncated && result.artifactId !== undefined;
		let baseBody: string;
		let appendedFailureNotice: string | undefined;
		if (options.artifactReferenceInBody || shortArtifactInBody) {
			const appended = appendArtifactDetails(this.#formatResultOutput(result), result);
			baseBody = appended.text;
			appendedFailureNotice = appended.failureNotice;
		} else {
			baseBody = this.#formatResultOutput(result);
		}
		const notices = options.notices?.filter(Boolean) ?? [];
		const existingFailureNotice =
			appendedFailureNotice ?? structuredArtifactFailureNotice(result) ?? options.artifactFailureNoticeInText;
		const writerNotice = existingFailureNotice ? undefined : artifactWriterFailureNotice(result);
		let bodyFailureNotice = existingFailureNotice;
		const body =
			writerNotice && bodyFailureNotice === undefined
				? `${baseBody}${baseBody.endsWith("\n") ? "" : "\n"}${writerNotice}`
				: baseBody;
		if (writerNotice && bodyFailureNotice === undefined) bodyFailureNotice = writerNotice;
		const outputLines = [body];
		if (notices.length > 0) outputLines.push("", ...notices);
		const outputText = outputLines.join("\n");
		const artifactFailureOwnedByBody =
			artifactFailureDiagnosticForResult(result) !== undefined && bodyFailureNotice !== undefined;
		const details: BashToolDetails = { timeoutSeconds: timeoutSec };
		if (options.requestedTimeoutSec !== undefined && options.requestedTimeoutSec !== timeoutSec) {
			details.requestedTimeoutSeconds = options.requestedTimeoutSec;
		}
		if (options.terminalId !== undefined) {
			details.terminalId = options.terminalId;
		}
		if (options.activity !== undefined) {
			details.activity = options.activity;
		}
		const resultBuilder = toolResult(details)
			.text(outputText)
			.retention("bash", (result as OutputSummary).viewBytes);
		const gillMeta = "gill" in result ? (result as BashResult).gill : undefined;
		if (gillMeta) resultBuilder.gillDecision(gillMeta);
		const shapingMeta = "shaping" in result ? (result as BashResult).shaping : undefined;
		if (shapingMeta) {
			const shapedResult = result as BashResult;
			resultBuilder.shaping(shapingMeta);
			resultBuilder.truncationMeta(
				gillShapedTruncationMeta({
					artifactId: shapedResult.artifactId ?? shapingMeta.artifactId,
					shape: shapingMeta,
					totalBytes: shapedResult.totalBytes,
					outputBytes: shapedResult.outputBytes,
				}),
			);
		} else {
			const exhaustiveTruncation = exhaustivePageableTruncationOptions(gillMeta, result.totalLines);
			resultBuilder.truncationFromSummary(result, {
				direction: exhaustiveTruncation ? "head" : "tail",
				...(shortArtifactInBody || exhaustiveTruncation ? { noticeOwner: "body" } : {}),
				...(artifactFailureOwnedByBody
					? { artifactFailureNoticeOwner: "body" as const, artifactFailureNoticeText: bodyFailureNotice }
					: {}),
				...(exhaustiveTruncation ?? {}),
			});
		}
		this.#buildResultText(result, timeoutSec, outputText, bodyFailureNotice !== undefined);
		const built = resultBuilder.done();
		if (!gillMeta || (gillMeta.outcome !== "skipped" && gillMeta.stage !== undefined)) {
			return built;
		}
		const builtDetails = built.details as BashToolDetails | undefined;
		const finalMeta = builtDetails?.meta;
		const finalVisibleText = outputText + formatOutputNotice(finalMeta);
		const finalTokens = estimateTextTokensHeuristic(finalVisibleText);
		const disabled = gillMeta.enabled === false || this.session.settings.get("gill.enabled") !== true;
		const finalizedGill: GillDecisionMeta = {
			...gillMeta,
			stage: gillMeta.stage ?? (disabled ? "disabled" : "shaping"),
			...(gillMeta.outcome === "skipped" ? { tokensBefore: finalTokens, tokensAfter: finalTokens } : {}),
		};
		return {
			...built,
			details: {
				...(builtDetails ?? { timeoutSeconds: timeoutSec }),
				meta: { ...(finalMeta ?? {}), gill: finalizedGill },
			},
		};
	}

	#buildBackgroundStartResult(
		jobId: string,
		label: string,
		previewText: string,
		timeoutSec: number,
		options: {
			requestedTimeoutSec?: number;
			notices?: readonly string[];
			terminalId?: string;
			foldReason?: FoldReason;
			activity?: BashActivityDeclaration;
		} = {},
	): AgentToolResult<BashToolDetails> {
		const details: BashToolDetails = {
			timeoutSeconds: timeoutSec,
			async: { state: "running", jobId, type: "bash" },
			meta: { retention: "bash" },
		};
		// A folded client terminal keeps its remote handle, so the editor's live
		// terminal card stays bound to the same id after the fold.
		if (options.terminalId !== undefined) details.terminalId = options.terminalId;
		if (options.requestedTimeoutSec !== undefined && options.requestedTimeoutSec !== timeoutSec) {
			details.requestedTimeoutSeconds = options.requestedTimeoutSec;
		}
		if (options.foldReason !== undefined) details.foldReason = options.foldReason;
		if (options.activity !== undefined) details.activity = options.activity;
		const lines: string[] = [];
		const trimmedPreview = previewText.trimEnd();
		if (trimmedPreview.length > 0) {
			lines.push(trimmedPreview, "");
		}
		if (options.notices?.length) {
			lines.push(...options.notices, "");
		}
		lines.push(`Background job ${jobId} started: ${label}`);
		if (options.foldReason === "steer") lines.push(steerFoldReasonLine(jobId));
		lines.push("Result will be delivered automatically when complete.");
		lines.push(
			"When launched with await:true, end the turn instead of polling; otherwise continue independent work or inspect with job.",
		);
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details,
		};
	}

	#extractTextResult(result: AgentToolResult<BashToolDetails>): string {
		return result.content.find(block => block.type === "text")?.text ?? "";
	}

	async #gillContextFor(
		command: string,
		toolCallId: string | undefined,
		ctx: AgentToolContext | undefined,
		searchTerms?: string,
	): Promise<
		| {
				readonly context: () => Promise<GillCallContext | undefined>;
				readonly secretSnapshot: OutboundSecretSnapshot | undefined;
				readonly authStorage: DecisionCredentialStore | undefined;
				readonly credentialSessionId: string | undefined;
				readonly contextFailureReason?: GillSkipReason;
		  }
		| undefined
	> {
		const settings = this.session.settings;
		const gillContextEnabled = settings.get("gill.enabled") === true && ctx?.sessionManager !== undefined;
		const sessionManager = gillContextEnabled ? ctx?.sessionManager : undefined;
		// Pin the branch and secrets at tool admission so a long/background command cannot
		// pick up later branch text or lose redaction when its secrets file disappears.
		const branch = sessionManager ? [...sessionManager.getBranch()] : [];
		let secretSnapshot = activeOutputSecretSnapshot();
		let admissionRedactor = createOutboundRedactorFromSnapshot(secretSnapshot);
		if (activeOutputRedactionFailed()) {
			return {
				secretSnapshot: undefined,
				authStorage: ctx?.modelRegistry?.authStorage as DecisionCredentialStore | undefined,
				credentialSessionId: ctx?.credentialSessionId,
				context: async () => undefined,
				contextFailureReason: "redaction-failed",
			};
		}
		if (secretSnapshot === undefined && settings.get("secrets.enabled") === true) {
			try {
				secretSnapshot = await loadOutboundSecretSnapshot(settings);
				admissionRedactor = createOutboundRedactorFromSnapshot(secretSnapshot);
			} catch {
				return {
					secretSnapshot: undefined,
					authStorage: ctx?.modelRegistry?.authStorage as DecisionCredentialStore | undefined,
					credentialSessionId: ctx?.credentialSessionId,
					context: async () => undefined,
					contextFailureReason: "redaction-failed",
				};
			}
		}
		return {
			secretSnapshot,
			authStorage: ctx?.modelRegistry?.authStorage as DecisionCredentialStore | undefined,
			credentialSessionId: ctx?.credentialSessionId,
			context: async () => {
				if (!gillContextEnabled || !sessionManager) return undefined;
				let redact = admissionRedactor?.redact;
				if (settings.get("secrets.enabled") === true) {
					try {
						redact = (await createOutboundRedactor(settings, secretSnapshot))?.redact ?? redact;
					} catch {
						return undefined;
					}
				}
				return buildGillCallContext({
					branch,
					toolName: "bash",
					toolCallId,
					params: { command, ...(searchTerms === undefined ? {} : { searchTerms }) },
					source: command,
					redact,
				});
			},
		};
	}

	async #startManagedBashJob(options: {
		await?: boolean;
		command: string;
		commandCwd: string;
		timeoutMs: number;
		timeoutSec: number;
		requestedTimeoutSec?: number;
		notices?: readonly string[];

		resolvedEnv?: Record<string, string>;
		unsetEnv: string[];
		directMasterSpawn: boolean;
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>;
		startBackgrounded: boolean;
		onCompletion?: (jobId: string, backgrounded: boolean) => void;
		/** Immutable attempt-scoped tool call id, when executed via a tool call. */
		toolCallId?: string;
		assertDispatch: () => void;
		artifactPublication: SessionArtifactPublication | undefined;
		outputView?: OutputView;
		/** Accepted activity declaration, mirrored into job progress and result details. */
		activity?: BashActivityDeclaration;
		/** Lazy Gill call context for shaping large Bash output when enabled. */
		gillContext?: () => GillCallContext | undefined | Promise<GillCallContext | undefined>;
		gillSecretSnapshot?: OutboundSecretSnapshot;
		gillAuthStorage?: DecisionCredentialStore;
		gillCredentialSessionId?: string;
		gillContextFailureReason?: GillSkipReason;
	}): Promise<ManagedBashJobHandle> {
		const manager = this.#resolveOwnedJobManager();
		if (!manager) {
			throw new ToolError("Background job manager unavailable for this session.");
		}

		const jobRedaction: BashAdmissionRedaction = {
			snapshot: options.gillSecretSnapshot,
			admissionFailed: options.gillContextFailureReason === "redaction-failed",
		};
		const rawLabel = options.directMasterSpawn ? "gjc sdk spawn" : options.command;
		const label = truncateBackgroundLabel(
			await redactBashAdmissionText(this.session.settings, rawLabel, jobRedaction),
		);
		let latestText = "";
		let backgrounded = options.startBackgrounded;
		const activityDetails = options.activity === undefined ? {} : { activity: options.activity };
		const runningDetails = (jobId: string): Record<string, unknown> | undefined =>
			backgrounded ? { async: { state: "running", jobId, type: "bash" }, ...activityDetails } : undefined;
		const completedDetails = (jobId: string): Record<string, unknown> | undefined =>
			backgrounded ? { async: { state: "completed", jobId, type: "bash" }, ...activityDetails } : undefined;
		const failedDetails = (jobId: string): Record<string, unknown> | undefined =>
			backgrounded ? { async: { state: "failed", jobId, type: "bash" }, ...activityDetails } : undefined;
		const completion = Promise.withResolvers<ManagedBashJobCompletion>();

		options.assertDispatch();
		const jobId = manager.register(
			"bash",
			label,
			async ({ jobId, signal: runSignal, reportProgress }) => {
				const job = manager.getJob(jobId);
				const redactJobText = (text: string) => redactBashAdmissionText(this.session.settings, text, jobRedaction);
				const artifactPublisher = createBashArtifactPublisher(
					options.artifactPublication,
					this.session.settings,
					jobRedaction,
				);
				const spillThreshold = resolveBashOutputSinkTailBytes(this.session.settings);
				const headBytes = resolveBashOutputSinkHeadBytes(this.session.settings);
				const maskedTail = new TailBuffer(spillThreshold);
				let jobCompleted = false;
				const outputBatcher = createMaskedStreamBatcher({
					settings: this.session.settings,
					redaction: jobRedaction,
					emit: text => {
						manager.appendOutput(jobId, text);
						maskedTail.append(text);
						if (jobCompleted) return;
						latestText = maskedTail.text();
						void reportProgress(latestText, runningDetails(jobId));
					},
				});
				// Only a foreground wait blocks the turn; once folded or started in the
				// background the agent is free and this tool call has already settled.
				const awaitingInput = new AwaitingInputDetector({
					onDetect: signal => {
						if (backgrounded) return;
						void options.onUpdate?.({
							content: [{ type: "text", text: latestText }],
							details: { ...activityDetails, awaitingInput: signal },
						});
					},
				});

				let executionResult: BashResult | BashInteractiveResult | undefined;
				try {
					const result = options.directMasterSpawn
						? await this.#runDirectMasterSpawn(
								options.command,
								options.commandCwd,
								options.timeoutMs,
								runSignal,
								options.resolvedEnv,
							)
						: await executeBash(options.command, {
								sandboxRoot: this.session.filesystemRoot,
								confineNetworkMode: this.session.confineNetworkMode,
								cwd: options.commandCwd,
								settings: this.session.settings,
								sessionKey: `${this.session.getSessionId?.() ?? ""}:async:${jobId}`,
								timeout: options.timeoutMs,
								signal: runSignal,
								env: options.resolvedEnv,
								unsetEnv: options.unsetEnv,
								artifactPublisher,
								spillThreshold,
								headBytes,
								outputView: options.outputView,
								matchSourceBudget: matchSourceBudgetForSession(this.session),
								oneShot: true,
								ignoreShellPrefix: this.#isolateRestrictedShell(),
								disableShellSnapshot: true,
								// onChunk is throttled and drops chunks inside the window; the
								// detector must see every chunk, so it reads the raw stream.
								internalRawChunk: true,
								onRawChunk: chunk => {
									awaitingInput.push(chunk);
									outputBatcher.push(chunk);
								},
								onMinimizedSave: async originalText =>
									publishBashOriginalArtifact(
										options.artifactPublication,
										originalText,
										this.session.settings,
										jobRedaction,
										job,
									),
								gillContext: options.gillContext,
								gillSecretSnapshot: options.gillSecretSnapshot,
								gillAuthStorage: options.gillAuthStorage,
								gillCredentialSessionId: options.gillCredentialSessionId,
								gillContextFailureReason: options.gillContextFailureReason,
								gillNoticeText: formatBashNoticeReserve(options.notices),
								baselineIncludesTruncationNotice: true,
							});
					await outputBatcher.flush();
					const maskedResult = await maskBashResultForAdmission(result, this.session.settings, jobRedaction);
					executionResult = maskedResult;
					rememberBashOutputNotice(job, maskedResult);
					awaitingInput.dispose();
					const finalResult = this.#buildCompletedResult(maskedResult, options.timeoutSec, {
						requestedTimeoutSec: options.requestedTimeoutSec,
						notices: options.notices,
						artifactReferenceInBody: true,
						activity: options.activity,
					});
					const rawFinalText = this.#extractTextResult(finalResult);
					const finalText = await redactJobText(rawFinalText);
					const reportedResult =
						finalText === rawFinalText
							? finalResult
							: {
									...finalResult,
									content: finalResult.content.map(block =>
										block.type === "text" && block.text === rawFinalText
											? { ...block, text: finalText }
											: block,
									),
								};
					latestText = finalText;
					jobCompleted = true;
					options.onCompletion?.(jobId, backgrounded);
					completion.resolve({ kind: "completed", result: reportedResult });
					// The manager catches observer errors; never tie job lifetime to UI progress.
					void reportProgress(finalText, completedDetails(jobId));
					return finalText;
				} catch (error) {
					await outputBatcher.flush();
					awaitingInput.dispose();
					const redactedError = await redactBashErrorForAdmission(error, this.session.settings, jobRedaction);
					const message = redactedError.message;
					latestText = message;
					jobCompleted = true;
					options.onCompletion?.(jobId, backgrounded);
					completion.resolve({ kind: "failed", error: redactedError, result: executionResult });
					void reportProgress(message, failedDetails(jobId));
					throw redactedError;
				}
			},
			{
				ownerId: this.session.getAgentId?.() ?? undefined,
				isProducerCurrent: this.session.captureInheritedArtifactOwner?.(),
				await: options.await,
				onProgress: async (text, details) => {
					latestText = text;
					await options.onUpdate?.({
						content: [{ type: "text", text }],
						// Backgrounded frames carry the job details verbatim; a foreground
						// frame has no job facts, but the activity declaration is per-call
						// metadata and stays attached so partial results are self-describing.
						details: backgrounded ? ((details ?? {}) as BashToolDetails) : (activityDetails as BashToolDetails),
					});
				},
			},
		);
		const jobGeneration = manager.getJob(jobId)?.generation ?? jobId;
		const unregisterOwnerCleanup = manager.registerOwnerCleanup(this.session.getAgentId?.() ?? "0-Main", () => {
			manager.failNow(jobId, jobGeneration, "Bash job owner was torn down.");
		});
		void completion.promise.finally(unregisterOwnerCleanup);
		registerOwnedIfLineaged(
			manager,
			options.toolCallId,
			jobId,
			this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? undefined,
		);

		return {
			jobId,
			label,
			completion: completion.promise,
			getLatestText: () => latestText,
			setBackgrounded: (nextBackgrounded: boolean) => {
				backgrounded = nextBackgrounded;
			},
		};
	}

	/**
	 * The session's ENDPOINT-owned AsyncJobManager, falling back to the
	 * process-global instance. Concurrent top-level sessions each register
	 * their manager under their endpoint (sdk/session.ts), so a job created
	 * by THIS session must be stored in THIS session's manager — otherwise a
	 * Bash launched by session A lands in the last-created session B's
	 * manager while registering as A-owned, an A scope:"owned" abort then
	 * consults A's endpoint manager and cannot cancel the actual job, and a
	 * later missing-job settlement can retire the tuple while the job keeps
	 * running (review thread P1).
	 */
	#resolveOwnedJobManager(): AsyncJobManager | undefined {
		const endpointId = this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? undefined;
		if (this.session.getAsyncJobManager) return this.session.getAsyncJobManager();
		return AsyncJobManager.forEndpoint(endpointId) ?? AsyncJobManager.instance();
	}

	/**
	 * Race a managed job against the auto-background threshold, an explicit fold
	 * (chord / SDK control / steer), and abort. A steer that arrives once the
	 * command has run for {@link STEER_FOLD_GRACE_MS} requests a `steer` fold,
	 * which settles this wait through the same foreground claim as the
	 * chord; a steer inside the grace window is ignored here and consumed at the
	 * ordinary tool boundary once the command finishes.
	 */
	async #waitForManagedBashJob(
		job: ManagedBashJobHandle,
		thresholdMs: number | undefined,
		signal: AbortSignal | undefined,
		foreground: BashForeground,
		foldAdapter: FoldAdapter,
	): Promise<ManagedBashJobCompletion | { kind: "running"; reason: FoldReason } | { kind: "aborted" }> {
		const onAbort = () => foreground.settle({ kind: "aborted" });
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		const fallback = () => {
			if (foreground.settle({ kind: "running", reason: "timer" }) === "resolved") job.setBackgrounded(true);
		};
		const startedAt = Date.now();
		const thresholdTimer =
			thresholdMs === undefined
				? undefined
				: setTimeout(
						() => {
							const requestFold = this.session.requestForegroundBashBackground;
							if (!requestFold) {
								fallback();
								return;
							}
							void requestFold("timer", foldAdapter)
								.then(folded => {
									if (!folded) fallback();
								})
								.catch(error => {
									logger.warn("Timer-triggered fold failed", {
										jobId: foldAdapter.jobId,
										error: error instanceof Error ? error.message : String(error),
									});
									fallback();
								});
						},
						Math.max(0, thresholdMs),
					);
		const stopSteerWatch = watchSteerForFold(
			this.session,
			startedAt,
			fold => fold("steer", foldAdapter),
			foldAdapter.jobId,
		);
		try {
			const outcome = await foreground.promise;
			return outcome.kind === "terminal" ? await job.completion : outcome;
		} finally {
			stopSteerWatch();
			if (thresholdTimer !== undefined) clearTimeout(thresholdTimer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	#resolveAutoBackgroundWaitMs(timeoutMs: number): number {
		if (this.#autoBackgroundThresholdMs <= 0) return 0;
		const timeoutBufferMs = 1_000;
		return Math.max(0, Math.min(this.#autoBackgroundThresholdMs, timeoutMs - timeoutBufferMs));
	}

	/**
	 * Build the fully-prepared parameters for a `bash`-flavored execution
	 * (interceptors, internal URL expansion, env resolution, cwd validation,
	 * timeout clamp). Used by both `execute()` and the public `startMonitorJob`
	 * helper after `AgentSession` has applied the public-tool permission gate, so
	 * Monitor inherits Bash's cwd / env / artifact / interceptor pipeline 1:1.
	 */
	/** Read-only and workflow allowlists must not source a snapshot or a shell prefix. */
	#isolateRestrictedShell(): boolean {
		return this.session.bashRestrictionProfile === "read-only" || (this.session.bashAllowedPrefixes?.length ?? 0) > 0;
	}

	async #prepareBashExecution(
		input: { command: string; env?: Record<string, string>; timeout?: number; cwd?: string },
		assertOwner: () => void,
		ctx?: AgentToolContext,
		signal?: AbortSignal,
		interactive = false,
		clientTerminalEligible = false,
	): Promise<{
		command: string;
		commandCwd: string;
		resolvedEnv: Record<string, string>;
		unsetEnv: string[];
		directMasterSpawn: boolean;
		requiresFreshShell: boolean;
		requestedTimeoutSec: number;
		timeoutSec: number;
		timeoutMs: number;
		notices: string[];
	}> {
		let command = input.command;
		let cwd = input.cwd;
		const env = normalizeBashEnv(input.env);
		const assertFreshOwner = (): void => {
			throwIfAborted(signal);
			assertOwner();
		};

		if (this.session.settings.get("bash.stripTrailingHeadTail")) {
			const fixup = applyBashFixups(command);
			if (fixup.stripped.length > 0) {
				command = fixup.command;
			}
		}

		if (!cwd) {
			const extracted = extractLeadingCdCwd(command);
			if (extracted) {
				cwd = extracted.cwd;
				command = extracted.command;
			}
		}

		const rawCommand = input.command;
		const allowedPrefixes = this.session.bashAllowedPrefixes;
		const isRestrictedRalplanArtifactEnv =
			allowedPrefixes &&
			allowedPrefixes.length > 0 &&
			this.session.bashRestrictionProfile !== "read-only" &&
			env &&
			Object.keys(env).length === 1 &&
			Object.hasOwn(env, GJC_RALPLAN_ARTIFACT_ENV) &&
			rawCommand.includes(`--artifact-env ${GJC_RALPLAN_ARTIFACT_ENV}`);
		if (
			(this.session.bashRestrictionProfile === "read-only" || (allowedPrefixes && allowedPrefixes.length > 0)) &&
			env &&
			Object.keys(env).length > 0 &&
			!isRestrictedRalplanArtifactEnv
		) {
			const mode = this.session.bashRestrictionProfile === "read-only" ? "Read-only" : "Restricted role-agent";
			throw new ToolError(
				`${mode} bash only allows the ${GJC_RALPLAN_ARTIFACT_ENV} env override for --artifact-env.`,
			);
		}
		if (allowedPrefixes && allowedPrefixes.length > 0) {
			const commandsToCheck = rawCommand === command ? [command] : [rawCommand, command];
			const invocationCwd =
				cwd && !cwd.includes("://") && !cwd.includes("local:/")
					? resolveToCwd(cwd, this.session.cwd)
					: this.session.cwd;
			for (const commandToCheck of commandsToCheck) {
				const allowlist = checkBashAllowedPrefixes(commandToCheck, allowedPrefixes, {
					profile: this.session.bashRestrictionProfile,
					...(this.session.bashRestrictionProfile === "read-only"
						? {}
						: {
								gjcSessionBinding: {
									sessionId: this.session.getSessionId?.() ?? null,
									credentialSessionId: this.session.getCredentialSessionId?.() ?? null,
									worktreeRoot: this.session.cwd,
									invocationCwd,
								},
							}),
				});
				if (!allowlist.allowed) {
					throw new ToolError(allowlist.reason ?? "Command blocked by restricted role-agent bash allowlist.");
				}
			}
		}
		if (this.session.bashRestrictionProfile === "read-only") {
			const normalizedReadOnlyCommand = normalizeReadOnlyBashCommand(command);
			if (!normalizedReadOnlyCommand) {
				throw new ToolError("Read-only bash command could not be normalized safely.");
			}
			command = normalizedReadOnlyCommand;
		}

		// Check both the original command and the cwd-normalized command so
		// leading `cd ... &&` wrappers do not hide either shell-navigation rules
		// or the dedicated-tool command that follows the directory change.
		if (this.session.bashRestrictionProfile !== "read-only" && this.session.settings.get("bashInterceptor.enabled")) {
			const rules = this.session.settings.getBashInterceptorRules();
			const commandsToCheck = rawCommand === command ? [command] : [rawCommand, command];
			for (const commandToCheck of commandsToCheck) {
				const interception = checkBashInterception(commandToCheck, ctx?.toolNames ?? [], rules);
				if (interception.block) {
					throw new ToolError(interception.message ?? "Command blocked");
				}
			}
		}

		const activeModel = this.session.model;
		const composerPolicy = checkComposerBashPolicy({
			modelId: this.session.getActiveModelString?.() ?? this.session.getModelString?.() ?? activeModel?.id,
			provider: activeModel?.provider,
			commands: rawCommand === command ? [command] : [rawCommand, command],
		});
		if (!composerPolicy.allowed) {
			throw new ToolError(composerPolicy.message);
		}

		// The session's REQUESTED directory (getSessionAgentDir) takes
		// precedence over the global Settings singleton, which may belong
		// to an earlier session. URL checks and the child environment use
		// this same value.
		const sessionAgentDir = this.session.getSessionAgentDir?.() ?? this.session.settings?.getAgentDir?.();
		const rawLocalOptions: LocalProtocolOptions = this.session.getLocalProtocolOptions?.() ?? {
			getAgentDir: () => this.session.getSessionAgentDir?.() ?? this.session.settings.getAgentDir(),
			getArtifactsDir: this.session.getArtifactsDir,
			isManagedDestination: this.session.isManagedSessionDestination,
			getSessionId: this.session.getSessionId,
		};
		const internalUrlOptions: InternalUrlExpansionOptions = {
			skills: this.session.skills ?? [],
			// Session-scoped: the rule registry is process-global, so `rule://` must
			// resolve against this session's own list instead of the last one loaded.
			rules: this.session.rules,
			internalRouter: InternalUrlRouter.instance(),
			localOptions: guardLocalProtocolOptions(rawLocalOptions, assertFreshOwner),
			assertOwner: assertFreshOwner,
			sessionCwd: this.session.cwd,
			sessionAgentDir,
			settings: this.session.settings,
		};
		command = await expandInternalUrls(command, {
			...internalUrlOptions,
			ensureLocalParentDirs: this.session.bashRestrictionProfile !== "read-only",
		});
		assertFreshOwner();
		const expandedEnv = env
			? Object.fromEntries(
					await Promise.all(
						Object.entries(env).map(async ([key, value]) => [
							key,
							key === GJC_RALPLAN_ARTIFACT_ENV
								? value
								: await expandInternalUrls(value, {
										...internalUrlOptions,
										ensureLocalParentDirs: true,
										// An env value is data the executor passes verbatim; the
										// shell never parses it, so command-text quoting and
										// nested-expansion guards do not apply, while the
										// session and path authorization still do.
										context: "data",
									}),
						]),
					),
				)
			: undefined;
		assertFreshOwner();
		// Spawned workflow commands must resolve the SESSION's agent
		// profile: the child's getAgentDir() reads GJC_CODING_AGENT_DIR at
		// module load. Injected per-command (session-scoped), never
		// mutating the host process; an explicit tool-call env wins.
		// An EXPLICIT tool-call env that supplies either supported spelling of
		// the agent-directory override wins over the session injection: the
		// child's getAgentDir() prefers GJC_CODING_AGENT_DIR, so injecting it
		// while the caller only set the legacy PI_CODING_AGENT_DIR alias would
		// silently ignore the caller's override.
		const explicitAgentDirOverride =
			expandedEnv?.GJC_CODING_AGENT_DIR !== undefined || expandedEnv?.PI_CODING_AGENT_DIR !== undefined;
		// The master capability is a one-shot authority for the direct spawn CLI,
		// never ambient state for ordinary Bash or a chained/pipelined descendant.
		// Check both spellings so cwd normalization or URL expansion cannot turn a
		// command that contained shell syntax into a privileged one.
		const directMasterSpawn = isStrictDirectSdkSpawnCommand(rawCommand) && isStrictDirectSdkSpawnCommand(command);
		const clientBridge =
			clientTerminalEligible && this.session.bashRestrictionProfile !== "read-only"
				? this.session.getClientBridge?.()
				: undefined;
		const clientTerminalActive = Boolean(
			!directMasterSpawn && clientBridge?.capabilities.terminal && clientBridge.createTerminal,
		);
		const masterCapability = directMasterSpawn ? this.session.getMasterBashCapability?.() : undefined;
		// Master ownership is lineage identity, not session identity: it travels
		// under its own variable on every bash env so a master-owned child can
		// still read its OWN id from GJC_SESSION_ID (issue #5374).
		const masterOwnerSessionId = this.session.getMasterOwnerSessionId?.();
		const skipProjectSettings =
			this.session.settings?.skipsProjectSettings === true || this.session.filesystemRoot !== undefined;
		const commandEnvOverrides = masterCommandEnvOverrides(expandedEnv, directMasterSpawn);
		const resolvedEnv = {
			...buildGjcRuntimeSessionEnv({
				sessionFile: null,
				sessionId: this.session.getSessionId?.(),
				cwd: this.session.cwd,
				skipProjectSettings,
			}),
			...(sessionAgentDir && (!explicitAgentDirOverride || directMasterSpawn)
				? { GJC_CODING_AGENT_DIR: sessionAgentDir }
				: {}),
			...commandEnvOverrides,
			[GJC_SKIP_PROJECT_SETTINGS_ENV]: skipProjectSettings ? "1" : "0",
			...(masterCapability ? { [MASTER_CAPABILITY_ENV]: masterCapability } : {}),
			...(masterOwnerSessionId ? { [MASTER_OWNER_SESSION_ENV]: masterOwnerSessionId } : {}),
			...(this.session.bashRestrictionProfile === "read-only" ? READ_ONLY_BASH_ENV : {}),
			...(allowedPrefixes && allowedPrefixes.length > 0 ? { [GJC_RESTRICTED_ROLE_AGENT_BASH_ENV]: "1" } : {}),
		};
		// A non-master session must not pass through an owner id inherited from a
		// master that started it: `gjc sdk search` and `session list` would then
		// mark that master's children as this caller's own (`spawnedBy.self`).
		const unsetEnv = [
			...COORDINATOR_ONLY_BASH_ENV.filter(name => !Object.hasOwn(expandedEnv ?? {}, name)),
			...(masterOwnerSessionId ? [] : [MASTER_OWNER_SESSION_ENV]),
		];

		if (cwd?.includes("://") || cwd?.includes("local:/")) {
			cwd = await expandInternalUrls(cwd, { ...internalUrlOptions, noEscape: true });
		}

		const commandCwd = cwd ? resolveToCwd(cwd, this.session.cwd) : this.session.cwd;
		// Checked before anything touches the directory, so an outside cwd is not even stat'ed.
		if (this.session.filesystemRoot) {
			if (await directoryEscapesWorkspace(this.session.filesystemRoot, commandCwd)) {
				throw new ToolError(
					`Working directory escapes the confined session root (${this.session.filesystemRoot}): ${commandCwd}. This session can only use its cwd and descendants.`,
				);
			}
		}
		if (this.session.filesystemRoot) {
			// Looked up through the pinned walk, with one message for every failure, so a
			// cwd swapped for an outside symlink after the check above reports nothing
			// about what it now points at.
			const confinement = WorkspaceConfinement.forRoot(this.session.filesystemRoot);
			const kind = await runWithWorkspaceConfine(confinement, () => pathKindInsideActiveWorkspace(commandCwd)).catch(
				() => undefined,
			);
			if (kind !== "directory") {
				throw new ToolError(
					`Working directory is not an existing directory beneath the confined session root: ${commandCwd}. Pass an existing directory as \`cwd\`; the command was not run.`,
				);
			}
		} else {
			let cwdStat: fs.Stats;
			try {
				cwdStat = await fs.promises.stat(commandCwd);
			} catch (err) {
				if (isEnoent(err)) {
					throw new ToolError(
						`Working directory does not exist: ${commandCwd}. Pass an existing directory as \`cwd\` (relative paths resolve against ${this.session.cwd}); the command was not run.`,
					);
				}
				throw err;
			}
			if (!cwdStat.isDirectory()) {
				throw new ToolError(`Working directory is not a directory: ${commandCwd}`);
			}
		}
		if (this.session.bashRestrictionProfile === "read-only" || (allowedPrefixes?.length ?? 0) > 0) {
			await assertCwdInsideWorkspace(this.session.cwd, commandCwd);
		}
		// Issue #8338: refuse recursive deletion of the filesystem root, the home
		// directory, the session root, or a parent of the working directory.
		// Variables expand from the environment the command will run with.
		const inheritedEnv = projectSafeSpawnEnv();
		const shellConfig = this.session.settings.getShellConfig();
		const guardEnv: Record<string, string | undefined> = {
			...inheritedEnv,
			...stripProjectSpawnHooks({ ...shellConfig.env }),
		};
		// Match executeBash: inherited lifecycle markers are scrubbed, and the
		// native command overlay applies explicit values after inherited unsets.
		delete guardEnv.GJC_LIFECYCLE_REQUEST_ID;
		for (const name of unsetEnv) delete guardEnv[name];
		const requestedTimeoutSec = input.timeout ?? 300;
		const timeoutSec = clampTimeout("bash", requestedTimeoutSec);
		const timeoutMs = timeoutSec * 1000;
		const options = {
			shell: shellConfig.shell,
			// Non-PTY execution runs Brush Bash mode rather than launching the configured shell.
			brushBash: !interactive,
			prefix: interactive || this.#isolateRestrictedShell() || directMasterSpawn ? undefined : shellConfig.prefix,
			// The PTY path launches the configured shell as a login shell, whose startup
			// files can reassign CDPATH or redefine commands after this environment is captured.
			loginShell: interactive,
			// An ACP client terminal executes with its own home directory and platform,
			// which this process cannot verify from the server-side roots.
			remoteTerminal: clientTerminalActive,
			cwd: commandCwd,
			sessionRoot: this.session.cwd,
			home: getTrustedHomeDir(),
			inheritedHome: inheritedEnv.HOME,
			env: guardEnv,
		};
		const recursiveDeletion = await runBashPreflight(
			{ command, options, overlay: { ...NON_INTERACTIVE_ENV, ...resolvedEnv } },
			signal,
			timeoutMs,
		);
		if (recursiveDeletion.block) {
			throw new ToolError(recursiveDeletion.reason ?? "Blocked: recursive deletion of a protected directory.");
		}
		// Issue #5039: refuse tmux write verbs whose target resolves to this
		// agent's own tmux pane — such bytes forge a human `user` turn in the
		// transcript. This is after command/env/cwd preparation but before any
		// spawn, so guard discovery matches execution without trusting caller env
		// for the agent's tmux identity. A confined command cannot reach the host tmux
		// server (the sandbox denies host Unix sockets), and the guard itself would run
		// `tmux` on the host with the command's environment, so it is skipped there.
		if (this.session.bashRestrictionProfile !== "read-only" && !this.session.filesystemRoot) {
			const shellConfigEnv = this.session.settings.getShellConfig().env;
			const injection = await checkTmuxSelfInjection(command, {
				env: process.env,
				cwd: commandCwd,
				executionEnv: { ...process.env, ...shellConfigEnv, ...resolvedEnv },
			});
			if (injection.block) {
				throw new ToolError(injection.reason ?? "Blocked: tmux self-pane injection.");
			}
		}
		// Direct master spawn parses the original command itself and does not source
		// a shell snapshot. Every other restricted workflow command is rebound here,
		// after the allowlist and interceptor have seen the caller's text.
		if (
			!directMasterSpawn &&
			this.session.bashRestrictionProfile !== "read-only" &&
			allowedPrefixes &&
			allowedPrefixes.length > 0
		) {
			const normalizedWorkflowCommand = normalizeWorkflowBashCommand(command, allowedPrefixes, {
				profile: "workflow",
				gjcSessionBinding: {
					sessionId: this.session.getSessionId?.() ?? null,
					credentialSessionId: this.session.getCredentialSessionId?.() ?? null,
					worktreeRoot: this.session.cwd,
					invocationCwd: commandCwd,
				},
			});
			if (!normalizedWorkflowCommand) {
				throw new ToolError("Restricted role-agent bash command could not be normalized safely.");
			}
			command = normalizedWorkflowCommand;
		}

		throwIfAborted(signal);
		const notices: string[] = [];
		const timeoutClampNotice = formatTimeoutClampNotice(requestedTimeoutSec, timeoutSec);
		if (timeoutClampNotice) notices.push(timeoutClampNotice);
		const sleepAdvisory = longSleepAdvisory(command, timeoutSec);
		if (sleepAdvisory) notices.push(sleepAdvisory);

		return {
			command,
			commandCwd,
			resolvedEnv,
			unsetEnv,
			directMasterSpawn,
			requiresFreshShell: recursiveDeletion.requiresFreshShell === true,
			requestedTimeoutSec,
			timeoutSec,
			timeoutMs,
			notices,
		};
	}

	async #runDirectMasterSpawn(
		command: string,
		commandCwd: string,
		timeoutMs: number,
		signal: AbortSignal | undefined,
		resolvedEnv: Record<string, string> | undefined,
	): Promise<BashResult> {
		const masterCapability = resolvedEnv?.[MASTER_CAPABILITY_ENV];
		const ownerSessionId = resolvedEnv?.[MASTER_OWNER_SESSION_ENV];
		const sessionAgentDir = resolvedEnv?.GJC_CODING_AGENT_DIR;
		if (masterCapability === undefined || ownerSessionId === undefined || sessionAgentDir === undefined)
			throw new ToolError("Master spawn authority context is unavailable.");
		const args = parseDirectSdkSpawnArgs(command);
		args.agentDir = sessionAgentDir;
		if (args.cwd !== undefined && !path.isAbsolute(args.cwd)) args.cwd = path.resolve(commandCwd, args.cwd);
		const spawnEnv: Record<string, string> = {
			...(process.env as Record<string, string>),
			[MASTER_CAPABILITY_ENV]: masterCapability,
			[MASTER_OWNER_SESSION_ENV]: ownerSessionId,
			GJC_CODING_AGENT_DIR: sessionAgentDir,
		};
		// Direct master spawn already drops caller env overrides. Drop an inherited
		// lifecycle marker too. This path does not forward an explicit tool value.
		delete spawnEnv.GJC_LIFECYCLE_REQUEST_ID;
		const request = runSdkSpawn(args, {
			env: spawnEnv,
		});
		const timeout = Bun.sleep(timeoutMs).then(() => {
			throw new ToolError(`Command timed out after ${Math.ceil(timeoutMs / 1000)} seconds`);
		});
		const aborted = Promise.withResolvers<never>();
		const onAbort = (): void => aborted.reject(new ToolAbortError("Command aborted"));
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		let result: Awaited<typeof request>;
		try {
			result = await Promise.race([request, timeout, aborted.promise]);
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		const output = args.json ? JSON.stringify(result.rendered) : renderSpawnTable(result.rendered);
		const outputBytes = Buffer.byteLength(output, "utf8");
		const outputLines = output.split("\n").length;
		return {
			output,
			exitCode: result.exitCode,
			cancelled: false,
			truncated: false,
			totalLines: outputLines,
			totalBytes: outputBytes,
			outputLines,
			outputBytes,
		};
	}

	async #executeDirectMasterSpawn(
		command: string,
		commandCwd: string,
		timeoutSec: number,
		timeoutMs: number,
		requestedTimeoutSec: number,
		notices: readonly string[],
		signal: AbortSignal | undefined,
		resolvedEnv: Record<string, string>,
		activity: BashActivityDeclaration | undefined,
		redaction: BashAdmissionRedaction,
	): Promise<AgentToolResult<BashToolDetails>> {
		const result = await this.#runDirectMasterSpawn(command, commandCwd, timeoutMs, signal, resolvedEnv);
		const maskedResult = await maskBashResultForAdmission(result, this.session.settings, redaction);
		return this.#buildCompletedResult(maskedResult, timeoutSec, { requestedTimeoutSec, notices, activity });
	}

	/**
	 * Start a background bash job for the Monitor tool. Reuses the full Bash
	 * pipeline (interceptors, internal-URL expansion, env, cwd, timeout); the
	 * public `monitor` tool itself is ACP-gated by `AgentSession` before this
	 * helper is called. The caller-supplied `onRawLine` callback is invoked once
	 * per newline-terminated stdout chunk, between turns, so the upstream Claude
	 * Code "Each stdout line is a task-notification event" semantics are preserved
	 * through the agent's existing background-task delivery path.
	 */
	async startMonitorJob(
		input: { command: string; cwd?: string; timeout?: number; env?: Record<string, string>; await?: boolean },
		opts: {
			ownerId?: string;
			label?: string;
			description?: string;
			ctx?: AgentToolContext;
			signal?: AbortSignal;
			toolCallId?: string;
			onRawLine?: (line: string, jobId: string) => void;
			shouldAcceptRawLine?: (jobId: string) => boolean;
			lifecycle?: import("../async").AsyncJobLifecycleCleanup;
			/**
			 * Asked once when the command exits successfully. Returning true
			 * acknowledges the job's own completion delivery before the manager
			 * settles it, so no async-result is enqueued: the caller's stdout
			 * notifications already reported the run (#7993).
			 */
			shouldAcknowledgeCompletion?: () => boolean;
		} = {},
	): Promise<{
		jobId: string;
		label: string;
		description?: string;
		command: string;
		commandCwd: string;
	}> {
		const manager = this.#resolveOwnedJobManager();
		if (!manager) {
			throw new ToolError("Async job manager unavailable for this session.");
		}
		if (!manager.hasCapacity()) {
			throw new ToolError("Background job limit reached. Wait for running jobs to finish or cancel one.");
		}
		const assertOwner = captureToolArtifactOwner(this.session);
		const artifactPublication = captureBashArtifactPublication(this.session);
		const prepared = await this.#prepareBashExecution(input, assertOwner, opts.ctx, opts.signal);
		const monitorInvocation = await this.#gillContextFor(prepared.command, opts.toolCallId, opts.ctx);
		const monitorRedaction: BashAdmissionRedaction = {
			snapshot: monitorInvocation?.secretSnapshot,
			admissionFailed: monitorInvocation?.contextFailureReason === "redaction-failed",
		};
		const rawMonitorLabel = opts.label ?? prepared.command;
		const label = truncateBackgroundLabel(
			await redactBashAdmissionText(this.session.settings, rawMonitorLabel, monitorRedaction),
		);
		const description =
			opts.description === undefined
				? undefined
				: await redactBashAdmissionText(this.session.settings, opts.description, monitorRedaction);
		const command = await redactBashAdmissionText(this.session.settings, prepared.command, monitorRedaction);
		const monitorTimeoutMs = input.timeout === undefined ? null : prepared.timeoutMs;
		const onRawLine = opts.onRawLine;
		let currentJobId = "";
		let cursorOffset = 0;
		let lineBuffer = "";
		const dispatchLines = (chunk: string) => {
			if (opts.shouldAcceptRawLine?.(currentJobId) === false) return;
			if (!onRawLine) return;
			lineBuffer += chunk;
			let newlineIndex = lineBuffer.indexOf("\n");
			while (newlineIndex !== -1) {
				const line = lineBuffer.slice(0, newlineIndex);
				lineBuffer = lineBuffer.slice(newlineIndex + 1);
				if (opts.shouldAcceptRawLine?.(currentJobId) === false) return;
				try {
					onRawLine(line, currentJobId);
				} catch (error) {
					logger.warn("Monitor onRawLine callback failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
				newlineIndex = lineBuffer.indexOf("\n");
			}
		};
		const flushTrailingLine = () => {
			if (!onRawLine) return;
			if (opts.shouldAcceptRawLine?.(currentJobId) === false) return;
			if (lineBuffer.length === 0) return;
			const remainder = lineBuffer;
			lineBuffer = "";
			try {
				onRawLine(remainder, currentJobId);
			} catch (error) {
				logger.warn("Monitor onRawLine callback failed (trailing)", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};

		const ownerId = opts.ownerId ?? this.session.getAgentId?.() ?? undefined;
		assertOwner();
		const jobId = manager.register(
			"bash",
			label,
			async ({ jobId: id, signal, reportProgress }) => {
				const job = manager.getJob(id);
				const artifactPublisher = createBashArtifactPublisher(
					artifactPublication,
					this.session.settings,
					monitorRedaction,
				);
				const spillThreshold = resolveBashOutputSinkTailBytes(this.session.settings);
				const headBytes = resolveBashOutputSinkHeadBytes(this.session.settings);
				const maskedTail = new TailBuffer(spillThreshold);
				const outputBatcher = createMaskedStreamBatcher({
					settings: this.session.settings,
					redaction: monitorRedaction,
					emit: text => {
						manager.appendOutput(id, text);
						const slice = manager.readOutputSince(id, cursorOffset, ownerId ? { ownerId } : undefined);
						if (!slice) return;
						cursorOffset = slice.nextOffset;
						dispatchLines(slice.text);
						maskedTail.append(text);
						void reportProgress(maskedTail.text(), {
							async: { state: "running", jobId: id, type: "bash" },
						});
					},
				});

				try {
					const result = await executeBash(prepared.command, {
						sandboxRoot: this.session.filesystemRoot,
						confineNetworkMode: this.session.confineNetworkMode,
						cwd: prepared.commandCwd,
						settings: this.session.settings,
						sessionKey: `${this.session.getSessionId?.() ?? ""}:monitor:${id}`,
						timeout: monitorTimeoutMs,
						signal,
						env: prepared.resolvedEnv,
						unsetEnv: prepared.unsetEnv,
						artifactPublisher,
						spillThreshold,
						headBytes,
						matchSourceBudget: matchSourceBudgetForSession(this.session),
						oneShot: true,
						ignoreShellPrefix: this.#isolateRestrictedShell() || prepared.directMasterSpawn,
						disableShellSnapshot: true,
						gillSecretSnapshot: monitorInvocation?.secretSnapshot,
						gillContextFailureReason: monitorInvocation?.contextFailureReason,
						internalRawChunk: true,
						onRawChunk: chunk => outputBatcher.push(chunk),
						onMinimizedSave: originalText =>
							publishBashOriginalArtifact(
								artifactPublication,
								originalText,
								this.session.settings,
								monitorRedaction,
								job,
							),
					});
					await outputBatcher.flush();
					flushTrailingLine();
					const maskedResult = await maskBashResultForAdmission(result, this.session.settings, monitorRedaction);
					rememberBashOutputNotice(job, maskedResult);
					const appendedDetails = appendArtifactDetails(maskedResult.output || "(no output)", maskedResult);
					const resultText = appendedDetails.text;
					this.#buildResultText(
						maskedResult,
						prepared.timeoutSec,
						resultText,
						appendedDetails.failureNotice !== undefined,
					);
					const redactedResultText = await redactBashAdmissionText(
						this.session.settings,
						resultText,
						monitorRedaction,
					);
					if (opts.shouldAcknowledgeCompletion?.()) manager.acknowledgeDeliveries([id]);
					return redactedResultText;
				} catch (error) {
					await outputBatcher.flush();
					flushTrailingLine();
					throw await redactBashErrorForAdmission(
						error instanceof Error ? error : new Error(String(error)),
						this.session.settings,
						monitorRedaction,
					);
				}
			},
			{
				ownerId,
				isProducerCurrent: this.session.captureInheritedArtifactOwner?.(),
				await: input.await,
				metadata: { monitor: true },
				lifecycle: opts.lifecycle,
			},
		);
		// Monitor jobs are exact owned background work of the turn that started
		// them: register the five-tuple so scope:"owned" terminal abort stops the
		// monitor too (review thread P2).
		registerOwnedIfLineaged(
			manager,
			opts.toolCallId,
			jobId,
			this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? undefined,
		);
		currentJobId = jobId;
		return {
			jobId,
			label,
			...(description === undefined ? {} : { description }),
			command,
			commandCwd: prepared.commandCwd,
		};
	}

	async execute(
		toolCallId: string,
		{
			command: rawCommand,
			env: rawEnv,
			timeout: rawTimeout = 300,
			cwd,

			async: asyncRequested = false,
			await: awaitRequested = false,
			pty = false,
			output,
			activity,
			searchTerms,
		}: BashToolInput,
		signal?: AbortSignal,
		observer?: AgentToolUpdateCallback<BashToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BashToolDetails>> {
		// A void callback may still return a promise. Keep synchronous throws on
		// their existing cleanup path, but never await or leak an async rejection.
		const onUpdate: AgentToolUpdateCallback<BashToolDetails> | undefined = observer
			? frame => {
					const pending: unknown = observer(frame);
					if (pending !== undefined)
						void Promise.resolve(pending).catch(() => logger.warn("Bash progress observer rejected"));
				}
			: undefined;
		if (awaitRequested && !asyncRequested) throw new ToolError("await:true requires async:true.");
		const outputView = resolveOutputView(output);

		if (asyncRequested && !this.#asyncEnabled) {
			throw new ToolError("Async bash execution is disabled. Enable async.enabled to use async mode.");
		}
		if (this.session.bashRestrictionProfile === "read-only" && pty) {
			throw new ToolError("Read-only bash does not allow PTY mode.");
		}
		const admissionManager = this.#resolveOwnedJobManager();
		if (asyncRequested && !admissionManager) {
			throw new ToolError("Async job manager unavailable for this session.");
		}
		if (admissionManager && !admissionManager.hasCapacity()) {
			throw new ToolError("Background job limit reached. Wait for running jobs to finish or cancel one.");
		}

		const assertOwner = captureToolArtifactOwner(this.session);
		const artifactPublication = captureBashArtifactPublication(this.session);
		const assertDispatchReady = (): void => {
			throwIfAborted(signal);
			assertOwner();
		};
		const ptyUi = !asyncRequested && canUseInteractiveBashPty(pty, ctx) ? ctx?.ui : undefined;
		const prepared = await this.#prepareBashExecution(
			{ command: rawCommand, env: rawEnv, timeout: rawTimeout, cwd },
			assertOwner,
			ctx,
			signal,
			Boolean(ptyUi),
			!asyncRequested && !pty,
		);
		assertOwner();
		const {
			command,
			commandCwd,
			resolvedEnv,
			unsetEnv,
			directMasterSpawn,
			requiresFreshShell,
			requestedTimeoutSec,
			timeoutSec,
			timeoutMs,
			notices: pendingNotices,
		} = prepared;
		const masterCapability = directMasterSpawn ? resolvedEnv[MASTER_CAPABILITY_ENV] : undefined;
		if (directMasterSpawn && this.session.filesystemRoot) {
			throw new ToolError(
				"Direct master spawn is unavailable in a confined session because the child process is not sandboxed.",
			);
		}
		if (directMasterSpawn && outputView) {
			throw new ToolError("The output option is not supported for direct master spawn; retry without it.");
		}
		if (directMasterSpawn && masterCapability !== undefined && !asyncRequested) {
			assertDispatchReady();
			const gillInvocation = await this.#gillContextFor(command, toolCallId, ctx, searchTerms);
			const directRedaction: BashAdmissionRedaction = {
				snapshot: gillInvocation?.secretSnapshot,
				admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
			};
			try {
				return await this.#executeDirectMasterSpawn(
					command,
					commandCwd,
					timeoutSec,
					timeoutMs,
					requestedTimeoutSec,
					pendingNotices,
					signal,
					resolvedEnv,
					activity,
					directRedaction,
				);
			} catch (error) {
				throw await redactBashErrorForAdmission(error, this.session.settings, directRedaction);
			}
		}

		if (asyncRequested) {
			// Availability is endpoint-first: a concurrent top-level session
			// that was the process-global instance may have been disposed,
			// clearing instance() while THIS session's manager stays
			// registered by endpoint (review thread P1).
			const asyncManager = admissionManager ?? this.#resolveOwnedJobManager();
			if (!asyncManager) {
				throw new ToolError("Async job manager unavailable for this session.");
			}
			const gillInvocation = await this.#gillContextFor(command, toolCallId, ctx, searchTerms);
			assertDispatchReady();
			const job = await this.#startManagedBashJob({
				await: awaitRequested,
				command,
				commandCwd,
				timeoutMs,
				timeoutSec,
				requestedTimeoutSec,
				notices: pendingNotices,

				resolvedEnv,
				unsetEnv,
				directMasterSpawn,
				onUpdate,
				startBackgrounded: true,
				toolCallId,
				assertDispatch: assertDispatchReady,
				artifactPublication,
				outputView,
				activity,
				gillContext: gillInvocation?.context,
				gillSecretSnapshot: gillInvocation?.secretSnapshot,
				gillAuthStorage: gillInvocation?.authStorage,
				gillCredentialSessionId: gillInvocation?.credentialSessionId,
				gillContextFailureReason: gillInvocation?.contextFailureReason,
			});
			const jobGeneration = asyncManager.getJob(job.jobId)?.generation ?? job.jobId;
			job.setBackgrounded(true);
			asyncManager.markStartedInBackground(job.jobId, jobGeneration);
			return this.#buildBackgroundStartResult(job.jobId, job.label, "", timeoutSec, {
				requestedTimeoutSec,
				notices: pendingNotices,
				activity,
			});
		}

		// Route through the client terminal when the client advertises the terminal capability.
		// Skip when pty=true (PTY needs the local terminal UI).
		const clientBridge =
			this.session.bashRestrictionProfile === "read-only" ? undefined : this.session.getClientBridge?.();
		const clientTerminalActive = Boolean(
			!directMasterSpawn && clientBridge?.capabilities.terminal && clientBridge.createTerminal && !pty,
		);

		// Run non-PTY bash through the managed job path so Ctrl+B-twice fold-on-demand works
		// even when auto-background is disabled. When a client terminal will handle the
		// command, keep the existing bridge path unless auto-background is enabled.
		// The manager is resolved ONCE from the session's endpoint (same instance the
		// job was created in) and reused for creation, acknowledgement, cancellation,
		// and unregistering — the process-global instance may belong to a different
		// concurrent top-level session (review thread P1).
		const ownedManager = this.#resolveOwnedJobManager();
		// The client-terminal path is now itself manager-backed and foldable, so it no
		// longer has to be bypassed to make folding work. A capable ACP session keeps
		// its terminal contract and still folds.
		if (!pty && ownedManager && !clientTerminalActive) {
			// With auto-background off, the foreground wait has no timer threshold, so the job
			// only leaves the foreground on an explicit Ctrl+B or steer fold.
			const autoBackgroundWaitMs = this.#autoBackgroundEnabled
				? this.#resolveAutoBackgroundWaitMs(timeoutMs)
				: undefined;
			const startBackgrounded = autoBackgroundWaitMs === 0;
			const foreground = new BashForeground();
			const gillInvocation = await this.#gillContextFor(command, toolCallId, ctx, searchTerms);
			assertDispatchReady();
			const job = await this.#startManagedBashJob({
				command,
				commandCwd,
				timeoutMs,
				timeoutSec,
				requestedTimeoutSec,
				notices: pendingNotices,

				resolvedEnv,
				unsetEnv,
				directMasterSpawn,
				onUpdate,
				startBackgrounded,
				onCompletion: (jobId, backgrounded) => {
					if (backgrounded) return;
					foreground.settle({ kind: "terminal" });
					ownedManager.acknowledgeDeliveries([jobId]);
				},
				toolCallId,
				assertDispatch: assertDispatchReady,
				artifactPublication,
				outputView,
				activity,
				gillContext: gillInvocation?.context,
				gillSecretSnapshot: gillInvocation?.secretSnapshot,
				gillAuthStorage: gillInvocation?.authStorage,
				gillCredentialSessionId: gillInvocation?.credentialSessionId,
				gillContextFailureReason: gillInvocation?.contextFailureReason,
			});
			const jobGeneration = ownedManager.getJob(job.jobId)?.generation ?? job.jobId;
			if (startBackgrounded) {
				job.setBackgrounded(true);
				ownedManager.markStartedInBackground(job.jobId, jobGeneration);
				return this.#buildBackgroundStartResult(job.jobId, job.label, "", timeoutSec, {
					requestedTimeoutSec,
					notices: pendingNotices,
					activity,
				});
			}
			const managedFoldAdapter: FoldAdapter = {
				kind: "bash-managed",
				jobId: job.jobId,
				jobGeneration,
				label: job.label,
				cwdSensitive: true,
				signal,
				originatingTurn: ctx?.attemptScope !== undefined,
				outputRef: {
					jobId: job.jobId,
					generation: jobGeneration,
					instruction: `Use the job tool's tail operation for ${job.jobId} to read this command's output.`,
				},
				// Bound at registration over the manager that registered THIS job, so
				// identity can never resolve to another manager's identically-named job.
				getJob: () => {
					const current = ownedManager.getJob(job.jobId);
					return current?.generation === jobGeneration ? current : undefined;
				},
				detachObserver: receipt => {
					const outcome = foreground.settle({ kind: "running", reason: receipt.reason });
					if (outcome === "resolved") {
						job.setBackgrounded(true);
						ownedManager.markBackgrounded(job.jobId, jobGeneration, receipt.reason);
					}
					return outcome;
				},
				resolveForegroundObserver: () => foreground.settle({ kind: "terminal" }),
			};
			const unregisterBackgroundRequest = this.session.registerForegroundFoldParticipant?.(managedFoldAdapter);
			let waitResult: ManagedBashJobCompletion | { kind: "running"; reason: FoldReason } | { kind: "aborted" };
			try {
				waitResult = await this.#waitForManagedBashJob(
					job,
					autoBackgroundWaitMs,
					signal,
					foreground,
					managedFoldAdapter,
				);
			} finally {
				unregisterBackgroundRequest?.();
			}
			if (waitResult.kind === "completed") {
				unregisterForegroundOwnedBash(
					ownedManager,
					job.jobId,
					this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? "local",
				);
				return waitResult.result;
			}
			if (waitResult.kind === "failed") {
				unregisterForegroundOwnedBash(
					ownedManager,
					job.jobId,
					this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? "local",
				);
				throw waitResult.error;
			}
			if (waitResult.kind === "aborted") {
				ownedManager.cancel(job.jobId);
				const terminal = await job.completion;
				unregisterForegroundOwnedBash(
					ownedManager,
					job.jobId,
					this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? "local",
				);
				if (terminal.kind === "failed") {
					const failure = formatManagedAbortFailure(
						terminal.error,
						terminal.result,
						job.getLatestText(),
						outputView?.maxBytes,
					);
					const redacted = await redactCompletionText(this.session.settings, failure, {
						snapshot: gillInvocation?.secretSnapshot,
						admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
					});
					throw new ToolAbortError(redacted.ok ? redacted.text : redacted.message);
				}
				const failure = formatManagedAbortFailure(undefined, undefined, job.getLatestText(), outputView?.maxBytes);
				const redacted = await redactCompletionText(this.session.settings, failure, {
					snapshot: gillInvocation?.secretSnapshot,
					admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
				});
				throw new ToolAbortError(redacted.ok ? redacted.text : redacted.message);
			}
			job.setBackgrounded(true);
			ownedManager.markBackgrounded(job.jobId, jobGeneration, waitResult.reason);
			return this.#buildBackgroundStartResult(job.jobId, job.label, job.getLatestText(), timeoutSec, {
				requestedTimeoutSec,
				notices: pendingNotices,
				foldReason: waitResult.reason,
				activity,
			});
		}

		if (this.session.filesystemRoot && clientBridge?.capabilities.terminal && clientBridge.createTerminal) {
			throw new ToolError(
				"Client terminal execution is unavailable in a confined session because the bridge host is not sandboxed.",
			);
		}
		if (clientBridge?.capabilities.terminal && clientBridge.createTerminal && !pty) {
			const clientAdmission = ownedManager?.reserveCapacity();
			const gillInvocation = await this.#gillContextFor(command, toolCallId, ctx, searchTerms).catch(
				(error: unknown) => {
					if (clientAdmission) ownedManager?.releaseCapacity(clientAdmission);
					throw error;
				},
			);
			try {
				assertDispatchReady();
			} catch (error) {
				if (clientAdmission) ownedManager?.releaseCapacity(clientAdmission);
				throw error;
			}
			const prepareAcpTerminalOutput = (
				current: ClientBridgeTerminalOutput,
				publication: SessionArtifactPublication | undefined,
				options?: { captureProcessedOutput?: boolean; job?: AsyncJob },
			) =>
				prepareClientTerminalOutput(this.session, current, publication, options?.job, outputView, {
					...options,
					snapshot: gillInvocation?.secretSnapshot,
					admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
				});
			const redactAcpFailure = async (message: string): Promise<string> => {
				const redacted = await redactCompletionText(this.session.settings, message, {
					snapshot: gillInvocation?.secretSnapshot,
					admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
				});
				return redacted.ok ? redacted.text : redacted.message;
			};
			const redactAcpError = async (error: unknown): Promise<Error> => {
				if (error instanceof ToolError) {
					const rendered = await redactAcpFailure(renderError(error));
					if (rendered === error.message) {
						if (error.stack) error.stack = await redactAcpFailure(error.stack);
						return error;
					}
					const next = new ToolError(rendered, error.context);
					if (error.stack) next.stack = await redactAcpFailure(error.stack);
					return next;
				}
				if (error instanceof ToolAbortError) {
					const rendered = await redactAcpFailure(error.message);
					if (rendered === error.message) {
						if (error.stack) error.stack = await redactAcpFailure(error.stack);
						return error;
					}
					const next = new ToolAbortError(rendered);
					if (error.stack) next.stack = await redactAcpFailure(error.stack);
					return next;
				}
				if (error instanceof Error) {
					const rendered = await redactAcpFailure(error.message);
					if (rendered !== error.message) error.message = rendered;
					if (error.stack) error.stack = await redactAcpFailure(error.stack);
					return error;
				}
				return new Error(await redactAcpFailure(String(error)));
			};

			const clientHeadBytes = resolveBashOutputSinkHeadBytes(this.session.settings);
			const clientTailBytes = resolveBashOutputSinkTailBytes(this.session.settings);
			const runBoundedCleanup = async (
				terminal: ClientBridgeTerminalHandle,
				operation: () => Promise<void>,
				label: "kill" | "release",
			): Promise<void> => {
				const attempt = Promise.resolve()
					.then(operation)
					.catch((error: unknown) => {
						logger.warn(`ACP terminal ${label} failed`, { terminalId: terminal.terminalId, error });
					});
				const completed = await Promise.race([
					attempt.then(() => true),
					Bun.sleep(ACP_RELEASE_TIMEOUT_MS).then(() => false),
				]);
				if (!completed) logger.warn(`ACP terminal ${label} timed out`, { terminalId: terminal.terminalId });
			};
			const createPromise = (async () => {
				assertDispatchReady();
				return clientBridge.createTerminal!({
					command,
					cwd: commandCwd,
					env: resolvedEnv
						? Object.entries(resolvedEnv).map(([name, value]) => ({ name, value: value as string }))
						: undefined,
					// A view selects from a finite client capture; source truncation is reported
					// by the view and artifact paths rather than requesting an unbounded stream.
					outputByteLimit: outputView
						? ACP_OUTPUT_VIEW_BYTE_LIMIT
						: clientHeadBytes > 0
							? undefined
							: clientTailBytes,
				});
			})();
			const timeout = Promise.withResolvers<{ kind: "timeout" }>();
			const abort = Promise.withResolvers<{ kind: "aborted" }>();
			const onCreateAbort = (): void => abort.resolve({ kind: "aborted" });
			if (signal?.aborted) onCreateAbort();
			else signal?.addEventListener("abort", onCreateAbort, { once: true });
			const createTimer = setTimeout(() => timeout.resolve({ kind: "timeout" }), timeoutMs);
			let createOutcome:
				| { kind: "created"; handle: ClientBridgeTerminalHandle }
				| { kind: "timeout" }
				| { kind: "aborted" };
			try {
				createOutcome = await Promise.race([
					createPromise.then(handle => ({ kind: "created" as const, handle })),
					timeout.promise,
					abort.promise,
				]);
			} catch (error) {
				if (clientAdmission) ownedManager?.releaseCapacity(clientAdmission);
				throw await redactAcpError(error);
			} finally {
				clearTimeout(createTimer);
				signal?.removeEventListener("abort", onCreateAbort);
			}

			if (createOutcome.kind !== "created") {
				void createPromise
					.then(async lateHandle => {
						await runBoundedCleanup(lateHandle, () => lateHandle.kill(), "kill");
						await runBoundedCleanup(lateHandle, () => lateHandle.release(), "release");
					})
					.catch(async (error: unknown) => {
						logger.warn("ACP terminal late create cleanup failed", {
							error: await redactAcpFailure(error instanceof Error ? error.message : String(error)),
						});
					});
				if (clientAdmission) ownedManager?.releaseCapacity(clientAdmission);
				if (createOutcome.kind === "aborted") throw new ToolAbortError("Command aborted");
				throw new ToolError(`Command timed out after ${timeoutSec} seconds`);
			}

			let handle: ClientBridgeTerminalHandle;
			handle = createOutcome.handle;

			// The remote terminal is released exactly once, by whichever path settles
			// it: a foreground return, a folded background completion, or a failure.
			let released = false;
			const releaseTerminalOnce = async (): Promise<void> => {
				if (released) return;
				released = true;
				await runBoundedCleanup(handle, () => handle.release(), "release");
			};
			let killPromise: Promise<void> | undefined;
			const fireKill = (): Promise<void> => {
				if (killPromise) return killPromise;
				try {
					killPromise = Promise.resolve(handle.kill()).catch((error: unknown) => {
						logger.warn("ACP terminal kill failed", { terminalId: handle.terminalId, error });
					});
				} catch (error) {
					logger.warn("ACP terminal kill failed", { terminalId: handle.terminalId, error });
					killPromise = Promise.resolve();
				}
				return killPromise;
			};
			const boundedKill = async (): Promise<void> => {
				await runBoundedCleanup(handle, fireKill, "kill");
			};

			// Emit partial update so the editor can embed the live terminal card.
			try {
				onUpdate?.({ content: [], details: { terminalId: handle.terminalId } });
			} catch (error) {
				await boundedKill();
				await releaseTerminalOnce();
				if (clientAdmission) ownedManager?.releaseCapacity(clientAdmission);
				throw error;
			}
			let latestText = "";
			let bridgeJobId!: string;
			let bridgeBackgrounded = false;
			let retainedAcpRawSnapshot = "";
			let retainedAcpSnapshot = "";
			let retainedAcpTruncated = false;
			const ACP_RAW_OVERLAP_BYTES = 512 * 1024;
			const acpMaskedTail = new TailBuffer(resolveBashOutputSinkTailBytes(this.session.settings));
			const acpOutputBatcher = createMaskedStreamBatcher({
				settings: this.session.settings,
				redaction: {
					snapshot: gillInvocation?.secretSnapshot,
					admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
				},
				emit: text => {
					if (bridgeJobId) ownedManager?.appendOutput(bridgeJobId, text);
					acpMaskedTail.append(text);
					latestText = acpMaskedTail.text();
					const combined = retainedAcpSnapshot + text;
					const combinedBytes = Buffer.byteLength(combined, "utf8");
					if (combinedBytes > ACP_RAW_OVERLAP_BYTES) {
						retainedAcpSnapshot = sliceTextAfterUtf8ByteOffset(combined, combinedBytes - ACP_RAW_OVERLAP_BYTES);
						retainedAcpTruncated = true;
					} else {
						retainedAcpSnapshot = combined;
					}
				},
			});
			const appendAcpSnapshot = async (
				snapshot: string,
				upstreamTruncated = false,
				terminal = false,
			): Promise<void> => {
				retainedAcpTruncated ||= upstreamTruncated;
				if (snapshot && snapshot !== retainedAcpSnapshot) {
					const snapshotBytes = Buffer.byteLength(snapshot, "utf8");
					const retainedBytes = Buffer.byteLength(retainedAcpRawSnapshot, "utf8");
					const boundedSnapshot =
						snapshotBytes > ACP_RAW_OVERLAP_BYTES
							? sliceTextAfterUtf8ByteOffset(snapshot, snapshotBytes - ACP_RAW_OVERLAP_BYTES)
							: snapshot;
					const boundedRetained =
						retainedBytes > ACP_RAW_OVERLAP_BYTES
							? sliceTextAfterUtf8ByteOffset(retainedAcpRawSnapshot, retainedBytes - ACP_RAW_OVERLAP_BYTES)
							: retainedAcpRawSnapshot;
					const overlap = suffixPrefixOverlap(boundedRetained, boundedSnapshot);
					const delta = boundedSnapshot.slice(overlap);
					if (delta) acpOutputBatcher.push(delta);
					await acpOutputBatcher.idle();
					retainedAcpRawSnapshot = boundedSnapshot;
					retainedAcpTruncated ||= snapshotBytes > ACP_RAW_OVERLAP_BYTES;
				}
				if (terminal) await acpOutputBatcher.flush();
			};
			const retainedAcpOutput = (): ClientBridgeTerminalOutput => ({
				output: retainedAcpSnapshot,
				truncated: retainedAcpTruncated,
			});
			const terminalizeAcpOutput = async (
				snapshot: ClientBridgeTerminalOutput,
				fromRetainedFallback: boolean,
			): Promise<ClientBridgeTerminalOutput> => {
				await appendAcpSnapshot(snapshot.output, snapshot.truncated, true);
				return fromRetainedFallback ? retainedAcpOutput() : snapshot;
			};

			const runToCompletion = async (
				runSignal: AbortSignal | undefined,
				job?: AsyncJob,
			): Promise<AgentToolResult<BashToolDetails>> => {
				type BridgeRaceResult =
					| { kind: "exit"; status: ClientBridgeTerminalExitStatus }
					| { kind: "wait-failed"; error: unknown }
					| { kind: "poll" }
					| { kind: "timeout" }
					| { kind: "aborted" };
				const exitPromise = Promise.resolve().then(() => handle.waitForExit());
				const exitRacePromise: Promise<BridgeRaceResult> = exitPromise.then(
					status => ({ kind: "exit" as const, status }),
					error => ({ kind: "wait-failed" as const, error }),
				);
				let exitStatus!: ClientBridgeTerminalExitStatus;

				// Set up abort listener before entering the poll loop. The listener
				// kicks off `handle.kill()` synchronously so a `session/cancel`
				// arriving mid-poll terminates the remote command immediately,
				// instead of waiting for the next `currentOutput()` to return.
				const { promise: abortedP, resolve: resolveAborted } = Promise.withResolvers<void>();
				const deadlineAt = Date.now() + timeoutMs;
				const readOutput = async (
					limitMs: number,
					includeAbort = true,
					includeExit = false,
				): Promise<ClientBridgeTerminalOutput | undefined> => {
					const timeout = Promise.withResolvers<undefined>();
					const timer = setTimeout(() => timeout.resolve(undefined), Math.max(1, limitMs));
					return Promise.race([
						handle.currentOutput(),
						...(includeAbort ? [abortedP.then(() => undefined as ClientBridgeTerminalOutput | undefined)] : []),
						...(includeExit
							? [exitRacePromise.then(() => undefined as ClientBridgeTerminalOutput | undefined)]
							: []),
						timeout.promise,
					]).finally(() => clearTimeout(timer));
				};
				const onAbortSignal = () => {
					resolveAborted();
					void fireKill();
				};
				runSignal?.addEventListener("abort", onAbortSignal, { once: true });

				try {
					if (runSignal?.aborted) {
						await boundedKill();
						let current: ClientBridgeTerminalOutput = { output: "", truncated: false };
						let fromRetainedFallback = false;
						let readDiagnostic: string | undefined;
						try {
							const read = await readOutput(1_000, false);
							if (read === undefined) {
								current = retainedAcpOutput();
								fromRetainedFallback = true;
							} else {
								current = read;
							}
						} catch (error) {
							current = retainedAcpOutput();
							fromRetainedFallback = true;
							readDiagnostic = await redactAcpFailure(boundArtifactSaveDiagnostic(error));
							logger.warn("ACP terminal aborted output read failed", {
								terminalId: handle.terminalId,
								error,
							});
						}
						current = await terminalizeAcpOutput(current, fromRetainedFallback);
						const prepared = await prepareAcpTerminalOutput(current, artifactPublication, { job });
						throw new ToolAbortError(
							await redactAcpFailure(formatClientTerminalAbortFailure(prepared, readDiagnostic, pendingNotices)),
						);
					}

					const timeoutPromise = Bun.sleep(timeoutMs).then(() => ({ kind: "timeout" as const }));
					// Poll until the process exits, times out, or the caller aborts.
					for (;;) {
						const racers: Array<Promise<BridgeRaceResult>> = [
							exitRacePromise,
							timeoutPromise,
							Bun.sleep(250).then(() => ({ kind: "poll" as const })),
						];
						if (runSignal) {
							racers.push(abortedP.then(() => ({ kind: "aborted" as const })));
						}
						const raced = await Promise.race(racers);

						if (raced.kind === "aborted" || runSignal?.aborted) {
							await boundedKill();
							let current: ClientBridgeTerminalOutput = { output: "", truncated: false };
							let fromRetainedFallback = false;
							let readDiagnostic: string | undefined;
							try {
								const read = await readOutput(1_000, false);
								if (read === undefined) {
									current = retainedAcpOutput();
									fromRetainedFallback = true;
								} else {
									current = read;
								}
							} catch (error) {
								current = retainedAcpOutput();
								fromRetainedFallback = true;
								readDiagnostic = await redactAcpFailure(boundArtifactSaveDiagnostic(error));
								logger.warn("ACP terminal aborted output read failed", {
									terminalId: handle.terminalId,
									error,
								});
							}
							current = await terminalizeAcpOutput(current, fromRetainedFallback);
							const prepared = await prepareAcpTerminalOutput(current, artifactPublication, { job });
							throw new ToolAbortError(
								await redactAcpFailure(
									formatClientTerminalAbortFailure(prepared, readDiagnostic, pendingNotices),
								),
							);
						}

						if (raced.kind === "wait-failed") {
							await boundedKill();
							let current: ClientBridgeTerminalOutput = { output: "", truncated: false };
							let fromRetainedFallback = false;
							let readDiagnostic: string | undefined;
							try {
								const read = await readOutput(1_000, false);
								if (read === undefined) {
									current = retainedAcpOutput();
									fromRetainedFallback = true;
								} else {
									current = read;
								}
							} catch (error) {
								current = retainedAcpOutput();
								fromRetainedFallback = true;
								readDiagnostic = await redactAcpFailure(boundArtifactSaveDiagnostic(error));
								logger.warn("ACP terminal output recovery after wait failure failed", {
									terminalId: handle.terminalId,
									error,
								});
							}
							current = await terminalizeAcpOutput(current, fromRetainedFallback);
							const prepared = await prepareAcpTerminalOutput(current, artifactPublication, { job });
							throw new ToolError(
								await redactAcpFailure(
									formatClientTerminalWaitFailure(
										prepared,
										boundArtifactSaveDiagnostic(raced.error),
										readDiagnostic,
										pendingNotices,
									),
								),
							);
						}

						if (raced.kind === "timeout") {
							// Kill before reading final output so a slow `terminal/output`
							// RPC cannot let a timed-out command keep running past the
							// enforced timeout. The handle stays valid post-kill so the
							// buffered output is still readable.
							await boundedKill();
							let current: ClientBridgeTerminalOutput = { output: "", truncated: false };
							let fromRetainedFallback = false;
							let readDiagnostic: string | undefined;
							try {
								const read = await readOutput(1_000, false);
								if (read === undefined) {
									current = retainedAcpOutput();
									fromRetainedFallback = true;
								} else {
									current = read;
								}
							} catch (error) {
								current = retainedAcpOutput();
								fromRetainedFallback = true;
								readDiagnostic = await redactAcpFailure(boundArtifactSaveDiagnostic(error));
								logger.warn("ACP terminal final output read failed", {
									terminalId: handle.terminalId,
									error,
								});
							}
							current = await terminalizeAcpOutput(current, fromRetainedFallback);
							const prepared = await prepareAcpTerminalOutput(current, artifactPublication, { job });
							const timeoutNotices = await Promise.all([
								...pendingNotices.map(notice => redactAcpFailure(notice)),
								...(current.truncated || prepared.locallyTruncated ? ["(output truncated)"] : []),
								...(prepared.artifactSaveNotice ? [await redactAcpFailure(prepared.artifactSaveNotice)] : []),
								...(readDiagnostic ? [`Terminal output recovery failed: ${readDiagnostic}`] : []),
							]);
							const timedOutResult: BashInteractiveResult = {
								...prepared.summary,
								exitCode: undefined,
								cancelled: false,
								timedOut: true,
							};
							return this.#buildCompletedResult(timedOutResult, timeoutSec, {
								requestedTimeoutSec,
								notices: timeoutNotices,
								terminalId: handle.terminalId,
								activity,
								...(prepared.artifactSaveNotice
									? { artifactFailureNoticeInText: prepared.artifactSaveNotice }
									: {}),
							});
						}

						if (raced.kind === "exit") {
							exitStatus = raced.status;
							break;
						}

						// Poll tick: push current output so agent-loop transcript stays consistent.
						// Race the read against abort so a stuck `terminal/output` RPC does not
						// delay cancellation.
						let pollOutput: ClientBridgeTerminalOutput | undefined;
						try {
							pollOutput = await readOutput(Math.max(1, deadlineAt - Date.now()), true, true);
						} catch (error) {
							await boundedKill();
							const diagnostic = boundArtifactSaveDiagnostic(error);
							const recoveredOutput = retainedAcpOutput();
							const postFlushOutput = await terminalizeAcpOutput(recoveredOutput, true);
							const prepared = await prepareAcpTerminalOutput(postFlushOutput, artifactPublication, { job });
							logger.warn("ACP terminal poll output read failed", {
								terminalId: handle.terminalId,
								error,
							});
							throw new ToolError(
								await redactAcpFailure(formatClientTerminalReadFailure(prepared, diagnostic, pendingNotices)),
							);
						}
						if (pollOutput === undefined) {
							// Abort fired during the poll-tick read; let the next loop iteration
							// observe `runSignal?.aborted` and exit via the abort branch.
							continue;
						}
						const { locallyTruncated } = await boundClientTerminalOutput(
							pollOutput.output,
							pollOutput.truncated,
							this.session.settings,
							outputView,
							false,
							matchSourceBudgetForSession(this.session),
						);
						await appendAcpSnapshot(pollOutput.output, pollOutput.truncated);
						const maskedPollText =
							pollOutput.truncated || locallyTruncated
								? `${latestText}${latestText.endsWith("\n") ? "" : "\n"}(output truncated)`
								: latestText;
						latestText = maskedPollText;
						if (!bridgeBackgrounded) {
							try {
								onUpdate?.({
									content: [{ type: "text", text: maskedPollText }],
									details: { terminalId: handle.terminalId },
								});
							} catch (error) {
								await boundedKill();
								await acpOutputBatcher.flush();
								const diagnostic = boundArtifactSaveDiagnostic(error);
								const recoveredOutput = retainedAcpOutput();
								const prepared = await prepareAcpTerminalOutput(recoveredOutput, artifactPublication, { job });
								throw new ToolError(
									await redactAcpFailure(
										formatClientTerminalReadFailure(prepared, diagnostic, pendingNotices),
									),
								);
							}
						}
					}
				} finally {
					runSignal?.removeEventListener("abort", onAbortSignal);
				}

				if (runSignal?.aborted) {
					await boundedKill();
					let current: ClientBridgeTerminalOutput = { output: "", truncated: false };
					let fromRetainedFallback = false;
					let readDiagnostic: string | undefined;
					try {
						const read = await readOutput(1_000, false);
						if (read === undefined) {
							current = retainedAcpOutput();
							fromRetainedFallback = true;
						} else {
							current = read;
						}
					} catch (error) {
						current = retainedAcpOutput();
						fromRetainedFallback = true;
						readDiagnostic = await redactAcpFailure(boundArtifactSaveDiagnostic(error));
						logger.warn("ACP terminal aborted output read failed", {
							terminalId: handle.terminalId,
							error,
						});
					}
					current = await terminalizeAcpOutput(current, fromRetainedFallback);
					const prepared = await prepareAcpTerminalOutput(current, artifactPublication, { job });
					throw new ToolAbortError(
						await redactAcpFailure(formatClientTerminalAbortFailure(prepared, readDiagnostic, pendingNotices)),
					);
				}

				// Fetch final output; the terminal is released in the outer finally.
				let finalReadDiagnostic: string | undefined;
				let finalOutput: ClientBridgeTerminalOutput;
				let finalFromRetainedFallback = false;
				try {
					const recovered = await readOutput(1_000, false);
					if (recovered === undefined) {
						finalOutput = retainedAcpOutput();
						finalFromRetainedFallback = true;
						finalReadDiagnostic = "terminal/output read timed out";
					} else {
						finalOutput = recovered;
					}
				} catch (error) {
					finalOutput = retainedAcpOutput();
					finalFromRetainedFallback = true;
					finalReadDiagnostic = await redactAcpFailure(boundArtifactSaveDiagnostic(error));
					logger.warn("ACP terminal final output read failed", {
						terminalId: handle.terminalId,
						error,
					});
				}
				if (runSignal?.aborted) {
					await boundedKill();
					finalOutput = await terminalizeAcpOutput(finalOutput, finalFromRetainedFallback);
					const prepared = await prepareAcpTerminalOutput(finalOutput, artifactPublication, { job });
					throw new ToolAbortError(
						await redactAcpFailure(
							formatClientTerminalAbortFailure(prepared, finalReadDiagnostic, pendingNotices),
						),
					);
				}

				// Map exit status: null exitCode with a signal → treat as signal kill (137).
				const rawExitCode = exitStatus.exitCode;
				const exitCode: number | undefined =
					rawExitCode != null ? rawExitCode : exitStatus.signal ? 137 : undefined;

				finalOutput = await terminalizeAcpOutput(finalOutput, finalFromRetainedFallback);
				const prepared = await prepareAcpTerminalOutput(finalOutput, artifactPublication, {
					captureProcessedOutput: true,
					job,
				});

				let bridgeResult: BashResult = {
					...prepared.summary,
					exitCode,
					cancelled: false,
				};

				const gillConfig = gillInvocation && !outputView ? resolveGillConfig(this.session.settings) : undefined;
				let bridgeExhaustiveProjection = false;
				if (
					!finalOutput.truncated &&
					gillConfig &&
					prepared.processedOutput?.complete &&
					prepared.processedOutput.text.length > 0
				) {
					const gillSourceText = prepared.processedOutput.text;
					const gillSourceBytes = Buffer.byteLength(gillSourceText, "utf-8");
					const gillTrigger = gillTriggerBytes(gillConfig, "bash");
					const decisionFallbackEnabled =
						gillConfig.url === undefined && resolveGillDecisionConfig(this.session.settings) !== undefined;
					const baselineMeta = new OutputMetaBuilder();
					baselineMeta.truncationFromSummary(prepared.summary, { direction: "tail" });
					const baselineText = `${prepared.summary.output}${formatOutputNotice(baselineMeta.get())}`;
					const bridgeShapeNotices: string[] = [];
					for (const notice of pendingNotices) bridgeShapeNotices.push(await redactAcpFailure(notice));
					if (prepared.artifactSaveNotice)
						bridgeShapeNotices.push(await redactAcpFailure(prepared.artifactSaveNotice));
					if (finalReadDiagnostic)
						bridgeShapeNotices.push(
							await redactAcpFailure(`Terminal output recovery failed: ${finalReadDiagnostic}`),
						);
					const bridgeBaselineNotices: string[] = [];
					if (finalOutput.truncated || prepared.locallyTruncated) bridgeBaselineNotices.push("(output truncated)");
					bridgeBaselineNotices.push(...bridgeShapeNotices);
					const baselineVisibleText = baselineText + formatBashNoticeReserve(bridgeBaselineNotices);
					const shapeVisibleSuffix = formatBashNoticeReserve(bridgeShapeNotices);
					const context = await gillInvocation?.context();
					if (!context) {
						const baselineTokens = estimateTextTokensHeuristic(baselineVisibleText);
						bridgeResult = {
							...bridgeResult,
							gill: {
								version: 1,
								enabled: true,
								stage: "shaping",
								outcome: "skipped",
								reason: gillInvocation?.contextFailureReason ?? "redaction-failed",
								sourceBytes: gillSourceBytes,
								triggerBytes: gillTrigger,
								tokensBefore: baselineTokens,
								tokensAfter: baselineTokens,
								...gillConfigProof(gillConfig),
								decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
							},
						};
					} else {
						const artifactPublisher = createBashArtifactPublisher(artifactPublication, this.session.settings, {
							snapshot: gillInvocation?.secretSnapshot,
							admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
						});
						let gillHandled = false;
						let acpArtifactMasker: ((text: string) => string) | undefined;
						let acpRedactionFailed = false;
						let acpProjectionSource = gillSourceText;
						if (
							this.session.settings.get("secrets.enabled") === true ||
							(gillInvocation?.secretSnapshot?.entries.length ?? 0) > 0
						) {
							try {
								acpArtifactMasker = (
									await createOutboundRedactor(this.session.settings, gillInvocation?.secretSnapshot)
								)?.redact;
							} catch {
								acpRedactionFailed = true;
							}
						}
						if (acpArtifactMasker) {
							const maskedSource = acpArtifactMasker(gillSourceText);
							if (countNewlines(maskedSource) !== countNewlines(gillSourceText)) {
								acpRedactionFailed = true;
							} else {
								acpProjectionSource = maskedSource;
							}
						}
						const acpRawNewlines = Math.max(0, (prepared.summary.totalLines ?? 0) - 1);
						const acpSourceNewlines = countNewlines(gillSourceText);
						if (
							gillConfig.exhaustiveEnabled &&
							isExhaustiveRequest(context) &&
							gillSourceBytes >= gillTrigger &&
							gillSourceBytes === prepared.summary.totalBytes &&
							(prepared.summary.columnTruncatedLines ?? 0) === 0 &&
							(prepared.summary.artifactTruncatedBytes ?? 0) === 0 &&
							acpSourceNewlines === acpRawNewlines &&
							!acpRedactionFailed &&
							!isJsonProtocolText(acpProjectionSource)
						) {
							const reservedAcpNotices: string[] = [];
							for (const notice of pendingNotices) reservedAcpNotices.push(await redactAcpFailure(notice));
							if (finalReadDiagnostic)
								reservedAcpNotices.push(
									await redactAcpFailure(`Terminal output recovery failed: ${finalReadDiagnostic}`),
								);
							const reservedNoticeText = formatBashNoticeReserve(reservedAcpNotices);
							const projectionResult = await buildExhaustiveProjection({
								sourceText: acpProjectionSource,
								matchMode: "all-lines",
								maxInlineBytes:
									resolveGillExhaustiveMaxInlineBytes(this.session.settings) -
									Buffer.byteLength(reservedNoticeText, "utf-8"),
								signal: runSignal ?? signal,
								saveArtifact: async (original: string): Promise<string | undefined> => {
									if (runSignal?.aborted || signal?.aborted) return undefined;
									const maskedOriginal = acpArtifactMasker ? acpArtifactMasker(original) : original;
									if (
										acpArtifactMasker &&
										(countNewlines(maskedOriginal) !== countNewlines(original) ||
											Buffer.byteLength(maskedOriginal, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES)
									) {
										return undefined;
									}
									const outcome = await awaitBoundedArtifactOperation(() =>
										artifactPublisher(maskedOriginal, {
											totalBytes: Buffer.byteLength(maskedOriginal, "utf-8"),
											omittedBytes: 0,
										}),
									);
									if (outcome.status !== "settled") return undefined;
									const published = outcome.value;
									if (
										published.status !== "published" ||
										published.artifactId.length === 0 ||
										(published.omittedBytes ?? 0) > 0
									) {
										return undefined;
									}
									return published.artifactId;
								},
							});
							if (projectionResult.ok) {
								const projection = projectionResult.projection;
								const projectionLines =
									projection.text.length === 0
										? 0
										: (projection.text.match(/\n/g)?.length ?? 0) + (projection.text.endsWith("\n") ? 0 : 1);
								const projectionMeta = {
									version: 1 as const,
									enabled: true as const,
									stage: "exhaustive" as const,
									outcome: "projected" as const,
									reason: projection.completeInOutput
										? ("complete-list" as const)
										: ("pageable-original" as const),
									sourceBytes: gillSourceBytes,
									triggerBytes: gillTrigger,
									tokensBefore: estimateTextTokensHeuristic(baselineVisibleText),
									tokensAfter: estimateTextTokensHeuristic(projection.text + reservedNoticeText),
									...gillConfigProof(gillConfig),
									decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
									exhaustive: {
										matchedLines: projection.matchedLines,
										outputBytes: Buffer.byteLength(projection.text, "utf-8"),
										pageable: projection.pageable,
										...(projection.pages === undefined ? {} : { pages: projection.pages }),
										...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
										completeInOutput: projection.completeInOutput,
										...(projection.shownStartLine === undefined
											? {}
											: { shownStartLine: projection.shownStartLine }),
										...(projection.shownEndLine === undefined
											? {}
											: { shownEndLine: projection.shownEndLine }),
									},
									...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
								};
								const cleanBridgeBase: BashResult = { ...bridgeResult };
								const cleanBridgeMutable = cleanBridgeBase as Partial<BashResult> & {
									elidedBytes?: number;
									elidedLines?: number;
								};
								delete cleanBridgeMutable.artifactId;
								delete cleanBridgeMutable.artifactTruncatedBytes;
								delete cleanBridgeMutable.artifactFailureDiagnostic;
								delete cleanBridgeMutable.elidedBytes;
								delete cleanBridgeMutable.elidedLines;
								bridgeResult = {
									...cleanBridgeBase,
									output: projection.text,
									outputLines: projectionLines,
									outputBytes: Buffer.byteLength(projection.text, "utf-8"),
									...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
									truncated: projection.pageable,
									gill: projectionMeta,
								};
								bridgeExhaustiveProjection = true;
								gillHandled = true;
							} else if (projectionResult.reason === "aborted") {
								bridgeResult = {
									...bridgeResult,
									gill: {
										version: 1,
										enabled: true,
										stage: "shaping",
										outcome: "skipped",
										reason: "aborted",
										sourceBytes: gillSourceBytes,
										triggerBytes: gillTrigger,
										...gillConfigProof(gillConfig),
										decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
									},
								};
								gillHandled = true;
							}
						}
						if (!gillHandled) {
							const gillOutcome = await shapeBashWithGill({
								settings: this.session.settings,
								config: gillConfig,
								context,
								sourceText: gillSourceText,
								baselineText: baselineVisibleText,
								...(shapeVisibleSuffix.length === 0 ? {} : { visibleSuffix: shapeVisibleSuffix }),
								baselineTruncated: prepared.summary.truncated,
								baseline: prepared.summary,
								artifactPublisher,
								secretSnapshot: gillInvocation?.secretSnapshot,
								decisionAuth: {
									...(gillInvocation?.authStorage === undefined
										? {}
										: { authStorage: gillInvocation.authStorage }),
									...(gillInvocation?.credentialSessionId === undefined
										? {}
										: { credentialSessionId: gillInvocation.credentialSessionId }),
								},
								signal: runSignal ?? signal,
							});
							bridgeResult = { ...bridgeResult, gill: gillOutcome.decision };
							const gillShape = gillOutcome.shaped;
							if (gillShape) {
								bridgeResult = {
									...bridgeResult,
									output: gillShape.text,
									outputLines: gillShape.outputLines,
									outputBytes: gillShape.outputBytes,
									artifactId: gillShape.artifactId,
									truncated: true,
									shaping: gillShape.meta,
								};
							}
						}
					}
				} else if (gillConfig) {
					const gillSourceText = prepared.processedOutput?.text ?? "";
					const gillSourceBytes = Buffer.byteLength(gillSourceText, "utf-8");
					const gillTrigger = gillTriggerBytes(gillConfig, "bash");
					const baselineMeta = new OutputMetaBuilder();
					baselineMeta.truncationFromSummary(prepared.summary, { direction: "tail" });
					const baselineText = `${prepared.summary.output}${formatOutputNotice(baselineMeta.get())}`;
					const fallbackNotices: string[] = [];
					if (finalOutput.truncated || prepared.locallyTruncated) fallbackNotices.push("(output truncated)");
					for (const notice of pendingNotices) fallbackNotices.push(notice);
					if (prepared.artifactSaveNotice) fallbackNotices.push(prepared.artifactSaveNotice);
					if (finalReadDiagnostic) fallbackNotices.push(`Terminal output recovery failed: ${finalReadDiagnostic}`);
					const baselineTokens = estimateTextTokensHeuristic(
						baselineText + formatBashNoticeReserve(fallbackNotices),
					);
					const decisionFallbackEnabled =
						gillConfig.url === undefined && resolveGillDecisionConfig(this.session.settings) !== undefined;
					const reason =
						gillInvocation?.contextFailureReason ??
						(finalOutput.truncated
							? "truncated-source"
							: prepared.processedOutput?.complete !== true
								? "not-eligible"
								: gillSourceText.length === 0
									? "too-small"
									: gillSourceBytes < gillTrigger
										? "too-small"
										: "not-eligible");
					bridgeResult = {
						...bridgeResult,
						gill: {
							version: 1,
							enabled: true,
							stage: "shaping",
							outcome: "skipped",
							reason,
							sourceBytes: gillSourceBytes,
							triggerBytes: gillTrigger,
							tokensBefore: baselineTokens,
							tokensAfter: baselineTokens,
							...gillConfigProof(gillConfig),
							decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
						},
					};
				}

				bridgeResult = await maskAcpBridgeOutput(
					bridgeResult,
					this.session.settings,
					gillInvocation?.secretSnapshot,
					gillInvocation?.contextFailureReason === "redaction-failed",
				);
				rememberBashOutputNotice(job, bridgeResult);

				const bridgeNotices: string[] = [];
				if (
					(finalOutput.truncated || prepared.locallyTruncated) &&
					!bridgeResult.shaping &&
					!bridgeExhaustiveProjection
				) {
					bridgeNotices.push("(output truncated)");
				}
				for (const notice of pendingNotices) bridgeNotices.push(await redactAcpFailure(notice));
				if (prepared.artifactSaveNotice && !bridgeExhaustiveProjection)
					bridgeNotices.push(await redactAcpFailure(prepared.artifactSaveNotice));
				if (finalReadDiagnostic)
					bridgeNotices.push(await redactAcpFailure(`Terminal output recovery failed: ${finalReadDiagnostic}`));

				return this.#buildCompletedResult(bridgeResult, timeoutSec, {
					requestedTimeoutSec,
					notices: bridgeNotices,
					terminalId: handle.terminalId,
					activity,
					...(prepared.artifactSaveNotice ? { artifactFailureNoticeInText: prepared.artifactSaveNotice } : {}),
				});
			};

			// Without a job manager nothing can fold this, so ownership never leaves the
			// foreground call.
			if (!ownedManager) {
				try {
					return await runToCompletion(signal);
				} finally {
					await releaseTerminalOnce();
				}
			}

			// Manager-backed runner: the remote command keeps running after a fold and
			// its completion is delivered like any other background job. createTerminal
			// already ran above, so exactly ONE remote handle exists and is retained
			// across the fold.
			const bridgeManager = ownedManager;
			const bridgeEndpointId = this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? "local";
			const bridgeLabel = truncateBackgroundLabel(await redactAcpFailure(command));
			const bridgeCompletion = Promise.withResolvers<ManagedBashJobCompletion>();
			const bridgeForeground = new BashForeground();

			try {
				assertDispatchReady();
				bridgeJobId = bridgeManager.register(
					"bash",
					bridgeLabel,
					async ({ jobId, signal: runSignal, reportProgress }) => {
						try {
							const result = await runToCompletion(runSignal, bridgeManager.getJob(jobId));
							const rawFinalText = this.#extractTextResult(result);
							const finalText = await redactAcpFailure(rawFinalText);
							const finalResult =
								finalText === rawFinalText
									? result
									: {
											...result,
											content: result.content.map(block =>
												block.type === "text" && block.text === rawFinalText
													? { ...block, text: finalText }
													: block,
											),
										};
							latestText = finalText;
							bridgeForeground.settle({ kind: "terminal" });
							bridgeCompletion.resolve({ kind: "completed", result: finalResult });
							await reportProgress(
								finalText,
								bridgeBackgrounded
									? {
											async: { state: "completed", jobId, type: "bash" },
											...(activity === undefined ? {} : { activity }),
										}
									: undefined,
							);
							return finalText;
						} catch (error) {
							const redactedError = await redactAcpError(error);
							const message = redactedError.message;
							latestText = message;
							bridgeForeground.settle({ kind: "terminal" });
							bridgeCompletion.resolve({ kind: "failed", error: redactedError });
							await reportProgress(
								message,
								bridgeBackgrounded
									? {
											async: { state: "failed", jobId, type: "bash" },
											...(activity === undefined ? {} : { activity }),
										}
									: undefined,
							);
							throw redactedError;
						} finally {
							await releaseTerminalOnce();
						}
					},
					{
						ownerId: this.session.getAgentId?.() ?? undefined,
						isProducerCurrent: this.session.captureInheritedArtifactOwner?.(),
						admissionToken: clientAdmission,
						onProgress: async (text: string) => {
							latestText = text;
						},
					},
				);
			} catch (error) {
				await boundedKill();
				await releaseTerminalOnce();
				if (clientAdmission) ownedManager?.releaseCapacity(clientAdmission);
				throw error;
			}

			const bridgeGeneration = bridgeManager.getJob(bridgeJobId)?.generation ?? bridgeJobId;
			// Owner teardown must not swallow a live remote command. failNow is the one
			// transition that both fails the job AND enqueues its delivery, so the
			// failure stays visible instead of becoming a cancelled job that delivers
			// nothing.
			const unregisterOwnerCleanup = bridgeManager.registerOwnerCleanup(
				this.session.getAgentId?.() ?? "0-Main",
				() => {
					void boundedKill().then(() => releaseTerminalOnce());
					bridgeManager.failNow(bridgeJobId, bridgeGeneration, "Client terminal owner was torn down.");
				},
			);

			const bridgeHandle: ManagedBashJobHandle = {
				jobId: bridgeJobId,
				label: bridgeLabel,
				completion: bridgeCompletion.promise,
				getLatestText: () => latestText,
				setBackgrounded: (next: boolean) => {
					bridgeBackgrounded = next;
				},
			};
			void bridgeHandle.completion.finally(unregisterOwnerCleanup);
			registerOwnedIfLineaged(bridgeManager, toolCallId, bridgeJobId, bridgeEndpointId);

			const bridgeOriginatingTurn = ctx?.attemptScope !== undefined;
			const bridgeFoldAdapter: FoldAdapter = {
				kind: "client-terminal",
				jobId: bridgeJobId,
				jobGeneration: bridgeGeneration,
				label: bridgeLabel,
				cwdSensitive: true,
				signal,
				originatingTurn: bridgeOriginatingTurn,
				outputRef: {
					jobId: bridgeJobId,
					generation: bridgeGeneration,
					instruction: `Use the job tool's tail operation for ${bridgeJobId} to read this command's output.`,
				},
				getJob: () => {
					const current = bridgeManager.getJob(bridgeJobId);
					return current?.generation === bridgeGeneration ? current : undefined;
				},
				detachObserver: receipt => {
					const outcome = bridgeForeground.settle({ kind: "running", reason: receipt.reason });
					if (outcome === "resolved") {
						bridgeHandle.setBackgrounded(true);
						bridgeManager.markBackgrounded(bridgeJobId, bridgeGeneration, receipt.reason);
					}
					return outcome;
				},
				resolveForegroundObserver: () => bridgeForeground.settle({ kind: "terminal" }),
			};
			const unregisterBridgeFold = this.session.registerForegroundFoldParticipant?.(bridgeFoldAdapter);

			let bridgeWait: ManagedBashJobCompletion | { kind: "running"; reason: FoldReason } | { kind: "aborted" };
			try {
				bridgeWait = await this.#waitForManagedBashJob(
					bridgeHandle,
					this.#autoBackgroundEnabled ? this.#resolveAutoBackgroundWaitMs(timeoutMs) : undefined,
					signal,
					bridgeForeground,
					bridgeFoldAdapter,
				);
			} finally {
				unregisterBridgeFold?.();
			}

			if (bridgeWait.kind === "completed") {
				unregisterOwnerCleanup();
				bridgeManager.acknowledgeDeliveries([bridgeJobId]);
				unregisterForegroundOwnedBash(bridgeManager, bridgeJobId, bridgeEndpointId);
				return bridgeWait.result;
			}
			if (bridgeWait.kind === "failed") {
				unregisterOwnerCleanup();
				bridgeManager.acknowledgeDeliveries([bridgeJobId]);
				unregisterForegroundOwnedBash(bridgeManager, bridgeJobId, bridgeEndpointId);
				throw bridgeWait.error;
			}
			if (bridgeWait.kind === "aborted") {
				unregisterOwnerCleanup();
				bridgeManager.cancel(bridgeJobId);
				const terminal = await bridgeHandle.completion;
				bridgeManager.acknowledgeDeliveries([bridgeJobId]);
				unregisterForegroundOwnedBash(bridgeManager, bridgeJobId, bridgeEndpointId);
				if (terminal.kind === "failed") {
					const failure = formatManagedAbortFailure(
						terminal.error,
						undefined,
						bridgeHandle.getLatestText(),
						outputView?.maxBytes,
					);
					const redacted = await redactCompletionText(this.session.settings, failure, {
						snapshot: gillInvocation?.secretSnapshot,
						admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
					});
					throw new ToolAbortError(redacted.ok ? redacted.text : redacted.message);
				}
				const failure = formatManagedAbortFailure(
					undefined,
					undefined,
					bridgeHandle.getLatestText(),
					outputView?.maxBytes,
				);
				const redacted = await redactCompletionText(this.session.settings, failure, {
					snapshot: gillInvocation?.secretSnapshot,
					admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
				});
				throw new ToolAbortError(redacted.ok ? redacted.text : redacted.message);
			}

			// Folded (or auto-backgrounded): the remote terminal keeps running and its
			// result arrives as a background completion.
			bridgeHandle.setBackgrounded(true);
			bridgeManager.markBackgrounded(bridgeJobId, bridgeGeneration, bridgeWait.reason);
			return this.#buildBackgroundStartResult(bridgeJobId, bridgeLabel, bridgeHandle.getLatestText(), timeoutSec, {
				requestedTimeoutSec,
				notices: pendingNotices,
				terminalId: handle.terminalId,
				foldReason: bridgeWait.reason,
				activity,
			});
		}

		const spillThreshold = resolveBashOutputSinkTailBytes(this.session.settings);
		const headBytes = resolveBashOutputSinkHeadBytes(this.session.settings);

		const interactiveUi = directMasterSpawn ? undefined : ptyUi;
		if (interactiveUi && this.session.filesystemRoot) {
			// The PTY launcher starts the configured login shell before any wrapper
			// runs, so its startup files would execute outside the sandbox.
			throw new ToolError(
				"Interactive PTY execution is unavailable in a confined session because the PTY shell starts before the sandbox. Run the command without pty.",
			);
		}
		const gillInvocation = await this.#gillContextFor(command, toolCallId, ctx, searchTerms);
		const ptyRedaction: BashAdmissionRedaction = {
			snapshot: gillInvocation?.secretSnapshot,
			admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
		};

		// Track masked output for streaming previews (tail only)
		let maskedPreviewText = "";
		const previewTailBuffer = new TailBuffer(spillThreshold);
		let previewBatcher: ReturnType<typeof createMaskedStreamBatcher> | undefined;
		let awaitingPreviewTail: TailBuffer | undefined;
		let awaitingPreviewBatcher: ReturnType<typeof createMaskedStreamBatcher> | undefined;
		const pushMaskedPreview = (text: string): void => {
			previewTailBuffer.append(text);
			maskedPreviewText = previewTailBuffer.text();
			if (!interactiveUi) {
				onUpdate?.({
					content: [{ type: "text", text: maskedPreviewText }],
					details: {} as BashToolDetails,
				});
			}
		};
		const awaitingInput = new AwaitingInputDetector({
			onDetect: signal => {
				void (async () => {
					try {
						if (previewBatcher) {
							await previewBatcher.flush();
						} else if (awaitingPreviewBatcher) {
							await awaitingPreviewBatcher.flush();
							const maskedTail = awaitingPreviewTail?.text() ?? "";
							if (maskedTail) maskedPreviewText = maskedTail;
						}
					} catch {
						maskedPreviewText = "[output withheld: secret redaction failed]";
					}
					await onUpdate?.({
						content: [{ type: "text", text: maskedPreviewText }],
						details: { ...(activity === undefined ? {} : { activity }), awaitingInput: signal },
					});
				})();
			},
		});

		const ptyAdmission = interactiveUi && ownedManager ? ownedManager.reserveCapacity() : undefined;
		// A PTY command is foldable too: the runner owns the session, so the fold
		// registers a job that delivers the run's real outcome after the foreground
		// has already returned.
		let ptyFoldUnregister: (() => void) | undefined;
		let ptyFoldResult: AgentToolResult<BashToolDetails> | undefined;
		let ptyBackgrounded = false;
		let lastPtyFoldKeyTime = 0;
		let ptyJobId!: string;
		let ptyOutputSeen = false;
		const ptyLabel = truncateBackgroundLabel(
			await redactBashAdmissionText(this.session.settings, command, ptyRedaction),
		);
		const ptyOutputBatcher = createMaskedStreamBatcher({
			settings: this.session.settings,
			redaction: ptyRedaction,
			emit: text => {
				if (ptyJobId) ownedManager?.appendOutput(ptyJobId, text);
			},
		});
		if (interactiveUi) {
			previewBatcher = createMaskedStreamBatcher({
				settings: this.session.settings,
				redaction: ptyRedaction,
				emit: pushMaskedPreview,
			});
		} else {
			awaitingPreviewTail = new TailBuffer(2048);
			awaitingPreviewBatcher = createMaskedStreamBatcher({
				settings: this.session.settings,
				redaction: ptyRedaction,
				emit: text => {
					awaitingPreviewTail?.append(text);
				},
			});
		}
		const artifactPublisher = createBashArtifactPublisher(artifactPublication, this.session.settings, ptyRedaction);
		try {
			assertDispatchReady();
		} catch (error) {
			if (ptyAdmission) ownedManager?.releaseCapacity(ptyAdmission);
			throw error;
		}
		const result: BashResult | BashInteractiveResult = interactiveUi
			? await runInteractiveBashPty(interactiveUi, {
					command,
					cwd: commandCwd,
					settings: this.session.settings,
					timeoutMs,
					signal,
					env: resolvedEnv,
					unsetEnv,
					artifactPublisher,
					spillThreshold,
					headBytes,
					outputView,
					matchSourceBudget: matchSourceBudgetForSession(this.session),
					observerRedaction: ptyRedaction,
					onControls: controls => {
						if (!ownedManager) return;
						const ptyManager = ownedManager;
						const ptyOwnerAgentId = this.session.getAgentId?.() ?? undefined;
						const ptyOwnerId = ptyOwnerAgentId ?? "0-Main";
						let ptyKillStarted = false;
						const killPtyOnce = (): void => {
							if (ptyKillStarted) return;
							ptyKillStarted = true;
							try {
								controls.kill();
							} catch (error) {
								logger.warn("PTY kill failed", {
									jobId: ptyJobId,
									error: error instanceof Error ? error.message : String(error),
								});
							}
						};
						const ownerTeardownText = (): string => {
							const retained = ptyManager.readOutputSince(
								ptyJobId,
								0,
								ptyOwnerAgentId === undefined ? undefined : { ownerId: ptyOwnerAgentId },
							);
							const output = retained?.text ?? "";
							if (!output) {
								return ptyOutputSeen
									? "[PTY output withheld because owner teardown interrupted background redaction.]"
									: "PTY job owner was torn down.";
							}
							const summary = interactiveResultFromText(output);
							const body = [output, ...(retained?.truncated ? ["(output truncated)"] : [])].join("\n");
							return formatBashFailureMessage(
								summary,
								body,
								"PTY job owner was torn down.",
								structuredArtifactFailureNotice(summary) !== undefined,
							);
						};
						// The job's runner simply awaits the run that is ALREADY executing,
						// so registering never re-executes the command.
						try {
							assertOwner();
							ptyJobId = ptyManager.register(
								"bash",
								ptyLabel,
								async ({ jobId }) => {
									const job = ptyManager.getJob(jobId);
									let outcome: BashInteractiveResult | undefined;
									try {
										outcome = await controls.terminalCompletion;
										const maskedOutcome = (await maskBashResultForAdmission(
											outcome,
											this.session.settings,
											ptyRedaction,
										)) as BashInteractiveResult;
										rememberBashOutputNotice(job, maskedOutcome);
										const completed = this.#buildCompletedResult(maskedOutcome, timeoutSec, {
											requestedTimeoutSec,
											activity,
										});
										return await redactBashAdmissionText(
											this.session.settings,
											this.#extractTextResult(completed),
											ptyRedaction,
										);
									} catch (error) {
										throw await redactBashErrorForAdmission(error, this.session.settings, ptyRedaction);
									} finally {
										if (!ptyOutputSeen && outcome) ptyOutputBatcher.push(this.#formatResultOutput(outcome));
										await ptyOutputBatcher.flush();
										if (!ptyBackgrounded) ptyManager.cancel(ptyJobId);
									}
								},
								{
									ownerId: ptyOwnerAgentId,
									isProducerCurrent: this.session.captureInheritedArtifactOwner?.(),
									admissionToken: ptyAdmission,
									lifecycle: { onCancel: killPtyOnce },
								},
							);
						} catch (error) {
							killPtyOnce();
							if (ptyAdmission) ptyManager.releaseCapacity(ptyAdmission);
							throw error;
						}
						const ptyGeneration = ptyManager.getJob(ptyJobId)?.generation ?? ptyJobId;
						registerOwnedIfLineaged(
							ptyManager,
							toolCallId,
							ptyJobId,
							this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? undefined,
						);
						const unregisterPtyOwnerCleanup = ptyManager.registerOwnerCleanup(ptyOwnerId, () => {
							killPtyOnce();
							ptyManager.failNow(ptyJobId, ptyGeneration, ownerTeardownText());
						});
						void controls.terminalCompletion.then(
							() => {},
							(error: unknown) => {
								logger.warn("PTY terminal completion failed", {
									jobId: ptyJobId,
									error: error instanceof Error ? error.message : String(error),
								});
							},
						);
						void controls.terminalCompletion.finally(unregisterPtyOwnerCleanup);
						const ptyStartedAt = Date.now();
						const ptyFoldAdapter: FoldAdapter = {
							kind: "bash-pty",
							jobId: ptyJobId,
							jobGeneration: ptyGeneration,
							label: ptyLabel,
							cwdSensitive: true,
							signal,
							originatingTurn: ctx?.attemptScope !== undefined,
							outputRef: {
								jobId: ptyJobId,
								generation: ptyGeneration,
								instruction: `Use the job tool's tail operation for ${ptyJobId} to read this command's output.`,
							},
							getJob: () => {
								const current = ptyManager.getJob(ptyJobId);
								return current?.generation === ptyGeneration ? current : undefined;
							},
							detachObserver: receipt => {
								// Output-only continuation: stdin forwarding ends here and the
								// process is never killed or restarted by folding.
								const started = this.#buildBackgroundStartResult(ptyJobId, ptyLabel, "", timeoutSec, {
									requestedTimeoutSec,
									notices: pendingNotices,
									foldReason: receipt.reason,
									activity,
								});
								const outcome = controls.detachObserver(
									interactiveResultFromText(this.#extractTextResult(started)),
								);
								if (outcome === "resolved") {
									controls.detachForegroundCancellation();
									ptyBackgrounded = true;
									ptyManager.markBackgrounded(ptyJobId, ptyGeneration, receipt.reason);
									ptyFoldResult = started;
								}
								return outcome;
							},
							resolveForegroundObserver: () => "already-settled",
						};
						const unregisterPtyFold = this.session.registerForegroundFoldParticipant?.(ptyFoldAdapter);
						const stopPtySteerWatch = watchSteerForFold(
							this.session,
							ptyStartedAt,
							fold => fold("steer", ptyFoldAdapter),
							ptyFoldAdapter.jobId,
						);
						ptyFoldUnregister = () => {
							stopPtySteerWatch();
							unregisterPtyFold?.();
						};
					},
					onFoldKey: () => {
						const now = Date.now();
						if (now - lastPtyFoldKeyTime > 750) {
							lastPtyFoldKeyTime = now;
							return true;
						}
						lastPtyFoldKeyTime = 0;
						if (!this.session.hasForegroundBashBackgroundRequestHandler?.()) return false;
						void this.session.requestForegroundBashBackground?.();
						return true;
					},
					onOutput: chunk => {
						ptyOutputSeen = true;
						ptyOutputBatcher.push(chunk);
						previewBatcher?.push(chunk);
						awaitingInput.push(chunk);
					},
				})
					.catch(async error => {
						if (ptyAdmission) ownedManager?.releaseCapacity(ptyAdmission);
						throw await redactBashErrorForAdmission(error, this.session.settings, ptyRedaction);
					})
					// Completion, error, and a fold all settle this foreground wait.
					.finally(async () => {
						await previewBatcher?.flush();
						await awaitingPreviewBatcher?.flush();
						awaitingInput.dispose();
					})
			: await executeBash(command, {
					sandboxRoot: this.session.filesystemRoot,
					confineNetworkMode: this.session.confineNetworkMode,
					cwd: commandCwd,
					settings: this.session.settings,
					sessionKey: this.session.getSessionId?.() ?? undefined,
					oneShot: this.session.bashRestrictionProfile === "read-only" || directMasterSpawn || requiresFreshShell,
					timeout: timeoutMs,
					signal,
					env: resolvedEnv,
					unsetEnv,
					artifactPublisher,
					spillThreshold,
					headBytes,
					outputView,
					matchSourceBudget: matchSourceBudgetForSession(this.session),
					onChunk: chunk => pushMaskedPreview(chunk),
					// onChunk is throttled and drops chunks; the detector needs all of them.
					internalRawChunk: true,
					onRawChunk: chunk => {
						awaitingPreviewBatcher?.push(chunk);
						awaitingInput.push(chunk);
					},
					onMinimizedSave: originalText =>
						publishBashOriginalArtifact(artifactPublication, originalText, this.session.settings, {
							snapshot: gillInvocation?.secretSnapshot,
							admissionFailed: gillInvocation?.contextFailureReason === "redaction-failed",
						}),
					gillContext: gillInvocation?.context,
					gillSecretSnapshot: gillInvocation?.secretSnapshot,
					gillAuthStorage: gillInvocation?.authStorage,
					gillCredentialSessionId: gillInvocation?.credentialSessionId,
					gillContextFailureReason: gillInvocation?.contextFailureReason,
					gillNoticeText: formatBashNoticeReserve(pendingNotices),
					baselineIncludesTruncationNotice: true,
					ignoreShellPrefix: this.#isolateRestrictedShell() || directMasterSpawn,
					// Even an ordinary command name could be a destructive snapshot alias.
					disableShellSnapshot: true,
				})
					.catch(async error => {
						throw await redactBashErrorForAdmission(error, this.session.settings, ptyRedaction);
					})
					.finally(async () => {
						await previewBatcher?.flush();
						await awaitingPreviewBatcher?.flush();
						awaitingInput.dispose();
					});
		ptyFoldUnregister?.();
		// Folded: the foreground was settled by the fold, so return the background
		// -start result verbatim instead of presenting a half-finished command.
		if (ptyFoldResult) return ptyFoldResult;

		const maskedResult = await maskBashResultForAdmission(result, this.session.settings, ptyRedaction);
		if (maskedResult.cancelled) {
			const noticeSuffix = pendingNotices.length > 0 ? `\n\n${pendingNotices.join("\n")}` : "";
			const baseCancelledText = normalizeResultOutput(maskedResult) || "Command aborted";
			if (signal?.aborted) {
				throw await redactBashErrorForAdmission(
					new ToolAbortError(
						formatBashFailureMessage(
							maskedResult,
							baseCancelledText,
							"Command aborted",
							structuredArtifactFailureNotice(maskedResult) !== undefined,
						),
					),
					this.session.settings,
					ptyRedaction,
				);
			}
			const failureText = `${baseCancelledText}${noticeSuffix}`;
			throw await redactBashErrorForAdmission(
				new ToolError(
					formatBashFailureMessage(
						maskedResult,
						failureText,
						undefined,
						structuredArtifactFailureNotice(maskedResult) !== undefined,
					),
				),
				this.session.settings,
				ptyRedaction,
			);
		}
		if (isInteractiveResult(maskedResult) && maskedResult.timedOut) {
			const timeoutMessage = `Command timed out after ${timeoutSec} seconds`;
			const output = normalizeResultOutput(maskedResult);
			const noticeSuffix = pendingNotices.length > 0 ? `\n\n${pendingNotices.join("\n")}` : "";
			const baseText = output ? `${output}\n\n${timeoutMessage}` : timeoutMessage;
			const failureText = `${baseText}${noticeSuffix}`;
			throw await redactBashErrorForAdmission(
				new ToolError(
					formatBashFailureMessage(
						maskedResult,
						failureText,
						timeoutMessage,
						structuredArtifactFailureNotice(maskedResult) !== undefined,
					),
				),
				this.session.settings,
				ptyRedaction,
			);
		}
		return this.#buildCompletedResult(maskedResult, timeoutSec, {
			requestedTimeoutSec,
			notices: pendingNotices,
			activity,
		});
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================
export interface BashRenderArgs {
	command?: string;
	env?: Record<string, string>;
	timeout?: number;
	cwd?: string;
	__partialJson?: string;
	[key: string]: unknown;
}

export interface BashRenderContext {
	/** Raw output text */
	output?: string;
	/** Whether output came from artifact storage */
	isFullOutput?: boolean;
	/** Whether output is expanded */
	expanded?: boolean;
	/** Number of preview lines when collapsed */
	previewLines?: number;
	/** Timeout in seconds */
	timeout?: number;
}

export interface ShellRendererConfig<TArgs> {
	resolveTitle: (args: TArgs | undefined, options: RenderResultOptions) => string;
	resolveCommand?: (args: TArgs | undefined) => string | undefined;
	resolveCwd?: (args: TArgs | undefined) => string | undefined;
	resolveEnv?: (args: TArgs | undefined) => Record<string, string> | undefined;
	compactCommand?: boolean;
}

function getPartialJson<TArgs>(args: TArgs | undefined): string | undefined {
	if (!args || typeof args !== "object" || !("__partialJson" in args)) return undefined;
	const value = (args as { __partialJson?: unknown }).__partialJson;
	return typeof value === "string" ? value : undefined;
}

export function getBashEnvForDisplay(args: BashRenderArgs): Record<string, string> | undefined {
	// During streaming, partial-json parsing often does not surface env values until the object closes.
	// Recover them from the raw JSON buffer so the pending bash preview can show `NAME="..." cmd` immediately,
	// instead of rendering only the command and making the env assignment appear at the very end.
	const partialEnv = extractPartialBashEnv(args.__partialJson);
	if (partialEnv && args.env) return { ...partialEnv, ...args.env };
	return args.env ?? partialEnv;
}

export function formatBashCommand(args: BashRenderArgs): string {
	const command = replaceTabs(args.command || "…");
	const prompt = "$";
	const cwd = getProjectDir();
	const displayWorkdir = formatToolWorkingDirectory(args.cwd, cwd);
	const renderedCommand = [formatBashEnvAssignments(getBashEnvForDisplay(args)), command].filter(Boolean).join(" ");
	return displayWorkdir ? `${prompt} cd ${displayWorkdir} && ${renderedCommand}` : `${prompt} ${renderedCommand}`;
}

/**
 * Returns the bash command formatted for the result body: the dim `$ cd … &&`
 * prefix joined with syntax-highlighted command lines. The prefix is applied
 * only to the first line so multi-line commands display cleanly — terminals
 * reset SGR state at line boundaries, which made the previous single-string
 * `theme.fg("dim", ...)` form render only the first line as dim.
 */
export function formatBashCommandLines(args: BashRenderArgs, uiTheme: Theme): string[] {
	const command = replaceTabs(args.command || "…");
	const cwd = getProjectDir();
	const displayWorkdir = formatToolWorkingDirectory(args.cwd, cwd);
	const envAssignments = formatBashEnvAssignments(getBashEnvForDisplay(args));
	const prefixParts = ["$"];
	if (displayWorkdir) prefixParts.push(`cd ${displayWorkdir} &&`);
	if (envAssignments) prefixParts.push(envAssignments);
	const prefix = uiTheme.fg("dim", `${prefixParts.join(" ")} `);
	const highlightedLines = highlightCode(command, "bash");
	if (highlightedLines.length === 0) return [prefix.trimEnd()];
	return highlightedLines.map((line, i) => (i === 0 ? `${prefix}${line}` : line));
}

const BASH_COLLAPSED_COMMAND_MAX_VISUAL_ROWS = 5;
const BASH_COMMAND_SENTINEL_MAX_VISUAL_ROWS = 3;

interface BashCommandProjection {
	lines: string[];
}

function resolveBashExpandKeyLabel(): string | undefined {
	return getKeybindings().getKeys("app.tools.expand")[0];
}

function formatBashExpandActionHint(maxWidth?: number): string {
	const keyLabel = resolveBashExpandKeyLabel();
	const actionHint = keyLabel ? `${keyLabel} to expand` : "expand tools";
	return maxWidth !== undefined && visibleWidth(actionHint) > Math.max(1, maxWidth) ? "expand tools" : actionHint;
}

function renderBashCommandProjection(
	commandLines: string[],
	width: number,
	expanded: boolean,
	actionHint: string,
	uiTheme: Theme,
): BashCommandProjection {
	const renderWidth = Math.max(1, width);
	const visualLines = new Text(commandLines.join("\n"), 0, 0).render(renderWidth);
	if (expanded || visualLines.length <= BASH_COLLAPSED_COMMAND_MAX_VISUAL_ROWS) {
		return { lines: visualLines };
	}

	const retained = visualLines.slice(0, BASH_COLLAPSED_COMMAND_MAX_VISUAL_ROWS);
	const omittedVisualRows = visualLines.length - retained.length;
	let sentinel = new Text(
		uiTheme.fg("dim", `… ${omittedVisualRows} command rows omitted\n${actionHint}`),
		0,
		0,
	).render(renderWidth);

	if (sentinel.length > BASH_COMMAND_SENTINEL_MAX_VISUAL_ROWS) {
		sentinel = new Text(uiTheme.fg("dim", `… ${omittedVisualRows} rows omitted\nexpand tools`), 0, 0).render(
			renderWidth,
		);
	}
	if (sentinel.length > BASH_COMMAND_SENTINEL_MAX_VISUAL_ROWS) {
		sentinel = [
			uiTheme.fg("dim", truncateToWidth(`… +${omittedVisualRows}`, renderWidth)),
			uiTheme.fg("dim", truncateToWidth("expand tools", renderWidth)),
		];
	}

	return { lines: [...retained, ...sentinel] };
}

function createBashCommandProjector(commandLines: string[], uiTheme: Theme) {
	let cached:
		| {
				width: number;
				expanded: boolean;
				actionHint: string;
				projection: BashCommandProjection;
		  }
		| undefined;

	return {
		render(width: number, expanded: boolean): BashCommandProjection {
			const actionHint = formatBashExpandActionHint(width);
			if (cached?.width === width && cached.expanded === expanded && cached.actionHint === actionHint) {
				return cached.projection;
			}
			const projection = renderBashCommandProjection(commandLines, width, expanded, actionHint, uiTheme);
			cached = { width, expanded, actionHint, projection };
			return projection;
		},
		invalidate(): void {
			cached = undefined;
		},
	};
}

function toBashRenderArgs<TArgs>(args: TArgs | undefined, config: ShellRendererConfig<TArgs>): BashRenderArgs {
	return {
		command: config.resolveCommand?.(args),
		cwd: config.resolveCwd?.(args),
		env: config.resolveEnv?.(args),
		__partialJson: getPartialJson(args),
	};
}

export function createShellRenderer<TArgs>(config: ShellRendererConfig<TArgs>) {
	return {
		renderCall(args: TArgs, options: RenderResultOptions, uiTheme: Theme): Component {
			const renderArgs = toBashRenderArgs(args, config);
			const title = config.resolveTitle(args, options);
			const commandLines = formatBashCommandLines(renderArgs, uiTheme);
			const projectCommand = config.compactCommand ? createBashCommandProjector(commandLines, uiTheme) : undefined;
			const outputBlock = new CachedOutputBlock();
			const renderOptions = options as RenderResultOptions & { renderContext?: BashRenderContext };
			return {
				render: (width: number): string[] => {
					const expanded = renderOptions.renderContext?.expanded ?? renderOptions.expanded;
					const lines = projectCommand
						? projectCommand.render(getOutputBlockContentWidth(width, uiTheme), expanded).lines
						: commandLines;
					const settled = renderOptions.isPartial === false;
					const header = renderStatusLine({ icon: settled ? "error" : "pending", title }, uiTheme);
					return outputBlock.render(
						{
							header,
							state: settled ? "error" : "running",
							sections: [{ lines }, { label: uiTheme.fg("toolTitle", "Output"), lines: [] }],
							width,
						},
						uiTheme,
					);
				},
				invalidate: () => {
					outputBlock.invalidate();
					projectCommand?.invalidate();
				},
			};
		},

		renderResult(
			result: {
				content: Array<{ type: string; text?: string }>;
				details?: BashToolDetails;
				isError?: boolean;
			},
			options: RenderResultOptions & { renderContext?: BashRenderContext },
			uiTheme: Theme,
			args?: TArgs,
		): Component {
			const renderArgs = toBashRenderArgs(args, config);
			const cmdLines = args ? formatBashCommandLines(renderArgs, uiTheme) : undefined;
			const projectCommand =
				config.compactCommand && cmdLines ? createBashCommandProjector(cmdLines, uiTheme) : undefined;
			const isError = result.isError === true;
			const details = result.details;
			const outputBlock = new CachedOutputBlock();

			return {
				render: (width: number): string[] => {
					// REACTIVE: read mutable options at render time
					const { renderContext } = options;
					const icon = options.isPartial ? "pending" : isError ? "error" : "success";
					const title = config.resolveTitle(args, options);
					const header = renderStatusLine({ icon, title }, uiTheme);
					const expanded = renderContext?.expanded ?? options.expanded;
					const previewLines = renderContext?.previewLines ?? BASH_DEFAULT_PREVIEW_LINES;
					const commandLines =
						cmdLines && projectCommand
							? projectCommand.render(getOutputBlockContentWidth(width, uiTheme), expanded).lines
							: (cmdLines ?? []);

					// Get output from context (preferred) or fall back to result content.
					// Strip the LLM-facing notice appended by wrappedExecute so we don't
					// double-print it alongside the styled warning line below.
					const rawOutput = renderContext?.output ?? result.content?.find(c => c.type === "text")?.text ?? "";
					const output = stripOutputNotice(rawOutput, details?.meta);
					const displayOutput = output.trimEnd();
					const showingFullOutput = expanded && renderContext?.isFullOutput === true;

					// Build truncation warning
					const timeoutSeconds = details?.timeoutSeconds ?? renderContext?.timeout;
					const requestedTimeoutSeconds = details?.requestedTimeoutSeconds;
					const timeoutLabel =
						typeof timeoutSeconds === "number"
							? requestedTimeoutSeconds !== undefined && requestedTimeoutSeconds !== timeoutSeconds
								? `Timeout: ${timeoutSeconds}s (requested ${requestedTimeoutSeconds}s clamped)`
								: `Timeout: ${timeoutSeconds}s`
							: undefined;
					const timeoutLine =
						timeoutLabel !== undefined
							? uiTheme.fg("dim", `${uiTheme.format.bracketLeft}${timeoutLabel}${uiTheme.format.bracketRight}`)
							: undefined;
					let warningLine: string | undefined;
					if (details?.meta?.truncation && !showingFullOutput) {
						warningLine = formatStyledTruncationWarning(details.meta, uiTheme) ?? undefined;
					}

					const outputLines: string[] = [];
					const hasOutput = displayOutput.trim().length > 0;
					const rawOutputLines = displayOutput.split("\n");
					const sixelLineMask =
						TERMINAL.imageProtocol === ImageProtocol.Sixel ? getSixelLineMask(rawOutputLines) : undefined;
					const hasSixelOutput = sixelLineMask?.some(Boolean) ?? false;
					if (hasOutput) {
						if (hasSixelOutput) {
							outputLines.push(
								...rawOutputLines.map((line, index) =>
									sixelLineMask?.[index] ? line : uiTheme.fg("toolOutput", replaceTabs(line)),
								),
							);
						} else if (expanded) {
							outputLines.push(...rawOutputLines.map(line => uiTheme.fg("toolOutput", replaceTabs(line))));
						} else {
							const styledOutput = rawOutputLines
								.map(line => uiTheme.fg("toolOutput", replaceTabs(line)))
								.join("\n");
							const textContent = styledOutput;
							const result = truncateToVisualLines(textContent, previewLines, width);
							if (result.skippedCount > 0) {
								outputLines.push(
									uiTheme.fg(
										"dim",
										`… (${result.skippedCount} earlier lines, showing ${result.visualLines.length} of ${result.skippedCount + result.visualLines.length}) (${formatBashExpandActionHint(getOutputBlockContentWidth(width, uiTheme))})`,
									),
								);
							}
							outputLines.push(...result.visualLines);
						}
					}
					if (timeoutLine) outputLines.push(timeoutLine);
					if (warningLine) outputLines.push(warningLine);

					return outputBlock.render(
						{
							header,
							state: options.isPartial ? "running" : isError ? "error" : "success",
							sections: [
								{ lines: commandLines },
								{ label: uiTheme.fg("toolTitle", "Output"), lines: outputLines },
							],
							width,
						},
						uiTheme,
					);
				},
				invalidate: () => {
					outputBlock.invalidate();
					projectCommand?.invalidate();
				},
			};
		},
		mergeCallAndResult: true,
		inline: true,
	};
}

export const bashToolRenderer = createShellRenderer<BashRenderArgs>({
	resolveTitle: () => "Bash",
	resolveCommand: args => args?.command,
	resolveCwd: args => args?.cwd,
	resolveEnv: args => args?.env,
	compactCommand: true,
});
