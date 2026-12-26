/**
 * Video attachment helpers for native `video_read` requests.
 *
 * A video mention only carries a small reference (opaque id, MIME type, and
 * canonical source path). The video bytes stay on disk until a request that
 * supports native video reads asks for them.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VideoReferenceContent } from "@gajae-code/ai/core";

const VIDEO_MIME_BY_EXT: Record<string, string> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".mkv": "video/x-matroska",
	".webm": "video/webm",
	".m4v": "video/x-m4v",
	".avi": "video/x-msvideo",
	".wmv": "video/x-ms-wmv",
};

/** Container MIME for a video path, or undefined for a non-video path. */
export function videoMimeType(filePath: string): string | undefined {
	return VIDEO_MIME_BY_EXT[path.extname(filePath).toLowerCase()];
}

/**
 * Build a video reference for an existing regular file. Symlinks are resolved
 * with `realpath` so `sourcePath` names the canonical file; unsupported,
 * missing, or non-regular paths return undefined instead of throwing.
 */
export async function createVideoReference(filePath: string): Promise<VideoReferenceContent | undefined> {
	let sourcePath: string;
	try {
		sourcePath = await fs.realpath(filePath);
	} catch {
		return undefined;
	}

	const mimeType = videoMimeType(sourcePath);
	if (!mimeType) return undefined;

	try {
		const stat = await fs.stat(sourcePath);
		if (!stat.isFile()) return undefined;
	} catch {
		return undefined;
	}

	return {
		type: "video",
		videoId: crypto.randomUUID(),
		mimeType,
		sourcePath,
	};
}
