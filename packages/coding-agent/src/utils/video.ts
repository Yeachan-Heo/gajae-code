/**
 * Video attachment helpers for native `video_read` requests.
 *
 * A video mention only carries a small reference (opaque id, MIME type, and
 * canonical source path). The video bytes stay on disk until a request that
 * supports native video reads asks for them.
 */
import type * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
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

/**
 * Preserve full-width identity fields across JSONL round trips. On macOS APFS
 * `st_dev` changes across reboots (#5990), so Darwin binds birthtime instead.
 */
export function videoFileIdentity(
	stat: Pick<nodeFs.BigIntStats, "dev" | "ino" | "birthtimeNs" | "size" | "mtimeNs" | "ctimeNs">,
): string {
	if (process.platform === "darwin") {
		return `${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	}
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Resolve only structured attachments on the active branch, never paths from tool text or arguments. */
export function attachedVideos(message: AgentMessage): VideoReferenceContent[] {
	if (message.role === "user") return message.videoReferences ?? [];
	if (message.role === "fileMention") return message.files.flatMap(file => (file.video ? [file.video] : []));
	if (
		message.role === "toolResult" &&
		message.toolName === "read" &&
		!message.isError &&
		message.providerMetadata?.type === "video_file"
	) {
		const reference = message.providerMetadata.output?.reference;
		if (reference?.type === "video" && reference.sourceIdentity) return [reference];
	}
	return [];
}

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

	const stat = await fs.lstat(sourcePath, { bigint: true }).catch(() => undefined);
	if (!stat?.isFile()) return undefined;

	return {
		type: "video",
		videoId: crypto.randomUUID(),
		mimeType,
		sourcePath,
		sourceIdentity: videoFileIdentity(stat),
	};
}
