import type { ImageContent } from "@gajae-code/ai/core";
import {
	Container,
	type Image,
	ImageProtocol,
	Markdown,
	Spacer,
	TERMINAL,
	Text,
	type ViewportAnchorSource,
} from "@gajae-code/tui";
import { getMarkdownTheme, theme } from "../../modes/theme/theme";
import {
	createTerminalImage,
	KittyImageConversionStore,
	type KittyImageInput,
	terminalImageGraphicsSuppressed,
} from "./terminal-image";

export interface UserMessageImageOptions {
	images?: readonly ImageContent[];
	showImages?: boolean;
	requestRepaint?: () => void;
}

interface PreviewImageEntry {
	data: string;
	mimeType: string;
	component: Image;
}

/**
 * Renders a user message's attached images below the prompt text, in order.
 * Emits no rows at all when image display is disabled, the terminal has no
 * graphics protocol, or a graphics-fallback scope suppresses graphics.
 */
class UserMessageImagesComponent {
	#inputs: KittyImageInput[] = [];
	#showImages: boolean;
	#requestRepaint?: () => void;
	#conversion: KittyImageConversionStore;
	#entries = new Map<string, PreviewImageEntry>();
	#syncedKitty = false;
	#disposed = false;
	#revision = 0n;

	constructor(images: readonly ImageContent[], showImages: boolean, requestRepaint?: () => void) {
		this.#showImages = showImages;
		this.#requestRepaint = requestRepaint;
		this.#conversion = new KittyImageConversionStore(() => {
			if (this.#disposed) return;
			this.#revision += 1n;
			if (this.#showImages) this.#requestRepaint?.();
		});
		for (let index = 0; index < images.length; index++) {
			const image = images[index];
			if (image?.type !== "image" || !image.data || !image.mimeType) continue;
			this.#inputs.push({ key: String(index), data: image.data, mimeType: image.mimeType });
		}
		this.#syncKittyConversions();
	}

	get revision(): bigint {
		return this.#revision;
	}

	#syncKittyConversions(): void {
		if (this.#disposed || !this.#showImages || this.#syncedKitty) return;
		if (TERMINAL.imageProtocol !== ImageProtocol.Kitty) return;
		this.#syncedKitty = true;
		this.#conversion.sync(this.#inputs, true);
	}

	setShowImages(show: boolean): void {
		if (this.#showImages === show) return;
		this.#showImages = show;
		this.#revision += 1n;
		if (show) this.#syncKittyConversions();
		this.#requestRepaint?.();
	}

	invalidate(): void {
		for (const entry of this.#entries.values()) entry.component.invalidate();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#conversion.dispose();
		this.#entries.clear();
	}

	render(width: number): string[] {
		if (this.#disposed || !this.#showImages) return [];
		const protocol = TERMINAL.imageProtocol;
		if (!protocol) return [];
		if (protocol === ImageProtocol.Kitty) this.#syncKittyConversions();
		if (terminalImageGraphicsSuppressed()) return [];

		const lines: string[] = [];
		for (const input of this.#inputs) {
			let data: string;
			let mimeType: string;
			if (protocol === ImageProtocol.Kitty && input.mimeType !== "image/png") {
				const converted = this.#conversion.resolve(input);
				if (!converted) continue;
				data = converted.data;
				mimeType = converted.mimeType;
			} else {
				data = input.data;
				mimeType = input.mimeType;
			}
			let entry = this.#entries.get(input.key);
			if (!entry || entry.data !== data || entry.mimeType !== mimeType) {
				entry = {
					data,
					mimeType,
					component: createTerminalImage(data, mimeType, text => theme.fg("toolOutput", text)),
				};
				this.#entries.set(input.key, entry);
			}
			lines.push(...entry.component.render(width));
		}
		return lines;
	}
}

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	#viewportAnchorSource?: ViewportAnchorSource;
	#imagePreview?: UserMessageImagesComponent;

	constructor(text: string, synthetic = false, viewportAnchorId?: string, options: UserMessageImageOptions = {}) {
		super();
		if (viewportAnchorId) this.#viewportAnchorSource = { id: viewportAnchorId };
		const bgColor = (value: string) => theme.bg("userMessageBg", value);
		const color = synthetic
			? (value: string) => theme.fg("dim", value)
			: (value: string) => theme.fg("userMessageText", value);
		this.addChild(new Spacer(1));
		const label = synthetic ? "replay" : "user";
		this.addChild(new Text(theme.bold(theme.fg("accent", label)), 1, 0));
		const prompt = new Markdown(text, 1, 1, getMarkdownTheme(), { bgColor, color });
		this.addChild(prompt);
		if (this.#viewportAnchorSource) this.setViewportAnchorSource(prompt, this.#viewportAnchorSource);
		if (!synthetic && options.images && options.images.length > 0) {
			this.#imagePreview = new UserMessageImagesComponent(
				options.images,
				options.showImages ?? true,
				options.requestRepaint,
			);
			this.addChild(this.#imagePreview);
		}
	}

	getRenderRevision(): bigint {
		return super.getRenderRevision() + (this.#imagePreview?.revision ?? 0n);
	}

	setShowImages(show: boolean): void {
		this.#imagePreview?.setShowImages(show);
	}
}
