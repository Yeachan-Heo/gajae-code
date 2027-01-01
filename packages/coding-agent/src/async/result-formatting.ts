import { logger } from "@gajae-code/utils";
import type { SessionManager } from "../session/session-manager";
import {
	awaitBoundedArtifactOperation,
	DEFAULT_ARTIFACT_MAX_BYTES,
	truncateHeadBytes,
} from "../session/streaming-output";

import type { AsyncJob, AsyncJobManager } from "./job-manager";

const ASYNC_INLINE_RESULT_MAX_CHARS = 12_000;
const ASYNC_PREVIEW_MAX_CHARS = 4_000;

type DeliveryText = { result: string; preview?: string };

// The producer can embed its own storage notice before the follow-up formatter
// ever sees the text. Keep only that notice, not another copy of the output.
interface OutputNoticeReplacement {
	portable: string;
	occurrences?: number[];
}

const outputNotices = new WeakMap<AsyncJob, Map<string, OutputNoticeReplacement>>();

export function rememberAsyncOutputNotice(
	job: AsyncJob,
	notice: string,
	portable = "[Output saved in the previous session.]",
	occurrence?: number,
): void {
	if (!notice || notice === portable) return;
	let replacements = outputNotices.get(job);
	if (!replacements) {
		replacements = new Map();
		outputNotices.set(job, replacements);
	}
	const replacement = replacements.get(notice) ?? { portable };
	replacement.portable = portable;
	if (occurrence !== undefined && Number.isInteger(occurrence) && occurrence >= 0) {
		const occurrences = replacement.occurrences ?? [];
		if (!occurrences.includes(occurrence)) {
			occurrences.push(occurrence);
			occurrences.sort((a, b) => a - b);
		}
		replacement.occurrences = occurrences;
	}
	replacements.set(notice, replacement);
}

function replaceNoticeOccurrences(
	text: string,
	notice: string,
	replacement: string,
	occurrences: readonly number[],
): string {
	const targets = new Set(occurrences);
	let ordinal = 0;
	let cursor = 0;
	let last = 0;
	let changed = false;
	let result = "";
	while (true) {
		const found = text.indexOf(notice, cursor);
		if (found < 0) break;
		if (targets.has(ordinal)) {
			result += `${text.slice(last, found)}${replacement}`;
			last = found + notice.length;
			changed = true;
		}
		ordinal++;
		cursor = found + notice.length;
	}
	return changed ? `${result}${text.slice(last)}` : text;
}

export function withoutOutputNotice(job: AsyncJob | undefined, text: string): string {
	const replacements = job && outputNotices.get(job);
	if (!replacements) return text;
	for (const [notice, replacement] of replacements) {
		if (replacement.occurrences) {
			text = replaceNoticeOccurrences(text, notice, replacement.portable, replacement.occurrences);
			continue;
		}
		const start = text.lastIndexOf(notice);
		if (start >= 0) text = `${text.slice(0, start)}${replacement.portable}${text.slice(start + notice.length)}`;
	}
	return text;
}

/** Keep failed awaited formatting bounded and portable before queueing. */
export function buildFailedAsyncDeliveryText(
	job: AsyncJob,
	outcome: string,
	reason: string,
	maxBytes: number,
): DeliveryText {
	const portable = withoutOutputNotice(job, outcome);
	const bounded = truncateHeadBytes(portable, maxBytes);
	const truncated =
		bounded.bytes < Buffer.byteLength(portable) ? "\n[Outcome truncated because artifact formatting failed.]" : "";
	const result = `${bounded.text}${truncated}\nOutcome formatting failed for ${job.id}: ${reason}`;
	return { result, preview: result };
}

/** Save only for the registering transcript. Recheck at enqueue (which can
 * wait for other awaited jobs), and keep the preview for later queue builds. */
export async function prepareAsyncDeliveryText(
	owner: SessionManager,
	manager: AsyncJobManager | undefined,
	job: AsyncJob | undefined,
	text: string,
	allowed: boolean,
): Promise<(suffix?: string) => DeliveryText> {
	const current = () => job !== undefined && manager?.isCurrentEndpointJob(job, owner) === true;
	const publish = allowed && current();
	const portable = withoutOutputNotice(job, text);
	const result = await formatAsyncResultForFollowUp(owner, publish ? text : portable, publish);
	if (!publish || result === portable) return (suffix = "") => ({ result: result + suffix });
	const preview = await formatAsyncResultForFollowUp(owner, portable, false);
	return (suffix = "") => ({ result: (current() ? result : preview) + suffix, preview: preview + suffix });
}

export async function formatAsyncResultForFollowUp(
	sessionManager: SessionManager,
	result: string,
	allowArtifact = true,
): Promise<string> {
	if (result.length <= ASYNC_INLINE_RESULT_MAX_CHARS) return result;
	const preview = `${result.slice(0, ASYNC_PREVIEW_MAX_CHARS)}\n\n[Output truncated. Showing first ${ASYNC_PREVIEW_MAX_CHARS.toLocaleString()} characters.]`;
	// Denied owned deliveries must not leave unreferenced output artifacts.
	if (!allowArtifact) return preview;
	try {
		// Capture before the deferred save so a session switch cannot redirect it.
		// Only bound storage, never retry the delivery callback or the command.
		const publish = sessionManager.captureArtifactPublication();
		const saved = await awaitBoundedArtifactOperation(() => publish(result, "async"), "tool-result");
		if (saved.status === "failed") throw saved.error;
		const artifactId = saved.status === "settled" ? saved.value : undefined;
		if (artifactId) {
			const bytes = Buffer.byteLength(result, "utf8");
			const omittedBytes =
				bytes > DEFAULT_ARTIFACT_MAX_BYTES
					? bytes - truncateHeadBytes(result, DEFAULT_ARTIFACT_MAX_BYTES).bytes
					: 0;
			const notice = omittedBytes
				? `Saved completion output is incomplete; omitted ${omittedBytes} UTF-8 bytes`
				: "Saved completion output";
			return `${preview}\n${notice}: artifact://${artifactId}`;
		}
	} catch (error) {
		try {
			logger.warn("Failed to persist async follow-up artifact", {
				error: error instanceof Error ? error.message : String(error),
			});
		} catch {
			// Diagnostics must not discard a completed job's preview.
		}
	}
	return `${preview}\n[Completion output storage unavailable; only the preview is available here.]`;
}
