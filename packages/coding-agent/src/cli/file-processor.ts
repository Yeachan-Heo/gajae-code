/**
 * Process @file CLI arguments into text content and image attachments
 */
import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@gajae-code/ai/core";
import { getProjectDir, isEnoent, parseImageMetadata, readImageMetadata } from "@gajae-code/utils";
import chalk from "chalk";
import { resolveReadPath } from "../tools/path-utils";
import { formatBytes } from "../tools/render-utils";
import { namesNothing, WorkspaceConfinement } from "../tools/workspace-confine";
import { formatDimensionNote, resizeImage } from "../utils/image-resize";

// Keep CLI startup responsive and avoid OOM when users pass huge files.
// If a file exceeds these limits, we include it as a path-only <file/> block.
const MAX_CLI_TEXT_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_CLI_IMAGE_BYTES = 25 * 1024 * 1024; // 25MB

export interface ProcessedFiles {
	text: string;
	images: ImageContent[];
}

export interface ProcessFileOptions {
	/** Whether to auto-resize images to 2000x2000 max. Default: true */
	autoResizeImages?: boolean;
}

/**
 * The size of an `@file`, and its bytes when it lies in a confined root: there the model may
 * replace the file at any time, so size and content come from one descriptor the pinned walk
 * opened. `undefined` when there is no such file.
 */
async function openFileArgument(file: string): Promise<{ size: number; bytes?: Buffer } | undefined> {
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
		return { size, bytes: size > MAX_CLI_IMAGE_BYTES ? undefined : await handle.readFile() };
	} finally {
		await handle.close();
	}
}

/** Process @file arguments into text content and image attachments */
export async function processFileArguments(fileArgs: string[], options?: ProcessFileOptions): Promise<ProcessedFiles> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	let text = "";
	const images: ImageContent[] = [];

	for (const fileArg of fileArgs) {
		// Expand and resolve path (handles ~ expansion and macOS screenshot Unicode spaces)
		const absolutePath = path.resolve(resolveReadPath(fileArg, getProjectDir()));

		let source: { size: number; bytes?: Buffer } | undefined;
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

	return { text, images };
}
