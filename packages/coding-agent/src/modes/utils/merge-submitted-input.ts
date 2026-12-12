import type { ImageContent } from "@gajae-code/ai/core";
import { imageReferenceNumbers, imageReferenceSpans } from "../../utils/pasted-image-path";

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
	const remapped = new Map<number, number>();
	let text = "";
	let cursor = 0;
	for (const { imageIndex, start, end } of imageReferenceSpans(input.text)) {
		const slot = remapped.get(imageIndex) ?? slots[remapped.size];
		if (slot === undefined) continue;
		remapped.set(imageIndex, slot);
		text += `${input.text.slice(cursor, start)}[image ${slot}]`;
		cursor = end;
	}
	text += input.text.slice(cursor);
	const unreferenced = slots.slice(remapped.size).map(slot => `[image ${slot}]`);
	return {
		text: [text, ...unreferenced, current.text].filter(part => part.trim()).join("\n\n"),
		images: merged,
	};
}
