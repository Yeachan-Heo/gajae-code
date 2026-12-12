import type { ImageContent } from "@gajae-code/ai/core";
import { imageReferenceNumbers, locatePastedImageReferenceAroundCursor } from "../../utils/pasted-image-path";

/** Prepend an unsent submission without rebinding either draft's image references. */
export function mergeSubmittedInput(
	input: { text: string; images?: readonly ImageContent[] },
	current: { text: string; images: readonly ImageContent[]; reservedSlots?: ReadonlySet<number> },
): { text: string; images: ImageContent[] } {
	const images = input.images ?? [];
	const reserved = current.reservedSlots ?? new Set(imageReferenceNumbers(current.text));
	const merged = current.images.slice();
	// Skip only collisions: a large placeholder number must not size the array.
	const slots: number[] = [];
	for (const image of images) {
		while (reserved.has(merged.length + 1)) merged.length++;
		slots.push(merged.push(image));
	}
	// Composer submissions pack images in distinct reference order, not placeholder-number order.
	const references = [...new Set(imageReferenceNumbers(input.text))];
	const remapped = new Map(references.slice(0, images.length).map((number, index) => [number, slots[index]]));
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
	const unreferenced = slots.slice(references.length).map(slot => `[image ${slot}]`);
	return {
		text: [text, ...unreferenced, current.text].filter(part => part.trim()).join("\n\n"),
		images: merged,
	};
}
