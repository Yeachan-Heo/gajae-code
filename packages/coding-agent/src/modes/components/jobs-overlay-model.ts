/**
 * Pure model helpers for the jobs overlay.
 *
 * Kept free of UI/Component dependencies so the grouping/ordering and
 * detail-formatting logic is unit-testable. The selector controller wires these
 * SelectItem lists into nested SelectLists (list -> detail -> confirm).
 */
import type { SelectItem } from "@gajae-code/tui";
import { replaceTabs, shortenPath, TRUNCATE_LENGTHS, truncateToWidth } from "../../tools/render-utils";
import type { JobsSnapshot } from "../jobs-observer";
import { sanitizeStatusText } from "../shared";

export type JobRefKind = "monitor" | "cron" | "folded" | "job";

export interface JobRef {
	kind: JobRefKind;
	id: string;
	generation?: string;
}

function encodeJobRefPart(value: string): string {
	return encodeURIComponent(value);
}

function decodeJobRefPart(value: string): string | undefined {
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
}

function displayText(text: string, max: number = TRUNCATE_LENGTHS.CONTENT): string {
	const sanitized = shortenPath(replaceTabs(sanitizeStatusText(text)));
	return truncateToWidth(sanitized, max);
}

function preview(text: string, max: number = TRUNCATE_LENGTHS.TITLE): string {
	return displayText(text, max);
}

function snapshotJobKey(id: string, generation: string | undefined): string {
	return `${id}\u0000${generation ?? ""}`;
}

/** Compact relative time, e.g. "in 5m", "2m ago", "now". */
export function formatRelative(targetMs: number | undefined, nowMs = Date.now()): string {
	if (targetMs === undefined) return "—";
	const deltaMs = targetMs - nowMs;
	const abs = Math.abs(deltaMs);
	const mins = Math.round(abs / 60_000);
	if (mins < 1) return "now";
	const unit = mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}m`;
	return deltaMs >= 0 ? `in ${unit}` : `${unit} ago`;
}

/** Parse a list item value back into a job reference. */
export function parseJobRef(value: string): JobRef | null {
	const sep = value.indexOf(":");
	if (sep === -1) return null;
	const kind = value.slice(0, sep);
	const id = value.slice(sep + 1);
	if ((kind === "monitor" || kind === "cron") && id.length > 0) {
		return { kind, id };
	}
	if (kind === "folded" || kind === "job") {
		const generationSep = id.indexOf(":");
		if (generationSep > 0 && generationSep < id.length - 1) {
			const decodedId = decodeJobRefPart(id.slice(0, generationSep));
			const generation = decodeJobRefPart(id.slice(generationSep + 1));
			if (decodedId && generation) return { kind, id: decodedId, generation };
		}
	}
	return null;
}

/**
 * Build the grouped jobs list: monitors first (newest-first), then crons
 * (newest-first), then read-only folded and ordinary retained jobs. Each async
 * generation appears once, even when it is represented by multiple projections.
 */
export interface JobsListOptions {
	/** Session-backed Task and hosted-turn observation jobs belong to Sessions, not Jobs. */
	includeSessionBacked?: boolean;
}

export function isJobFailure(job: { status?: string; deliveryState?: string }): boolean {
	return job.status === "failed" || job.deliveryState === "failed-visible";
}

export function buildJobsListItems(snapshot: JobsSnapshot, options: JobsListOptions = {}): SelectItem[] {
	const includeSessionBacked = options.includeSessionBacked !== false;
	const includeJob = (job: { kind: string; status?: string; deliveryState?: string }) =>
		includeSessionBacked || job.kind !== "task" || isJobFailure(job);
	const items: SelectItem[] = [];
	const foldedJobs = (snapshot.foldedJobs ?? []).filter(includeJob);
	const foldedKeys = new Set(foldedJobs.map(job => snapshotJobKey(job.id, job.generation)));
	for (const monitor of snapshot.monitors) {
		// A monitor can also be backgrounded; render it only in the folded section
		// so a public job state has exactly one row.
		if (monitor.backgrounded || foldedKeys.has(snapshotJobKey(monitor.id, monitor.generation))) continue;
		items.push({
			value: `monitor:${monitor.id}`,
			label: `monitor · ${preview(monitor.label, TRUNCATE_LENGTHS.SHORT)}`,
			description: displayText(monitor.status, TRUNCATE_LENGTHS.SHORT),
			hint: monitor.status === "failed" || monitor.deliveryState === "failed-visible" ? "failed" : undefined,
		});
	}
	for (const cron of snapshot.crons) {
		items.push({
			value: `cron:${cron.id}`,
			label: `cron · ${preview(cron.humanSchedule, TRUNCATE_LENGTHS.SHORT)}`,
			description: preview(cron.prompt),
		});
	}
	for (const job of foldedJobs) {
		if (!includeJob(job)) continue;
		const state = displayText(job.deliveryState, TRUNCATE_LENGTHS.SHORT);
		const kind = preview(job.kind, TRUNCATE_LENGTHS.SHORT);
		const deadLetter = (snapshot.deadLettered ?? []).find(
			entry => snapshotJobKey(entry.jobId, entry.generation) === snapshotJobKey(job.id, job.generation),
		);
		const errorText = job.errorText ?? deadLetter?.lastError;
		const description =
			deadLetter || errorText
				? displayText(
						[
							state,
							deadLetter ? `attempt ${deadLetter.attempt}` : undefined,
							errorText ? `error: ${errorText}` : undefined,
						]
							.filter((part): part is string => part !== undefined)
							.join(" · "),
						TRUNCATE_LENGTHS.CONTENT,
					)
				: state;
		items.push({
			value: `folded:${encodeJobRefPart(job.id)}:${encodeJobRefPart(job.generation)}`,
			label: `${kind} · ${preview(job.label, TRUNCATE_LENGTHS.SHORT)}`,
			description,
			hint: job.status === "failed" || job.deliveryState === "failed-visible" ? "failed" : "read-only",
		});
	}
	const representedKeys = new Set([
		...foldedKeys,
		...snapshot.monitors.map(job => snapshotJobKey(job.id, job.generation)),
	]);
	for (const job of snapshot.jobs ?? []) {
		if (!includeJob(job)) continue;
		if (representedKeys.has(snapshotJobKey(job.id, job.generation))) continue;
		items.push({
			value: `job:${encodeJobRefPart(job.id)}:${encodeJobRefPart(job.generation)}`,
			label: `${preview(job.kind, TRUNCATE_LENGTHS.SHORT)} · ${preview(job.label, TRUNCATE_LENGTHS.SHORT)}`,
			description: displayText(`${job.status} · ${job.deliveryState}`, TRUNCATE_LENGTHS.CONTENT),
			hint: job.status === "failed" || job.deliveryState === "failed-visible" ? "failed" : "read-only",
		});
	}
	return items;
}

/**
 * Build the detail-level items for a job: read-only info rows (value "noop"),
 * then the destructive action, then a back row. `output` is the bounded monitor
 * output tail (ignored for cron jobs).
 */
export function buildJobDetailItems(snapshot: JobsSnapshot, ref: JobRef, output = ""): SelectItem[] {
	if (ref.kind === "monitor") {
		const monitor = snapshot.monitors.find(
			m => m.id === ref.id && (ref.generation === undefined || m.generation === ref.generation),
		);
		if (!monitor) return [{ value: "back", label: "Back (job no longer present)" }];
		const lastOutput = output.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "(no output captured)";
		return [
			{ value: "noop", label: "Status", description: displayText(monitor.status, TRUNCATE_LENGTHS.SHORT) },
			{ value: "noop", label: "Label", description: preview(monitor.label) },
			{ value: "noop", label: "Started", description: formatRelative(monitor.startTime) },
			{ value: "noop", label: "Output", description: preview(lastOutput, TRUNCATE_LENGTHS.CONTENT) },
			...(monitor.status === "running" && !monitor.backgrounded
				? [{ value: "action:cancel", label: "Cancel this monitor", hint: "stops the running job" }]
				: []),
			{ value: "back", label: "Back" },
		];
	}
	if (ref.kind === "folded" || ref.kind === "job") {
		const matches = (entry: { id: string; generation: string }) =>
			entry.id === ref.id && (ref.generation === undefined || entry.generation === ref.generation);
		const job = snapshot.foldedJobs?.find(matches) ?? snapshot.jobs?.find(matches);
		if (!job) return [{ value: "back", label: "Back (job no longer present)" }];
		return [
			{ value: "noop", label: "Status", description: displayText(job.status, TRUNCATE_LENGTHS.SHORT) },
			{ value: "noop", label: "Delivery", description: displayText(job.deliveryState, TRUNCATE_LENGTHS.SHORT) },
			{ value: "noop", label: "Kind", description: preview(job.kind, TRUNCATE_LENGTHS.SHORT) },
			{ value: "noop", label: "Label", description: preview(job.label) },
			{ value: "noop", label: "Generation", description: preview(job.generation, TRUNCATE_LENGTHS.CONTENT) },
			...("errorText" in job && typeof job.errorText === "string" && job.errorText
				? [{ value: "noop", label: "Error", description: preview(job.errorText, TRUNCATE_LENGTHS.CONTENT) }]
				: []),
			{ value: "back", label: "Back" },
		];
	}
	const cron = snapshot.crons.find(c => c.id === ref.id);
	if (!cron) return [{ value: "back", label: "Back (job no longer present)" }];
	return [
		{
			value: "noop",
			label: "Schedule",
			description: `${preview(cron.humanSchedule, TRUNCATE_LENGTHS.SHORT)} (${preview(cron.cronExpression, TRUNCATE_LENGTHS.SHORT)})`,
		},
		{ value: "noop", label: "Recurring", description: cron.recurring ? "yes" : "no" },
		{ value: "noop", label: "Next fire", description: formatRelative(cron.nextFireAt) },
		{ value: "noop", label: "Prompt", description: preview(cron.prompt, TRUNCATE_LENGTHS.CONTENT) },
		{ value: "action:delete", label: "Delete this cron", hint: "removes the schedule" },
		{ value: "back", label: "Back" },
	];
}

/** Yes/No confirm items for a destructive action. */
export function buildConfirmItems(actionLabel: string): SelectItem[] {
	const safeActionLabel = displayText(actionLabel, TRUNCATE_LENGTHS.TITLE);
	return [
		{ value: "no", label: "No, keep it" },
		{ value: "yes", label: `Yes, ${safeActionLabel}` },
	];
}
