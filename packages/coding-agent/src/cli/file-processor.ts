/**
 * Process @file CLI arguments into text content and image attachments
 */
import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent, VideoReferenceContent } from "@gajae-code/ai/core";
import { getProjectDir, isEnoent, parseImageMetadata, readImageMetadata } from "@gajae-code/utils";
import chalk from "chalk";
import { escapePromptMetadata } from "../session/messages";
import { resolveReadPath } from "../tools/path-utils";
import { formatBytes } from "../tools/render-utils";
import { namesNothing, WorkspaceConfinement } from "../tools/workspace-confine";
import { type AudioFileReference, audioMimeType, createAudioReference, isAudioOnlyWebm } from "../utils/audio";
import { formatDimensionNote, resizeImage } from "../utils/image-resize";
import { createVideoReference, videoMimeType } from "../utils/video";

// Keep CLI startup responsive and avoid OOM when users pass huge files.
// If a file exceeds these limits, we include it as a path-only <file/> block.
const MAX_CLI_TEXT_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_CLI_IMAGE_BYTES = 25 * 1024 * 1024; // 25MB

export interface ProcessedFiles {
	text: string;
	images: ImageContent[];
	videos: VideoReferenceContent[];
	audios: AudioFileReference[];
}

export interface ProcessFileOptions {
	/** Whether to auto-resize images to 2000x2000 max. Default: true */
	autoResizeImages?: boolean;
}

interface FileArgumentSource {
	size: number;
	bytes?: Buffer;
	confined?: boolean;
}

/**
 * The size of an `@file`, and its bytes when it lies in a confined root: there the model may
 * replace the file at any time, so size and content come from one descriptor the pinned walk
 * opened. `undefined` when there is no such file.
 */
async function openFileArgument(file: string): Promise<FileArgumentSource | undefined> {
	let handle: FileHandle;
	try {
		const confinement = WorkspaceConfinement.forUserPath(file);
		if (!confinement) return fs.statSync(file, { throwIfNoEntry: false });
		handle = await confinement.openFile(file);
	} catch (error) {
		if (isEnoent(error) || namesNothing(file)) return undefined;
		throw error;
	}
	try {
		const { size } = await handle.stat();
		return {
			size,
			confined: true,
			bytes:
				size > MAX_CLI_IMAGE_BYTES || videoMimeType(file) || audioMimeType(file)
					? undefined
					: await handle.readFile(),
		};
	} finally {
		await handle.close();
	}
}

/** Process @file arguments into text content and image attachments */
export async function processFileArguments(fileArgs: string[], options?: ProcessFileOptions): Promise<ProcessedFiles> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	let text = "";
	const images: ImageContent[] = [];
	const videos: VideoReferenceContent[] = [];
	const audios: AudioFileReference[] = [];

	for (const fileArg of fileArgs) {
		// Expand and resolve path (handles ~ expansion and macOS screenshot Unicode spaces)
		const absolutePath = path.resolve(resolveReadPath(fileArg, getProjectDir()));

		let source: FileArgumentSource | undefined;
		try {
			source = await openFileArgument(absolutePath);
		} catch (error) {
			console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
			process.exit(1);
		}
		if (!source) {
			console.error(chalk.red(`Error: File not found: ${absolutePath}`));
			process.exit(1);
		}

		const audioMime = audioMimeType(absolutePath);
		if (audioMime) {
			const name = escapePromptMetadata(path.basename(absolutePath));
			// A confined file must never be reopened by path for a later decoder pass.
			const audioReference = source.confined ? undefined : await createAudioReference(absolutePath);
			if (audioReference) {
				audios.push(audioReference);
				text += `<file name="${name}">(audio, ${audioReference.mimeType}, ${formatBytes(source.size)})</file>\n`;
			} else {
				text += `<file name="${name}">(audio not attached: ${audioMime}, ${formatBytes(source.size)})</file>\n`;
			}
			continue;
		}

		const videoMime = videoMimeType(absolutePath);
		if (videoMime === "video/webm" && !source.confined && (await isAudioOnlyWebm(absolutePath))) {
			const name = escapePromptMetadata(path.basename(absolutePath));
			const audioReference = await createAudioReference(absolutePath, { mimeType: "audio/webm" });
			if (audioReference) {
				audios.push(audioReference);
				text += `<file name="${name}">(audio, ${audioReference.mimeType}, ${formatBytes(source.size)})</file>\n`;
			} else {
				text += `<file name="${name}">(audio not attached: audio/webm, ${formatBytes(source.size)})</file>\n`;
			}
			continue;
		}

		if (videoMime) {
			const name = escapePromptMetadata(path.basename(absolutePath));
			// A confined file must never be reopened by path for a later decoder pass.
			const videoReference = source.confined ? undefined : await createVideoReference(absolutePath);
			if (videoReference) {
				videos.push(videoReference);
				text += `<file name="${name}">(video, ${videoReference.mimeType}, ${formatBytes(source.size)})</file>\n`;
			} else {
				text += `<file name="${name}">(video not attached: ${videoMime}, ${formatBytes(source.size)})</file>\n`;
			}
			continue;
		}

		let imageMetadata = source.bytes ? parseImageMetadata(source.bytes) : null;
		// A file over the larger limit is skipped whatever it is.
		if (!source.bytes && source.size <= MAX_CLI_IMAGE_BYTES) imageMetadata = await readImageMetadata(absolutePath);
		const mimeType = imageMetadata?.mimeType;
		const maxBytes = mimeType ? MAX_CLI_IMAGE_BYTES : MAX_CLI_TEXT_BYTES;
		if (source.size > maxBytes) {
			console.error(
				chalk.yellow(`Warning: Skipping file contents (too large: ${formatBytes(source.size)}): ${absolutePath}`),
			);
			text += `<file name="${absolutePath}">(skipped: too large, ${formatBytes(source.size)})</file>\n`;
			continue;
		}

		// Read file, handling not-found gracefully
		let buffer: Uint8Array;
		try {
			buffer = source.bytes ?? (await Bun.file(absolutePath).bytes());
		} catch (err) {
			if (isEnoent(err)) {
				console.error(chalk.red(`Error: File not found: ${absolutePath}`));
				process.exit(1);
			}
			throw err;
		}
		if (buffer.length === 0) {
			continue;
		}

		if (mimeType) {
			// Handle image file
			const base64Content = buffer.toBase64();
			let attachment: ImageContent;
			let dimensionNote: string | undefined;

			if (autoResizeImages) {
				try {
					const resized = await resizeImage({ type: "image", data: base64Content, mimeType });
					dimensionNote = formatDimensionNote(resized);
					attachment = {
						type: "image",
						mimeType: resized.mimeType,
						data: resized.data,
					};
				} catch {
					// Fall back to original image on resize failure
					attachment = {
						type: "image",
						mimeType,
						data: base64Content,
					};
				}
			} else {
				attachment = {
					type: "image",
					mimeType,
					data: base64Content,
				};
			}

			images.push(attachment);

			// Add text reference to image with optional dimension note
			if (dimensionNote) {
				text += `<file name="${absolutePath}">${dimensionNote}</file>\n`;
			} else {
				text += `<file name="${absolutePath}"></file>\n`;
			}
		} else {
			// Handle text file
			try {
				const content = new TextDecoder().decode(buffer);
				text += `<file name="${absolutePath}">\n${content}\n</file>\n`;
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: Could not read file ${absolutePath}: ${message}`));
				process.exit(1);
			}
		}
	}

	return { text, images, videos, audios };
}
