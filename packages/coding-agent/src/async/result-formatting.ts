import { logger } from "@gajae-code/utils";
import type { SessionManager } from "../session/session-manager";
import { DEFAULT_ARTIFACT_MAX_BYTES, truncateHeadBytes } from "../session/streaming-output";

import type { AsyncJob, AsyncJobManager } from "./job-manager";

const ASYNC_INLINE_RESULT_MAX_CHARS = 12_000;
const ASYNC_PREVIEW_MAX_CHARS = 4_000;

type DeliveryText = { result: string; preview?: string };

// The producer can embed its own storage notice before the follow-up formatter
// ever sees the text. Keep only that notice, not another copy of the output.
const outputNotices = new WeakMap<AsyncJob, Map<string, string>>();

export function rememberAsyncOutputNotice(
	job: AsyncJob,
	notice: string,
	portable = "[Output saved in the previous session.]",
): void {
	if (!notice || notice === portable) return;
	let replacements = outputNotices.get(job);
	if (!replacements) {
		replacements = new Map();
		outputNotices.set(job, replacements);
	}
	replacements.set(notice, portable);
}

export function withoutOutputNotice(job: AsyncJob | undefined, text: string): string {
	const replacements = job && outputNotices.get(job);
	if (!replacements) return text;
	for (const [notice, replacement] of replacements) {
		const start = text.lastIndexOf(notice);
		if (start >= 0) text = `${text.slice(0, start)}${replacement}${text.slice(start + notice.length)}`;
	}
	return text;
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
		const artifactId = await sessionManager.saveArtifact(result, "async");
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
