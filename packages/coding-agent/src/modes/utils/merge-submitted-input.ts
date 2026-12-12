import type { ImageContent } from "@gajae-code/ai/core";
import { imageReferenceNumbers, locatePastedImageReferenceAroundCursor } from "../../utils/pasted-image-path";

/** Prepend an unsent submission without rebinding either draft's image references. */
export function mergeSubmittedInput(
	input: { text: string; images?: readonly ImageContent[] },
	current: { text: string; images: readonly ImageContent[] },
): { text: string; images: ImageContent[] } {
	const images = input.images ?? [];
	const offset = current.images.length;
	// Composer submissions pack images in distinct reference order, not placeholder-number order.
	const references = [...new Set(imageReferenceNumbers(input.text))];
	const remapped = new Map(references.slice(0, images.length).map((number, index) => [number, offset + index + 1]));
	const text = input.text
		.split("\n")
		.map(line =>
			line.replace(/\[image ([1-9]\d*)\]/g, (match, number: string, index: number) => {
				// A placeholder-looking token inside a source path must remain literal path text.
				const reference = locatePastedImageReferenceAroundCursor(line, index + match.length);
				const replacement = reference && remapped.get(Number(number));
				return replacement ? `[image ${replacement}]` : match;
			}),
		)
		.join("\n");
	const unreferenced = images
		.slice(references.length)
		.map((_, index) => `[image ${offset + references.length + index + 1}]`);
	return {
		text: [text, ...unreferenced, current.text].filter(part => part.trim()).join("\n\n"),
		images: [...current.images, ...images],
	};
}
