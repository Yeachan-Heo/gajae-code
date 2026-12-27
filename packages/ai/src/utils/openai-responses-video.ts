// Client wire shapes adapted from oh-my-pi (MIT), 180c1f056c8d. Never serialize sourcePath.
import type {
	Message,
	ToolCallProviderMetadata,
	ToolResultProviderMetadata,
	VideoReadMediaWireOutput,
	VideoReferenceContent,
} from "../types";
import { VIDEO_LIMIT_DIAGNOSTIC, VideoMediaBudget } from "../video-limits";
import { clampDecodedAudio } from "./decoded-audio-budget";
import { filterResponsesAudio, hasResponsesAudio } from "./openai-responses-audio";

type Item = Record<string, unknown>;

export function videoInputParts(refs: VideoReferenceContent[] | undefined): Item[] {
	return refs?.map(({ videoId }) => ({ type: "input_video_reference", execution: "client", video_id: videoId })) ?? [];
}

export function videoCallItem(meta: ToolCallProviderMetadata, callId: string): Item {
	const common = {
		type: `${meta.type}_call`,
		id: meta.providerItemId,
		call_id: callId,
		execution: meta.execution,
		video_id: meta.videoId,
	};
	if (meta.type === "video_metadata") return common;
	return {
		...common,
		status: "completed",
		start_seconds: meta.startSeconds,
		end_seconds: meta.endSeconds,
		modalities: meta.modalities,
		frames: meta.frames,
		compression: meta.compression,
	};
}

export function videoResultItem(
	meta: Exclude<ToolResultProviderMetadata, { type: "audio_read" }>,
	callId: string,
): Item {
	return {
		type: `${meta.type}_call_output`,
		call_id: callId,
		execution: meta.execution,
		...(meta.type === "video_read" ? { status: "completed" } : {}),
		output: meta.output,
	};
}

export function isVideoCall(type: unknown): type is "video_read_call" | "video_metadata_call" {
	return type === "video_read_call" || type === "video_metadata_call";
}

function isVideoOutput(type: unknown): boolean {
	return type === "video_read_call_output" || type === "video_metadata_call_output";
}

export function hasResponsesVideoItems(input: readonly unknown[]): boolean {
	return input.some(value => {
		const item = value as Item;
		return (
			isVideoCall(item.type) ||
			isVideoOutput(item.type) ||
			(Array.isArray(item.content) && item.content.some(part => part?.type === "input_video_reference"))
		);
	});
}

export function submittedVideoIds(input: readonly unknown[]): Set<string> {
	const ids = new Set<string>();
	for (const value of input) {
		const { content } = value as Item;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (
				part?.type === "input_video_reference" &&
				part.execution === "client" &&
				part.file_id == null &&
				typeof part.video_id === "string"
			)
				ids.add(part.video_id);
		}
	}
	return ids;
}

function summary(item: Item): Item {
	const kind = isVideoCall(item.type) ? "call" : "result";
	let detail = "";
	if (typeof item.output === "string") detail = `: ${item.output}`;
	else if (item.type === "video_read_call_output" && item.output) {
		const { frames, audio } = item.output as VideoReadMediaWireOutput;
		detail = `: ${frames?.length ?? 0} frame(s)${audio ? ", with audio" : ""}`;
	}
	return {
		type: "message",
		role: "assistant",
		content: `[Previous video_read ${kind}; call_id=${item.call_id}]${detail}`,
	};
}

function adaptPart(part: Item, budget: VideoMediaBudget, enabled: boolean): Item {
	if (part.type === "input_video_reference") {
		if (enabled && part.execution === "client" && part.file_id == null && typeof part.video_id === "string")
			return { type: part.type, execution: "client", video_id: part.video_id };
		return { type: "input_text", text: "[Video attachment omitted]" };
	}
	const url = part.image_url;
	if (typeof url === "string" && url.startsWith("data:") && !budget.consume(url)) {
		return { type: "input_text", text: "[Media omitted: inline media limit exceeded]" };
	}
	return part;
}

/**
 * Run after all native history replacements, not per message: a full snapshot can erase
 * prior calls and change the budget. Both Responses and remote compaction use this pass.
 * T bridges the installed SDK union (which predates video) and native history records.
 */
export function finalizeVideoInput<T>(
	items: T[],
	enabled: boolean,
	options?: { sampledFrames?: boolean; audio?: boolean; messages?: readonly Message[] },
): T[] {
	if (!enabled && !options?.sampledFrames && !hasResponsesAudio(items) && !hasResponsesVideoItems(items)) return items;
	const budget = new VideoMediaBudget();
	const calls = new Map<string, string>();
	const degraded = new Set<string>();
	const result: Item[] = [];
	// A summary is an assistant message. Never interleave it between a parallel
	// batch's ordinary calls and their results on a translating gateway.
	let summaries: Item[] = [];
	const flushSummaries = () => {
		if (summaries.length) {
			result.push(...summaries);
			summaries = [];
		}
	};
	for (const value of items) {
		const item = value as Item;
		const id = typeof item.call_id === "string" ? item.call_id : "";
		if (isVideoCall(item.type)) {
			if (
				!enabled ||
				!id ||
				item.execution !== "client" ||
				item.file_id != null ||
				(item.type === "video_read_call" && item.status !== "completed") ||
				typeof item.video_id !== "string"
			) {
				degraded.add(id);
				summaries.push(summary(item));
			} else {
				calls.set(id, item.type);
				result.push(item);
			}
			continue;
		}
		// Hook errors, interrupted tools and synthetic results have no providerMetadata.
		const fallback = item.type === "function_call_output" && (calls.has(id) || degraded.has(id));
		if (isVideoOutput(item.type) || fallback) {
			const call = calls.get(id);
			if (!call || degraded.has(id)) {
				summaries.push(summary(item));
				continue;
			}
			calls.delete(id);
			let output = item.output;
			if (!fallback && (item.type !== `${call}_output` || item.execution !== "client"))
				output = "Video result unavailable.";
			if (
				typeof output !== "string" &&
				call === "video_read_call" &&
				(!output || !budget.consumeRead(output as VideoReadMediaWireOutput))
			)
				output = VIDEO_LIMIT_DIAGNOSTIC;
			result.push({
				type: `${call}_output`,
				call_id: id,
				execution: "client",
				...(call === "video_read_call" ? { status: "completed" } : {}),
				output,
			});
			continue;
		}
		if (item.role || item.type === "compaction") flushSummaries();
		let adapted = item;
		for (const key of ["content", "output"] as const) {
			const parts = item[key];
			if (!Array.isArray(parts)) continue;
			const next = parts.map(part => (part && typeof part === "object" ? adaptPart(part, budget, enabled) : part));
			if (next.some((part, index) => part !== parts[index])) adapted = { ...adapted, [key]: next };
		}
		result.push(adapted);
	}
	flushSummaries();
	// Reserve images and paired native reads first. Only then can newest-first selection
	// decide which standalone recordings fit, without charging their URLs twice.
	const filtered = filterResponsesAudio(result as T[], options?.audio === true, budget);
	return clampDecodedAudio(filtered, options?.messages);
}
