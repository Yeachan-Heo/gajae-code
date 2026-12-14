import type { ImageContent } from "@gajae-code/ai/core";
import { imageReferenceNumbers, remapImageReferences } from "../../utils/pasted-image-path";

/** Prepend an unsent submission without rebinding either draft's image references. */
export function mergeSubmittedInput(
	input: { text: string; images?: readonly ImageContent[]; imageSlots?: readonly number[] },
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
	// Hooks can reorder markers. Without composer metadata, images follow distinct reference order.
	const remapped = new Map<number, number>();
	input.imageSlots?.forEach((number, index) => {
		const slot = slots[index];
		if (slot !== undefined) remapped.set(number, slot);
	});
	const text = remapImageReferences(input.text, number => {
		const known = remapped.get(number);
		if (known !== undefined) return known;
		const slot = slots[remapped.size];
		if (input.imageSlots?.length || slot === undefined) return number;
		remapped.set(number, slot);
		return slot;
	});
	const unreferenced = slots.slice(remapped.size).map(slot => `[image ${slot}]`);
	return {
		text: [text, ...unreferenced, current.text].filter(part => part.trim()).join("\n\n"),
		images: merged,
	};
}
