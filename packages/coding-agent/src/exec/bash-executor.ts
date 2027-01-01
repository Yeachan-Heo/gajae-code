/**
 * Bash command execution with streaming support and cancellation.
 *
 * Uses brush-core via native bindings for shell execution.
 */
import * as fs from "node:fs/promises";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import type { DecisionCredentialStore } from "@gajae-code/ai/decision-client";
import type {
	MinimizerOptions,
	Shell as NativeShell,
	ShellOptions,
	ShellRunOptions,
	ShellRunResult,
} from "@gajae-code/natives";
import { postmortem } from "@gajae-code/utils";
import { projectDeclaredSpawnHookNames, stripProjectSpawnHooks } from "@gajae-code/utils/shell-config";
import { Settings, type ShellMinimizerSettings } from "../config/settings";
import { formatCrashDiagnosticNotice, writeCrashReport } from "../debug/crash-diagnostics";
import {
	activeOutputRedactionFailed,
	activeOutputSecretSnapshot,
	awaitBoundedArtifactOperation,
	boundArtifactSaveDiagnostic,
	DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS,
	DEFAULT_ARTIFACT_MAX_BYTES,
	DEFAULT_MAX_BYTES,
	type MatchSourceBudget,
	ORIGINAL_ARTIFACT_UNAVAILABLE,
	OutputSink,
	type OutputView,
	type TerminalArtifactPublisher,
	truncateHeadBytes,
} from "../session/streaming-output";
import {
	createOutboundRedactor,
	createSpotlightScorerDetailed,
	isJsonProtocolText,
	loadOutboundSecretSnapshot,
	mergeOutboundSecretSnapshots,
	type OutboundSecretSnapshot,
	resolveSpotlightConfig,
	resolveSpotlightDecisionConfig,
	type SpotlightConfig,
	type SpotlightDecisionAuthContext,
	spotlightConfigProof,
	spotlightTriggerBytes,
} from "../spotlight/config";
import { buildExhaustiveProjection } from "../spotlight/exhaustive";
import { isExhaustiveRequest } from "../spotlight/intent";
import { countSpotlightSourceNewlines, shapeSpotlightResultDetailed } from "../spotlight/shape";
import type {
	SpotlightCallContext,
	SpotlightDecisionMeta,
	SpotlightShapingMeta,
	SpotlightSkipReason,
} from "../spotlight/types";
import { type ConfineNetworkMode, sandboxedShellCommand } from "../tools/confine-sandbox";
import { confineSourceWorkerRefusal } from "../tools/confine-source-worker";
import {
	bashArtifactSaveFailureNotice,
	formatArtifactReference,
	formatOutputNotice,
	OutputMetaBuilder,
	redactCompletionText,
	resolveOutputMaxColumns,
	resolveOutputSinkHeadBytes,
	resolveSpotlightExhaustiveMaxInlineBytes,
} from "../tools/output-meta";
import { getOrCreateSnapshot } from "../utils/shell-snapshot";
import { IsolatedShell } from "./isolated-shell";
import { createMaskedStreamBatcher } from "./masked-stream-batcher";
import { NON_INTERACTIVE_ENV } from "./non-interactive-env";

type NativeShellConstructor = new (options?: ShellOptions | null) => NativeShell;
type NativeShellBindings = { Shell: NativeShellConstructor };
let nativeShellBindingsLoad: Promise<NativeShellBindings> | undefined;

async function shellNatives(): Promise<NativeShellBindings> {
	nativeShellBindingsLoad ??= Promise.resolve(require("@gajae-code/natives") as NativeShellBindings);
	return await nativeShellBindingsLoad;
}

type BashShellRunResult = ShellRunResult & { signal?: string };
type Shell = {
	run(options: ShellRunOptions, onChunk?: (error: Error | null, chunk: string) => void): Promise<BashShellRunResult>;
	abort(): Promise<void>;
	close(): Promise<void>;
	isTerminal?(): boolean;
	ready?(): Promise<void>;
	isRunSignalActive?(signal: AbortSignal): boolean;
};

class AdmissionAwareShell implements Shell {
	readonly #inner: Shell;
	#runTail: Promise<void> = Promise.resolve();
	#activeSignals = new WeakSet<AbortSignal>();

	constructor(inner: Shell) {
		this.#inner = inner;
	}

	async run(
		options: ShellRunOptions,
		onChunk?: (error: Error | null, chunk: string) => void,
	): Promise<BashShellRunResult> {
		const predecessor = this.#runTail;
		const admission = Promise.withResolvers<void>();
		this.#runTail = admission.promise;
		try {
			await predecessor;
			if (options.signal instanceof AbortSignal && options.signal.aborted) {
				return { exitCode: undefined, cancelled: true, timedOut: false };
			}
			if (options.signal instanceof AbortSignal) this.#activeSignals.add(options.signal);
			return await this.#inner.run(options, onChunk);
		} finally {
			if (options.signal instanceof AbortSignal) this.#activeSignals.delete(options.signal);
			admission.resolve();
		}
	}

	abort(): Promise<void> {
		return this.#inner.abort();
	}

	close(): Promise<void> {
		return this.#inner.close();
	}

	isRunSignalActive(signal: AbortSignal): boolean {
		return this.#activeSignals.has(signal);
	}
}
type ShellFactory = (options?: ShellOptions) => Shell | Promise<Shell>;
let shellFactoryForTests: ShellFactory | undefined;

export function setShellFactoryForTests(factory: ShellFactory | undefined): void {
	shellFactoryForTests = factory;
}

const LIFECYCLE_REQUEST_ENV = "GJC_LIFECYCLE_REQUEST_ID";

/**
 * Drop an inherited lifecycle request id from the shell session and from the
 * host environment the native shell imports. An explicit `options.env` value
 * is the caller's own marker and is kept. Without this, a nested gjc sees the
 * marker plus GJC_SESSION_ID and adopts the parent header id.
 */
function scrubInheritedLifecycleRequest(
	shellEnv: Record<string, string>,
	explicitEnv: Record<string, string> | undefined,
	unsetEnv: string[] | undefined,
): string[] | undefined {
	// Never copy the value into shellEnv. That value is part of the persistent
	// shell identity, so a per-command override would switch shells and drop
	// functions defined by earlier commands. The explicit value travels only
	// on commandEnv; leaving it out of unsetEnv lets that override win.
	delete shellEnv[LIFECYCLE_REQUEST_ENV];
	if (explicitEnv && Object.hasOwn(explicitEnv, LIFECYCLE_REQUEST_ENV)) {
		return unsetEnv?.filter(name => name !== LIFECYCLE_REQUEST_ENV);
	}
	if (unsetEnv?.includes(LIFECYCLE_REQUEST_ENV)) return unsetEnv;
	return [...(unsetEnv ?? []), LIFECYCLE_REQUEST_ENV];
}

function projectHookUnsetEnv(
	unsetEnv: string[] | undefined,
	env: Record<string, string> | undefined,
	sessionEnv: Record<string, string>,
): string[] | undefined {
	// Keys present in `sessionEnv` (e.g. the trusted HOME replacement) already
	// override the ambient import, so only shadow the ones it does not carry.
	const hooks = projectDeclaredSpawnHookNames().filter(
		name => !Object.hasOwn(env ?? {}, name) && !Object.hasOwn(sessionEnv, name),
	);
	if (hooks.length === 0) return unsetEnv;
	return [...(unsetEnv ?? []), ...hooks.filter(name => !unsetEnv?.includes(name))];
}

async function createShell(
	options?: ShellOptions,
	onTerminal?: (shell: Shell) => void,
	signal?: AbortSignal,
	onCreated?: (shell: Shell) => void,
): Promise<Shell> {
	let shell: Shell;
	if (shellFactoryForTests) {
		shell = await shellFactoryForTests(options);
		const { Shell } = await shellNatives();
		if (shell instanceof Shell && !shell.isRunSignalActive) shell = new AdmissionAwareShell(shell);
	} else if (process.platform !== "win32") {
		// Windows brush exposes only its stub signal set, so the POSIX self-signal
		// hazard and session/process-group containment contract do not apply there.
		shell = new IsolatedShell(options, { onTerminal });
	} else {
		const { Shell } = await shellNatives();
		shell = new AdmissionAwareShell(new Shell(options));
	}
	onCreated?.(shell);
	const readyPromise = shell.ready?.();
	if (readyPromise) {
		const startupAbort = Promise.withResolvers<"abort">();
		const startupTimeout = Promise.withResolvers<"timeout">();
		const startupTimeoutTimer = setTimeout(() => startupTimeout.resolve("timeout"), SHELL_STARTUP_TIMEOUT_MS);
		const onAbort = () => startupAbort.resolve("abort");
		if (signal?.aborted) startupAbort.resolve("abort");
		else signal?.addEventListener("abort", onAbort, { once: true });
		let winner: "ready" | "abort" | "timeout";
		try {
			winner = await Promise.race([
				readyPromise.then(() => "ready" as const),
				startupAbort.promise,
				startupTimeout.promise,
			]);
		} finally {
			clearTimeout(startupTimeoutTimer);
			signal?.removeEventListener("abort", onAbort);
		}
		if (winner !== "ready") {
			if (winner === "timeout") {
				await shell.close().catch(() => undefined);
				throw new Error(`Isolated shell worker did not become ready within ${SHELL_STARTUP_TIMEOUT_MS}ms.`);
			}
		}
	}
	return shell;
}

async function getOrCreatePersistentShell(
	sessionKey: string,
	options: ShellOptions,
	signal: AbortSignal | undefined,
	disposalGeneration: number,
): Promise<Shell> {
	let shellSession = shellSessions.get(sessionKey);
	while (!shellSession && shellStartupLocks.has(sessionKey)) {
		const startupLock = shellStartupLocks.get(sessionKey);
		if (!startupLock) break;
		const aborted = Promise.withResolvers<boolean>();
		const onAbort = () => aborted.resolve(true);
		signal?.addEventListener("abort", onAbort, { once: true });
		const wasAborted = await Promise.race([startupLock.promise.then(() => false), aborted.promise]);
		signal?.removeEventListener("abort", onAbort);
		if (wasAborted) throw new DOMException("Command cancelled", "AbortError");
		shellSession = shellSessions.get(sessionKey);
	}
	if (disposalGeneration !== shellDisposalGeneration) {
		throw new Error("Shell session was disposed during startup.");
	}
	if (shellSession) return shellSession;

	const startupLock = Promise.withResolvers<void>();
	shellStartupLocks.set(sessionKey, startupLock);
	let startingShell: Shell | undefined;
	try {
		shellSession = await createShell(
			options,
			terminalShell => {
				startingShellSessions.delete(terminalShell);
				if (shellSessions.get(sessionKey) === terminalShell) shellSessions.delete(sessionKey);
			},
			signal,
			createdShell => {
				startingShell = createdShell;
				startingShellSessions.add(createdShell);
			},
		);
	} finally {
		if (startingShell) startingShellSessions.delete(startingShell);
		if (shellStartupLocks.get(sessionKey) === startupLock) shellStartupLocks.delete(sessionKey);
		startupLock.resolve();
	}
	if (disposalGeneration !== shellDisposalGeneration) {
		await shellSession.close().catch(() => undefined);
		throw new Error("Shell session was disposed during startup.");
	}
	if (!shellSession.isTerminal?.()) shellSessions.set(sessionKey, shellSession);
	return shellSession;
}

export interface BashArtifactSaveSummary {
	artifactId: string;
	complete: boolean;
	omittedBytes?: number;
}

export type BashMinimizedSaveReturn = BashArtifactSaveResult | BashArtifactSaveSummary | string | undefined;

export type BashArtifactSaveResult =
	| { status: "saved"; artifactId: string; complete: true; omittedBytes?: undefined }
	| { status: "saved"; artifactId: string; complete: false; omittedBytes: number }
	| { status: "unavailable" }
	| { status: "failed"; diagnostic: string };

function summarizeLegacyArtifactSave(artifactId: string, originalText: string): BashArtifactSaveResult {
	const inputBytes = Buffer.byteLength(originalText, "utf-8");
	if (inputBytes <= DEFAULT_ARTIFACT_MAX_BYTES) {
		return { status: "saved", artifactId, complete: true };
	}
	const retainedBytes = truncateHeadBytes(originalText, DEFAULT_ARTIFACT_MAX_BYTES).bytes;
	return {
		status: "saved",
		artifactId,
		complete: false,
		omittedBytes: inputBytes - retainedBytes,
	};
}

function normalizeExplicitSavedArtifact(
	artifactId: string,
	complete: boolean,
	omittedBytes: number | undefined,
): BashArtifactSaveResult {
	if (!artifactId) return { status: "failed", diagnostic: "storage returned no artifact id" };
	if (complete) {
		return (omittedBytes ?? 0) !== 0
			? { status: "failed", diagnostic: "artifact save reported complete output with omitted bytes" }
			: { status: "saved", artifactId, complete: true };
	}
	return typeof omittedBytes === "number" && Number.isSafeInteger(omittedBytes) && omittedBytes > 0
		? { status: "saved", artifactId, complete: false, omittedBytes }
		: { status: "failed", diagnostic: "artifact save reported incomplete output without omitted bytes" };
}

const ARTIFACT_SAVE_REJECTED_DIAGNOSTIC = "artifact save rejected";

function failedArtifactSaveDiagnostic(diagnostic: string): string {
	return diagnostic.startsWith("failed:") || diagnostic.startsWith("unavailable:")
		? diagnostic
		: `failed: ${diagnostic}`;
}

function normalizeMinimizedSaveResult(value: BashMinimizedSaveReturn, originalText: string): BashArtifactSaveResult {
	if (!value) return { status: "unavailable" };
	if (typeof value === "string") return summarizeLegacyArtifactSave(value, originalText);
	if (!("status" in value)) {
		return normalizeExplicitSavedArtifact(value.artifactId, value.complete, value.omittedBytes);
	}
	if (value.status === "failed")
		return { status: "failed", diagnostic: boundArtifactSaveDiagnostic(value.diagnostic) };
	if (value.status === "unavailable") return value;
	return normalizeExplicitSavedArtifact(value.artifactId, value.complete, value.omittedBytes);
}

export function normalizeMinimizedSaveResultForTests(
	value: BashMinimizedSaveReturn,
	originalText: string,
): BashArtifactSaveResult {
	return normalizeMinimizedSaveResult(value, originalText);
}

function completeRawArtifactAvailable(summary: {
	artifactId?: string;
	artifactTruncatedBytes?: number;
	artifactFailureDiagnostic?: string;
}): boolean {
	return (
		summary.artifactId !== undefined &&
		(summary.artifactTruncatedBytes ?? 0) <= 0 &&
		summary.artifactFailureDiagnostic === undefined
	);
}

function appendModelNotice(output: string, notice: string): string {
	const separator = output.length > 0 && !output.endsWith("\n") ? "\n" : "";
	return `${output}${separator}${notice}\n`;
}

function minimizedSaveNotice(
	result: BashArtifactSaveResult,
	summary: { artifactId?: string; artifactTruncatedBytes?: number; artifactFailureDiagnostic?: string },
): string | undefined {
	if (result.status === "failed") return bashArtifactSaveFailureNotice(result.diagnostic);
	if (result.status === "unavailable" && !completeRawArtifactAvailable(summary)) {
		return `Bash output artifact unavailable: ${ORIGINAL_ARTIFACT_UNAVAILABLE}`;
	}
	return undefined;
}

function minimizedArtifactFooter(result: Extract<BashArtifactSaveResult, { status: "saved" }>): string {
	const reference = result.complete
		? `artifact://${result.artifactId}`
		: formatArtifactReference(result.artifactId, result.omittedBytes);
	return `[raw output: ${reference}]`;
}

export interface BashExecutorOptions {
	/**
	 * Invoked when the native minimizer rewrote the command's output, giving
	 * the caller a chance to persist the lossless original capture (typically
	 * via the session's `ArtifactManager`). Complete saves preserve the
	 * historical `[raw output: artifact://<id>]` footer; capped saves carry an
	 * honest retained/omitted reference. A legacy string id is still accepted
	 * for non-tool callers and is classified from the original UTF-8 byte count.
	 */
	onMinimizedSave?: (
		originalText: string,
		info: { filter: string; inputBytes: number; outputBytes: number },
	) => Promise<BashMinimizedSaveReturn>;
	cwd?: string;
	timeout?: number | null;
	onChunk?: (chunk: string) => void;
	/**
	 * Unthrottled per-chunk callback that fires for every sanitized stdout/stderr
	 * chunk *before* preview throttling. Background-job substrate uses this to
	 * record the complete process stream for the Monitor tool while keeping
	 * `onChunk` cheap for UI/progress rendering.
	 */
	onRawChunk?: (chunk: string) => void;
	/**
	 * Internal BashTool consumers either route raw chunks through their own
	 * admission-aware masker or use them only for non-user-visible input
	 * detection. External callers receive admission-masked chunks.
	 */
	internalRawChunk?: boolean;
	signal?: AbortSignal;
	/** Session settings used for shell policy and output limits. */
	settings?: Settings;
	/** Session key suffix to isolate shell sessions per agent */
	sessionKey?: string;
	/** Additional environment variables to inject */
	env?: Record<string, string>;
	/** Environment names to hide from this command's inherited environment. */
	unsetEnv?: string[];
	/** Artifact path/id for full output storage */
	artifactPath?: string;
	artifactId?: string;
	/** Optional terminal publisher for managed artifacts without writable paths. */
	artifactPublisher?: TerminalArtifactPublisher;
	/** Optional Bash-specific retained tail budget in bytes. */
	spillThreshold?: number;
	/** Optional Bash-specific retained head budget in bytes. */
	headBytes?: number;
	/** Caller-selected output view. Applies to the real output, so minimizing and Spotlight are skipped. */
	outputView?: OutputView;
	/** Shared aggregate budget for active match-source windows in one session. */
	matchSourceBudget?: MatchSourceBudget;
	/** Execute without retaining a native Shell in the persistent session registry. */
	oneShot?: boolean;
	/** Ignore user-configured shell command prefixes. Used by constrained read-only shells. */
	ignoreShellPrefix?: boolean;
	/** Skip sourced shell snapshots. Used by constrained read-only shells. */
	disableShellSnapshot?: boolean;
	/**
	 * Run the command inside a process sandbox rooted at this directory.
	 * The command text cannot leave the root; only macOS provides this boundary.
	 */
	sandboxRoot?: string;
	/**
	 * The confined shell's network reach ({@link ConfineNetworkMode}); default `"none"`.
	 * Ignored without `sandboxRoot`.
	 */
	confineNetworkMode?: ConfineNetworkMode;
	/** Builds the per-call context for optional Spotlight shaping when the feature is enabled. */
	spotlightContext?:
		| SpotlightCallContext
		| (() => SpotlightCallContext | undefined | Promise<SpotlightCallContext | undefined>);
	/** Fail-closed eligibility failure recorded when the caller could not build a safe Spotlight context. */
	spotlightContextFailureReason?: SpotlightSkipReason;
	/** Post-shape notices the caller will append; reserved from exhaustive inline budgets. */
	spotlightNoticeText?: string;
	/** Stable secrets captured at tool admission for the Spotlight scorer and call context. */
	spotlightSecretSnapshot?: OutboundSecretSnapshot;
	/** Existing provider credential access for the opt-in decision fallback. */
	spotlightAuthStorage?: DecisionCredentialStore;
	spotlightCredentialSessionId?: string;
	/**
	 * True when the caller (for example BashTool) appends the standard truncation
	 * notice before showing a result to the model. Used so Spotlight measures and
	 * budgets against today's model-visible text, including that notice.
	 */
	baselineIncludesTruncationNotice?: boolean;
}

export interface BashResult {
	output: string;
	exitCode: number | undefined;
	/** POSIX signal that terminated the isolated shell execution boundary. */
	signal?: string;
	cancelled: boolean;
	truncated: boolean;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	artifactId?: string;
	artifactTruncatedBytes?: number;
	artifactFailureDiagnostic?: string;
	/** Present when Spotlight rank-based shaping produced this output. */
	shaping?: SpotlightShapingMeta;
	/** Local-only Spotlight shaped/skipped decision metadata. */
	spotlight?: SpotlightDecisionMeta;
	/** Inline byte budget requested by the caller's output view. */
	viewBytes?: number;
	/** True when the caller's output view filtered lines. */
	viewFiltered?: boolean;
}

const shellSessions = new Map<string, Shell>();
const startingShellSessions = new Set<Shell>();
interface ShellStartupLock {
	promise: Promise<void>;
	resolve: () => void;
}
const shellStartupLocks = new Map<string, ShellStartupLock>();
const retiringShellSessions = new Set<Shell>();
let shellDisposalGeneration = 0;
// Cover pi-shell's normal cancellation kill waves without turning a stalled
// native cleanup into a multi-second JavaScript tool stall.
const CANCEL_CLEANUP_WAIT_MS = 250;
const SHELL_STARTUP_TIMEOUT_MS = 10_000;

/** Number of persistent shell sessions currently retained (owner gauge). */
export function getShellSessionCount(): number {
	return shellSessions.size + startingShellSessions.size;
}

/**
 * Dispose all persistent shell sessions: abort in-flight work and drop the
 * strong references so the native shells can be finalized. Healthy persistent
 * sessions are otherwise retained for the whole process lifetime (MEM-7). This
 * is registered as a postmortem cleanup so shutdown/signals release native
 * shell resources, and is also callable directly (e.g. on owner teardown).
 */
export async function disposeAllShellSessions(): Promise<void> {
	// Snapshot and drop strong references up front so concurrent callers cannot
	// reuse a session that is being torn down, then await every native close so
	// shutdown/signal cleanup does not return before resources are released.
	// Include retiring shells whose JS call returned after bounded abort cleanup
	// while the native run is still unwinding; they are no longer reusable but
	// remain owned until their run promise settles.
	// `close` rather than `abort`: aborting only cancels in-flight commands and
	// leaves a completed session retained for reuse, which keeps the native shell
	// alive for the rest of the process lifetime.
	shellDisposalGeneration++;
	const sessions = new Set([...shellSessions.values(), ...startingShellSessions, ...retiringShellSessions]);
	shellSessions.clear();
	startingShellSessions.clear();
	retiringShellSessions.clear();
	for (const lock of shellStartupLocks.values()) lock.resolve();
	shellStartupLocks.clear();
	await Promise.allSettled([...sessions].map(session => session.close()));
}

postmortem.register("bash-executor:shell-sessions", () => disposeAllShellSessions());

async function resolveShellCwd(cwd: string | undefined): Promise<string | undefined> {
	if (!cwd) return undefined;

	try {
		// Brush preserves the working directory string verbatim, so resolve symlinks
		// up front to keep `pwd` aligned with tools like `git worktree list`.
		return await fs.realpath(cwd);
	} catch {
		return cwd;
	}
}

function presentMinimizerString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

type ShellMinimizerSource = {
	getGroup(prefix: "shellMinimizer"): ShellMinimizerSettings;
	getGlobal?(path: "shellMinimizer.settingsPath" | "shellMinimizer.settingsHash"): unknown;
	getOverride?(path: "shellMinimizer.settingsPath"): unknown;
};

/**
 * A repo `.gjc/settings.json` must not point the minimizer at a TOML file.
 * The native gate loads that file only when `settingsHash` matches, and the
 * pin is the user/global value. A user path or a runtime override is still
 * passed through. A project path is passed only together with that pin.
 */
export function resolveTrustedShellMinimizer(settings: ShellMinimizerSource): ShellMinimizerSettings {
	const group = settings.getGroup("shellMinimizer");
	const globalPath =
		typeof settings.getGlobal === "function"
			? presentMinimizerString(settings.getGlobal("shellMinimizer.settingsPath"))
			: undefined;
	const globalHash =
		typeof settings.getGlobal === "function"
			? presentMinimizerString(settings.getGlobal("shellMinimizer.settingsHash"))
			: undefined;
	const overridePath =
		typeof settings.getOverride === "function"
			? presentMinimizerString(settings.getOverride("shellMinimizer.settingsPath"))
			: undefined;
	const effectivePath = presentMinimizerString(group.settingsPath);

	let settingsPath: string | undefined;
	if (overridePath && effectivePath === overridePath) {
		settingsPath = overridePath;
	} else if (globalPath) {
		settingsPath = globalPath;
	} else if (effectivePath && globalHash) {
		settingsPath = effectivePath;
	}

	// A runtime override of a different path is operator input, not the file the
	// user hash pins. Every other admitted path is checked with that pin.
	const unpinnedOverride = overridePath !== undefined && settingsPath === overridePath && settingsPath !== globalPath;
	return {
		...group,
		settingsPath,
		settingsHash: globalHash && settingsPath && !unpinnedOverride ? globalHash : undefined,
	};
}

/** Translate `ShellMinimizerSettings` into native `MinimizerOptions`, or `undefined` when disabled. */
export function buildMinimizerOptions(group: ShellMinimizerSettings): MinimizerOptions | undefined {
	if (!group.enabled) return undefined;
	const maxCaptureBytes = Math.min(4 * 1024 * 1024, Math.max(1024, Math.trunc(group.maxCaptureBytes)));
	const settingsPath = group.settingsPath || undefined;
	const settingsHash = settingsPath && group.settingsHash ? group.settingsHash : undefined;
	return {
		enabled: true,
		settingsPath,
		...(settingsHash ? { settingsHash } : {}),
		only: group.only.length > 0 ? group.only : undefined,
		except: group.except.length > 0 ? group.except : undefined,
		maxCaptureBytes,
	};
}

function outputLineCount(text: string): number {
	if (text.length === 0) return 0;
	let newlines = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) newlines++;
	return newlines + (text.endsWith("\n") ? 0 : 1);
}

export interface BashSpotlightShapeResult {
	text: string;
	meta: SpotlightShapingMeta;
	artifactId: string;
	outputLines: number;
	outputBytes: number;
}

export interface BashSpotlightOutcome {
	readonly shaped?: BashSpotlightShapeResult;
	readonly decision: SpotlightDecisionMeta;
}

export async function shapeBashWithSpotlight(input: {
	settings: Settings;
	config: SpotlightConfig;
	context: SpotlightCallContext;
	sourceText: string;
	baselineText: string;
	visibleSuffix?: string;
	baselineTruncated: boolean;
	baseline: Pick<BashResult, "totalLines" | "artifactId" | "artifactTruncatedBytes" | "artifactFailureDiagnostic"> & {
		columnTruncatedLines?: number;
	};
	artifactPublisher: TerminalArtifactPublisher | undefined;
	secretSnapshot?: OutboundSecretSnapshot;
	decisionAuth?: SpotlightDecisionAuthContext;
	signal: AbortSignal | undefined;
}): Promise<BashSpotlightOutcome> {
	const sourceBytes = Buffer.byteLength(input.sourceText, "utf-8");
	const triggerBytes = spotlightTriggerBytes(input.config, "bash");
	const fallbackEnabled =
		input.config.url === undefined && resolveSpotlightDecisionConfig(input.settings) !== undefined;
	const stamp = (decision: SpotlightDecisionMeta): SpotlightDecisionMeta => ({
		...decision,
		...spotlightConfigProof(input.config),
	});
	const skip = (reason: SpotlightSkipReason): BashSpotlightOutcome => ({
		decision: stamp({
			version: 1,
			enabled: true,
			outcome: "skipped",
			reason,
			sourceBytes,
			triggerBytes,
			decisionFallback: { enabled: fallbackEnabled, attempted: false },
		}),
	});
	try {
		if (input.signal?.aborted) return skip("aborted");
		if (sourceBytes === 0 || sourceBytes < triggerBytes) return skip("too-small");
		if (sourceBytes > DEFAULT_ARTIFACT_MAX_BYTES) return skip("too-large");
		if (Buffer.byteLength(input.baselineText, "utf-8") <= 0) return skip("no-saving");
		if (isJsonProtocolText(input.sourceText)) return skip("not-eligible");

		const baselineArtifactComplete =
			input.baseline.artifactId !== undefined &&
			(input.baseline.artifactTruncatedBytes ?? 0) <= 0 &&
			input.baseline.artifactFailureDiagnostic === undefined;
		if (input.baseline.artifactId && !baselineArtifactComplete) return skip("artifact-failure");
		if (baselineArtifactComplete) {
			// The baseline artifact is the raw stream while shaping lines come from the
			// processed stream. Only claim artifact line numbers when both line structures match.
			const rawNewlines = Math.max(0, input.baseline.totalLines - 1);
			if (countSpotlightSourceNewlines(input.sourceText) !== rawNewlines) return skip("not-eligible");
		}

		const setup = await createSpotlightScorerDetailed(
			input.settings,
			input.config,
			input.secretSnapshot,
			input.decisionAuth,
		);
		if (!setup.scorer) return skip(setup.failure ?? "scorer-error");
		const scorer = setup.scorer;
		// Column caps can split a regex-configured secret before whole-source redaction
		// sees it, leaving an unmatchable prefix. Refuse scoring when cuts occurred.
		if ((input.baseline.columnTruncatedLines ?? 0) > 0 && scorer.usesRegexRedaction?.() === true) {
			return skip("not-eligible");
		}
		const mask = scorer.redactSource?.bind(scorer);
		const maskedSourceText = mask ? mask(input.sourceText) : input.sourceText;
		if (mask && countSpotlightSourceNewlines(maskedSourceText) !== countSpotlightSourceNewlines(input.sourceText)) {
			return skip("redaction-layout-change");
		}
		const maskingActive = maskedSourceText !== input.sourceText;
		if (maskingActive && Buffer.byteLength(maskedSourceText, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES) {
			return skip("too-large");
		}

		const secretsEnabled = input.settings.get("secrets.enabled") === true;
		// A raw baseline artifact may still contain unmatched secrets; never reuse it
		// while secret masking is enabled. Publish a fresh masked copy instead.
		const existingArtifactId =
			baselineArtifactComplete && !maskingActive && !secretsEnabled ? input.baseline.artifactId : undefined;
		if ((input.baseline.columnTruncatedLines ?? 0) > 0 && existingArtifactId === undefined) {
			return skip("column-truncated");
		}
		if (!existingArtifactId && (input.baseline.artifactFailureDiagnostic || !input.artifactPublisher)) {
			return skip("artifact-failure");
		}
		const artifactPublisher = input.artifactPublisher;

		const outcome = await shapeSpotlightResultDetailed({
			text: input.sourceText,
			baselineText: input.baselineText,
			...(input.visibleSuffix === undefined ? {} : { visibleSuffix: input.visibleSuffix }),
			baselineTruncated: input.baselineTruncated,
			toolKind: "bash",
			context: input.context,
			scorer,
			signal: input.signal,
			minBytes: input.config.minBytes,
			guardsEnabled: input.config.guardsEnabled,
			exhaustiveEnabled: input.config.exhaustiveEnabled,
			artifact: {
				existingId: existingArtifactId,
				// Publish only after scoring and a viable first selection exist, so a scorer
				// failure cannot leave an unreferenced full-output artifact behind.
				save: existingArtifactId
					? undefined
					: async (): Promise<string | undefined> => {
							if (!artifactPublisher || input.signal?.aborted) return undefined;
							const maskedOriginal = mask ? mask(input.sourceText) : input.sourceText;
							if (
								mask &&
								(countSpotlightSourceNewlines(maskedOriginal) !==
									countSpotlightSourceNewlines(input.sourceText) ||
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
			},
		});
		const shaped = outcome.shaped;
		if (!shaped) return { decision: stamp(outcome.decision) };
		const outputBytes = Buffer.byteLength(shaped.text, "utf-8");
		return {
			shaped: {
				text: shaped.text,
				meta: shaped.meta,
				artifactId: shaped.meta.artifactId,
				outputLines: outputLineCount(shaped.text),
				outputBytes,
			},
			decision: stamp(outcome.decision),
		};
	} catch {
		return skip("scorer-error");
	}
}

export async function executeBash(command: string, options?: BashExecutorOptions): Promise<BashResult> {
	if (options?.sandboxRoot) {
		const refusal = confineSourceWorkerRefusal(options.sandboxRoot);
		if (refusal) throw new Error(refusal);
	}
	const settings = options?.settings ?? (await Settings.init());
	const { shell, env: configEnv, prefix } = settings.getShellConfig();
	// The shell config env is shared with other consumers (Python kernels keep
	// their own documented allowlist). Only the bash tool's shell must not see
	// project hook variables such as BASH_ENV or GIT_CONFIG_*.
	const shellEnv = stripProjectSpawnHooks({ ...configEnv });
	const lifecycleUnsetEnv = scrubInheritedLifecycleRequest(shellEnv, options?.env, options?.unsetEnv);
	const configuredPrefix = options?.ignoreShellPrefix ? undefined : prefix;
	// Apply command prefix if configured and allowed for this execution. A confined
	// command is wrapped (and sandbox availability validated) before any other
	// shell startup work runs.
	const prefixedCommand = configuredPrefix ? `${configuredPrefix} ${command}` : command;
	const commandEnv = options?.env ? { ...NON_INTERACTIVE_ENV, ...options.env } : NON_INTERACTIVE_ENV;
	// A confined command starts from a cleared environment that carries only gjc's
	// per-command variables, not the shell config env or the gjc process env.
	const finalCommand = options?.sandboxRoot
		? sandboxedShellCommand(prefixedCommand, options.sandboxRoot, commandEnv, options.confineNetworkMode)
		: prefixedCommand;
	// Snapshot generation sources the user's rc file in a separate, unsandboxed
	// shell, and the sandboxed inner shell would not inherit it anyway. A confined
	// command therefore never creates or loads a snapshot.
	const snapshotPath =
		!options?.disableShellSnapshot && !options?.sandboxRoot && shell.includes("bash")
			? await getOrCreateSnapshot(shell, shellEnv)
			: null;

	const minimizer = buildMinimizerOptions(resolveTrustedShellMinimizer(settings));
	const spotlightConfig = resolveSpotlightConfig(settings);
	const spotlightContextOption = options?.spotlightContext;
	const spotlightRequested =
		spotlightConfig !== undefined &&
		(spotlightContextOption !== undefined || options?.spotlightContextFailureReason !== undefined) &&
		options?.outputView === undefined;
	let spotlightSecretSnapshot = mergeOutboundSecretSnapshots(
		options?.spotlightSecretSnapshot,
		activeOutputSecretSnapshot(),
	);
	let spotlightSecretSnapshotFailed =
		options?.spotlightContextFailureReason === "redaction-failed" || activeOutputRedactionFailed();
	if (
		settings.get("secrets.enabled") === true &&
		!spotlightSecretSnapshotFailed &&
		spotlightSecretSnapshot === undefined
	) {
		try {
			spotlightSecretSnapshot = await loadOutboundSecretSnapshot(settings);
		} catch {
			spotlightSecretSnapshotFailed = true;
		}
	}

	const streamRedaction = {
		snapshot: spotlightSecretSnapshot,
		admissionFailed: spotlightSecretSnapshotFailed,
	};
	const streamChunkBatcher = options?.onChunk
		? createMaskedStreamBatcher({ settings, redaction: streamRedaction, emit: options.onChunk })
		: undefined;
	const streamRawBatcher =
		options?.onRawChunk && !options.internalRawChunk
			? createMaskedStreamBatcher({ settings, redaction: streamRedaction, emit: options.onRawChunk })
			: undefined;
	const flushStreamingCallbacks = async (): Promise<void> => {
		await streamChunkBatcher?.flush();
		await streamRawBatcher?.flush();
	};

	const maskExitResult = async (result: BashResult): Promise<BashResult> => {
		await flushStreamingCallbacks();
		const redacted = await redactCompletionText(settings, result.output, {
			snapshot: spotlightSecretSnapshot,
			admissionFailed: spotlightSecretSnapshotFailed,
		});
		if (redacted.ok) {
			if (redacted.text === result.output) return result;
			return {
				...result,
				output: redacted.text,
				outputBytes: Buffer.byteLength(redacted.text, "utf-8"),
			};
		}
		const {
			shaping: _shaping,
			artifactId: _artifactId,
			artifactTruncatedBytes: _artifactTruncatedBytes,
			artifactFailureDiagnostic: _artifactFailureDiagnostic,
			...rest
		} = result;
		return {
			...rest,
			output: redacted.message,
			truncated: false,
			outputLines: 1,
			outputBytes: Buffer.byteLength(redacted.message, "utf-8"),
		};
	};

	const commandCwd = await resolveShellCwd(options?.cwd);

	// Create output sink for truncation and artifact handling
	const sink = new OutputSink({
		onChunk: streamChunkBatcher ? chunk => streamChunkBatcher.push(chunk) : options?.onChunk,
		onRawChunk: streamRawBatcher ? chunk => streamRawBatcher.push(chunk) : options?.onRawChunk,
		artifactPath: options?.artifactPath,
		artifactId: options?.artifactId,
		artifactPublisher: options?.artifactPublisher,
		spillThreshold: options?.spillThreshold ?? DEFAULT_MAX_BYTES,
		headBytes: options?.headBytes ?? resolveOutputSinkHeadBytes(settings),
		maxColumns: resolveOutputMaxColumns(settings),
		// Throttle the streaming preview callback to avoid saturating the
		// event loop when commands produce massive output (e.g. seq 1 50M).
		chunkThrottleMs: options?.onChunk ? 50 : 0,
		captureProcessedOutput: spotlightRequested,
		view: options?.outputView,
		matchSourceBudget: options?.matchSourceBudget,
	});

	// sink.push() is synchronous — buffer management, counters, and onChunk
	// all run inline. File writes (artifact path) are handled asynchronously
	// inside the sink. No promise chain needed.
	let acceptingChunks = true;
	const enqueueChunk = (chunk: string) => {
		if (acceptingChunks) sink.push(chunk);
	};

	if (options?.signal?.aborted) {
		return await maskExitResult({
			exitCode: undefined,
			cancelled: true,
			...(await sink.dump("Command cancelled")),
		});
	}
	const usePersistentShell = options?.oneShot !== true;
	const sessionKey = buildSessionKey(shell, configuredPrefix, snapshotPath, shellEnv, options?.sessionKey, minimizer);
	const invocationDisposalGeneration = shellDisposalGeneration;

	let shellSession: Shell | undefined;
	try {
		shellSession = usePersistentShell
			? await getOrCreatePersistentShell(
					sessionKey,
					{ sessionEnv: shellEnv, snapshotPath: snapshotPath ?? undefined, minimizer },
					options?.signal,
					invocationDisposalGeneration,
				)
			: undefined;
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError") {
			return await maskExitResult({
				exitCode: undefined,
				cancelled: true,
				...(await sink.dump("Command cancelled")),
			});
		}
		sink.dispose();
		throw error;
	}
	// Non-persistent invocations still need an owned native Shell so its lifetime
	// can be ended explicitly. executeShell creates a native shell outside the
	// persistent registry, leaving its cleanup untrackable by the host process.
	let oneShotShell: Shell | undefined;
	if (!usePersistentShell) {
		try {
			oneShotShell = await createShell(
				{
					sessionEnv: shellEnv,
					snapshotPath: snapshotPath ?? undefined,
					minimizer,
				},
				undefined,
				options?.signal,
			);
		} catch (error) {
			sink.dispose();
			throw error;
		}
	}
	let activeShell = shellSession ?? oneShotShell;
	if (options?.signal?.aborted) {
		if (shellSession && shellSessions.get(sessionKey) === shellSession) shellSessions.delete(sessionKey);
		await activeShell?.close().catch(() => undefined);
		return await maskExitResult({
			exitCode: undefined,
			cancelled: true,
			...(await sink.dump("Command cancelled")),
		});
	}
	const userSignal = options?.signal;
	const runAbortController = new AbortController();
	const abortCurrentExecution = () => {
		if (!runAbortController.signal.aborted) {
			runAbortController.abort();
		}
		// IsolatedShell owns run admission and observes this exact run signal. Calling
		// its shared abort method here would let a queued request cancel the active run.
		if (
			activeShell &&
			(!activeShell.isRunSignalActive || activeShell.isRunSignalActive(runAbortController.signal)) &&
			!abortPromise
		) {
			abortPromise = activeShell.abort();
			// Cancellation owns this acknowledgement immediately: the run can settle
			// before cleanup reaches it, and worker close can reject both promises.
			// Keep the original promise for cleanup without an unobserved window.
			void abortPromise.catch(() => undefined);
		}
	};
	const abortDeferred = Promise.withResolvers<"abort">();
	let abortPromise: Promise<unknown> | undefined;
	const abortHandler = () => {
		abortCurrentExecution();
		abortDeferred.resolve("abort");
	};
	const awaitAbortCleanup = async (runPromise: Promise<unknown>): Promise<boolean> => {
		const settled = await Promise.race([
			runPromise.then(
				() => true,
				() => true,
			),
			Bun.sleep(CANCEL_CLEANUP_WAIT_MS).then(() => false),
		]);
		return settled;
	};
	if (userSignal) {
		userSignal.addEventListener("abort", abortHandler, { once: true });
	}

	let timeoutTimer: NodeJS.Timeout | undefined;
	const timeoutDeferred = Promise.withResolvers<"timeout">();
	const executionTimeoutMs = options?.timeout === null ? undefined : (options?.timeout ?? 300_000);
	const baseTimeoutMs = executionTimeoutMs === undefined ? undefined : Math.max(1_000, executionTimeoutMs);
	if (baseTimeoutMs !== undefined) {
		timeoutTimer = setTimeout(() => {
			abortCurrentExecution();
			timeoutDeferred.resolve("timeout");
		}, baseTimeoutMs);
	}

	let resetSession = false;
	let runSettled = false;

	try {
		const runOptions: ShellRunOptions = {
			command: finalCommand,
			cwd: commandCwd,
			// A sandboxed command carries its environment inside the command line
			// (`env -i`); the unsandboxed launcher gets none of the caller's variables.
			env: options?.sandboxRoot ? NON_INTERACTIVE_ENV : commandEnv,
			// The native shell imports the host process environment before
			// `sessionEnv`, and where it runs in-process (Windows) that environment
			// holds the autoloaded project `.env`. Shadow project hook variables per
			// run unless this call sets them explicitly.
			unsetEnv: projectHookUnsetEnv(lifecycleUnsetEnv, options?.env, shellEnv),
			timeoutMs: executionTimeoutMs,
			signal: runAbortController.signal,
		};
		const onRunChunk = (err: Error | null, chunk: string) => {
			if (!err) enqueueChunk(chunk);
		};
		const admittedShell = activeShell!;
		const runPromise = admittedShell.run(runOptions, onRunChunk).catch(async error => {
			if (
				usePersistentShell &&
				admittedShell instanceof IsolatedShell &&
				!admittedShell.wasRunSignalDispatched(runAbortController.signal) &&
				admittedShell.isTerminal() &&
				!runAbortController.signal.aborted &&
				shellSessions.get(sessionKey) !== admittedShell
			) {
				shellSession = await getOrCreatePersistentShell(
					sessionKey,
					{ sessionEnv: shellEnv, snapshotPath: snapshotPath ?? undefined, minimizer },
					runAbortController.signal,
					invocationDisposalGeneration,
				);
				activeShell = shellSession;
				return await shellSession.run(runOptions, onRunChunk);
			}
			throw error;
		});

		const winner = await Promise.race([
			runPromise.then(result => ({ kind: "result" as const, result })),
			timeoutDeferred.promise.then(kind => ({ kind })),
			abortDeferred.promise.then(kind => ({ kind })),
		]);

		if (winner.kind === "timeout" || winner.kind === "abort") {
			acceptingChunks = false;
			if (activeShell?.isRunSignalActive && !activeShell.isRunSignalActive(runAbortController.signal)) {
				// The queued run observes the aborted signal when it later reaches
				// admission, so it cannot execute. Do not make this caller wait for an
				// unrelated active predecessor to finish.
				void runPromise.catch(() => undefined);
				return await maskExitResult({
					exitCode: undefined,
					cancelled: true,
					...(await sink.dump(
						winner.kind === "timeout" && baseTimeoutMs !== undefined
							? `Command timed out after ${Math.round(baseTimeoutMs / 1000)} seconds`
							: "Command cancelled",
					)),
				});
			}
			if (shellSession) {
				const retiringShell = shellSession;
				resetSession = true;
				retiringShellSessions.add(retiringShell);
				if (shellSessions.get(sessionKey) === retiringShell) {
					shellSessions.delete(sessionKey);
				}
				runSettled = await awaitAbortCleanup(runPromise);
				// A retired session is never reused, so release the native shell instead
				// of leaving it retained for the rest of the process lifetime.
				if (runSettled) {
					retiringShellSessions.delete(retiringShell);
					void retiringShell.close().catch(() => undefined);
				} else if (retiringShell instanceof IsolatedShell) {
					// A stopped or otherwise wedged isolated worker cannot settle its protocol
					// run. Close the supervisor-owned boundary now so it force-reaps the group.
					await retiringShell.close().catch(() => undefined);
					retiringShellSessions.delete(retiringShell);
					void runPromise.catch(() => undefined);
				} else {
					// NativeShell.close() waits on the run's session mutex and can remain
					// unresolved on Windows. Keep the shell quarantined until its run settles
					// instead of blocking cancellation on that close.
					void runPromise
						.finally(() => {
							retiringShellSessions.delete(retiringShell);
							if (shellSessions.get(sessionKey) === retiringShell) shellSessions.delete(sessionKey);
							void retiringShell.close().catch(() => undefined);
						})
						.catch(() => undefined);
				}
			} else {
				runSettled = await awaitAbortCleanup(runPromise);
				if (!runSettled) {
					if (oneShotShell instanceof IsolatedShell) {
						await oneShotShell.close().catch(() => undefined);
					}
					void runPromise.catch(() => undefined);
				}
			}
			return await maskExitResult({
				exitCode: undefined,
				cancelled: true,
				...(await sink.dump(
					winner.kind === "timeout" && baseTimeoutMs !== undefined
						? `Command timed out after ${Math.round(baseTimeoutMs / 1000)} seconds`
						: "Command cancelled",
				)),
			});
		}
		if (timeoutTimer) {
			clearTimeout(timeoutTimer);
			timeoutTimer = undefined;
		}

		// Handle timeout
		if (winner.result.timedOut) {
			const annotation = options?.timeout
				? `Command timed out after ${Math.round(options.timeout / 1000)} seconds`
				: "Command timed out";
			resetSession = true;
			runSettled = true;
			if (shellSession && shellSessions.get(sessionKey) === shellSession) {
				shellSessions.delete(sessionKey);
			}
			void activeShell?.close().catch(() => undefined);
			return await maskExitResult({
				exitCode: undefined,
				cancelled: true,
				...(await sink.dump(annotation)),
			});
		}

		// Handle cancellation
		if (winner.result.cancelled) {
			resetSession = true;
			runSettled = true;
			if (shellSession && shellSessions.get(sessionKey) === shellSession) {
				shellSessions.delete(sessionKey);
			}
			void activeShell?.close().catch(() => undefined);
			return await maskExitResult({
				exitCode: undefined,
				cancelled: true,
				...(await sink.dump("Command cancelled")),
			});
		}

		// A self-signal terminates the isolated worker rather than the GJC host.
		// Retire that worker-backed shell immediately; the next command with the
		// same session key creates a fresh persistent shell.
		if (winner.result.signal) {
			resetSession = true;
			runSettled = true;
			if (shellSession && shellSessions.get(sessionKey) === shellSession) {
				shellSessions.delete(sessionKey);
			}
			void activeShell?.close().catch(() => undefined);
		}

		// When the native minimizer rewrote the output, swap the sink's accumulated
		// raw stream for the minimized text, persist the original as a session
		// artifact, and splice an artifact footer into the visible text so the agent
		// can retrieve retained raw bytes without a false completeness claim.
		// An explicit view selects from the real output, which the sink already holds.
		const minimized = options?.outputView ? undefined : winner.result.minimized;
		let minimizedSaveResult: BashArtifactSaveResult | undefined;
		if (minimized && minimized.text !== minimized.originalText) {
			sink.replace(minimized.text);
			const saveMinimized = options?.onMinimizedSave;
			if (saveMinimized && options) {
				const timeoutMs = DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS;
				const outcome = await awaitBoundedArtifactOperation(() =>
					saveMinimized.call(options, minimized.originalText, {
						filter: minimized.filter,
						inputBytes: minimized.inputBytes,
						outputBytes: minimized.outputBytes,
					}),
				);
				if (outcome.status === "timed-out") {
					minimizedSaveResult = {
						status: "failed",
						diagnostic: `artifact save timed out after ${timeoutMs}ms`,
					};
				} else if (outcome.status === "busy") {
					minimizedSaveResult = {
						status: "failed",
						diagnostic: "artifact save skipped: pending artifact operation limit reached",
					};
				} else if (outcome.status === "failed") {
					minimizedSaveResult = { status: "failed", diagnostic: ARTIFACT_SAVE_REJECTED_DIAGNOSTIC };
				} else {
					minimizedSaveResult = normalizeMinimizedSaveResult(outcome.value, minimized.originalText);
				}
				// The callback owns this capture. Never replay it (or the footer)
				// through the terminal publisher, regardless of the save outcome.
				sink.settleOriginalPublication(
					minimizedSaveResult.status === "saved"
						? {
								status: "published",
								artifactId: minimizedSaveResult.artifactId,
								omittedBytes: minimizedSaveResult.omittedBytes,
							}
						: minimizedSaveResult,
				);
			} else {
				minimizedSaveResult = { status: "unavailable" };
			}
			if (minimizedSaveResult.status === "saved") {
				const sep = minimized.text.endsWith("\n") ? "" : "\n";
				sink.push(`${sep}${minimizedArtifactFooter(minimizedSaveResult)}\n`);
			}
		}

		const crashReport = await writeCrashReport(
			{
				kind: "bash",
				command: [shell, "-lc", finalCommand],
				exitCode: winner.result.exitCode,
				stderr: undefined,
			},
			{ cwd: commandCwd },
		);
		const crashNotice = formatCrashDiagnosticNotice(crashReport);
		if (crashNotice) {
			const separator = "\n";
			sink.pushDiagnostic(`${separator}${crashNotice}\n`);
		}

		// Normal completion
		const spotlightSource = spotlightRequested && !minimized ? sink.peekProcessedOutput() : undefined;
		const summary = await sink.dump();
		let spotlightShape: BashSpotlightShapeResult | undefined;
		let spotlightDecision: SpotlightDecisionMeta | undefined;
		let spotlightProjection:
			| {
					text: string;
					outputLines: number;
					outputBytes: number;
					artifactId?: string;
					pageable: boolean;
					shownStartLine?: number;
					shownEndLine?: number;
			  }
			| undefined;
		let spotlightContextValue: SpotlightCallContext | undefined;
		let spotlightContextLoaded = false;
		const loadSpotlightContext = async (): Promise<SpotlightCallContext | undefined> => {
			if (spotlightContextLoaded) return spotlightContextValue;
			spotlightContextLoaded = true;
			spotlightContextValue =
				typeof spotlightContextOption === "function" ? await spotlightContextOption() : spotlightContextOption;
			return spotlightContextValue;
		};
		const decisionFallbackEnabled =
			spotlightConfig !== undefined &&
			spotlightConfig.url === undefined &&
			resolveSpotlightDecisionConfig(settings) !== undefined;
		let spotlightContextLoadFailed = false;
		if (spotlightConfig && spotlightSource?.complete && spotlightSource.text.length > 0 && !minimized) {
			const context = await loadSpotlightContext();
			if (
				context === undefined &&
				(settings.get("secrets.enabled") === true || (spotlightSecretSnapshot?.entries.length ?? 0) > 0)
			) {
				spotlightContextLoadFailed = true;
			}
			const exhaustiveSourceBytes = Buffer.byteLength(spotlightSource.text, "utf-8");
			let exhaustiveRedactionFailed = false;
			let exhaustiveMask: ((text: string) => string) | undefined;
			if (
				context &&
				spotlightConfig.exhaustiveEnabled &&
				isExhaustiveRequest(context) &&
				!spotlightSecretSnapshotFailed &&
				(settings.get("secrets.enabled") === true || (spotlightSecretSnapshot?.entries.length ?? 0) > 0)
			) {
				try {
					exhaustiveMask = (await createOutboundRedactor(settings, spotlightSecretSnapshot))?.redact;
				} catch {
					exhaustiveRedactionFailed = true;
				}
			}
			let exhaustiveSourceText = spotlightSource.text;
			if (exhaustiveMask) {
				const maskedSource = exhaustiveMask(spotlightSource.text);
				if (countSpotlightSourceNewlines(maskedSource) !== countSpotlightSourceNewlines(spotlightSource.text)) {
					exhaustiveRedactionFailed = true;
				} else {
					exhaustiveSourceText = maskedSource;
				}
			}
			const exhaustiveRawNewlines = Math.max(0, (summary.totalLines ?? 0) - 1);
			const exhaustiveSourceNewlines = countSpotlightSourceNewlines(spotlightSource.text);
			if (
				context &&
				spotlightConfig.exhaustiveEnabled &&
				isExhaustiveRequest(context) &&
				exhaustiveSourceBytes >= spotlightTriggerBytes(spotlightConfig, "bash") &&
				exhaustiveSourceBytes === summary.totalBytes &&
				(summary.columnTruncatedLines ?? 0) === 0 &&
				(summary.artifactTruncatedBytes ?? 0) === 0 &&
				exhaustiveSourceNewlines === exhaustiveRawNewlines &&
				!spotlightSecretSnapshotFailed &&
				!exhaustiveRedactionFailed &&
				!isJsonProtocolText(spotlightSource.text)
			) {
				const baselineMeta = new OutputMetaBuilder();
				baselineMeta.truncationFromSummary(summary, { direction: "tail" });
				const baselineText = options?.baselineIncludesTruncationNotice
					? `${summary.output}${formatOutputNotice(baselineMeta.get())}`
					: summary.output;
				const noticeText = options?.spotlightNoticeText ?? "";
				const exhaustiveBudget =
					resolveSpotlightExhaustiveMaxInlineBytes(settings) - Buffer.byteLength(noticeText, "utf-8");
				const projectionResult = await buildExhaustiveProjection({
					sourceText: exhaustiveSourceText,
					matchMode: "all-lines",
					maxInlineBytes: exhaustiveBudget,
					signal: options?.signal,
					...(options?.artifactPublisher
						? {
								saveArtifact: async (original: string): Promise<string | undefined> => {
									if (!options.artifactPublisher || options.signal?.aborted) return undefined;
									const maskedOriginal = exhaustiveMask ? exhaustiveMask(original) : original;
									if (
										exhaustiveMask &&
										(countSpotlightSourceNewlines(maskedOriginal) !==
											countSpotlightSourceNewlines(original) ||
											Buffer.byteLength(maskedOriginal, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES)
									) {
										return undefined;
									}
									const outcome = await awaitBoundedArtifactOperation(() =>
										options.artifactPublisher!(maskedOriginal, {
											totalBytes: Buffer.byteLength(maskedOriginal, "utf-8"),
											omittedBytes: 0,
										}),
									);
									if (outcome.status !== "settled") return undefined;
									const published = outcome.value;
									if (published.status !== "published" || published.artifactId.length === 0) return undefined;
									if ((published.omittedBytes ?? 0) > 0) return undefined;
									return published.artifactId;
								},
							}
						: {}),
				});
				if (projectionResult.ok) {
					const projection = projectionResult.projection;
					const projectionBytes = Buffer.byteLength(projection.text, "utf-8");
					const projectionLines = outputLineCount(projection.text);
					spotlightProjection = {
						text: projection.text,
						outputLines: projectionLines,
						outputBytes: projectionBytes,
						...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
						pageable: projection.pageable,
						...(projection.shownStartLine === undefined ? {} : { shownStartLine: projection.shownStartLine }),
						...(projection.shownEndLine === undefined ? {} : { shownEndLine: projection.shownEndLine }),
					};
					spotlightDecision = {
						version: 1,
						enabled: true,
						stage: "exhaustive",
						outcome: "projected",
						reason: projection.completeInOutput ? "complete-list" : "pageable-original",
						sourceBytes: Buffer.byteLength(spotlightSource.text, "utf-8"),
						triggerBytes: spotlightTriggerBytes(spotlightConfig, "bash"),
						tokensBefore: estimateTextTokensHeuristic(baselineText + noticeText),
						tokensAfter: estimateTextTokensHeuristic(projection.text + noticeText),
						...spotlightConfigProof(spotlightConfig),
						decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
						exhaustive: {
							matchedLines: projection.matchedLines,
							outputBytes: Buffer.byteLength(projection.text, "utf-8"),
							pageable: projection.pageable,
							...(projection.pages === undefined ? {} : { pages: projection.pages }),
							...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
							completeInOutput: projection.completeInOutput,
							...(projection.shownStartLine === undefined ? {} : { shownStartLine: projection.shownStartLine }),
							...(projection.shownEndLine === undefined ? {} : { shownEndLine: projection.shownEndLine }),
						},
						...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
					};
				} else if (projectionResult.reason === "aborted") {
					spotlightDecision = {
						version: 1,
						enabled: true,
						stage: "shaping",
						outcome: "skipped",
						reason: "aborted",
						sourceBytes: Buffer.byteLength(spotlightSource.text, "utf-8"),
						triggerBytes: spotlightTriggerBytes(spotlightConfig, "bash"),
						...spotlightConfigProof(spotlightConfig),
						decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
					};
				}
			}
			if (!spotlightDecision && context && !spotlightSecretSnapshotFailed) {
				const baselineMeta = new OutputMetaBuilder();
				baselineMeta.truncationFromSummary(summary, { direction: "tail" });
				const baselineText = options?.baselineIncludesTruncationNotice
					? `${summary.output}${formatOutputNotice(baselineMeta.get())}`
					: summary.output;
				const noticeText = options?.spotlightNoticeText ?? "";
				const outcome = await shapeBashWithSpotlight({
					settings,
					config: spotlightConfig,
					context,
					sourceText: spotlightSource.text,
					baselineText: baselineText + noticeText,
					...(noticeText.length === 0 ? {} : { visibleSuffix: noticeText }),
					baselineTruncated: summary.truncated,
					baseline: summary,
					artifactPublisher: options?.artifactPublisher,
					secretSnapshot: spotlightSecretSnapshot,
					decisionAuth: {
						...(options?.spotlightAuthStorage === undefined ? {} : { authStorage: options.spotlightAuthStorage }),
						...(options?.spotlightCredentialSessionId === undefined
							? {}
							: { credentialSessionId: options.spotlightCredentialSessionId }),
					},
					signal: options?.signal,
				});
				spotlightShape = outcome.shaped;
				spotlightDecision = outcome.decision;
			} else if (!spotlightDecision) {
				spotlightDecision = {
					version: 1,
					enabled: true,
					outcome: "skipped",
					reason:
						options?.spotlightContextFailureReason ??
						(spotlightSecretSnapshotFailed || spotlightContextLoadFailed ? "redaction-failed" : "not-eligible"),
					sourceBytes: Buffer.byteLength(spotlightSource.text, "utf-8"),
					triggerBytes: spotlightTriggerBytes(spotlightConfig, "bash"),
					...spotlightConfigProof(spotlightConfig),
					decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
				};
			}
		} else if (!spotlightConfig) {
			spotlightDecision = {
				version: 1,
				enabled: false,
				outcome: "skipped",
				reason: "disabled",
				sourceBytes: summary.outputBytes ?? summary.totalBytes,
				urlConfigured: false,
				decisionFallback: { enabled: false, attempted: false },
			};
		} else {
			const sourceText = spotlightSource?.text ?? "";
			const reason =
				options?.spotlightContextFailureReason ??
				(minimized
					? "not-eligible"
					: sourceText.length === 0
						? "too-small"
						: Buffer.byteLength(sourceText, "utf-8") < spotlightTriggerBytes(spotlightConfig, "bash")
							? "too-small"
							: "not-eligible");
			spotlightDecision = {
				version: 1,
				enabled: true,
				outcome: "skipped",
				reason,
				sourceBytes: Buffer.byteLength(sourceText, "utf-8"),
				triggerBytes: spotlightTriggerBytes(spotlightConfig, "bash"),
				...spotlightConfigProof(spotlightConfig),
				decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
			};
		}
		const fallbackBaselineMeta = new OutputMetaBuilder();
		fallbackBaselineMeta.truncationFromSummary(summary, { direction: "tail" });
		const fallbackBaselineText = options?.baselineIncludesTruncationNotice
			? `${summary.output}${formatOutputNotice(fallbackBaselineMeta.get())}`
			: summary.output;
		const fallbackTokens = estimateTextTokensHeuristic(fallbackBaselineText + (options?.spotlightNoticeText ?? ""));
		const rawFinalSpotlightDecision: SpotlightDecisionMeta = spotlightDecision ?? {
			version: 1,
			enabled: spotlightConfig !== undefined,
			outcome: "skipped",
			reason: spotlightConfig === undefined ? "disabled" : "not-eligible",
			sourceBytes: Buffer.byteLength(spotlightSource?.text ?? "", "utf-8"),
			...(spotlightConfig === undefined ? { urlConfigured: false } : spotlightConfigProof(spotlightConfig)),
			decisionFallback: { enabled: false, attempted: false },
		};
		const finalSpotlightDecision: SpotlightDecisionMeta = {
			...rawFinalSpotlightDecision,
			stage: rawFinalSpotlightDecision.stage ?? (spotlightConfig === undefined ? "disabled" : "shaping"),
			tokensBefore: rawFinalSpotlightDecision.tokensBefore ?? fallbackTokens,
			tokensAfter: rawFinalSpotlightDecision.tokensAfter ?? fallbackTokens,
		};
		const saveNotice =
			!spotlightProjection && minimizedSaveResult ? minimizedSaveNotice(minimizedSaveResult, summary) : undefined;
		const artifactFailureDiagnostic = spotlightProjection
			? undefined
			: minimizedSaveResult?.status === "failed"
				? (summary.artifactFailureDiagnostic ?? failedArtifactSaveDiagnostic(minimizedSaveResult.diagnostic))
				: summary.artifactFailureDiagnostic;
		const cleanProjectionSummary = spotlightProjection
			? (() => {
					const {
						artifactId: _ignoredArtifactId,
						artifactTruncatedBytes: _ignoredArtifactTruncatedBytes,
						artifactFailureDiagnostic: _ignoredArtifactFailureDiagnostic,
						elidedBytes: _ignoredElidedBytes,
						elidedLines: _ignoredElidedLines,
						...rest
					} = summary;
					return rest;
				})()
			: summary;
		const finalResult: BashResult = {
			exitCode: winner.result.exitCode,
			...(winner.result.signal ? { signal: winner.result.signal } : {}),
			cancelled: false,
			...cleanProjectionSummary,
			...(spotlightProjection
				? {
						output: spotlightProjection.text,
						outputLines: spotlightProjection.outputLines,
						outputBytes: spotlightProjection.outputBytes,
						...(spotlightProjection.artifactId === undefined
							? {}
							: { artifactId: spotlightProjection.artifactId }),
						truncated: spotlightProjection.pageable,
					}
				: {}),
			...(spotlightShape
				? {
						output: spotlightShape.text,
						outputLines: spotlightShape.outputLines,
						outputBytes: spotlightShape.outputBytes,
						artifactId: spotlightShape.artifactId,
						truncated: true,
						shaping: spotlightShape.meta,
					}
				: {}),
			...(artifactFailureDiagnostic !== undefined ? { artifactFailureDiagnostic } : {}),
			...(saveNotice ? { output: appendModelNotice(summary.output, saveNotice) } : {}),
			spotlight: finalSpotlightDecision,
		};
		return maskExitResult(finalResult);
	} catch (err) {
		resetSession = true;
		if (shellSession && shellSessions.get(sessionKey) === shellSession) shellSessions.delete(sessionKey);
		void activeShell?.close().catch(() => undefined);
		await flushStreamingCallbacks();
		throw err;
	} finally {
		if (timeoutTimer) {
			clearTimeout(timeoutTimer);
		}
		if (userSignal) {
			userSignal.removeEventListener("abort", abortHandler);
		}
		if (resetSession && runSettled && shellSessions.get(sessionKey) === shellSession) {
			shellSessions.delete(sessionKey);
		}
		if (oneShotShell) {
			// Always close: a successful run keeps its session retained, so aborting
			// alone would leak the native shell and hold the event loop open. Closing
			// must not wait behind an abort acknowledgement from a stopped runtime.
			const disposePromise = oneShotShell.close();
			await Promise.race([disposePromise.catch(() => undefined), Bun.sleep(CANCEL_CLEANUP_WAIT_MS)]);
		}
		// Also join cancellation requested after run settlement or on a path that
		// skipped run cleanup. Close first so a pending acknowledgement cannot
		// hold a one-shot worker open.
		if (abortPromise) {
			await Promise.race([abortPromise.catch(() => undefined), Bun.sleep(CANCEL_CLEANUP_WAIT_MS)]);
		}
		// Normal dump paths already unregister; dispose is idempotent and releases the
		// sink on failure paths that never reached dump.
		sink.dispose();
	}
}

function buildSessionKey(
	shell: string,
	prefix: string | undefined,
	snapshotPath: string | null,
	env: Record<string, string>,
	agentSessionKey?: string,
	minimizer?: MinimizerOptions,
): string {
	const entries = Object.entries(env);
	entries.sort(([a], [b]) => a.localeCompare(b));
	const envSerialized = entries.map(([key, value]) => `${key}=${value}`).join("\n");
	const minimizerSerialized = minimizer ? JSON.stringify(minimizer) : "";
	return [agentSessionKey ?? "", shell, prefix ?? "", snapshotPath ?? "", envSerialized, minimizerSerialized].join(
		"\n",
	);
}
