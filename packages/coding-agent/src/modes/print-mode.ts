/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `gjc -p "prompt"` - text output
 * - `gjc --mode json "prompt"` - JSON event stream
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	mkdtempSync,
	openSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import {
	type AssistantMessage,
	type ImageContent,
	isContextOverflow,
	type VideoReferenceContent,
} from "@gajae-code/ai/core";
import { isKnownSinkPeerClosedError, logger, sanitizeDisplayLine, sanitizeText } from "@gajae-code/utils";
import { projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { loadSlashCommands } from "../extensibility/slash-commands";
import { resolveGillConfig, resolveGillDecisionConfig } from "../gill/config";
import type { AgentSession } from "../session/agent-session";
import { isSessionDisposalIncompleteError } from "../session/agent-session";
import { ManagedAppendIdentityMismatchError } from "../session/internal/managed-session-storage";
import { PromptPreflightCancelledError } from "../session/internal/prompt-ingress-refusal";
import { isSilentAbort } from "../session/messages";
import { operatorErrorMessage } from "../session/operator-error-message";
import { omitPrivateMediaData } from "../session/private-media";
import { resolveProviderSafetyStopHint } from "../session/provider-safety-stop-hint";
import {
	captureRecoverablePatchBaseline,
	collectRecoverablePatch,
	combineRecoverablePatches,
	disposeRecoverablePatchBaseline,
	RECOVERABLE_PATCH_ATTRIBUTION,
	type RecoverablePatchBaseline,
	type RecoverablePatchScope,
	type RecoverablePatchUnavailable,
	recoveryTempBase,
	resolveRecoverablePatchWorkspace,
	trustedRecoverablePatchFile,
} from "../session/recoverable-patch";
import { getSessionMessageEntryId } from "../session/session-manager";
import { executeLocalHeadlessBuiltinSlashCommand } from "../slash-commands/builtin-registry";
import { extractLeadingCdCwd } from "../tools/bash";
import type { AudioFileReference } from "../utils/audio";
import { initializeExtensions } from "./runtime-init";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Video references to attach to the initial message */
	initialVideos?: VideoReferenceContent[];
	/** Audio references to attach to the initial message */
	initialAudios?: AudioFileReference[];
	/**
	 * When true, a terminal assistant error/abort leaves process exit status
	 * untouched so the caller can run its own finalization and status handling.
	 */
	suppressProcessExit?: boolean;
	/**
	 * How long a run that already succeeded keeps waiting for teardown after
	 * `session.dispose()` reports its bounded deadline expired. Defaults to
	 * {@link PRINT_MODE_DISPOSAL_GRACE_MS}.
	 */
	disposalGraceMs?: number;
}

/**
 * Extra wait, after the 5 s signal-teardown deadline in `session.dispose()`,
 * that a successful print run gives slow persistence (a loaded disk) before it
 * reports the teardown as failed (#8209). Print mode is not a signal handler,
 * so it can afford to wait for the transcript to land.
 */
export const PRINT_MODE_DISPOSAL_GRACE_MS = 60_000;

/**
 * Exit code used when a non-interactive **text-mode** run (`gjc -p`) terminates
 * because the model context window is exhausted and automatic compaction could
 * not bring the request under the limit. Distinct from the generic failure code
 * (1) so text-mode callers can detect context exhaustion specifically instead of
 * parsing the raw provider error string.
 *
 * Scope: text-mode final-response path only. JSON mode (`--mode json`) streams
 * events from the subscription and does not run this terminal-error branch, so
 * it is intentionally NOT covered by this exit code.
 */
export const CONTEXT_OVERFLOW_EXIT_CODE = 78;

const EMPTY_TURN_ERROR = {
	code: "empty_response",
	message: "Turn completed without assistant text.",
} as const;

export type PrintTerminalDisposition =
	| { status: "success"; assistantText: true }
	| { status: "failure"; error: typeof EMPTY_TURN_ERROR | { code: "assistant_error"; message: string } };

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((content): content is { type: "text"; text: string } => content.type === "text")
		.map(content => content.text)
		.join("");
}

export function resolvePrintTerminalDisposition(
	messages: readonly AgentMessage[],
	submittedPrompt: boolean,
	turnStartIndex?: number,
): PrintTerminalDisposition | undefined {
	if (!submittedPrompt) return undefined;
	const turnMessages = turnStartIndex === undefined ? messages : messages.slice(turnStartIndex);
	const lastAssistant = turnMessages.findLast((message): message is AssistantMessage => message.role === "assistant");
	if (!lastAssistant) return { status: "failure", error: EMPTY_TURN_ERROR };
	if (
		(lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted") &&
		!isSilentAbort(lastAssistant.errorMessage)
	) {
		return {
			status: "failure",
			error: {
				code: "assistant_error",
				message: sanitizeText(lastAssistant.errorMessage || `Request ${lastAssistant.stopReason}`),
			},
		};
	}
	if (isSilentAbort(lastAssistant.errorMessage)) return undefined;
	if (assistantText(lastAssistant).trim().length === 0) return { status: "failure", error: EMPTY_TURN_ERROR };
	return { status: "success", assistantText: true };
}

/**
 * Build an actionable stderr diagnostic for a terminal context-overflow error in
 * text mode. The raw provider message is preserved (appended) for debugging, but
 * the leading guidance explains what happened and what the operator can do —
 * tailored to whether auto-compaction was even enabled.
 */
function formatContextOverflowError(message: AssistantMessage, autoCompactionEnabled: boolean): string {
	const providerDetail = message.errorMessage ? ` (provider error: ${sanitizeText(message.errorMessage)})` : "";
	const guidance = autoCompactionEnabled
		? "Context window exhausted: automatic compaction ran but could not reduce the request below the model's context limit. Reduce the input size (smaller file reads / tool output), raise the compaction threshold, or switch to a larger-context model."
		: "Context window exhausted and automatic compaction is disabled. Enable it (compaction.enabled=true with a non-off compaction.strategy) so GJC can compact and continue, reduce the input size, or switch to a larger-context model.";
	return `${guidance}${providerDetail}`;
}

/**
 * A run that exhausted HTTP 429 retries ended with a provider rate-limit failure.
 * Recovery is HTTP-429-only: a structured 429 status must be present. Statusless
 * HTTP-200 SSE errors, even with a rate_limit provider diagnostic, and non-429
 * statuses whose text mentions rate limits never trigger recovery. Detection is
 * limited to the terminal failure path: a 429 that recovers leaves the normal
 * successful output untouched.
 */
function isExhaustedRateLimitFailure(message: AssistantMessage | undefined): boolean {
	if (message?.stopReason !== "error") return false;
	const statuses = [
		message.errorStatus,
		message.transportFailure?.status,
		message.providerDiagnostic?.httpStatus,
	].filter((status): status is number => typeof status === "number");
	return statuses.length > 0 && statuses.includes(429);
}

/**
 * Bun loads the project `.env` from the launch directory, so provenance is checked there.
 * Mirrors the session-ownership and event-webhook guards for the same dotenv boundary.
 */
const RECOVERY_LAUNCH_CWD = ((): string => {
	try {
		return process.cwd();
	} catch {
		return os.tmpdir();
	}
})();

/**
 * The operator's `GJC_RECOVERABLE_PATCH_FILE`, resolved ONCE at run start. An untrusted
 * workspace must not redirect the recovery write, so a value that matches the project
 * dotenv snapshot (or any value while that snapshot is unreadable) is ignored. The
 * snapshot is captured before any workspace activity: a project that declares the
 * variable at launch and removes the declaration during the run cannot turn its stale
 * launch-time value into an operator override.
 */
interface RecoveryDestination {
	file: string;
	/** Real parent directory at launch; a mid-run symlink swap is refused. */
	parent: string;
}

function captureRecoveryDestination(): RecoveryDestination | undefined {
	try {
		const launchEnv = { ...process.env };
		const requested = trustedRecoverablePatchFile(launchEnv, projectEnvSnapshot(RECOVERY_LAUNCH_CWD));
		if (!requested) return undefined;
		const resolved = path.resolve(RECOVERY_LAUNCH_CWD, requested);
		const parent = realpathSync(path.dirname(resolved));
		return { file: path.join(parent, path.basename(resolved)), parent };
	} catch {
		return undefined;
	}
}

/**
 * Write the default artifact into a private per-user directory: `mkdtemp` creates it
 * atomically with mode 0700 under an unpredictable name, so no other local user can
 * read the patch and nobody can pre-create a symlink at the target. The file itself is
 * created exclusively with mode 0600. On Windows, where POSIX modes do not control
 * access, the directory gets a verified current-user-only DACL and the artifact
 * inherits it; failure to establish or verify that DACL fails closed.
 */
function verifyWindowsAcl(target: string, requireProtected: boolean): void {
	const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
	const system32 = path.join(systemRoot, "System32");
	const powershell = path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
	const script = requireProtected
		? "$acl = Get-Acl -LiteralPath $env:GJC_RECOVERY_ACL_PATH; if (-not $acl.AreAccessRulesProtected) { exit 2 }; $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name; $rules = @($acl.Access); if ($rules.Count -eq 0) { exit 3 }; foreach ($rule in $rules) { if ($rule.IdentityReference.Value -ne $user) { exit 4 } }; exit 0"
		: "$acl = Get-Acl -LiteralPath $env:GJC_RECOVERY_ACL_PATH; $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name; $rules = @($acl.Access); if ($rules.Count -eq 0) { exit 3 }; foreach ($rule in $rules) { if ($rule.IdentityReference.Value -ne $user) { exit 4 } }; exit 0";
	execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
		windowsHide: true,
		stdio: "ignore",
		env: {
			SystemRoot: systemRoot,
			GJC_RECOVERY_ACL_PATH: target,
		},
	});
}

function restrictWindowsArtifactDirectory(dir: string): void {
	if (process.platform !== "win32") return;
	try {
		const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
		const system32 = path.join(systemRoot, "System32");
		const user = execFileSync(path.join(system32, "whoami.exe"), [], {
			windowsHide: true,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (user.length === 0) throw new Error("current Windows user is unavailable");
		execFileSync(path.join(system32, "icacls.exe"), [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], {
			windowsHide: true,
			stdio: "ignore",
		});
		verifyWindowsAcl(dir, true);
	} catch (error) {
		throw new Error(
			`could not establish a private Windows ACL for the recovery artifact directory: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function writePrivatePatchArtifact(patch: string, workspaceRoots: readonly string[]): string {
	const dir = mkdtempSync(path.join(recoveryTempBase(workspaceRoots), "gjc-recoverable-patch-"));
	try {
		restrictWindowsArtifactDirectory(dir);
		const file = path.join(dir, "recovered.patch");
		writeFileSync(file, patch, { mode: 0o600, flag: "wx" });
		if (process.platform === "win32") verifyWindowsAcl(file, false);
		return file;
	} catch (error) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Preserve the fail-closed error.
		}
		throw error;
	}
}

/** Give each repository scope its own artifact path beside the requested one. */
function rootScopedPatchFile(baseFile: string, workspace: string): string {
	const suffix = createHash("sha256").update(workspace).digest("hex").slice(0, 12);
	const parsed = path.parse(baseFile);
	return path.join(parsed.dir, `${parsed.name}.${suffix}${parsed.ext}`);
}

/**
 * Expose the baseline-to-snapshot worktree delta to the caller before session teardown.
 * The patch is written outside the workspace (or to the operator's
 * `GJC_RECOVERABLE_PATCH_FILE`) and only metadata is reported: contents are never
 * logged. The artifact is an unowned worktree delta, not per-run edit provenance.
 */
/**
 * Write the operator-selected artifact without following a destination symlink: the
 * patch lands in an exclusive temporary file in the launch-resolved directory, then
 * replaces the target by rename (which removes a symlink instead of writing through it).
 */
function writeRequestedPatchArtifact(destination: RecoveryDestination, file: string, patch: string): void {
	let parent: string;
	try {
		parent = realpathSync(path.dirname(file));
	} catch {
		throw new Error(`recovery destination directory is unavailable: ${path.dirname(file)}`);
	}
	if (parent !== destination.parent) {
		throw new Error(`recovery destination directory changed during the run: ${file}`);
	}
	const temp = path.join(parent, `.gjc-recoverable-${randomUUID()}.tmp`);
	const fd = openSync(
		temp,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
		0o600,
	);
	try {
		writeFileSync(fd, patch);
	} finally {
		closeSync(fd);
	}
	try {
		renameSync(temp, file);
	} finally {
		rmSync(temp, { force: true });
	}
}

const SETTLEMENT_INCOMPLETE_REASON = "owned async jobs did not settle before the workspace snapshot";

async function exposeRecoverablePatch(
	baselines: RecoverablePatchBaseline[],
	incompleteScopes: RecoverablePatchUnavailable[],
	mode: "text" | "json",
	write: (chunk: string) => void,
	writeStderr: (chunk: string) => Promise<void>,
	destination: RecoveryDestination | undefined,
	settled: boolean,
): Promise<void> {
	const results = baselines.map(collectRecoverablePatch);
	const seenIncomplete = new Set<string>();
	for (const scope of incompleteScopes) {
		const key = `${scope.workspace}\0${scope.reason}`;
		if (seenIncomplete.has(key)) continue;
		seenIncomplete.add(key);
		results.push({ status: "unavailable", workspace: scope.workspace, reason: scope.reason });
	}
	if (!settled) {
		// A snapshot taken while an owned job may still write can silently miss its edits,
		// so the result is reported incomplete rather than as an authoritative patch.
		for (const baseline of baselines) {
			results.push({ status: "unavailable", workspace: baseline.workspace, reason: SETTLEMENT_INCOMPLETE_REASON });
		}
	}
	const result = combineRecoverablePatches(results);
	if (result.status === "unavailable") {
		if (mode === "json") {
			write(
				`${JSON.stringify({
					type: "recoverable_patch",
					status: "unavailable",
					workspace: result.workspace,
					reason: sanitizeText(result.reason),
				})}\n`,
			);
		}
		await writeStderr(
			`Recoverable patch is unavailable for ${sanitizeDisplayLine(result.workspace)} (${sanitizeDisplayLine(result.reason)})\n`,
		);
		return;
	}
	if (result.status === "collection-failed") {
		if (mode === "json") {
			write(`${JSON.stringify({ type: "recoverable_patch", status: "collection-failed", error: result.error })}\n`);
		}
		await writeStderr(`Recoverable patch collection failed: ${sanitizeDisplayLine(result.error)}\n`);
		return;
	}
	if (result.status === "empty") {
		if (mode === "json") write(`${JSON.stringify({ type: "recoverable_patch", status: "empty" })}\n`);
		await writeStderr("No net workspace changes to recover.\n");
		return;
	}
	const workspaceRoots = baselines.map(baseline => baseline.workspace);
	const scopes: RecoverablePatchScope[] = result.status === "patch" ? [result] : result.patches;
	const unavailable = result.status === "patches" ? (result.unavailable ?? []) : [];
	const written: { scope: RecoverablePatchScope; file: string }[] = [];
	try {
		for (const scope of scopes) {
			let file: string;
			if (destination) {
				file = scopes.length === 1 ? destination.file : rootScopedPatchFile(destination.file, scope.workspace);
				writeRequestedPatchArtifact(destination, file, scope.patch);
			} else {
				file = writePrivatePatchArtifact(scope.patch, workspaceRoots);
			}
			written.push({ scope, file });
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const failedScope = scopes[written.length];
		if (mode === "json") {
			write(
				`${JSON.stringify({
					type: "recoverable_patch",
					status: "write-failed",
					error: message,
					...(failedScope === undefined ? {} : { failedWorkspace: failedScope.workspace }),
					...(written.length > 0
						? {
								partial: true,
								written: written.map(({ scope, file }) => ({
									workspace: scope.workspace,
									file,
									bytes: scope.bytes,
									sha256: scope.sha256,
									files: scope.files,
									attribution: RECOVERABLE_PATCH_ATTRIBUTION,
								})),
							}
						: {}),
				})}\n`,
			);
		}
		await writeStderr(`Recoverable patch could not be written: ${sanitizeText(message)}\n`);
		for (const { scope, file } of written) {
			await writeStderr(
				`Recoverable patch already written to ${sanitizeDisplayLine(file)} for ${sanitizeDisplayLine(scope.workspace)} (${scope.bytes} bytes)\n`,
			);
		}
		return;
	}
	const reportedUnavailable = unavailable.map(scope => ({
		workspace: scope.workspace,
		reason: sanitizeText(scope.reason),
	}));
	if (written.length === 1 && reportedUnavailable.length === 0) {
		const { scope, file } = written[0]!;
		if (mode === "json") {
			write(
				`${JSON.stringify({
					type: "recoverable_patch",
					status: "patch",
					workspace: scope.workspace,
					file,
					bytes: scope.bytes,
					sha256: scope.sha256,
					files: scope.files,
					attribution: RECOVERABLE_PATCH_ATTRIBUTION,
				})}\n`,
			);
		}
		await writeStderr(
			`Recoverable patch written to ${file} (${scope.bytes} bytes; unowned baseline-to-snapshot worktree delta)\n`,
		);
		return;
	}
	if (mode === "json") {
		write(
			`${JSON.stringify({
				type: "recoverable_patch",
				status: "patches",
				patches: written.map(({ scope, file }) => ({
					workspace: scope.workspace,
					file,
					bytes: scope.bytes,
					sha256: scope.sha256,
					files: scope.files,
					attribution: RECOVERABLE_PATCH_ATTRIBUTION,
				})),
				...(reportedUnavailable.length > 0 ? { partial: true, unavailable: reportedUnavailable } : {}),
			})}\n`,
		);
	}
	for (const { scope, file } of written) {
		await writeStderr(
			`Recoverable patch written to ${sanitizeDisplayLine(file)} for ${sanitizeDisplayLine(scope.workspace)} (${scope.bytes} bytes; unowned baseline-to-snapshot worktree delta)\n`,
		);
	}
	for (const scope of reportedUnavailable) {
		await writeStderr(
			`Recoverable patch is incomplete: no baseline for ${sanitizeDisplayLine(scope.workspace)} (${sanitizeDisplayLine(scope.reason)})\n`,
		);
	}
}

/**
 * Own process stdout only while print mode is actively writing. This lets this
 * mode absorb a peer-closing its output pipe without changing error-listener
 * ownership for the interactive/TUI and clipboard paths.
 */
function createPrintStdoutOwner(): {
	write(chunk: string): void;
	flush(): Promise<void>;
	dispose(): void;
} {
	let epipeLatched = false;
	let writeError: unknown;
	let hasWriteError = false;
	const pendingWrites = new Set<{ done: Promise<void>; settle(): void }>();

	const isEpipe = (error: unknown): boolean => {
		try {
			return (error as NodeJS.ErrnoException | null | undefined)?.code === "EPIPE";
		} catch {
			return false;
		}
	};

	const settlePendingWrites = (): void => {
		for (const pending of [...pendingWrites]) pending.settle();
	};

	const handleWriteError = (error: unknown): void => {
		// An EPIPE from this owned stdout sink proves its peer closed. A destroyed
		// stream does not prove that independently, so it is tolerated only after
		// this owner has already observed and latched an EPIPE.
		if (isEpipe(error)) {
			epipeLatched = true;
			settlePendingWrites();
			return;
		}
		if (epipeLatched && isKnownSinkPeerClosedError(error)) {
			settlePendingWrites();
			return;
		}

		if (!hasWriteError) {
			writeError = error;
			hasWriteError = true;
		}
		settlePendingWrites();
	};

	const onStdoutError = (error: Error): void => {
		handleWriteError(error);
	};
	process.stdout.on("error", onStdoutError);

	const waitForWrites = async (): Promise<void> => {
		while (pendingWrites.size > 0) {
			await Promise.all([...pendingWrites].map(pending => pending.done));
		}
	};

	return {
		write(chunk: string): void {
			if (epipeLatched || hasWriteError) return;

			let settled = false;
			const completion = Promise.withResolvers<void>();
			let pending: { done: Promise<void>; settle(): void };
			pending = {
				done: completion.promise,
				settle: (): void => {
					if (settled) return;
					settled = true;
					pendingWrites.delete(pending);
					completion.resolve();
				},
			};
			const complete = (error?: Error | null): void => {
				if (settled) return;
				if (error) handleWriteError(error);
				pending.settle();
			};

			pendingWrites.add(pending);
			try {
				process.stdout.write(chunk, complete);
			} catch (error) {
				handleWriteError(error);
				pending.settle();
			}
		},

		async flush(): Promise<void> {
			await waitForWrites();
			if (!epipeLatched && !hasWriteError) {
				this.write("");
				await waitForWrites();
			}
			if (hasWriteError) throw writeError;
		},

		dispose(): void {
			process.stdout.removeListener("error", onStdoutError);
		},
	};
}

async function writeStderrAndQuiesce(chunk: string): Promise<void> {
	const completion = Promise.withResolvers<void>();
	let settled = false;
	const complete = (error?: unknown): void => {
		if (settled) return;
		settled = true;
		if (error === undefined || error === null) completion.resolve();
		else completion.reject(error);
	};

	try {
		process.stderr.write(chunk, complete);
	} catch (error) {
		complete(error);
	}
	await completion.promise;
}

/**
 * The run already delivered its answer, but `dispose()` hit its bounded caller
 * deadline. Say which step is pending, then keep joining the same teardown for
 * the grace period. Only a teardown that is still pending after that fails the
 * run, so persistence is never dropped silently (#8209).
 */
async function finishSlowDisposal(
	session: AgentSession,
	error: Error,
	graceMs: number,
	failures: unknown[],
): Promise<void> {
	// The deadline starts before the warning: a stderr callback stalled under backpressure must not
	// hold the join or the caller's cleanup past the grace period.
	const { promise: graceExpired, resolve } = Promise.withResolvers<"expired">();
	const timer = setTimeout(() => resolve("expired"), graceMs);
	const warning = writeStderrAndQuiesce(
		`Warning: ${error.message} Still waiting up to ${Math.ceil(graceMs / 1000)}s.\n`,
	).catch((warningError: unknown) => {
		failures.push(warningError);
	});
	try {
		const outcome = await Promise.race([session.awaitDisposeCompletion().then(() => "done" as const), graceExpired]);
		if (outcome === "expired") failures.push(error);
		else await Promise.race([warning, graceExpired]);
	} catch (completionError) {
		failures.push(completionError);
	} finally {
		clearTimeout(timer);
	}
}

function throwCollectedErrors(errors: unknown[]): void {
	const uniqueErrors = [...new Set(errors)];
	if (uniqueErrors.length === 0) return;
	if (uniqueErrors.length === 1) throw uniqueErrors[0];
	throw new AggregateError(uniqueErrors, "Print mode failed while flushing output and disposing the session");
}

const TOOL_TARGET_PATH_KEYS = new Set(["path", "file_path", "file", "paths", "files", "cwd", "directory"]);
const TOOL_COMMAND_KEYS = new Set(["command", "script", "code"]);
const BASH_NON_TARGET_KEYS = new Set(["cwd"]);
const READ_ONLY_COMMAND_NAMES = new Set([
	"ls",
	"pwd",
	"cat",
	"head",
	"tail",
	"wc",
	"stat",
	"file",
	"which",
	"whoami",
	"uname",
	"echo",
	"true",
	"false",
	"rg",
	"grep",
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"ls-files",
	"grep",
	"blame",
	"branch",
	"describe",
	"cat-file",
]);

function collectToolTargetPaths(value: unknown, found: string[], depth = 0, skipKeys?: ReadonlySet<string>): void {
	if (typeof value === "string") {
		found.push(value);
		return;
	}
	if (depth > 4 || value === null || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) collectToolTargetPaths(item, found, depth + 1, skipKeys);
		return;
	}
	for (const [key, entry] of Object.entries(value)) {
		if (TOOL_TARGET_PATH_KEYS.has(key) && !skipKeys?.has(key)) {
			collectToolTargetPaths(entry, found, depth + 1, skipKeys);
		}
	}
}

function collectToolExplicitCwd(args: unknown): string | undefined {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
	const cwd = (args as Record<string, unknown>).cwd;
	return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
}

function containsCdCommand(command: string): boolean {
	let expectCommand = true;
	let skipNext = false;
	for (const token of tokenizeShellCommand(command)) {
		if (token.operator) {
			if (SHELL_SEGMENT_SEPARATORS.has(token.text)) {
				expectCommand = true;
				skipNext = false;
			} else if (/[<>]/.test(token.text)) {
				skipNext = true;
			}
			continue;
		}
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (!expectCommand) continue;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text)) continue;
		if (token.text === "cd" || token.text.endsWith("/cd")) return true;
		expectCommand = false;
	}
	return false;
}

function resolveShellDirectory(raw: string, baseCwd: string): string | null {
	if (raw === "-" || raw.startsWith("~") || raw.includes("$") || raw.includes("`")) return null;
	return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseCwd, raw);
}

function resolveCommandWriteCwd(command: string, baseCwd: string): { cwd: string; unresolvedCd: boolean } {
	const extracted = extractLeadingCdCwd(command);
	if (extracted) {
		const cwd = resolveShellDirectory(extracted.cwd, baseCwd);
		if (cwd === null) return { cwd: baseCwd, unresolvedCd: true };
		return { cwd, unresolvedCd: containsCdCommand(extracted.command) };
	}
	return { cwd: baseCwd, unresolvedCd: containsCdCommand(command) };
}

function gitSubcommand(args: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
			index += 1;
			continue;
		}
		if (arg.startsWith("-")) continue;
		return arg;
	}
	return undefined;
}

/** Whether a shell command is positively read-only (no write redirection or write command). */
function isPositivelyReadOnlyCommand(command: string): boolean {
	if (/[<>`]|\$\(/.test(command)) return false;
	const segments: string[][] = [];
	let current: string[] = [];
	for (const token of tokenizeShellCommand(command)) {
		if (token.operator) {
			if (SHELL_SEGMENT_SEPARATORS.has(token.text)) {
				if (current.length > 0) segments.push(current);
				current = [];
			}
			continue;
		}
		current.push(token.text);
	}
	if (current.length > 0) segments.push(current);
	if (segments.length === 0) return false;
	for (const segment of segments) {
		let index = 0;
		while (index < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[index]!)) index += 1;
		const commandName = segment[index];
		if (commandName === undefined) return false;
		const basename = commandName.slice(commandName.lastIndexOf("/") + 1);
		if (basename === "cd") continue;
		if (READ_ONLY_COMMAND_NAMES.has(basename)) continue;
		if (basename === "git") {
			const args = segment.slice(index + 1);
			const subcommand = gitSubcommand(args);
			if (subcommand === undefined || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false;
			if (args.some(arg => arg === "--output" || arg.startsWith("--output="))) return false;
			continue;
		}
		return false;
	}
	return true;
}

function collectToolCommandStrings(value: unknown, found: string[], depth = 0): void {
	if (depth > 4 || value === null || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) collectToolCommandStrings(item, found, depth + 1);
		return;
	}
	for (const [key, entry] of Object.entries(value)) {
		if (TOOL_COMMAND_KEYS.has(key) && typeof entry === "string") found.push(entry);
		else collectToolCommandStrings(entry, found, depth + 1);
	}
}

const SHELL_TOKEN_DELIMITERS = new Set([" ", "\t", "\n", "\r", ";", "|", "&", "<", ">", "(", ")", "`"]);
const SHELL_SEGMENT_SEPARATORS = new Set([";", "\n", "|", "||", "&&", "&", "(", ")"]);
const READ_ONLY_TOOL_NAMES = new Set([
	"read",
	"view",
	"ls",
	"list",
	"find",
	"glob",
	"grep",
	"search",
	"web_search",
	"web_fetch",
	"fetch",
]);
const WRITE_ALL_ARGUMENT_COMMANDS = new Set(["tee", "touch", "mkdir", "rmdir", "rm", "truncate", "install"]);
const WRITE_LAST_ARGUMENT_COMMANDS = new Set(["cp", "mv", "ln"]);

function trimCommandPathCandidate(token: string): string {
	let start = 0;
	let end = token.length;
	while (start < end && "'\"`(){}[],;".includes(token[start]!)) start += 1;
	while (end > start && "'\"`(){}[],;".includes(token[end - 1]!)) end -= 1;
	return token.slice(start, end);
}

function normalizeCommandPathCandidate(raw: string): string | null {
	const candidate = trimCommandPathCandidate(raw);
	if (candidate.length === 0 || candidate.startsWith("-")) return null;
	if (candidate.includes("$") || candidate.includes("`")) return null;
	if (candidate === "." || candidate === "..") return null;
	return candidate;
}

interface ShellCommandToken {
	text: string;
	operator: boolean;
}

function tokenizeShellCommand(command: string): ShellCommandToken[] {
	const tokens: ShellCommandToken[] = [];
	let token = "";
	let quote: "'" | '"' | null = null;
	const flush = (): void => {
		if (token.length === 0) return;
		tokens.push({ text: token, operator: false });
		token = "";
	};
	for (let index = 0; index < command.length; index += 1) {
		const char = command[index]!;
		if (quote !== null) {
			if (char === quote) {
				quote = null;
			} else if (quote === '"' && char === "\\" && index + 1 < command.length) {
				index += 1;
				token += command[index]!;
			} else {
				token += char;
			}
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (char === "\\" && index + 1 < command.length) {
			index += 1;
			token += command[index]!;
			continue;
		}
		if (SHELL_TOKEN_DELIMITERS.has(char)) {
			flush();
			if (char === ">" || char === "<") {
				const next = command[index + 1];
				const doubled = next === char;
				if (char === ">" && next === "&") {
					index += 1;
					tokens.push({ text: ">&>", operator: true });
					continue;
				}
				if (char === "<" && next === "<") {
					const third = command[index + 2];
					index += third === "<" ? 2 : 1;
					tokens.push({ text: third === "<" ? "<<<" : "<<", operator: true });
					continue;
				}
				if (doubled) {
					index += 1;
					tokens.push({ text: `${char}${char}`, operator: true });
				} else {
					tokens.push({ text: char, operator: true });
				}
				continue;
			}
			if (char === ";" || char === "|" || char === "&" || char === "\n" || char === "(" || char === ")") {
				const next = command[index + 1];
				if (next === char && (char === "|" || char === "&")) {
					index += 1;
					tokens.push({ text: `${char}${char}`, operator: true });
				} else {
					tokens.push({ text: char, operator: true });
				}
			}
			continue;
		}
		token += char;
	}
	flush();
	return tokens;
}

/**
 * Extract filesystem targets whose write is established by the command (output
 * redirection or a known write command). Arbitrary command tokens are not enough:
 * a read-only command such as `git -C /repoB status` must never make /repoB a
 * required recovery scope. Baseline tracking ignores anything outside a worktree.
 */
function commandWritePathCandidates(command: string): string[] {
	const candidates: string[] = [];
	let expectCommand = true;
	let pendingWriteTarget = false;
	let pendingReadTarget = false;
	let commandName = "";
	let args: string[] = [];
	const addCandidate = (raw: string): void => {
		const candidate = normalizeCommandPathCandidate(raw);
		if (candidate !== null) candidates.push(candidate);
	};
	const evaluate = (): void => {
		if (commandName.length === 0) return;
		const name = path.basename(commandName);
		if (WRITE_ALL_ARGUMENT_COMMANDS.has(name)) {
			for (const arg of args) if (!arg.startsWith("-")) addCandidate(arg);
		} else if (WRITE_LAST_ARGUMENT_COMMANDS.has(name)) {
			const positional = args.filter(arg => !arg.startsWith("-"));
			if (positional.length >= 2) addCandidate(positional[positional.length - 1]!);
		} else if (name === "dd") {
			for (const arg of args) if (arg.startsWith("of=")) addCandidate(arg.slice(3));
		} else if (name === "git") {
			let gitDir: string | undefined;
			for (let index = 0; index < args.length; index += 1) {
				const arg = args[index]!;
				if (arg === "-C" && index + 1 < args.length) {
					const dir = args[index + 1]!;
					gitDir = gitDir === undefined ? dir : path.join(gitDir, dir);
					index += 1;
					continue;
				}
				let target: string | undefined;
				if (arg === "--output") {
					target = args[index + 1];
					index += 1;
				} else if (arg.startsWith("--output=")) {
					target = arg.slice("--output=".length);
				}
				if (target === undefined || target.length === 0) continue;
				addCandidate(gitDir !== undefined && !path.isAbsolute(target) ? path.join(gitDir, target) : target);
			}
		} else if (
			name === "sed" &&
			args.some(arg => arg === "-i" || arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place="))
		) {
			const positional = args.filter(arg => !arg.startsWith("-"));
			for (const arg of positional.slice(1)) addCandidate(arg);
		}
		commandName = "";
		args = [];
	};
	for (const token of tokenizeShellCommand(command)) {
		if (token.operator) {
			if (token.text === ">" || token.text === ">>") {
				pendingWriteTarget = true;
				continue;
			}
			if (token.text === "<" || token.text === "<<" || token.text === "<<<" || token.text === ">&") {
				pendingReadTarget = true;
				continue;
			}
			if (SHELL_SEGMENT_SEPARATORS.has(token.text)) {
				evaluate();
				expectCommand = true;
				pendingWriteTarget = false;
				pendingReadTarget = false;
			}
			continue;
		}
		if (pendingWriteTarget) {
			addCandidate(token.text);
			pendingWriteTarget = false;
			continue;
		}
		if (pendingReadTarget) {
			pendingReadTarget = false;
			continue;
		}
		if (expectCommand) {
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text)) continue;
			commandName = token.text;
			args = [];
			expectCommand = false;
			continue;
		}
		args.push(token.text);
	}
	evaluate();
	return candidates;
}

function nearestExistingDirectory(target: string): string | null {
	let current = target;
	for (;;) {
		try {
			const info = statSync(current);
			return info.isDirectory() ? current : path.dirname(current);
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return null;
			current = parent;
		}
	}
}

function isFilesystemToolTarget(value: string): boolean {
	return (
		value.length > 0 &&
		!value.includes("\0") &&
		!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) &&
		!/^(?:local|conflict|artifact|agent|rule):/i.test(value)
	);
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(session: AgentSession, options: PrintModeOptions): Promise<void> {
	const { mode, messages = [], initialMessage, initialImages, initialVideos, initialAudios } = options;
	// Record the effective Gill configuration in the session log before any tool runs.
	if (session.settings && typeof session.sessionManager.appendCustomEntry === "function") {
		const gillConfig = resolveGillConfig(session.settings);
		session.sessionManager.appendCustomEntry("gill-state", {
			version: 1,
			enabled: gillConfig !== undefined,
			...(gillConfig
				? {
						scorer: gillConfig.url === undefined ? "bm25" : "http",
						urlConfigured: gillConfig.url !== undefined,
						previewEnabled: gillConfig.previewEnabled,
						exactPreviewNoticeEnabled: gillConfig.exactPreviewNoticeEnabled,
						firstRequestPreviewEnabled: gillConfig.firstRequestPreviewEnabled,
						lossyPreviewEnabled: gillConfig.lossyPreviewEnabled,
						guardsEnabled: gillConfig.guardsEnabled,
						exhaustiveEnabled: gillConfig.exhaustiveEnabled,
					}
				: { urlConfigured: false }),
			decisionFallbackEnabled: resolveGillDecisionConfig(session.settings) !== undefined,
		});
	}
	// Capture the operator's destination provenance before any workspace activity.
	const recoverableDestination = captureRecoveryDestination();
	const stdout = createPrintStdoutOwner();
	const failures: unknown[] = [];
	let unsubscribe: (() => void) | undefined;
	let submittedPrompt = false;
	let consumedCommand = false;
	let jsonFailureObserved = false;
	/** Set whenever the run itself failed, independent of `suppressProcessExit`. */
	let runFailed = false;
	let lastPromptLeafId: string | null = null;
	let recoverableCwd: string | null = null;
	/**
	 * One baseline per workspace the session committed a cwd move into. Print mode
	 * can start outside a work tree and move into a repository, so a single baseline
	 * captured before the first prompt can belong to the wrong scope.
	 */
	const recoverableBaselines: RecoverablePatchBaseline[] = [];
	const recoverableIncompleteScopes: RecoverablePatchUnavailable[] = [];
	const markRecoverableScopeIncomplete = (workspace: string, reason: string): void => {
		if (recoverableIncompleteScopes.some(scope => scope.workspace === workspace && scope.reason === reason)) return;
		recoverableIncompleteScopes.push({ workspace, reason });
	};
	// Recovery runs git on the host, in directories the model names. In a confined session
	// that would run hooks the model wrote, and read repositories outside the root.
	const confined = session.sessionManager.isFilesystemConfined();
	const trackRecoverableBaselineAt = (cwd: string): void => {
		if (confined) {
			markRecoverableScopeIncomplete(cwd, "gjc does not run git outside the sandbox in a confined session");
			return;
		}
		if (cwd === recoverableCwd) return;
		recoverableCwd = cwd;
		const baseline = captureRecoverablePatchBaseline(cwd);
		// Two workspace paths can resolve to the same repository root; the first
		// baseline already covers it.
		if (recoverableBaselines.some(existing => existing.workspace === baseline.workspace)) {
			disposeRecoverablePatchBaseline(baseline);
			return;
		}
		recoverableBaselines.push(baseline);
	};
	const trackRecoverableBaseline = (): void => {
		trackRecoverableBaselineAt(session.sessionManager.getCwd());
	};
	/**
	 * Capture the baseline of an enclosing repository before a tool can write into
	 * it, so a later move into a nested repository cannot absorb pre-move edits as
	 * pre-existing baseline state.
	 */
	const trackRecoverableBaselineForToolPath = (rawTarget: string, baseCwd = session.sessionManager.getCwd()): void => {
		if (!isFilesystemToolTarget(rawTarget)) return;
		const target = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(baseCwd, rawTarget);
		const directory = nearestExistingDirectory(target);
		if (directory === null) return;
		const workspace = resolveRecoverablePatchWorkspace(directory);
		if (workspace === null) return;
		trackRecoverableBaselineAt(workspace);
	};
	/** Set only when the terminal failure is an exhausted HTTP 429 retry chain. */
	let rateLimitExhausted = false;
	let unregisterAfterMove: (() => void) | undefined;
	let restoreBeforeToolCall: (() => void) | undefined;

	try {
		// A model-invoked move during a prompt commits through SessionManager.moveTo;
		// capture the destination baseline at that commit boundary, before later tool
		// work in the same prompt can edit it.
		unregisterAfterMove = session.sessionManager.registerAfterMoveListener?.(move => {
			trackRecoverableBaselineAt(move.newCwd);
		});
		const agent = (session as { agent?: AgentSession["agent"] }).agent;
		if (agent && !confined) {
			const previousBeforeToolCall = agent.beforeToolCall;
			const wrappedBeforeToolCall: NonNullable<AgentSession["agent"]["beforeToolCall"]> = (context, signal) => {
				const toolName = context.toolCall?.name?.toLowerCase();
				const sessionCwd = session.sessionManager.getCwd();
				const explicitCwd = collectToolExplicitCwd(context.args);
				const targets: { target: string; baseCwd: string }[] = [];
				if (toolName === undefined || !READ_ONLY_TOOL_NAMES.has(toolName)) {
					const rawTargets: string[] = [];
					collectToolTargetPaths(
						context.args,
						rawTargets,
						0,
						toolName === "bash" ? BASH_NON_TARGET_KEYS : undefined,
					);
					for (const target of rawTargets) targets.push({ target, baseCwd: sessionCwd });
				}
				const commands: string[] = [];
				collectToolCommandStrings(context.args, commands);
				const commandBaseCwd = explicitCwd !== undefined ? path.resolve(sessionCwd, explicitCwd) : sessionCwd;
				// An explicit Bash cwd is a write scope only for established writes or
				// commands whose effects are uncertain; a positively read-only command
				// such as `git status` must not make an unrelated root required.
				const bashReadOnly =
					toolName === "bash" && commands.length > 0 && commands.every(isPositivelyReadOnlyCommand);
				if (toolName === "bash" && explicitCwd !== undefined && !bashReadOnly) {
					targets.push({ target: explicitCwd, baseCwd: sessionCwd });
				}
				for (const command of commands) {
					const writeContext = resolveCommandWriteCwd(command, commandBaseCwd);
					const candidates = commandWritePathCandidates(command);
					const commandReadOnly = isPositivelyReadOnlyCommand(command);
					const hasCd = containsCdCommand(command);
					if (!commandReadOnly && writeContext.unresolvedCd) {
						markRecoverableScopeIncomplete(
							sessionCwd,
							"relative write target after a shell cd cannot be attributed to a workspace",
						);
					}
					if (
						!commandReadOnly &&
						!writeContext.unresolvedCd &&
						path.resolve(writeContext.cwd) !== path.resolve(commandBaseCwd)
					) {
						// A leading resolved cd changes the effective write scope even when the
						// command itself is opaque (no recognizable writer or redirection target).
						targets.push({ target: writeContext.cwd, baseCwd: commandBaseCwd });
					}
					for (const target of candidates) {
						targets.push({ target, baseCwd: writeContext.cwd });
					}
					if (!commandReadOnly && candidates.length === 0 && !hasCd) {
						// An opaque non-read-only command with no attributable target can write
						// outside the tracked repository; never report a complete result.
						markRecoverableScopeIncomplete(sessionCwd, "command effects could not be attributed to a workspace");
					}
				}
				for (const { target, baseCwd } of targets) trackRecoverableBaselineForToolPath(target, baseCwd);
				return previousBeforeToolCall?.(context, signal);
			};
			agent.beforeToolCall = wrappedBeforeToolCall;
			restoreBeforeToolCall = () => {
				if (agent.beforeToolCall === wrappedBeforeToolCall) agent.beforeToolCall = previousBeforeToolCall;
			};
		}
		for (const warning of new Set(session.configWarnings)) {
			await writeStderrAndQuiesce(`Warning: ${warning}\n`);
		}
		// Emit session header for JSON mode.
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) stdout.write(`${JSON.stringify(header)}\n`);
		}

		// Bundled and file-based slash commands (`/init`, project `commands/*.md`, …) expand
		// inside AgentSession#prompt from the list handed over by setSlashCommands. Interactive
		// mode loads it while building its autocomplete; print mode has no autocomplete, so
		// without this the list stays empty and a leading-slash prompt reaches the model as
		// literal prose — no expansion, no error, and an answer that looks like the command ran.
		await logger.time("print:slash-commands", async () => {
			session.setSlashCommands(
				await loadSlashCommands({
					cwd: session.sessionManager.getCwd(),
					includeProject: !confined,
				}),
			);
		});

		// Set up extensions for print mode (no UI, no command context).
		await initializeExtensions(session, {
			reportSendError: (action, err) => {
				process.stderr.write(
					`Extension ${action === "extension_send" ? "sendMessage" : "sendUserMessage"} failed: ${err.message}\n`,
				);
			},
			reportRuntimeError: err => {
				process.stderr.write(`Extension error (${err.extensionPath}): ${err.error}\n`);
			},
		});

		// AgentSession persists events internally. Print mode only needs a listener
		// when it must render the JSON event stream.
		if (mode === "json") {
			unsubscribe = session.subscribe(event => {
				if (
					event.type === "agent_failed" ||
					(event.type === "message_end" &&
						event.message.role === "assistant" &&
						(event.message.stopReason === "error" || event.message.stopReason === "aborted"))
				) {
					jsonFailureObserved = true;
				}
				stdout.write(`${JSON.stringify(event, omitPrivateMediaData)}\n`);
			});
		}
		const submitInput = async (
			text: string,
			images?: ImageContent[],
			videoReferences?: VideoReferenceContent[],
			audioAttachments?: AudioFileReference[],
		): Promise<void> => {
			if (text.startsWith("/")) {
				const command = await executeLocalHeadlessBuiltinSlashCommand(text, {
					session,
					sessionManager: session.sessionManager,
					settings: session.settings,
					cwd:
						typeof session.sessionManager.getCwd === "function" ? session.sessionManager.getCwd() : process.cwd(),
					output: value =>
						stdout.write(
							mode === "json"
								? `${JSON.stringify({ type: "local_command_output", command: text.split(/\s/u, 1)[0], output: value })}\n`
								: `${value}\n`,
						),
					refreshCommands: () => {},
					reloadPlugins: async () => {},
				});
				if (command !== false && "consumed" in command) {
					consumedCommand = true;
					if (command.exitCode !== undefined && command.exitCode !== 0) runFailed = true;
					if (command.exitCode !== undefined && !options.suppressProcessExit) process.exitCode = command.exitCode;
					return;
				}
				if (command !== false) text = command.prompt;
			}
			submittedPrompt = true;
			lastPromptLeafId = session.sessionManager.getLeafId();
			// Snapshot the starting state before the first model call so pre-existing
			// user changes never leak into a recovered patch (#8688). A committed cwd
			// move enters a new workspace, so that scope gets its own baseline.
			trackRecoverableBaseline();
			await session.prompt(text, {
				...(images ? { images } : {}),
				...(videoReferences ? { videoReferences } : {}),
				...(audioAttachments ? { audioAttachments } : {}),
				holdAwaitedJobs: true,
			});
		};

		// Send the initial input and remaining inputs, dispatching only commands
		// explicitly authorized for trusted local headless mode.
		if (initialMessage !== undefined) {
			await logger.time("print:prompt:initial", () =>
				submitInput(initialMessage, initialImages, initialVideos, initialAudios),
			);
		}
		for (const message of messages) {
			await logger.time("print:prompt:next", () => submitInput(message));
		}

		// Compaction rebuilds the provider transcript, but preserves the session branch's
		// entry IDs. Resolve only entries appended after the last submitted prompt began;
		// neither a stale array index nor wall-clock timestamps identify a turn reliably.
		let turnMessages: AgentMessage[] = [];
		if (submittedPrompt) {
			// Walk only the new ancestry suffix. getBranch() would materialize the
			// entire historical transcript, including cold payloads, before output.
			const turnEntryIds = new Set<string>();
			const visited = new Set<string>();
			let entryId = session.sessionManager.getLeafId();
			while (entryId !== null && entryId !== lastPromptLeafId && !visited.has(entryId)) {
				visited.add(entryId);
				const entry = session.sessionManager.getEntry(entryId);
				if (!entry) break;
				if (entry.type === "message") turnEntryIds.add(entry.id);
				entryId = entry.parentId;
			}
			// Missing ancestry or a branch switch must not admit unrelated messages.
			if (entryId === lastPromptLeafId) {
				// Keep the live display payload: branch entries may be obfuscated or no
				// longer retained after compaction. Identity survives transcript cloning.
				turnMessages = session.state.messages.filter(message => {
					const entryId = getSessionMessageEntryId(message);
					return entryId !== undefined && turnEntryIds.has(entryId);
				});
			}
		}
		const terminal = resolvePrintTerminalDisposition(turnMessages, submittedPrompt);
		if (terminal?.status === "failure") {
			runFailed = true;
			if (!options.suppressProcessExit) process.exitCode = 1;
			if (mode === "json" && !jsonFailureObserved) {
				stdout.write(`${JSON.stringify({ type: "agent_failed", error: terminal.error })}\n`);
			} else if (mode === "text" && terminal.error.code === EMPTY_TURN_ERROR.code) {
				await writeStderrAndQuiesce(`${terminal.error.message}\n`);
			}
		}

		// A terminal 429 keeps its failure status; the recovered patch is additional
		// evidence, never a substitute for that status (#8688).
		const terminalAssistant = (submittedPrompt ? turnMessages : session.state.messages).findLast(
			message => message.role === "assistant",
		);
		rateLimitExhausted = terminal?.status === "failure" && isExhaustedRateLimitFailure(terminalAssistant);

		// In text mode, output final response.
		if (mode === "text" && (!consumedCommand || submittedPrompt)) {
			const lastMessage = (submittedPrompt ? turnMessages : session.state.messages).findLast(
				message => message.role === "assistant",
			);
			if (lastMessage?.role === "assistant") {
				const assistantMsg = lastMessage as AssistantMessage;
				let printContent = true;

				// Check for error/aborted — skip silent-abort (plan-mode compaction transition).
				if (
					(assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") &&
					!isSilentAbort(assistantMsg.errorMessage)
				) {
					const isOverflow =
						assistantMsg.stopReason === "error" && isContextOverflow(assistantMsg, session.model?.contextWindow);
					const errorLine = isOverflow
						? formatContextOverflowError(assistantMsg, session.autoCompactionEnabled)
						: sanitizeText(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
					const exitCode = isOverflow ? CONTEXT_OVERFLOW_EXIT_CODE : 1;

					runFailed = true;
					if (!options.suppressProcessExit) process.exitCode = exitCode;
					try {
						await writeStderrAndQuiesce(`${errorLine}\n`);
					} catch (error) {
						failures.push(error);
					}
					if (!isOverflow) {
						const safetyStopHint = resolveProviderSafetyStopHint(assistantMsg, session);
						if (safetyStopHint) {
							try {
								await writeStderrAndQuiesce(`${sanitizeText(safetyStopHint)}\n`);
							} catch (error) {
								failures.push(error);
							}
						}
					}
					printContent = false;
				}

				if (
					assistantMsg.errorMessage &&
					assistantMsg.stopReason !== "error" &&
					assistantMsg.stopReason !== "aborted"
				) {
					await writeStderrAndQuiesce(`${sanitizeText(assistantMsg.errorMessage)}\n`);
				}

				if (printContent) {
					for (const content of assistantMsg.content) {
						if (content.type === "text") stdout.write(`${sanitizeText(content.text)}\n`);
					}
				}
			}
		}

		// Once every prompt has settled and before workspace teardown, hand the
		// caller the unowned baseline-to-snapshot worktree delta. No model call is involved.
		if (rateLimitExhausted && (recoverableBaselines.length > 0 || recoverableIncompleteScopes.length > 0)) {
			// Settle jobs that can still write into the captured scopes; the collector must
			// not read a workspace an unawaited `task` job is still editing.
			const settled = await session.settleOwnedJobsForWorkspaceSnapshot();
			await exposeRecoverablePatch(
				recoverableBaselines,
				recoverableIncompleteScopes,
				mode,
				chunk => stdout.write(chunk),
				message => writeStderrAndQuiesce(message),
				recoverableDestination,
				settled,
			);
		}

		// Observe callback and stream errors from every preceding print-mode write.
		await stdout.flush();
	} catch (error) {
		runFailed = true;
		if (error instanceof ManagedAppendIdentityMismatchError) {
			process.exitCode = 1;
			await writeStderrAndQuiesce(`${operatorErrorMessage(error)}\n`);
		} else if (error instanceof PromptPreflightCancelledError) {
			if (!options.suppressProcessExit) process.exitCode = 1;
			const message = sanitizeText(operatorErrorMessage(error));
			if (mode === "json") {
				if (!jsonFailureObserved) {
					stdout.write(`${JSON.stringify({ type: "agent_failed", error: { code: "cancelled", message } })}\n`);
				}
			} else {
				await writeStderrAndQuiesce(`${message}\n`);
			}
		} else failures.push(error);
	} finally {
		// The JSON subscriber remains live while disposal emits its final events.
		try {
			await session.dispose();
		} catch (error) {
			if (isSessionDisposalIncompleteError(error) && !runFailed && failures.length === 0) {
				await finishSlowDisposal(session, error, options.disposalGraceMs ?? PRINT_MODE_DISPOSAL_GRACE_MS, failures);
			} else {
				failures.push(error);
			}
		}

		// Disposal may have written JSON or delivered a late stdout error.
		try {
			await stdout.flush();
		} catch (error) {
			failures.push(error);
		}

		try {
			unsubscribe?.();
		} catch (error) {
			failures.push(error);
		} finally {
			try {
				unregisterAfterMove?.();
			} catch {
				// Listener cleanup cannot change the run's terminal outcome.
			}
			try {
				restoreBeforeToolCall?.();
			} catch {
				// Hook restoration cannot change the run's terminal outcome.
			}
			stdout.dispose();
			for (const baseline of recoverableBaselines) disposeRecoverablePatchBaseline(baseline);
		}
	}

	throwCollectedErrors(failures);
}
