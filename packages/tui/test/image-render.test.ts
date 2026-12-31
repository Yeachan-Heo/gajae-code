import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Image } from "@gajae-code/tui/components/image";
import {
	type CellDimensions,
	encodeKittyPlacement,
	encodeKittyPlacementDelete,
	encodeKittyTransmission,
	encodeKittyTransmit,
	extractKittyPlacementRecords,
	extractKittyPlacementReferences,
	getCellDimensions,
	ImageProtocol,
	isTerminalGraphicsFallbackActive,
	isWindowsTerminalPreviewSixelSupported,
	kittyImageId,
	renderImage,
	resetKittyTransmissions,
	setCellDimensions,
	setKittyTransmitWriter,
	TERMINAL,
	withTerminalGraphicsFallback,
} from "@gajae-code/tui/terminal-capabilities";

type MutableTerminalInfo = {
	imageProtocol: ImageProtocol | null;
};

const terminal = TERMINAL as unknown as MutableTerminalInfo;
const BASE64_DUMMY = "AA==";
const SQUARE_DIMENSIONS = { widthPx: 100, heightPx: 100 };
const BASE64_ONE_PIXEL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

function parseKittyParam(sequence: string, key: "c" | "r" | "i" | "p"): number | null {
	const match = sequence.match(new RegExp(`(?:^|[,;\\x1b_G])${key}=(\\d+)`));
	if (!match) return null;
	return Number.parseInt(match[1], 10);
}

function parseITermWidth(sequence: string): string | null {
	const match = sequence.match(/width=([^;:]+)/);
	return match?.[1] ?? null;
}

/**
 * Minimal model of kitty graphics terminal state. Implements the spec rules
 * that matter for placement lifecycles:
 * - transmitting data (a=t / a=T) without i= creates a fresh anonymous image
 *   every time; with a=T each emission also creates a NEW placement — the
 *   original stacking bug;
 * - transmitting data for an EXISTING client image id deletes the image and
 *   all of its placements before storing the new data;
 * - a=p creates-or-replaces exactly the (i, p) placement it names.
 */
class KittyTerminalModel {
	images = new Map<string, string>();
	placements = new Map<string, string>(); // "imageKey:placementId" -> imageKey
	#autoPlacementCounter = 0;
	#anonImageCounter = 0;
	#pending?: { params: Map<string, string>; data: string };

	apply(output: string): void {
		const escapeRegex = /\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g;
		let match: RegExpExecArray | null = escapeRegex.exec(output);
		while (match) {
			const params = new Map<string, string>();
			for (const part of (match[1] ?? "").split(",")) {
				const eq = part.indexOf("=");
				if (eq > 0) params.set(part.slice(0, eq), part.slice(eq + 1));
			}
			const data = match[2] ?? "";

			if (this.#pending) {
				this.#pending.data += data;
				if (params.get("m") !== "1") {
					const done = this.#pending;
					this.#pending = undefined;
					this.#finishTransmission(done.params, done.data);
				}
			} else {
				const action = params.get("a") ?? "t";
				if (action === "t" || action === "T") {
					if (params.get("m") === "1") {
						this.#pending = { params, data };
					} else {
						this.#finishTransmission(params, data);
					}
				} else if (action === "p") {
					const imageKey = params.get("i");
					if (imageKey && this.images.has(imageKey)) {
						const placementId = params.get("p") ?? `auto${++this.#autoPlacementCounter}`;
						this.placements.set(`${imageKey}:${placementId}`, imageKey);
					}
				} else if (action === "d" && params.get("d")?.toLowerCase() === "i") {
					const imageKey = params.get("i");
					if (imageKey) {
						const placementId = params.get("p");
						if (placementId) {
							this.placements.delete(`${imageKey}:${placementId}`);
						} else {
							for (const key of Array.from(this.placements.keys())) {
								if (key.startsWith(`${imageKey}:`)) this.placements.delete(key);
							}
						}
					}
				}
			}
			match = escapeRegex.exec(output);
		}
	}

	#finishTransmission(params: Map<string, string>, data: string): void {
		// Without a client id every transmission stores a fresh anonymous image.
		const imageKey = params.get("i") ?? `anon${++this.#anonImageCounter}`;
		if (this.images.has(imageKey)) {
			// Spec: re-transmitting an existing id deletes the image AND all placements.
			this.images.delete(imageKey);
			for (const key of Array.from(this.placements.keys())) {
				if (key.startsWith(`${imageKey}:`)) this.placements.delete(key);
			}
		}
		this.images.set(imageKey, data);
		if (params.get("a") === "T") {
			const placementId = params.get("p") ?? `auto${++this.#autoPlacementCounter}`;
			this.placements.set(`${imageKey}:${placementId}`, imageKey);
		}
	}
}

describe("terminal image rendering", () => {
	const originalProtocol = TERMINAL.imageProtocol;
	let originalCellDims: CellDimensions;

	beforeEach(() => {
		originalCellDims = { ...getCellDimensions() };
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		terminal.imageProtocol = null;
		resetKittyTransmissions();
		setKittyTransmitWriter(() => {});
	});

	afterEach(() => {
		setCellDimensions(originalCellDims);
		terminal.imageProtocol = originalProtocol;
		setKittyTransmitWriter(sequence => process.stdout.write(sequence));
	});

	it("fits Kitty images within max width and max height while preserving aspect ratio", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const result = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, {
			maxWidthCells: 10,
			maxHeightCells: 2,
		});

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(2);
		expect(parseKittyParam(result?.sequence ?? "", "c")).toBe(2);
		expect(parseKittyParam(result?.sequence ?? "", "r")).toBe(2);
	});

	it("uses intrinsic image size when no bounds are provided", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const result = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS);

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(10);
		expect(parseKittyParam(result?.sequence ?? "", "c")).toBe(10);
		expect(parseKittyParam(result?.sequence ?? "", "r")).toBe(10);
	});

	it("reduces iTerm2 width when max height is the limiting bound", () => {
		terminal.imageProtocol = ImageProtocol.Iterm2;
		const result = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, {
			maxWidthCells: 10,
			maxHeightCells: 2,
		});

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(2);
		expect(parseITermWidth(result?.sequence ?? "")).toBe("2");
		expect(result?.sequence).toContain("height=auto");
	});

	it("encodes SIXEL output when protocol is SIXEL", () => {
		terminal.imageProtocol = ImageProtocol.Sixel;
		const result = renderImage(BASE64_ONE_PIXEL_PNG, SQUARE_DIMENSIONS, {
			maxWidthCells: 10,
			maxHeightCells: 2,
		});

		expect(result).not.toBeNull();
		expect(result?.rows).toBe(2);
		expect(result?.sequence.startsWith("\x1bP")).toBe(true);
	});

	it("uses textual image fallback only within scoped graphics fallback", () => {
		terminal.imageProtocol = ImageProtocol.Sixel;
		const image = new Image(
			BASE64_ONE_PIXEL_PNG,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2, refetch: () => BASE64_ONE_PIXEL_PNG },
			SQUARE_DIMENSIONS,
		);

		expect(image.render(20).join("\n")).toContain("\x1bP");
		const fallbackLines = withTerminalGraphicsFallback(() => image.render(20));
		expect(fallbackLines.join("\n")).toContain("[image/png");
		expect(fallbackLines.join("\n")).not.toContain("\x1bP");
		expect(image.render(20).join("\n")).toContain("\x1bP");
	});

	it("restores nested graphics fallback state after exceptions", () => {
		expect(isTerminalGraphicsFallbackActive()).toBe(false);
		expect(() =>
			withTerminalGraphicsFallback(() =>
				withTerminalGraphicsFallback(() => {
					expect(isTerminalGraphicsFallbackActive()).toBe(true);
					throw new Error("expected");
				}),
			),
		).toThrow("expected");
		expect(isTerminalGraphicsFallbackActive()).toBe(false);
	});

	it("permits kitty images inside an opted-in graphics fallback scope", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const image = new Image(
			BASE64_ONE_PIXEL_PNG,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2, refetch: () => BASE64_ONE_PIXEL_PNG },
			SQUARE_DIMENSIONS,
		);

		// Plain fallback scope still suppresses kitty.
		const suppressed = withTerminalGraphicsFallback(() => image.render(20));
		expect(suppressed.join("\n")).toContain("[image/png");
		expect(suppressed.join("\n")).not.toContain("\x1b_G");

		// Opted-in scope renders the cursor-neutral kitty placement.
		const permitted = withTerminalGraphicsFallback(() => image.render(20), { allowCursorNeutralImages: true });
		expect(permitted.join("\n")).toContain("\x1b_G");

		// Outside any scope, unchanged.
		expect(image.render(20).join("\n")).toContain("\x1b_G");
	});

	it("keeps cursor-advancing protocols suppressed in an opted-in fallback scope", () => {
		terminal.imageProtocol = ImageProtocol.Sixel;
		const image = new Image(
			BASE64_ONE_PIXEL_PNG,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2, refetch: () => BASE64_ONE_PIXEL_PNG },
			SQUARE_DIMENSIONS,
		);

		const permitted = withTerminalGraphicsFallback(() => image.render(20), { allowCursorNeutralImages: true });
		expect(permitted.join("\n")).toContain("[image/png");
		expect(permitted.join("\n")).not.toContain("\x1bP");
	});

	it("revokes cursor-neutral permission in nested scopes that do not opt in", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const image = new Image(
			BASE64_ONE_PIXEL_PNG,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2, refetch: () => BASE64_ONE_PIXEL_PNG },
			SQUARE_DIMENSIONS,
		);

		const lines = withTerminalGraphicsFallback(() => withTerminalGraphicsFallback(() => image.render(20)), {
			allowCursorNeutralImages: true,
		});
		expect(lines.join("\n")).toContain("[image/png");
		expect(lines.join("\n")).not.toContain("\x1b_G");
	});

	it("Image component places the kitty escape on the first row without cursor-up", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const image = new Image(
			BASE64_DUMMY,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2 },
			SQUARE_DIMENSIONS,
		);

		const lines = image.render(20);

		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("a=p");
		expect(lines[0]).toContain("c=2");
		expect(lines[0]).toContain("r=2");
		expect(lines[0]).toContain("C=1");
		expect(lines[0]).not.toContain("\x1b[1A");
		expect(lines[1]).toBe("");
	});

	it("Image component keeps the cursor-up layout for cursor-advancing protocols", () => {
		terminal.imageProtocol = ImageProtocol.Iterm2;
		const image = new Image(
			BASE64_DUMMY,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2 },
			SQUARE_DIMENSIONS,
		);

		const lines = image.render(20);

		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe("");
		expect(lines[1]).toContain("\x1b[1A");
	});
});

describe("kitty transmit/placement split (dedup on repaint)", () => {
	const originalProtocol = TERMINAL.imageProtocol;
	let originalCellDims: CellDimensions;
	let transmitted: string[];

	beforeEach(() => {
		originalCellDims = { ...getCellDimensions() };
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		terminal.imageProtocol = ImageProtocol.Kitty;
		resetKittyTransmissions();
		transmitted = [];
		setKittyTransmitWriter(sequence => transmitted.push(sequence));
	});

	afterEach(() => {
		setCellDimensions(originalCellDims);
		terminal.imageProtocol = originalProtocol;
		setKittyTransmitWriter(sequence => process.stdout.write(sequence));
	});

	it("derives a stable non-zero image id from content", () => {
		const a = kittyImageId(BASE64_DUMMY);
		const b = kittyImageId(BASE64_DUMMY);
		const c = kittyImageId(BASE64_ONE_PIXEL_PNG);

		expect(a).toBe(b);
		expect(a).not.toBe(0);
		expect(a).not.toBe(c);
	});

	it("transmits image data exactly once per image id across renders", () => {
		const first = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, { maxWidthCells: 10, maxHeightCells: 2 });
		const second = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, { maxWidthCells: 10, maxHeightCells: 2 });

		expect(transmitted).toHaveLength(1);
		expect(transmitted[0]).toContain("a=t");
		expect(transmitted[0]).toContain(`i=${kittyImageId(BASE64_DUMMY)}`);
		// Returned sequences are placement-only: no pixel payload, idempotent.
		expect(first?.sequence).toBe(second?.sequence ?? "");
		expect(first?.sequence).toContain("a=p");
		expect(first?.sequence).not.toContain(BASE64_DUMMY);
	});

	it("carries i= on the first chunk of chunked transmissions", () => {
		const longData = "A".repeat(9000);
		const sequence = encodeKittyTransmit(longData, 42);
		const chunks = sequence.split("\x1b\\").filter(Boolean);

		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks[0]).toContain("a=t");
		expect(chunks[0]).toContain("i=42");
		expect(chunks[0]).toContain("m=1");
		expect(chunks.at(-1)).toContain("m=0");
	});

	it("keeps every chunked transmit escape inside the kitty 4096-byte cap", () => {
		const payload = "A".repeat(9000);
		const chunks = encodeKittyTransmit(payload, 42).split("\x1b\\").filter(Boolean);
		expect(chunks.length).toBeGreaterThan(1);
		// +2 for the `\x1b\\` terminator removed by the split.
		for (const chunk of chunks) expect(chunk.length + 2).toBeLessThanOrEqual(4096);
		// Kitty requires every chunk except the last to be a multiple of 4 bytes.
		const data = chunks.map(chunk => chunk.slice(chunk.indexOf(";") + 1));
		for (const chunk of data.slice(0, -1)) expect(chunk.length % 4).toBe(0);
		expect(data.join("")).toBe(payload);
	});

	it("holds every chunking invariant across payload lengths", () => {
		// Property-style sweep: the per-frame budget depends on the header length, so
		// chunk boundaries must stay valid for every payload size, not just the one
		// fixed example above.
		// Payloads are standard base64: the encoder rejects anything outside RFC 4648.
		for (let length = 1; length <= 12_000; length = length < 64 ? length + 1 : Math.ceil(length * 1.7)) {
			const payload = Buffer.from(new Uint8Array(length)).toString("base64");
			const chunks = encodeKittyTransmit(payload, 42).split("\x1b\\").filter(Boolean);
			const data = chunks.map(chunk => chunk.slice(chunk.indexOf(";") + 1));
			expect(data.join("")).toBe(payload);
			expect(data.every(chunk => chunk.length > 0)).toBe(true);
			for (const chunk of data.slice(0, -1)) expect(chunk.length % 4).toBe(0);
			for (const chunk of chunks) expect(chunk.length + 2).toBeLessThanOrEqual(4096);
			expect(chunks[0]?.startsWith("\x1b_G")).toBe(true);
			expect(chunks[0]?.includes("i=42")).toBe(true);
			// A single frame carries no `m=` flag at all; a chunked upload marks every
			// frame but the last as continuing.
			if (chunks.length === 1) continue;
			for (const [index, chunk] of chunks.entries()) {
				const more = index === chunks.length - 1 ? "m=0" : "m=1";
				const params = chunk.slice(3, chunk.indexOf(";"));
				expect(params.endsWith(`,${more}`) || params === more).toBe(true);
				expect(params.includes("i=42")).toBe(index === 0);
			}
		}
	});

	it("holds frame invariants for generated headers and payloads", () => {
		// The per-frame budget is header-length dependent, so both inputs are
		// generated: every frame must stay inside the kitty cap, only the first frame
		// may carry the header, and every continuation frame must be a 4-byte quantum.
		for (const header of ["a=t", "a=t,f=100,q=2,i=42", "a=t,f=100,q=2,i=42,c=80,r=24,C=1,Y=12", "i=1"]) {
			for (let length = 1; length <= 9_000; length = length < 32 ? length + 1 : Math.ceil(length * 2.3)) {
				const payload = Buffer.from(new Uint8Array(length)).toString("base64");
				const chunks = encodeKittyTransmission(header, payload).split("\x1b\\").filter(Boolean);
				const data = chunks.map(chunk => chunk.slice(chunk.indexOf(";") + 1));
				expect(data.join(""), `${header}/${length}`).toBe(payload);
				expect(
					data.every(chunk => chunk.length > 0),
					`${header}/${length}`,
				).toBe(true);
				for (const chunk of data.slice(0, -1)) expect(chunk.length % 4, `${header}/${length}`).toBe(0);
				for (const chunk of chunks) expect(chunk.length + 2, `${header}/${length}`).toBeLessThanOrEqual(4096);
				expect(chunks[0]?.includes(header), `${header}/${length}`).toBe(true);
				if (chunks.length === 1) continue;
				for (const [index, chunk] of chunks.entries()) {
					const more = index === chunks.length - 1 ? "m=0" : "m=1";
					const params = chunk.slice(3, chunk.indexOf(";"));
					expect(params.endsWith(`,${more}`) || params === more, `${header}/${length}/${index}`).toBe(true);
					expect(params.includes(header), `${header}/${length}/${index}`).toBe(index === 0);
				}
			}
		}
	});

	it("retries Kitty pixel transmission after the writer rejects the first attempt", () => {
		let attempts = 0;
		setKittyTransmitWriter(() => {
			attempts += 1;
			if (attempts === 1) throw new Error("transmit rejected");
		});

		expect(() =>
			renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, {
				imageId: 42,
				placementId: 43,
				maxWidthCells: 2,
				maxHeightCells: 2,
			}),
		).toThrow("transmit rejected");
		const replay = renderImage(BASE64_DUMMY, SQUARE_DIMENSIONS, {
			imageId: 42,
			placementId: 43,
			maxWidthCells: 2,
			maxHeightCells: 2,
		});

		expect(attempts).toBe(2);
		expect(replay?.sequence).toContain("a=p,i=42,p=43");
	});

	it("repainting one component does not delete a sibling placement with identical content", () => {
		const makeImage = () =>
			new Image(
				BASE64_DUMMY,
				"image/png",
				{ fallbackColor: text => text },
				{ maxWidthCells: 10, maxHeightCells: 2 },
				SQUARE_DIMENSIONS,
			);

		const componentA = makeImage();
		const componentB = makeImage();
		const model = new KittyTerminalModel();

		// Initial paint of both components.
		const linesA = componentA.render(20).join("\n");
		const linesB = componentB.render(20).join("\n");
		for (const transmit of transmitted) model.apply(transmit);
		model.apply(linesA);
		model.apply(linesB);

		expect(model.images.size).toBe(1);
		expect(model.placements.size).toBe(2);
		expect(transmitted).toHaveLength(1);

		// Diff-renderer repaints A's line (e.g. transcript scrolled): the same
		// cached line is re-emitted. B's placement must survive.
		const placementsBefore = new Set(model.placements.keys());
		model.apply(linesA);
		model.apply(linesA);

		expect(model.placements.size).toBe(2);
		expect(new Set(model.placements.keys())).toEqual(placementsBefore);
		expect(transmitted).toHaveLength(1);
	});

	it("soft-deletes only the named placement for identical-content siblings", () => {
		const makeImage = () =>
			new Image(
				BASE64_DUMMY,
				"image/png",
				{ fallbackColor: text => text },
				{ maxWidthCells: 10, maxHeightCells: 2 },
				SQUARE_DIMENSIONS,
			);
		const componentA = makeImage();
		const componentB = makeImage();
		const model = new KittyTerminalModel();
		const linesA = componentA.render(20).join("\n");
		const linesB = componentB.render(20).join("\n");
		for (const transmit of transmitted) model.apply(transmit);
		model.apply(linesA);
		model.apply(linesB);

		const [placementA] = extractKittyPlacementReferences(linesA);
		const [placementB] = extractKittyPlacementReferences(linesB);
		expect(placementA).toBeDefined();
		expect(placementB).toBeDefined();
		model.apply(encodeKittyPlacementDelete(placementA!));

		expect(model.images.size).toBe(1);
		expect(new Set(model.placements.keys())).toEqual(new Set([`${placementB!.imageId}:${placementB!.placementId}`]));
		model.apply(linesA);
		expect(model.images.size).toBe(1);
		expect(model.placements.size).toBe(2);
		expect(transmitted).toHaveLength(1);
	});

	it("encodes cropped Kitty source geometry without changing extracted placement references", () => {
		const sequence = encodeKittyPlacement({
			imageId: 7,
			placementId: 8,
			columns: 4,
			rows: 2,
			source: { x: 0, y: 25, width: 100, height: 75 },
		});

		expect(sequence).toBe("\x1b_Ga=p,i=7,p=8,c=4,r=2,x=0,y=25,w=100,h=75,C=1,q=2\x1b\\");
		expect(extractKittyPlacementRecords(sequence)).toEqual([
			{
				imageId: 7,
				placementId: 8,
				rows: 2,
				geometry: { columns: 4, sourceWidthPx: 100, sourceHeightPx: 75 },
			},
		]);
		expect(extractKittyPlacementReferences(sequence)).toEqual([{ imageId: 7, placementId: 8, rows: 2 }]);
	});

	it("extracts multiple bounded placement commands from one line", () => {
		const first = "\x1b_Ga=p,i=1,p=2,r=3,C=1,q=2\x1b\\";
		const second = "\x1b_Ga=p,i=4294967295,p=4294967295,r=4294967295,C=1,q=2\x1b\\";

		expect(extractKittyPlacementReferences(`${first}text${second}`)).toEqual([
			{ imageId: 1, placementId: 2, rows: 3 },
			{ imageId: 4294967295, placementId: 4294967295, rows: 4294967295 },
		]);
	});

	it("rejects malformed, ambiguous, payload-bearing, and unbounded placement commands", () => {
		const invalid = [
			"\x1b_Ga=p,i=123junk,p=7,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=123,p=7,r=2junk,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=4294967296,p=7,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=4294967296,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,r=4294967296,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=0,p=8,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=0,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,r=0,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=-7,p=8,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=+7,p=8,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7.0,p=8,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7e0,p=8,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i= 7,p=8,r=2,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,r=2,C=0,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,r=2,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,C=1,q=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,r=2;AAAA\x1b\\",
			"\x1b_Ga=t,a=p,i=7,p=8,r=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,p=9,r=2\x1b\\",
			"\x1b_Ga=p,i=7,p=8,r=2,m=1\x1b\\",
			"\x1b_Ga=t,i=7,p=8,r=2\x1b\\",
			"\x1b_Ga=T,i=7,p=8,r=2;AAAA\x1b\\",
			"\x1b_Ga=d,d=i,i=7,p=8\x1b\\",
			"\x1b_Ga=p,i=7,p=8,r=2",
		];
		for (const sequence of invalid) expect(extractKittyPlacementReferences(sequence)).toEqual([]);
		expect(extractKittyPlacementReferences(`\x1b_Ga=p,i=7,p=8,r=2\x1b\\${"x".repeat(256 * 1024)}`)).toEqual([]);
		expect(extractKittyPlacementReferences("x".repeat(256 * 1024 + 1))).toEqual([]);
	});

	it("legacy a=T emission stacks placements in the terminal model (regression contrast)", () => {
		// Documents the failure mode this change fixes: bare a=T without ids
		// stores a fresh anonymous image AND a new placement on every repaint.
		const model = new KittyTerminalModel();
		const legacy = `\x1b_Ga=T,f=100,q=2,c=2,r=2;${BASE64_DUMMY}\x1b\\`;

		model.apply(legacy);
		model.apply(legacy);
		model.apply(legacy);

		expect(model.placements.size).toBe(3);
		expect(model.images.size).toBe(3);
	});

	it("re-renders of the same Image component reuse the same placement", () => {
		const image = new Image(
			BASE64_DUMMY,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10, maxHeightCells: 2, refetch: () => BASE64_DUMMY },
			SQUARE_DIMENSIONS,
		);
		const model = new KittyTerminalModel();

		const first = image.render(20).join("\n");
		image.invalidate();
		const second = image.render(20).join("\n");

		for (const transmit of transmitted) model.apply(transmit);
		model.apply(first);
		model.apply(second);

		expect(second).toBe(first);
		expect(model.placements.size).toBe(1);
		expect(transmitted).toHaveLength(1);
	});

	it("Image component releases source base64 after successful protocol render", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const image = new Image(
			BASE64_DUMMY,
			"image/png",
			{ fallbackColor: text => text },
			{ maxWidthCells: 10 },
			SQUARE_DIMENSIONS,
		);

		const lines = image.render(20);

		expect(lines[0]).toContain("\x1b_G");
		expect(image.retainedBase64DataForTest).toBeUndefined();
	});

	it("Image component refetches released base64 when an invalidated render needs re-encoding", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		let refetchCount = 0;
		const image = new Image(
			BASE64_DUMMY,
			"image/png",
			{ fallbackColor: text => text },
			{
				maxWidthCells: 10,
				refetch: () => {
					refetchCount++;
					return BASE64_DUMMY;
				},
			},
			SQUARE_DIMENSIONS,
		);

		image.render(20);
		image.invalidate();
		const lines = image.render(12);

		expect(refetchCount).toBe(1);
		expect(lines[0]).toContain("\x1b_G");
		expect(image.retainedBase64DataForTest).toBeUndefined();
	});

	it("Image component falls back gracefully after invalidation when released base64 cannot be refetched", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const image = new Image(
			BASE64_DUMMY,
			"image/png",
			{ fallbackColor: text => `fallback:${text}` },
			{ maxWidthCells: 10, filename: "sample.png" },
			SQUARE_DIMENSIONS,
		);

		image.render(20);
		image.invalidate();
		const lines = image.render(12);

		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("fallback:");
		expect(lines[0]).toContain("sample.png");
	});
});

describe("Windows Terminal Preview SIXEL detection", () => {
	it("requires Windows platform, WT session, and known version 1.22+", () => {
		expect(
			isWindowsTerminalPreviewSixelSupported(
				{ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal", TERM_PROGRAM_VERSION: "1.22.2362.0" },
				"win32",
			),
		).toBe(true);
		expect(
			isWindowsTerminalPreviewSixelSupported(
				{ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal", TERM_PROGRAM_VERSION: "1.21.0.0" },
				"win32",
			),
		).toBe(false);
		expect(
			isWindowsTerminalPreviewSixelSupported({ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal" }, "win32"),
		).toBe(false);
		expect(
			isWindowsTerminalPreviewSixelSupported(
				{ WT_SESSION: "1", TERM_PROGRAM: "Windows_Terminal", TERM_PROGRAM_VERSION: "1.22.2362.0" },
				"linux",
			),
		).toBe(false);
	});
});
