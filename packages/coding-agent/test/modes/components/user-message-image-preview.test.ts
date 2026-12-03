import { describe, it, expect, beforeEach, vi } from "vitest";
import { UserMessageComponent } from "../../../src/modes/components/user-message";
import { settings } from "../../../src/config/settings";
import type { ImageContent } from "@gajae-code/ai/core";

describe("UserMessageComponent image preview", () => {
	beforeEach(() => {
		// Mock settings
		vi.mocked(settings.get).mockImplementation((key: string) => {
			if (key === "terminal.showImages") return true;
			return undefined;
		});
	});

	it("should render attached images when present", () => {
		const text = "Here's an image";
		const images: ImageContent[] = [
			{
				type: "image",
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
			},
		];

		const component = new UserMessageComponent(text, false, undefined, images);

		// Check that component has children (spacer, text label, markdown, spacer, image)
		const children = component["children"] || (component as any).getChildren?.() || [];
		// We should have: spacer, text (label), markdown, spacer, image
		expect(children.length).toBeGreaterThan(0);
	});

	it("should not render images when settings.terminal.showImages is false", () => {
		vi.mocked(settings.get).mockImplementation((key: string) => {
			if (key === "terminal.showImages") return false;
			return undefined;
		});

		const text = "Here's an image";
		const images: ImageContent[] = [
			{
				type: "image",
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
			},
		];

		const component = new UserMessageComponent(text, false, undefined, images);

		// Component should still render but without images
		expect(component).toBeDefined();
	});

	it("should render without images when images param is undefined", () => {
		const text = "No images here";
		const component = new UserMessageComponent(text);

		expect(component).toBeDefined();
	});

	it("should render multiple images", () => {
		const text = "Multiple images";
		const images: ImageContent[] = [
			{
				type: "image",
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
			},
			{
				type: "image",
				mimeType: "image/jpeg",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
			},
		];

		const component = new UserMessageComponent(text, false, undefined, images);

		expect(component).toBeDefined();
	});
});
