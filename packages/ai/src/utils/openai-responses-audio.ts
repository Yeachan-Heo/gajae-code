import type { ResponseInputContent } from "openai/resources/responses/responses";
import type { AudioAttachment } from "../types";
import { MAX_AUDIO_DURATION_SECONDS, MAX_VIDEO_MEDIA_BYTES, VideoMediaBudget } from "../video-limits";

type Item = Record<string, unknown>;
const OMITTED = { type: "input_text", text: "[Audio omitted: unavailable or over the audio limit]" };

/** Responses uses a data URL, not the Chat Completions {data, format} shape. */
export function audioInputPart(audio: AudioAttachment): ResponseInputContent {
	const duration = audio?.durationSeconds;
	if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0 || duration > MAX_AUDIO_DURATION_SECONDS))
		return { ...OMITTED } as ResponseInputContent;
	// Only these fields belong on the wire. Never forward waveform or session metadata.
	return {
		type: "input_audio",
		audio_url: audio?.audio_url,
		...(audio?.format ? { format: audio.format } : {}),
	} as unknown as ResponseInputContent;
}

function isResponsesAudioPart(value: unknown): boolean {
	const part = value as Item;
	return part?.type === "input_audio" || part?.audio_url !== undefined;
}

export function hasResponsesAudio(input: readonly unknown[]): boolean {
	return input.some(value => {
		const item = value as Item;
		return [item?.content, item?.output].some(parts => Array.isArray(parts) && parts.some(isResponsesAudioPart));
	});
}

/** Replace audio content parts before a structured field is flattened for replay. */
export function omitResponsesAudioParts<T>(parts: T[]): T[] {
	let updated: T[] | undefined;
	for (let i = 0; i < parts.length; i++) {
		if (!isResponsesAudioPart(parts[i])) continue;
		updated ??= parts.slice();
		updated[i] = { ...OMITTED } as T;
	}
	return updated ?? parts;
}

function validatedAudio(part: Item): Item | undefined {
	const url = part.audio_url;
	if (
		typeof url !== "string" ||
		url.length > MAX_VIDEO_MEDIA_BYTES ||
		!/^data:audio\/(wav|mpeg|mp4|ogg|webm|pcm);base64,/.test(url)
	)
		return;
	const data = url.slice(url.indexOf(",") + 1);
	if (
		!data.length ||
		data.length % 4 ||
		/[^A-Za-z0-9+/]/.test(data.slice(0, -2)) ||
		!/^(?:[A-Za-z0-9+/]{2}|[A-Za-z0-9+/]=|==)$/.test(data.slice(-2))
	)
		return;
	if (!url.startsWith("data:audio/pcm;")) return { type: "input_audio", audio_url: url };
	const format = part.format as AudioAttachment["format"];
	const rate = format?.sample_rate ?? 16_000;
	const bytes = (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
	if (
		(format && format.type !== "audio/pcm") ||
		!Number.isSafeInteger(rate) ||
		rate < 8000 ||
		rate > 48000 ||
		bytes % 2 ||
		bytes > rate * 2 * MAX_AUDIO_DURATION_SECONDS
	)
		return;
	return { type: "input_audio", audio_url: url, format: { type: "audio/pcm", sample_rate: rate } };
}

/** Work on the final replay snapshot. Give the newest recordings priority without mutating session history. */
export function filterResponsesAudio<T>(items: T[], allowed: boolean): T[] {
	if (!hasResponsesAudio(items)) return items;
	const budget = new VideoMediaBudget();
	const result = items.slice();
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i] as Item;
		for (const key of ["content", "output"] as const) {
			const parts = item[key];
			if (!Array.isArray(parts)) continue;
			let updated: Item[] | undefined;
			for (let j = parts.length - 1; j >= 0; j--) {
				const part = parts[j];
				if (!isResponsesAudioPart(part)) continue;
				const audio =
					allowed && item.role === "user" && key === "content" && part.type === "input_audio"
						? validatedAudio(part)
						: undefined;
				updated ??= parts.slice();
				updated[j] = audio && budget.consume(audio.audio_url as string, true) ? audio : { ...OMITTED };
			}
			if (updated) result[i] = { ...result[i], [key]: updated };
		}
	}
	return result;
}
