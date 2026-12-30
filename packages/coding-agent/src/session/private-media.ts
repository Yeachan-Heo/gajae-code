/** JSON replacer for public transcripts and print events. Keep normal images and visible summaries. */
export function omitPrivateMediaData(key: string, value: unknown): unknown {
	if (key === "audioAttachments" && Array.isArray(value)) return undefined;
	if (!value || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.filter(item => !isHiddenMediaItem(item));
	const record = value as Record<string, unknown>;
	if (key === "audio" && "audio_url" in record) return undefined;
	if (isHiddenMediaItem(record)) return undefined;
	if (record.type === "video" && typeof record.videoId === "string") {
		return { type: record.type, videoId: record.videoId, mimeType: record.mimeType };
	}
	if (
		(record.type === "video_read" || record.type === "audio_read" || record.type === "video_file") &&
		key === "providerMetadata" &&
		"output" in record
	) {
		return { type: record.type, execution: record.execution, output: {} };
	}
	return value;
}

function isHiddenMediaItem(value: unknown): boolean {
	if (!value || typeof value !== "object" || !("type" in value)) return false;
	return value.type === "video_read_call_output" || value.type === "input_audio";
}
