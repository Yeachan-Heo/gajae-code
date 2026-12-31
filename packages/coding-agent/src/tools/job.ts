import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { Component } from "@gajae-code/tui";
import { Text } from "@gajae-code/tui";
import { prompt } from "@gajae-code/utils";
import * as z from "zod/v4";
import { type AsyncJob, AsyncJobManager, type FoldReason, isBackgroundJobSupportEnabled, jobElapsedMs } from "../async";
import { withoutOutputNotice } from "../async/result-formatting";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import jobDescription from "../prompts/tools/job.md" with { type: "text" };
import { lookupOwnedRegistration, unregisterOwnedRegistration } from "../session/terminal-abort";
import { Ellipsis, Hasher, type RenderCache, renderStatusLine, renderTreeList, truncateToWidth } from "../tui";
import type { ToolSession } from "./index";
import {
	formatBadge,
	formatDuration,
	formatEmptyMessage,
	formatStatusIcon,
	getPreviewLines,
	PREVIEW_LIMITS,
	replaceTabs,
	type ToolUIColor,
	type ToolUIStatus,
} from "./render-utils";
import { ToolError } from "./tool-errors";

const jobSchema = z.object({
	poll: z.array(z.string()).optional().describe("job ids to wait for"),
	cancel: z.array(z.string()).optional().describe("job ids to cancel"),
	list: z.boolean().optional().describe("snapshot all jobs"),
	tail: z.array(z.string()).optional().describe("job ids whose retained output should be shown without waiting"),
});

type JobParams = z.infer<typeof jobSchema>;

const WAIT_DURATION_MS: Record<string, number> = {
	"5s": 5_000,
	"10s": 10_000,
	"30s": 30_000,
	"1m": 60_000,
	"5m": 5 * 60_000,
};

function parseWaitDurationMs(value: string | undefined): number {
	return (value ? WAIT_DURATION_MS[value] : undefined) ?? WAIT_DURATION_MS["30s"];
}

/** Model-facing line appended when a user steer ends a `poll` wait early. */
function jobAwaitInterruptedLine(jobIds: string[]): string {
	const names = jobIds.map(id => `\`${id}\``).join(", ");
	const plural = jobIds.length !== 1;
	return `Job await interrupted by a new user message; ${names} ${plural ? "keep" : "keeps"} running and ${plural ? "their results" : "its result"} will be delivered automatically on completion. Handle the user message next; do not re-poll first.`;
}

interface JobSnapshot {
	id: string;
	type: "bash" | "task";
	// Mirrors the manager's job statuses, including "paused": a folded subagent
	// stays listed and resumable, so its snapshot is paused rather than terminal.
	status: "running" | "paused" | "completed" | "failed" | "cancelled";
	label: string;
	durationMs: number;
	/** Present when the job was folded out of a foreground wait. */
	foldReason?: FoldReason;
	resultText?: string;
	errorText?: string;
}

/** Terminal statuses are the ones a consumer may treat as finished work. */
function isTerminalJobStatus(status: JobSnapshot["status"]): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

type CancelStatus = "cancelled" | "not_found" | "already_completed" | "already_cancelled";

interface CancelOutcome {
	id: string;
	status: CancelStatus;
	message: string;
}

export interface JobOutputTail {
	id: string;
	status: AsyncJob["status"];
	text: string;
	startOffset: number;
	nextOffset: number;
	truncated: boolean;
}

export interface JobToolDetails {
	jobs: JobSnapshot[];
	cancelled?: { id: string; status: CancelStatus }[];
	output?: JobOutputTail[];
}

export class JobTool implements AgentTool<typeof jobSchema, JobToolDetails> {
	readonly name = "job";
	readonly label = "Job";
	readonly summary = "Manage long-running background jobs (async bash/python)";
	readonly description: string;
	readonly parameters = jobSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(jobDescription);
	}

	static createIf(session: ToolSession): JobTool | null {
		if (!isBackgroundJobSupportEnabled(session.settings)) return null;
		return new JobTool(session);
	}

	async execute(
		_toolCallId: string,
		params: JobParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<JobToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<JobToolDetails>> {
		const manager =
			this.session.getAsyncJobManager?.() ??
			AsyncJobManager.forEndpoint(
				this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? undefined,
			) ??
			AsyncJobManager.instance();
		if (!manager) {
			return {
				content: [{ type: "text", text: "Async execution is disabled; no background jobs are available." }],
				details: { jobs: [] },
			};
		}

		// Scope every visible operation to the calling agent. Tests / SDK
		// consumers without an agent id see everything (legacy behavior).
		const ownerId = this.session.getAgentId?.() ?? undefined;
		const ownerFilter = ownerId ? { ownerId } : undefined;
		// Pin every requested job generation before cancel/wait so a same-ID
		// successor (including one reused by the same owner) can never mix its
		// snapshot, tail output, delivery acknowledgment, or registration into
		// this response.
		const tailJobs = this.#captureOwnedJobs(manager, params.tail ?? [], ownerId);
		const tailTargets = tailJobs.map(job => ({ id: job.id, generation: job.generation }));

		// `list` is a read-only snapshot mode. Replaces the legacy `jobs://` URL.
		if (params.list) {
			if (params.cancel?.length || params.poll?.length) {
				throw new ToolError("`list` cannot be combined with `poll` or `cancel`.");
			}
			return this.#buildResult(
				manager,
				manager.getAllJobs(ownerFilter),
				[],
				this.#readOutputTails(manager, tailTargets, ownerFilter),
			);
		}

		if (params.tail?.length && !params.poll?.length && !params.cancel?.length) {
			return this.#buildResult(manager, tailJobs, [], this.#readOutputTails(manager, tailTargets, ownerFilter));
		}

		const cancelIds = params.cancel ?? [];
		const requestedPollIds = params.poll;
		const cancelJobs = this.#captureOwnedJobs(manager, cancelIds, ownerId);
		const pollJobs = requestedPollIds ? this.#captureOwnedJobs(manager, requestedPollIds, ownerId) : undefined;
		const cancelOutcomes: CancelOutcome[] = [];
		const admitted = new Map(cancelJobs.map(job => [job.id, job.generation]));
		for (const id of cancelIds) {
			const existing = manager.getJob(id);
			if (!existing || (ownerId && existing.ownerId !== ownerId)) {
				const tombstone = manager.purgeMonitorTombstone(id, ownerFilter);
				cancelOutcomes.push(
					tombstone.found
						? {
								id,
								status: tombstone.status === "cancelled" ? "already_cancelled" : "already_completed",
								message: `Monitor job ${id} already gone; purged queued notifications.`,
							}
						: { id, status: "not_found", message: `Background job not found: ${id}` },
				);
				continue;
			}
			// Cancelling an earlier job can synchronously register another one. Only
			// cancel the exact generation admitted at entry, never a successor.
			if (existing.generation !== admitted.get(id)) {
				cancelOutcomes.push({ id, status: "not_found", message: `Background job not found: ${id}` });
				continue;
			}
			if (existing.status !== "running") {
				if (existing.metadata?.monitor) manager.purgeMonitorTombstone(id, ownerFilter);
				cancelOutcomes.push({
					id,
					status: "already_completed",
					message: `Background job ${id} is already ${existing.status}.`,
				});
				continue;
			}
			const cancelled = manager.cancel(id, ownerFilter);
			cancelOutcomes.push(
				cancelled
					? { id, status: "cancelled", message: `Cancelled background job ${id}.` }
					: { id, status: "already_completed", message: `Background job ${id} is already completed.` },
			);
		}

		// If only `cancel` was provided (no `poll`), don't wait \u2014 return immediately.
		const shouldPoll = requestedPollIds !== undefined || cancelIds.length === 0;

		if (!shouldPoll) {
			return this.#buildResult(
				manager,
				cancelJobs,
				cancelOutcomes,
				this.#readOutputTails(manager, tailTargets, ownerFilter),
			);
		}

		// Resolve which jobs to watch.
		// - If `poll` was passed explicitly, watch exactly those captured before cancel.
		// - If `poll` was omitted (and so was `cancel`), default to all running jobs.
		const jobsToWatch = requestedPollIds ? (pollJobs ?? []) : manager.getRunningJobs(ownerFilter);

		if (jobsToWatch.length === 0) {
			if (cancelOutcomes.length > 0) {
				return this.#buildResult(
					manager,
					cancelJobs,
					cancelOutcomes,
					this.#readOutputTails(manager, tailTargets, ownerFilter),
				);
			}
			const message = requestedPollIds?.length
				? `No matching jobs found for IDs: ${requestedPollIds.join(", ")}`
				: "No running background jobs to wait for.";
			return {
				content: [{ type: "text", text: message }],
				details: { jobs: [] },
			};
		}

		// If all watched jobs are already done, build immediate result.
		const runningJobs = jobsToWatch.filter(j => j.status === "running");
		if (runningJobs.length === 0) {
			return this.#buildResult(
				manager,
				[...cancelJobs, ...jobsToWatch],
				cancelOutcomes,
				this.#readOutputTails(manager, tailTargets, ownerFilter),
			);
		}

		// Wait until at least one running job finishes, the wait duration elapses, or the call is aborted.
		const racePromises: Promise<unknown>[] = runningJobs.map(j => j.promise);
		const waitMs = parseWaitDurationMs(this.session.settings.get("async.pollWaitDuration"));
		const { promise: timeoutPromise, resolve: timeoutResolve } = Promise.withResolvers<void>();
		const timeoutHandle = setTimeout(() => timeoutResolve(), waitMs);
		racePromises.push(timeoutPromise);

		const watchedJobIds = runningJobs.map(job => job.id);
		manager.watchJobs(watchedJobIds);

		const allTrackedJobs = [...cancelJobs, ...jobsToWatch];

		const PROGRESS_INTERVAL_MS = 500;
		const emitProgress = () => {
			if (!onUpdate) return;
			const snapshot = this.#snapshotJobs(manager, allTrackedJobs);
			onUpdate({
				content: [{ type: "text", text: "" }],
				details: {
					jobs: snapshot,
					...(cancelOutcomes.length
						? { cancelled: cancelOutcomes.map(({ id, status }) => ({ id, status })) }
						: {}),
				},
			});
		};
		const { promise: progressError, reject: rejectProgress } = Promise.withResolvers<never>();
		racePromises.push(progressError);
		let progressTimer: Timer | undefined;

		// A busy user message must not sit behind this observation window: end
		// the wait so the tool boundary handles the message next, while every
		// watched job keeps running and still delivers its result on completion
		// (`subagent await` parity). Interrupts on steering arrivals (steer mode)
		// or follow-up queue additions (queue mode). Nothing is folded: the jobs
		// are already in the background, so no grace window applies.
		const steeringWaitAbort = new AbortController();
		const followUpWaitAbort = new AbortController();
		const steered = this.session.waitForUserSteering?.(steeringWaitAbort.signal).then(() => "steered" as const);
		const queued = this.session.waitForFollowUpQueued?.(followUpWaitAbort.signal).then(() => "steered" as const);
		const { promise: abortPromise, resolve: abortResolve } = Promise.withResolvers<void>();
		const onAbort = () => abortResolve();
		let waitOutcome: "settled" | "steered";
		try {
			progressTimer = onUpdate
				? setInterval(() => {
						try {
							emitProgress();
						} catch (error) {
							rejectProgress(error);
						}
					}, PROGRESS_INTERVAL_MS)
				: undefined;
			emitProgress();
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			const steerSignals: Promise<"steered">[] = [];
			if (steered) steerSignals.push(steered);
			if (queued) steerSignals.push(queued);
			waitOutcome = await Promise.race([
				Promise.race([...racePromises, abortPromise]).then(() => "settled" as const),
				...steerSignals,
			]);
		} finally {
			steeringWaitAbort.abort();
			followUpWaitAbort.abort();
			signal?.removeEventListener("abort", onAbort);
			manager.unwatchJobs(watchedJobIds);
			clearTimeout(timeoutHandle);
			if (progressTimer) clearInterval(progressTimer);
		}

		const result = this.#buildResult(
			manager,
			allTrackedJobs,
			cancelOutcomes,
			this.#readOutputTails(manager, tailTargets, ownerFilter),
		);
		if (waitOutcome !== "steered") return result;
		const stillRunning = (result.details?.jobs ?? []).filter(job => job.status === "running").map(job => job.id);
		if (stillRunning.length === 0) return result;
		const existingText = result.content.find(block => block.type === "text")?.text ?? "";
		return {
			...result,
			content: [{ type: "text", text: `${existingText}\n\n${jobAwaitInterruptedLine(stillRunning)}`.trim() }],
		};
	}

	/**
	 * Capture job records for the requested ids at the current call boundary.
	 * Drops missing ids and ids owned by other agents, so cross-agent inspection
	 * via the `job` tool is impossible. The returned records carry the exact
	 * generation that later snapshot, tail, delivery, and registration checks
	 * must match.
	 */
	#captureOwnedJobs(manager: AsyncJobManager, ids: string[], ownerId: string | undefined): AsyncJob[] {
		const out: AsyncJob[] = [];
		const seen = new Set<string>();
		for (const raw of ids) {
			const id = raw.trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const job = manager.getJob(id);
			if (!job) continue;
			if (ownerId && job.ownerId !== ownerId) continue;
			out.push(job);
		}
		return out;
	}

	#readOutputTails(
		manager: AsyncJobManager,
		targets: ReadonlyArray<{ id: string; generation: string }>,
		ownerFilter: { ownerId: string } | undefined,
	): JobOutputTail[] {
		if (!targets.length) return [];
		const out: JobOutputTail[] = [];
		for (const target of targets) {
			const slice = manager.readOutputSince(target.id, 0, ownerFilter, target.generation);
			if (!slice) continue;
			out.push({
				id: slice.jobId,
				status: slice.status,
				text: slice.text,
				startOffset: slice.startOffset,
				nextOffset: slice.nextOffset,
				truncated: slice.truncated,
			});
		}
		return out;
	}

	#isSameJob(current: AsyncJob | undefined, expected: AsyncJob): current is AsyncJob {
		return (
			current !== undefined && current.ownerId === expected.ownerId && current.generation === expected.generation
		);
	}

	#snapshotJob(manager: AsyncJobManager, captured: AsyncJob, current: AsyncJob | undefined, now: number): JobSnapshot {
		const latest = current ?? captured;
		// A job that outlived its artifact-owning endpoint keeps its raw output,
		// but generated references to the previous session's artifacts become
		// portable notices. Restored rollback jobs stay current and keep theirs.
		const portable = !manager.isCurrentEndpointJob(latest, this.session.getArtifactOwnerToken?.());
		const resultText =
			latest.resultText && portable ? withoutOutputNotice(latest, latest.resultText) : latest.resultText;
		const errorText = latest.errorText && portable ? withoutOutputNotice(latest, latest.errorText) : latest.errorText;
		return {
			id: latest.id,
			type: latest.type,
			status: latest.status as JobSnapshot["status"],
			label: latest.label,
			durationMs: jobElapsedMs(latest, now),
			...(current?.metadata?.foldReason ? { foldReason: current.metadata.foldReason } : {}),
			...(resultText ? { resultText } : {}),
			...(errorText ? { errorText } : {}),
		};
	}

	#snapshotJobs(manager: AsyncJobManager, jobs: AsyncJob[]): JobSnapshot[] {
		const now = Date.now();
		const snapshots: JobSnapshot[] = [];
		for (const job of jobs) {
			const current = manager.getJob(job.id);
			// A same-ID foreign successor or a reused generation is not the job this
			// call captured; never project it through this snapshot.
			if (current !== undefined && !this.#isSameJob(current, job)) continue;
			snapshots.push(this.#snapshotJob(manager, job, current, now));
		}
		return snapshots;
	}

	#buildResult(
		manager: AsyncJobManager,
		jobs: AsyncJob[],
		cancelOutcomes: CancelOutcome[],
		outputTails: JobOutputTail[] = [],
	): AgentToolResult<JobToolDetails> {
		// Deduplicate by id (cancelled jobs may also appear in the watched set).
		const seen = new Set<string>();
		const uniqueJobs = jobs.filter(j => {
			if (seen.has(j.id)) return false;
			seen.add(j.id);
			return true;
		});
		const now = Date.now();
		const jobResults: JobSnapshot[] = [];
		const exactTerminalJobs: AsyncJob[] = [];
		for (const job of uniqueJobs) {
			const current = manager.getJob(job.id);
			if (current !== undefined && !this.#isSameJob(current, job)) continue;
			jobResults.push(this.#snapshotJob(manager, job, current, now));
			// Only an exact current terminal generation is safe to acknowledge and
			// retire: a same-ID successor (foreign or same owner) owns its own
			// delivery and registration tuple.
			if (this.#isSameJob(current, job) && isTerminalJobStatus(current.status)) {
				exactTerminalJobs.push(current);
			}
		}

		// Only COMPLETED/FAILED/CANCELLED jobs are terminal for ownership
		// retirement: a paused subagent is not quiescent (settleOwnedWork
		// cancels paused jobs before it can claim stopped_owned), so its
		// ownership tuple must stay registered until it is actually cancelled
		// — otherwise a scope:"owned" abort could find an empty causal set and
		// report stopped_owned while the job remains visibly paused (review
		// thread P2).
		const terminalJobs = jobResults.filter(j => isTerminalJobStatus(j.status));
		const acknowledged = exactTerminalJobs.map(job => ({ id: job.id, generation: job.generation }));
		if (acknowledged.length > 0) manager.acknowledgeDeliveries(acknowledged);
		// A terminal job whose deliveries were just acknowledged is
		// synchronously consumed: its owned registration is settled and must
		// not occupy the registry, otherwise the retained-policy tombstone
		// treats it as a live policy occupant forever and its FIFO fallback can
		// evict a genuinely running job's policy (review thread P2).
		for (const job of exactTerminalJobs) {
			// The endpoint disambiguates concurrent sessions' same job ids (review P1).
			const registration = lookupOwnedRegistration(
				job.id,
				job.generation,
				this.session.getAsyncEndpointId?.() ?? this.session.getSessionId?.() ?? "local",
			);
			if (registration) unregisterOwnedRegistration(registration);
		}

		const runningJobs = jobResults.filter(j => j.status === "running");
		// Paused work (a folded or queued-resume subagent) and any status this build
		// does not know are non-terminal: reporting them under ## Completed would
		// tell consumers that resumable work finished.
		const waitingJobs = jobResults.filter(j => !isTerminalJobStatus(j.status) && j.status !== "running");

		const lines: string[] = [];

		if (cancelOutcomes.length > 0) {
			lines.push(`## Cancelled (${cancelOutcomes.length})\n`);
			for (const o of cancelOutcomes) lines.push(`- ${o.message}`);
			lines.push("");
		}

		if (terminalJobs.length > 0) {
			lines.push(`## Completed (${terminalJobs.length})\n`);
			for (const j of terminalJobs) {
				lines.push(`### ${j.id} [${j.type}] — ${j.status}`);
				lines.push(`Label: ${j.label}`);
				if (j.resultText) {
					lines.push("```", j.resultText, "```");
				}
				if (j.errorText) {
					lines.push(`Error: ${j.errorText}`);
				}
				lines.push("");
			}
		}

		if (runningJobs.length > 0) {
			lines.push(`## Still Running (${runningJobs.length})\n`);
			for (const j of runningJobs) {
				lines.push(`- \`${j.id}\` [${j.type}] — ${j.label}`);
			}
		}

		if (waitingJobs.length > 0) {
			lines.push(`## Waiting (${waitingJobs.length})\n`);
			for (const j of waitingJobs) {
				lines.push(`- \`${j.id}\` [${j.type}] — ${j.label} (${j.status})`);
			}
		}

		if (outputTails.length > 0) {
			lines.push("", `## Retained Output (${outputTails.length})\n`);
			for (const tail of outputTails) {
				lines.push(`### ${tail.id} — ${tail.status}`);
				if (tail.truncated) lines.push(`(showing retained tail from byte ${tail.startOffset})`);
				lines.push("```", tail.text || "(no retained output yet)", "```", `cursor: ${tail.nextOffset}`, "");
			}
		}

		return {
			content: [{ type: "text", text: lines.join("\n").trimEnd() }],
			details: {
				jobs: jobResults,
				...(cancelOutcomes.length ? { cancelled: cancelOutcomes.map(({ id, status }) => ({ id, status })) } : {}),
				...(outputTails.length ? { output: outputTails } : {}),
			},
		};
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface JobRenderArgs {
	poll?: string[];
	cancel?: string[];
	tail?: string[];
}

const COLLAPSED_LIST_LIMIT = PREVIEW_LIMITS.COLLAPSED_ITEMS;
const LABEL_MAX_WIDTH = 60;
const PREVIEW_LINES_COLLAPSED = 1;
const PREVIEW_LINES_EXPANDED = 4;
const LABEL_LINES_COLLAPSED = 1;
const LABEL_LINES_EXPANDED = 3;
const PREVIEW_LINE_WIDTH = 80;

function statusToIcon(status: JobSnapshot["status"]): ToolUIStatus {
	switch (status) {
		case "completed":
			return "success";
		case "failed":
			return "error";
		case "cancelled":
			return "aborted";
		case "running":
			return "running";
		case "paused":
			return "pending";
		// Snapshot details are read back from persisted sessions, so a status this
		// build does not know must still render instead of dropping the component.
		default:
			return "pending";
	}
}

function statusToColor(status: JobSnapshot["status"]): ToolUIColor {
	switch (status) {
		case "completed":
			return "success";
		case "failed":
			return "error";
		case "cancelled":
			return "warning";
		case "running":
			return "accent";
		case "paused":
			return "muted";
		// Never fall through to undefined: theme.fg() throws on an undefined color
		// and would take the whole job list render down with it.
		default:
			return "muted";
	}
}

function describeTarget(args: JobRenderArgs | undefined): string {
	const poll = args?.poll ?? [];
	const cancel = args?.cancel ?? [];
	const tail = args?.tail ?? [];
	const parts: string[] = [];
	if (cancel.length > 0) {
		parts.push(cancel.length === 1 ? `cancel ${cancel[0]}` : `cancel ${cancel.length} jobs`);
	}
	if (poll.length > 0) {
		parts.push(poll.length === 1 ? `poll ${poll[0]}` : `poll ${poll.length} jobs`);
	}
	if (tail.length > 0) {
		parts.push(tail.length === 1 ? `tail ${tail[0]}` : `tail ${tail.length} jobs`);
	}
	if (parts.length === 0) return "all running jobs";
	return parts.join(", ");
}

export const jobToolRenderer = {
	inline: true,

	renderCall(args: JobRenderArgs, _options: RenderResultOptions, uiTheme: Theme): Component {
		const text = renderStatusLine({ icon: "pending", title: "Job", description: describeTarget(args) }, uiTheme);
		return new Text(text, 0, 0);
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: JobToolDetails; isError?: boolean },
		options: RenderResultOptions,
		uiTheme: Theme,
		args?: JobRenderArgs,
	): Component {
		const jobs = result.details?.jobs ?? [];

		if (jobs.length === 0) {
			const fallback = result.content?.find(c => c.type === "text")?.text || "No jobs to process";
			const header = renderStatusLine({ icon: "warning", title: "Job", description: describeTarget(args) }, uiTheme);
			return new Text([header, formatEmptyMessage(fallback, uiTheme)].join("\n"), 0, 0);
		}

		const counts: Record<JobSnapshot["status"], number> = {
			running: 0,
			paused: 0,
			completed: 0,
			failed: 0,
			cancelled: 0,
		};
		// Snapshots are read back from persisted sessions, so a status this build
		// does not know must stay out of the typed counts instead of becoming NaN.
		let unknownStatusCount = 0;
		for (const job of jobs) {
			if (job.status in counts) counts[job.status] += 1;
			else unknownStatusCount += 1;
		}

		const meta: string[] = [];
		if (counts.completed > 0) meta.push(uiTheme.fg("success", `${counts.completed} done`));
		if (counts.failed > 0) meta.push(uiTheme.fg("error", `${counts.failed} failed`));
		if (counts.cancelled > 0) meta.push(uiTheme.fg("warning", `${counts.cancelled} cancelled`));
		if (counts.paused > 0) meta.push(uiTheme.fg("muted", `${counts.paused} paused`));
		if (counts.running > 0) meta.push(uiTheme.fg("accent", `${counts.running} running`));
		if (unknownStatusCount > 0) meta.push(uiTheme.fg("muted", `${unknownStatusCount} unknown`));

		// Paused and unknown-status rows are unsettled work: reporting success and a
		// "settled" description for a resumable snapshot would contradict the rows.
		const pendingCount = counts.running + counts.paused + unknownStatusCount;
		const headerIcon: ToolUIStatus = counts.failed > 0 ? "warning" : pendingCount > 0 ? "info" : "success";
		const description =
			pendingCount > 0
				? `waiting on ${pendingCount} of ${jobs.length}`
				: `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"} settled`;

		const header = renderStatusLine(
			{
				icon: headerIcon,
				spinnerFrame: counts.running > 0 ? options.spinnerFrame : undefined,
				title: "Job",
				description,
				meta,
			},
			uiTheme,
		);

		// Sort: running first (so user sees what's still pending), then paused, then
		// failed, then completed/cancelled.
		const statusOrder: Record<JobSnapshot["status"], number> = {
			running: 0,
			paused: 1,
			failed: 2,
			cancelled: 3,
			completed: 4,
		};
		const statusRank = (status: JobSnapshot["status"]): number => statusOrder[status] ?? Number.MAX_SAFE_INTEGER;
		const sortedJobs = [...jobs].sort((a, b) => {
			const diff = statusRank(a.status) - statusRank(b.status);
			if (diff !== 0) return diff;
			return b.durationMs - a.durationMs;
		});

		let cached: RenderCache | undefined;
		return {
			render(width: number): string[] {
				const expanded = options.expanded;
				const spinnerFrame = options.spinnerFrame ?? 0;
				const key = new Hasher().bool(expanded).u32(width).u32(spinnerFrame).digest();
				if (cached?.key === key) return cached.lines;

				const itemLines = renderTreeList<JobSnapshot>(
					{
						items: sortedJobs,
						expanded,
						maxCollapsed: COLLAPSED_LIST_LIMIT,
						itemType: "job",
						renderItem: job => {
							const lines: string[] = [];
							const icon = formatStatusIcon(
								statusToIcon(job.status),
								uiTheme,
								job.status === "running" ? options.spinnerFrame : undefined,
							);
							const typeBadge = formatBadge(job.type, statusToColor(job.status), uiTheme);
							const idText = uiTheme.fg("muted", job.id);
							const rawLabelLines = (job.label || "(no label)").split(/\r?\n/);
							const maxLabelLines = expanded ? LABEL_LINES_EXPANDED : LABEL_LINES_COLLAPSED;
							const visibleLabelLines = rawLabelLines
								.slice(0, maxLabelLines)
								.map(l => truncateToWidth(replaceTabs(l), LABEL_MAX_WIDTH, Ellipsis.Unicode));
							if (rawLabelLines.length > maxLabelLines && visibleLabelLines.length > 0) {
								const last = visibleLabelLines[visibleLabelLines.length - 1]!;
								visibleLabelLines[visibleLabelLines.length - 1] = `${last} …`;
							}
							const durationText = uiTheme.fg("dim", formatDuration(job.durationMs));
							const headLabel = uiTheme.fg("toolOutput", visibleLabelLines[0] ?? "");
							lines.push(`${icon} ${idText} ${typeBadge} ${headLabel} ${durationText}`);
							for (let i = 1; i < visibleLabelLines.length; i++) {
								lines.push(`  ${uiTheme.fg("toolOutput", visibleLabelLines[i]!)}`);
							}

							const preview = job.errorText?.trim() || job.resultText?.trim();
							if (preview) {
								const maxLines = expanded ? PREVIEW_LINES_EXPANDED : PREVIEW_LINES_COLLAPSED;
								const previewLines = getPreviewLines(preview, maxLines, PREVIEW_LINE_WIDTH, Ellipsis.Unicode);
								const tone = job.errorText ? "error" : "dim";
								for (const pl of previewLines) {
									lines.push(`  ${uiTheme.fg(tone, pl)}`);
								}
							}
							return lines;
						},
					},
					uiTheme,
				);

				const all = [header, ...itemLines].map(l => truncateToWidth(l, width, Ellipsis.Unicode));
				cached = { key, lines: all };
				return all;
			},
			invalidate() {
				cached = undefined;
			},
		};
	},

	mergeCallAndResult: true,
};
