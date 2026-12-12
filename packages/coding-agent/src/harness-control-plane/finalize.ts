/**
 * Evidence-gated finalizer (M8).
 *
 * `completed: true` ONLY when: every required validation receipt is valid for the commit
 * under test, the final commit exists on the branch, a PR/issue artifact exists, and the
 * completion receipt validates with no blockers. Never "the agent said done".
 *
 * External effects (running validation commands, git, gh) are injected via {@link FinalizeChecks}
 * so the gate predicate is unit-testable; {@link defaultFinalizeChecks} provides the real
 * implementation exercised by the M10 e2e suite.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { filterProcessEnv } from "@gajae-code/utils/env";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { type LinuxProcPidProbeResult, probeLinuxProcPidSync } from "../gjc-runtime/linux-proc";
import { omitProjectShellStartupEnv } from "../modes/components/status-line/command";
import { checkTmuxSelfInjection } from "../tools/tmux-self-injection-guard";
import { ghSpawnEnv } from "../utils/gh";
import {
	buildReceipt,
	type CompletionEvidence,
	type ReceiptEnvelope,
	type ReceiptSubject,
	type ReviewFailureEvidence,
	type ReviewVerdictEvidence,
	sha256Hex,
	type ValidationEvidence,
	validateReceipt,
} from "./receipts";
import { type ReceiptIndexEntry, readReceiptIndex, writeReceiptImmutable } from "./storage";
import { extractReviewVerdict, isReviewVerdict, type ReviewVerdict } from "./types";

export interface ValidationCommandSpec {
	name: string;
	command: string;
}

export interface ValidationRun {
	exactCommand: string;
	cwd: string;
	exitStatus: number;
	pass: boolean;
}
export class ValidationObservationUncertainError extends Error {
	readonly exactCommand: string;
	readonly cwd: string;
	constructor(exactCommand: string, cwd: string, cause?: unknown) {
		super("validation observation is uncertain");
		this.name = "ValidationObservationUncertainError";
		this.exactCommand = exactCommand;
		this.cwd = cwd;
		if (cause !== undefined) this.cause = cause;
	}
}

export interface FinalizeChecks {
	runValidation(spec: ValidationCommandSpec, signal?: AbortSignal): Promise<ValidationRun>;
	resolveCommit(): Promise<string | null>;
	commitOnBranch(commit: string, branch: string): Promise<boolean>;
	prOrIssue(): Promise<{ prUrl: string | null; issueArtifact: string | null }>;
	/** Owner-scoped receipt commit hook; null means lifecycle authority was withdrawn. */
	writeReceipt?(
		family: "validation" | "completion" | "review-failure" | "review-verdict",
		receipt: ReceiptEnvelope<unknown>,
	): Promise<ReceiptIndexEntry | null>;
}

export interface FinalizeOptions {
	root: string;
	sessionId: string;
	workspace: string;
	branch: string;
	requireTests?: boolean;
	requireCommit?: boolean;
	requirePr?: boolean;
	/** Review-only sessions produce a terminal verdict instead of implementation validation. */
	reviewOnly?: boolean;
	/** Operator/loop-supplied terminal review verdict (closed vocabulary). */
	verdict?: string | null;
	/**
	 * Final assistant text from the live RPC owner, used to extract a closed-vocabulary verdict
	 * for review-only sessions when no explicit {@link verdict} is supplied. Never persisted raw.
	 */
	assistantText?: string | null;
	/** Bounded PR/issue reference for the review target (e.g. "PR-414"). Never resolved from the live repo. */
	prTarget?: string | null;
	validationCommands?: ValidationCommandSpec[];
	checks: FinalizeChecks;
	/** Cancels an in-flight validation subprocess when its owning request is withdrawn. */
	signal?: AbortSignal;
	clock?: () => number;
}

export interface FinalizeResult {
	completed: boolean;
	receiptPath: string | null;
	validation: { name: string; valid: boolean; exitStatus: number }[];
	commitHash: string | null;
	prUrl: string | null;
	verdict?: ReviewVerdict | null;
	issueArtifact: string | null;
	blockers: string[];
}

function receiptId(prefix: string): string {
	return `${prefix}-${Date.now()}-${randomBytes(4).toString("hex")}`;
}

function persistFinalizeReceipt(
	opts: FinalizeOptions,
	family: "validation" | "completion" | "review-failure" | "review-verdict",
	receipt: ReceiptEnvelope<unknown>,
): Promise<ReceiptIndexEntry | null> {
	if (opts.checks.writeReceipt) return opts.checks.writeReceipt(family, receipt);
	return writeReceiptImmutable(opts.root, opts.sessionId, family, receipt.receiptId, receipt);
}

/** Bound + whitespace-collapse assistant text into a redaction-safe digest summary (never a raw dump). */
function boundedAssistantSummary(text: string | null): string | null {
	if (!text) return null;
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length === 0) return null;
	return collapsed.length > 280 ? `${collapsed.slice(0, 280)}…` : collapsed;
}

export async function runFinalize(opts: FinalizeOptions): Promise<FinalizeResult> {
	if (opts.signal?.aborted) {
		return {
			completed: false,
			receiptPath: null,
			validation: [],
			commitHash: null,
			prUrl: null,
			issueArtifact: null,
			blockers: ["validation-unknown:cancelled"],
		};
	}
	if (opts.reviewOnly) return runReviewFinalize(opts);

	const now = () => new Date(opts.clock ? opts.clock() : Date.now()).toISOString();
	const blockers: string[] = [];
	const validation: FinalizeResult["validation"] = [];
	const validationReceiptIds: string[] = [];
	const canceled = (
		commit: string | null,
		artifact: { prUrl: string | null; issueArtifact: string | null },
	): FinalizeResult => ({
		completed: false,
		receiptPath: null,
		validation,
		commitHash: commit,
		prUrl: artifact.prUrl,
		issueArtifact: artifact.issueArtifact,
		blockers: ["validation-unknown:cancelled"],
	});

	const commit = await opts.checks.resolveCommit();
	if (opts.signal?.aborted) return canceled(commit, { prUrl: null, issueArtifact: null });
	const subject: ReceiptSubject = { workspace: opts.workspace, branch: opts.branch, head: commit, commit };

	// 1. Validation receipts.
	for (const spec of opts.validationCommands ?? []) {
		let run: ValidationRun;
		try {
			run = await opts.checks.runValidation(spec, opts.signal);
		} catch (caught) {
			if (caught instanceof ValidationObservationUncertainError) {
				blockers.push(`validation-unknown:${spec.name}`);
				break;
			}
			throw caught;
		}
		if (opts.signal?.aborted) return canceled(commit, { prUrl: null, issueArtifact: null });
		const evidence: ValidationEvidence = {
			command: spec.name,
			exactCommand: run.exactCommand,
			cwd: run.cwd,
			exitStatus: run.exitStatus,
			pass: run.pass,
			commitUnderTest: commit,
		};
		const receipt = buildReceipt<ValidationEvidence>({
			receiptId: receiptId("val"),
			sessionId: opts.sessionId,
			family: "validation",
			source: "finalizer",
			subject,
			evidence,
			createdAt: now(),
			valid: run.pass,
		});
		const entry = await persistFinalizeReceipt(opts, "validation", receipt);
		if (!entry) return canceled(commit, { prUrl: null, issueArtifact: null });
		const outcome = validateReceipt(receipt);
		validation.push({ name: spec.name, valid: outcome.valid, exitStatus: run.exitStatus });
		validationReceiptIds.push(receipt.receiptId);
		if (opts.signal?.aborted) return canceled(commit, { prUrl: null, issueArtifact: null });
		if (opts.requireTests && !outcome.valid) blockers.push(`validation-failed:${spec.name}`);
	}
	if (opts.requireTests && (opts.validationCommands?.length ?? 0) === 0) {
		blockers.push("validation-required-but-none-run");
	}
	const validationUnknown = blockers.some(blocker => blocker.startsWith("validation-unknown:"));

	let artifact: { prUrl: string | null; issueArtifact: string | null } = { prUrl: null, issueArtifact: null };
	if (!validationUnknown) {
		// 2. Commit on branch.
		if (opts.requireCommit) {
			if (!commit) blockers.push("missing-commit");
			else {
				const onBranch = await opts.checks.commitOnBranch(commit, opts.branch);
				if (opts.signal?.aborted) return canceled(commit, artifact);
				if (!onBranch) blockers.push("commit-not-on-branch");
			}
		}

		// 3. PR / issue artifact.
		artifact = await opts.checks.prOrIssue();
		if (opts.signal?.aborted) return canceled(commit, artifact);
		if (opts.requirePr && !artifact.prUrl && !artifact.issueArtifact) blockers.push("missing-pr-or-issue");
	}

	// B4: cross-validate the persisted validation receipts (validity + commit freshness) before completion.
	if (blockers.length === 0) {
		const persisted = await readReceiptIndex(opts.root, opts.sessionId, "validation");
		for (const id of validationReceiptIds) {
			const entry = persisted.find(e => e.receiptId === id);
			if (!entry) {
				blockers.push(`missing-validation-receipt:${id}`);
				continue;
			}
			const receipt = JSON.parse(await readFile(entry.path, "utf8")) as ReceiptEnvelope<ValidationEvidence>;
			if (!validateReceipt(receipt).valid) blockers.push(`validation-receipt-invalid:${id}`);
			else if (commit && receipt.evidence.commitUnderTest !== commit) blockers.push(`validation-stale-commit:${id}`);
		}
	}

	if (blockers.length > 0) {
		return {
			completed: false,
			receiptPath: null,
			validation,
			commitHash: commit,
			prUrl: artifact.prUrl,
			issueArtifact: artifact.issueArtifact,
			blockers,
		};
	}
	if (opts.signal?.aborted) return canceled(commit, artifact);

	// 4. Completion receipt + predicate.
	const completion: CompletionEvidence = {
		finalCommit: commit ?? "",
		branch: opts.branch,
		prUrl: artifact.prUrl,
		issueArtifact: artifact.issueArtifact,
		requiredValidationReceiptIds: validationReceiptIds,
		finalLifecycle: "completed",
		finalizedAt: now(),
		blockers: [],
	};
	const receipt = buildReceipt<CompletionEvidence>({
		receiptId: receiptId("done"),
		sessionId: opts.sessionId,
		family: "completion",
		source: "finalizer",
		subject,
		evidence: completion,
		createdAt: now(),
	});
	const outcome = validateReceipt(receipt);
	const entry = await persistFinalizeReceipt(opts, "completion", receipt);
	if (!entry) return canceled(commit, artifact);
	return {
		completed: outcome.valid,
		receiptPath: entry.path,
		validation,
		commitHash: commit,
		prUrl: artifact.prUrl,
		issueArtifact: artifact.issueArtifact,
		blockers: outcome.valid ? [] : outcome.reasons,
	};
}

/**
 * Review-only finalizer: produces a terminal verdict receipt (no implementation validation,
 * no commit/PR resolution) when a valid, autonomous verdict is supplied; otherwise writes a
 * durable, bounded `review-failure` receipt suitable for fallback routing.
 *
 * It never *resolves* PR/commit metadata from the live repo; the only PR reference attached is
 * the session's own declared review target (`prTarget`), so a review session cannot report an
 * unrelated PR resolved from the current checkout.
 *
 * `OWNER_CONFIRMATION_REQUIRED` is a valid verdict but is NOT an autonomous success: it is
 * recorded durably yet returns `completed: false` with an `owner-confirmation-required` blocker
 * so downstream routing escalates to a human instead of treating it as merge-ready.
 */
async function runReviewFinalize(opts: FinalizeOptions): Promise<FinalizeResult> {
	const now = () => new Date(opts.clock ? opts.clock() : Date.now()).toISOString();
	const prTarget = opts.prTarget ?? null;
	const subject: ReceiptSubject = { workspace: opts.workspace, branch: opts.branch, head: null, commit: null };
	const baseResult: Omit<FinalizeResult, "completed" | "receiptPath" | "verdict" | "blockers"> = {
		validation: [],
		commitHash: null,
		prUrl: null,
		issueArtifact: null,
	};
	if (opts.signal?.aborted) {
		return {
			...baseResult,
			completed: false,
			receiptPath: null,
			verdict: null,
			blockers: ["validation-unknown:cancelled"],
		};
	}

	// Explicit operator/loop verdict always wins. Only when none is supplied do we fall back to
	// extracting a closed-vocabulary verdict from the live RPC owner's final assistant text.
	const explicitProvided = opts.verdict != null;
	const explicitValid = isReviewVerdict(opts.verdict);
	const assistantText = typeof opts.assistantText === "string" ? opts.assistantText : null;
	const extracted = explicitProvided ? null : extractReviewVerdict(assistantText);
	const verdict: ReviewVerdict | null = explicitValid ? (opts.verdict as ReviewVerdict) : extracted;
	const verdictSource: "input" | "assistant" = explicitValid ? "input" : "assistant";

	if (!verdict) {
		const reason = explicitProvided ? "review-verdict-invalid" : "review-verdict-missing";
		const assistantDigest = assistantText ? sha256Hex(assistantText) : null;
		const assistantSummary = boundedAssistantSummary(assistantText);
		const failure: ReviewFailureEvidence = {
			reason,
			prTarget,
			failedAt: now(),
			fallback: "operator-or-omx-review",
			...(assistantDigest ? { assistantDigest } : {}),
			...(assistantSummary ? { assistantSummary } : {}),
		};
		const receipt = buildReceipt<ReviewFailureEvidence>({
			receiptId: receiptId("revfail"),
			sessionId: opts.sessionId,
			family: "review-failure",
			source: "finalizer",
			subject,
			evidence: failure,
			createdAt: now(),
		});
		const outcome = validateReceipt(receipt);
		const entry = await persistFinalizeReceipt(opts, "review-failure", receipt);
		if (!entry) {
			return {
				...baseResult,
				completed: false,
				receiptPath: null,
				verdict: null,
				blockers: ["validation-unknown:cancelled"],
			};
		}
		const blockers = outcome.valid ? [reason] : [reason, ...outcome.reasons];
		return { ...baseResult, completed: false, receiptPath: entry.path, verdict: null, blockers };
	}

	const assistantDigest = verdictSource === "assistant" && assistantText ? sha256Hex(assistantText) : null;
	const evidence: ReviewVerdictEvidence = {
		verdict,
		prTarget,
		finalizedAt: now(),
		summaryRef: typeof opts.prTarget === "string" ? `verdict:${verdict}@${opts.prTarget}` : `verdict:${verdict}`,
		verdictSource,
		...(assistantDigest ? { assistantDigest } : {}),
	};
	const receipt = buildReceipt<ReviewVerdictEvidence>({
		receiptId: receiptId("verdict"),
		sessionId: opts.sessionId,
		family: "review-verdict",
		source: "finalizer",
		subject,
		evidence,
		createdAt: now(),
	});
	const outcome = validateReceipt(receipt);
	const entry = await persistFinalizeReceipt(opts, "review-verdict", receipt);
	if (!entry) {
		return {
			...baseResult,
			completed: false,
			receiptPath: null,
			verdict: null,
			blockers: ["validation-unknown:cancelled"],
		};
	}
	// A confirmation-required verdict is recorded but never an autonomous success.
	const humanActionRequired = verdict === "OWNER_CONFIRMATION_REQUIRED";
	const completed = outcome.valid && !humanActionRequired;
	const blockers = !outcome.valid ? outcome.reasons : humanActionRequired ? ["owner-confirmation-required"] : [];
	return { ...baseResult, completed, receiptPath: entry.path, verdict, blockers };
}
function git(workspace: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, {
			env: projectSafeSpawnEnv(),
			cwd: workspace,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return null;
	}
}

/** Real checks: git for commit/branch, gh for PR, async Bun.spawn for validation commands. */
async function discardSpawnStream(stream: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
	if (!stream) return;
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done } = await reader.read();
			if (done) return;
		}
	} finally {
		reader.releaseLock();
	}
}

type ValidationProcessGroupIdentity = "verified" | "leader-absent" | "unverified";

function validationProcessGroupIdentity(
	proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
	startTime: string | undefined,
	probeProcess: (pid: number) => LinuxProcPidProbeResult,
): ValidationProcessGroupIdentity {
	if (process.platform !== "linux") return proc.exitCode === null ? "verified" : "unverified";
	const leader = probeProcess(proc.pid);
	if (leader.kind === "absent") return "leader-absent";
	if (leader.kind !== "live" || startTime === undefined || leader.startTime !== startTime) return "unverified";
	return "verified";
}

function validationProcessGroupHasRunningMembers(
	proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
	startTime: string | undefined,
	probeProcess: (pid: number) => LinuxProcPidProbeResult,
): boolean {
	const identity = validationProcessGroupIdentity(proc, startTime, probeProcess);
	if (identity === "unverified") {
		// We may prove that the group has disappeared, but a failed /proc identity
		// probe cannot authorize either signaling the group or declaring it clean.
		try {
			process.kill(-proc.pid, 0);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ESRCH") return false;
			if (code === "EPERM") return true;
			throw error;
		}
	}
	try {
		process.kill(-proc.pid, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code !== "EPERM") throw error;
	}
	if (process.platform !== "linux") return true;
	try {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			let stat: string;
			try {
				stat = readFileSync(`/proc/${entry}/stat`, "utf8");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "ESRCH") continue;
				return true;
			}
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			const state = fields[0] ?? "";
			if (Number(fields[2]) === proc.pid && state !== "Z" && state !== "X") return true;
		}
		return false;
	} catch {
		// Procfs is not available/readable; conservatively keep waiting for group exit.
		return true;
	}
}

async function waitForValidationProcessGroupExit(
	proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
	startTime: string | undefined,
	probeProcess: (pid: number) => LinuxProcPidProbeResult,
): Promise<void> {
	while (validationProcessGroupHasRunningMembers(proc, startTime, probeProcess)) await Bun.sleep(20);
}

function signalValidationProcess(
	proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
	signal: NodeJS.Signals,
	groupStartTime: string | undefined,
	probeProcess: (pid: number) => LinuxProcPidProbeResult,
): void {
	if (process.platform !== "win32" && Number.isSafeInteger(proc.pid) && proc.pid > 0) {
		if (validationProcessGroupIdentity(proc, groupStartTime, probeProcess) === "unverified") {
			// The Subprocess handle is exact authority for its direct child. Never
			// signal a numeric process group whose leader identity could not be proven.
			if (proc.exitCode === null) {
				try {
					proc.kill(signal);
				} catch {}
			}
			return;
		}
		try {
			// `detached: true` makes the validator the leader of its own POSIX session
			// and process group, so this also reaches shells and background children.
			process.kill(-proc.pid, signal);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
				// Still signal the exact child as a best effort; group liveness below
				// remains authoritative and shutdown will not proceed while it exists.
				try {
					proc.kill(signal);
				} catch {}
				return;
			}
		}
	}
	try {
		proc.kill(signal);
	} catch {
		// The exact child may already have exited; the exit promise is authoritative.
	}
}

async function terminateValidationProcess(
	proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
	groupStartTime: string | undefined,
	probeProcess: (pid: number) => LinuxProcPidProbeResult,
): Promise<void> {
	const hasProcessGroup = process.platform !== "win32" && Number.isSafeInteger(proc.pid) && proc.pid > 0;
	signalValidationProcess(proc, "SIGTERM", groupStartTime, probeProcess);
	if (hasProcessGroup) {
		const groupExit = waitForValidationProcessGroupExit(proc, groupStartTime, probeProcess);
		const exitedGracefully = await Promise.race([groupExit.then(() => true), Bun.sleep(250).then(() => false)]);
		if (!exitedGracefully) {
			signalValidationProcess(proc, "SIGKILL", groupStartTime, probeProcess);
			await groupExit;
		}
	} else {
		const exitedGracefully = await Promise.race([proc.exited.then(() => true), Bun.sleep(250).then(() => false)]);
		if (!exitedGracefully) signalValidationProcess(proc, "SIGKILL", groupStartTime, probeProcess);
	}
	await proc.exited;
}

export function defaultFinalizeChecks(
	workspace: string,
	probeProcess: (pid: number) => LinuxProcPidProbeResult = probeLinuxProcPidSync,
): FinalizeChecks {
	return {
		async runValidation(spec, signal) {
			if (signal?.aborted) throw new ValidationObservationUncertainError(spec.command, workspace, signal.reason);
			// Same preflight as BashTool: refuse before spawn so a plan command cannot type into this pane.
			const injection = await checkTmuxSelfInjection(spec.command, {
				env: process.env,
				cwd: workspace,
				executionEnv: process.env,
			});
			if (signal?.aborted) throw new ValidationObservationUncertainError(spec.command, workspace, signal.reason);
			if (injection.block) {
				return { exactCommand: spec.command, cwd: workspace, exitStatus: 1, pass: false };
			}
			let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
			try {
				proc = Bun.spawn(["bash", "-lc", spec.command], {
					cwd: workspace,
					env: omitProjectShellStartupEnv(filterProcessEnv(Bun.env)),
					stdout: "pipe",
					stderr: "pipe",
					stdin: "ignore",
					detached: true,
				});
			} catch {
				return { exactCommand: spec.command, cwd: workspace, exitStatus: 1, pass: false };
			}
			const spawnLeader =
				process.platform === "linux" && Number.isSafeInteger(proc.pid) && proc.pid > 0
					? probeProcess(proc.pid)
					: undefined;
			const groupStartTime = spawnLeader?.kind === "live" ? spawnLeader.startTime : undefined;
			const stdout = discardSpawnStream(proc.stdout);
			const stderr = discardSpawnStream(proc.stderr);
			const exited = proc.exited;
			let abortListener: (() => void) | undefined;
			const aborted = new Promise<never>((_resolve, reject) => {
				if (!signal) return;
				abortListener = () => reject(signal.reason ?? new Error("validation_aborted"));
				if (signal.aborted) abortListener();
				else signal.addEventListener("abort", abortListener, { once: true });
			});
			try {
				await Promise.race([Promise.all([stdout, stderr, exited]), aborted]);
			} catch (cause) {
				try {
					await terminateValidationProcess(proc, groupStartTime, probeProcess);
				} catch (cleanupError) {
					throw new Error("validation_process_cleanup_failed", {
						cause: new AggregateError([cause, cleanupError]),
					});
				}
				await Promise.allSettled([stdout, stderr, exited]);
				throw new ValidationObservationUncertainError(spec.command, workspace, cause);
			} finally {
				if (abortListener) signal?.removeEventListener("abort", abortListener);
			}
			const exitStatus = proc.exitCode ?? 1;
			return { exactCommand: spec.command, cwd: workspace, exitStatus, pass: exitStatus === 0 };
		},
		async resolveCommit() {
			return git(workspace, ["rev-parse", "HEAD"]);
		},
		async commitOnBranch(commit, branch) {
			const merged = git(workspace, ["branch", "--contains", commit, "--format=%(refname:short)"]);
			if (!merged) return false;
			return merged.split("\n").some(b => b.trim() === branch);
		},
		async prOrIssue() {
			try {
				const out = execFileSync("gh", ["pr", "view", "--json", "url", "-q", ".url"], {
					env: ghSpawnEnv(),
					cwd: workspace,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
				return { prUrl: out || null, issueArtifact: null };
			} catch {
				return { prUrl: null, issueArtifact: null };
			}
		},
	};
}
