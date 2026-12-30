import {
	Image,
	ImageProtocol,
	isCursorNeutralImagePermittedInFallback,
	isTerminalGraphicsFallbackActive,
	TERMINAL,
} from "@gajae-code/tui";
import { resolveImageOptions } from "../../tools/render-utils";

export interface KittyImageInput {
	key: string;
	data: string;
	mimeType: string;
}

export interface ConvertedImage {
	data: string;
	mimeType: string;
}

interface ConversionEntry {
	sourceData: string;
	sourceMimeType: string;
	state: "converting" | "done" | "failed";
	png?: string;
}

/** Terminal graphics are suppressed when rendering a text-only fallback surface. */
export function terminalImageGraphicsSuppressed(): boolean {
	return (
		isTerminalGraphicsFallbackActive() &&
		!(TERMINAL.imageProtocol === ImageProtocol.Kitty && isCursorNeutralImagePermittedInFallback())
	);
}

/** Convert a base64 image to PNG base64 for the Kitty graphics protocol. */
export function convertImageToPng(data: string): Promise<string> {
	return new Bun.Image(Buffer.from(data, "base64")).png().toBase64();
}

/** Create a terminal Image with the shared inline-image size limits and refetch hook. */
export function createTerminalImage(data: string, mimeType: string, fallbackColor: (text: string) => string): Image {
	return new Image(data, mimeType, { fallbackColor }, { resolveLimits: resolveImageOptions, refetch: () => data });
}

/**
 * Tracks Kitty PNG conversions for a keyed set of images. Each key maps to one
 * image source; sources are compared by reference/value so the base64 payload is
 * never copied or concatenated into hash keys. Late conversions after an image
 * is replaced, removed, or the owner is disposed are ignored.
 */
export class KittyImageConversionStore {
	#entries = new Map<string, ConversionEntry>();
	#generations = new Map<string, number>();
	#disposed = false;
	#revision = 0;

	constructor(private readonly onConverted: () => void) {}

	get revision(): number {
		return this.#revision;
	}

	/**
	 * Reconcile the active image set. When `convertToPng` is true (Kitty), start
	 * PNG conversions for non-PNG images that have not been attempted yet. Failed
	 * conversions stay failed until their source changes or is removed.
	 */
	sync(inputs: readonly KittyImageInput[], convertToPng: boolean): void {
		if (this.#disposed) return;
		const active = new Map<string, KittyImageInput>();
		for (const input of inputs) {
			if (!input.data || !input.mimeType) continue;
			active.set(input.key, input);
		}

		for (const [key, entry] of this.#entries) {
			const input = active.get(key);
			if (!input || input.data !== entry.sourceData || input.mimeType !== entry.sourceMimeType) {
				this.#entries.delete(key);
				this.#bumpGeneration(key);
			}
		}
		if (!convertToPng) return;

		for (const input of active.values()) {
			if (input.mimeType === "image/png") continue;
			if (this.#entries.has(input.key)) continue;
			const generation = this.#bumpGeneration(input.key);
			const entry: ConversionEntry = {
				sourceData: input.data,
				sourceMimeType: input.mimeType,
				state: "converting",
			};
			this.#entries.set(input.key, entry);
			let conversion: Promise<string>;
			try {
				conversion = convertImageToPng(input.data);
			} catch {
				entry.state = "failed";
				continue;
			}
			conversion.then(
				png => {
					if (this.#disposed || this.#generations.get(input.key) !== generation) return;
					if (this.#entries.get(input.key) !== entry) return;
					entry.png = png;
					entry.state = "done";
					this.#revision += 1;
					try {
						this.onConverted();
					} catch {
						// A repaint callback must not turn a completed conversion into a failure.
					}
				},
				() => {
					if (this.#disposed || this.#generations.get(input.key) !== generation) return;
					if (this.#entries.get(input.key) !== entry) return;
					entry.state = "failed";
				},
			);
		}
	}

	/** Resolve an input to Kitty-renderable PNG data, or null while converting/failed. */
	resolve(input: KittyImageInput): ConvertedImage | null {
		if (!input.data || !input.mimeType) return null;
		if (input.mimeType === "image/png") return { data: input.data, mimeType: input.mimeType };
		const entry = this.#entries.get(input.key);
		if (
			entry?.state === "done" &&
			entry.png !== undefined &&
			entry.sourceData === input.data &&
			entry.sourceMimeType === input.mimeType
		) {
			return { data: entry.png, mimeType: "image/png" };
		}
		return null;
	}

	/** Converted PNG entries in key order, for logical visible-projection hashing. */
	convertedEntries(): Array<{
		key: string;
		data: string;
		mimeType: string;
		sourceData: string;
		sourceMimeType: string;
	}> {
		const entries: Array<{
			key: string;
			data: string;
			mimeType: string;
			sourceData: string;
			sourceMimeType: string;
		}> = [];
		for (const [key, entry] of this.#entries) {
			if (entry.state !== "done" || entry.png === undefined) continue;
			entries.push({
				key,
				data: entry.png,
				mimeType: "image/png",
				sourceData: entry.sourceData,
				sourceMimeType: entry.sourceMimeType,
			});
		}
		entries.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
		return entries;
	}

	#bumpGeneration(key: string): number {
		const next = (this.#generations.get(key) ?? 0) + 1;
		this.#generations.set(key, next);
		return next;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#entries.clear();
		this.#generations.clear();
	}
}
