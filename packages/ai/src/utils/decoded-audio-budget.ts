import type { AudioAttachment, Message, VideoReadMediaWireOutput } from "../types";
import { MAX_AUDIO_DURATION_SECONDS } from "../video-limits";
import { audioDurationSeconds } from "./audio-duration";

// Astra's decoded-audio allowance is distinct from the container and base64 limits.
// Match oh-my-pi's OpenAI catalog and cache-friendly eviction step (MIT, a5437f9f44).
const BYTES_PER_SECOND = 48_000;
const BUDGET = 60 * 1024 * 1024;
const STEP = BUDGET / 4;
const OMITTED = "[Audio omitted: decoded audio limit]";

type Item = Record<string, unknown>;
interface Recording {
	itemIndex: number;
	partIndex?: number;
	bytes: number;
}

/** Keep probe metadata local. A hook may clone, reorder or replace the wire parts. */
function probedDurations(messages: readonly Message[]): Map<string, number> {
	const durations = new Map<string, number>();
	function add(audio: AudioAttachment) {
		const seconds = audio?.durationSeconds;
		if (seconds && Number.isFinite(seconds) && seconds > 0) {
			durations.set(audio.audio_url, Math.max(durations.get(audio.audio_url) ?? 0, seconds));
		}
	}
	for (const message of messages) {
		if (message.role === "user") message.audioAttachments?.forEach(add);
		if (message.role === "toolResult" && message.providerMetadata?.type === "audio_read")
			add(message.providerMetadata.output);
	}
	return durations;
}

/** Count only surviving wire items after replacement history, eligibility and tool pairing.
 * Never drop a session blob or remove a frame just to make room for newer sound. */
export function clampDecodedAudio<T>(items: T[], messages: readonly Message[] = []): T[] {
	const recordings: Recording[] = [];
	const intervals = new Map<string, number>();
	let durations: Map<string, number> | undefined;
	let total = 0;
	function charge(itemIndex: number, seconds: number, partIndex?: number) {
		const bytes = Math.ceil(seconds * BYTES_PER_SECOND);
		recordings.push({ itemIndex, partIndex, bytes });
		if (seconds <= MAX_AUDIO_DURATION_SECONDS) total += bytes;
	}
	for (let i = 0; i < items.length; i++) {
		const item = items[i] as Item;
		if (item.type === "video_read_call" && typeof item.call_id === "string") {
			const start = item.start_seconds ?? 0;
			const end = item.end_seconds;
			if (typeof start === "number" && typeof end === "number" && start >= 0 && end > start && Number.isFinite(end))
				intervals.set(item.call_id, end - start);
		} else if (item.type === "video_read_call_output" && typeof item.call_id === "string") {
			const audio = (item.output as VideoReadMediaWireOutput | undefined)?.audio;
			if (audio)
				charge(
					i,
					audioDurationSeconds(audio.audio_url) ?? intervals.get(item.call_id) ?? MAX_AUDIO_DURATION_SECONDS,
				);
			intervals.delete(item.call_id);
		} else if (item.role === "user" && Array.isArray(item.content)) {
			for (const [index, part] of item.content.entries()) {
				if (part?.type !== "input_audio") continue;
				durations ??= probedDurations(messages);
				const seconds =
					audioDurationSeconds(part.audio_url, part.format?.sample_rate) ?? durations.get(part.audio_url);
				charge(i, seconds ?? MAX_AUDIO_DURATION_SECONDS, index);
			}
		}
	}
	if (!recordings.length) return items;
	// Free a quarter-window at a time for short clips to avoid churning the cached prefix.
	const target = total - Math.ceil(Math.max(0, total - BUDGET) / STEP) * STEP;
	let result: T[] | undefined;
	let evicting = total > BUDGET;
	for (const { itemIndex, partIndex, bytes } of recordings) {
		if (bytes <= MAX_AUDIO_DURATION_SECONDS * BYTES_PER_SECOND) {
			if (total <= BUDGET && (total <= target || bytes > STEP || bytes === total)) evicting = false;
			if (!evicting) continue;
			total -= bytes;
		}
		result ??= items.slice();
		const item = result[itemIndex] as Item;
		if (partIndex === undefined) {
			const { frames } = item.output as VideoReadMediaWireOutput;
			result[itemIndex] = { ...item, output: frames?.length ? { frames } : OMITTED } as T;
		} else {
			const content = item.content as Item[];
			const updated = item === items[itemIndex] ? content.slice() : content;
			updated[partIndex] = { type: "input_text", text: OMITTED };
			result[itemIndex] = { ...item, content: updated } as T;
		}
	}
	return result ?? items;
}
