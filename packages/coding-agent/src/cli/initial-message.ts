import type { ImageContent, VideoReferenceContent } from "@gajae-code/ai/core";
import type { AudioFileReference } from "../utils/audio";
import type { Args } from "./args";

export interface InitialMessageInput {
	parsed: Args;
	fileText?: string;
	fileImages?: ImageContent[];
	fileVideos?: VideoReferenceContent[];
	fileAudios?: AudioFileReference[];
	stdinContent?: string;
}

export interface InitialMessageResult {
	initialMessage?: string;
	initialImages?: ImageContent[];
	initialVideos?: VideoReferenceContent[];
	initialAudios?: AudioFileReference[];
}

/**
 * Combine stdin content, @file text, and the first CLI message into a single
 * initial prompt for non-interactive mode.
 */
export function buildInitialMessage({
	parsed,
	fileText,
	fileImages,
	fileVideos,
	fileAudios,
	stdinContent,
}: InitialMessageInput): InitialMessageResult {
	const hasInitialContext =
		stdinContent !== undefined ||
		fileText !== undefined ||
		(fileImages?.length ?? 0) > 0 ||
		(fileVideos?.length ?? 0) > 0 ||
		(fileAudios?.length ?? 0) > 0;
	if (!hasInitialContext) {
		return {
			initialImages: undefined,
			initialVideos: undefined,
			initialAudios: undefined,
		};
	}

	let body = "";
	if (fileText !== undefined) {
		body += fileText;
	}

	if (parsed.messages.length > 0) {
		body += parsed.messages[0];
		parsed.messages.shift();
	}

	const initialMessage =
		stdinContent !== undefined
			? body.length > 0
				? `${stdinContent}\n${body}`
				: stdinContent
			: body.length > 0
				? body
				: (fileImages && fileImages.length > 0) ||
						(fileVideos && fileVideos.length > 0) ||
						(fileAudios && fileAudios.length > 0)
					? ""
					: undefined;

	return {
		initialMessage,
		initialImages: fileImages && fileImages.length > 0 ? fileImages : undefined,
		initialVideos: fileVideos && fileVideos.length > 0 ? fileVideos : undefined,
		initialAudios: fileAudios && fileAudios.length > 0 ? fileAudios : undefined,
	};
}
