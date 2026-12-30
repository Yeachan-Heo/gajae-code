import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { ImageContent } from "@gajae-code/ai/core";
import {
	type Component,
	Container,
	ImageProtocol,
	kittyImageId,
	resetKittyTransmissions,
	setKittyTransmitWriter,
	setTerminalImageProtocol,
	TERMINAL,
	Text,
	TUI,
	withTerminalGraphicsFallback,
} from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { resetSettingsForTest, Settings, settings } from "../../../src/config/settings";
import {
	buildTranscriptComponents,
	createTranscriptMessageComponents,
	type TranscriptRenderHost,
	userMessageDisplayText,
} from "../../../src/modes/components/transcript-components";
import { UserMessageComponent } from "../../../src/modes/components/user-message";
import { initTheme } from "../../../src/modes/theme/theme";
import { SessionManager } from "../../../src/session/session-manager";

// Two distinct valid 4x4 PNGs so image ids and order are unambiguous.
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8AARwzEcQCukw/x0F8jngAAAABJRU5ErkJggg==";
const BLUE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGNgYPiPhIjiAACOsw/xs6MvMwAAAABJRU5ErkJggg==";
const WEBP_BASE64 = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

const originalImageProtocol = TERMINAL.imageProtocol;

function image(data: string, mimeType: string): ImageContent {
	return { type: "image", data, mimeType };
}

function userMessage(
	content: string | Array<{ type: "text"; text: string } | ImageContent>,
	extra: Record<string, unknown> = {},
): AgentMessage {
	return { role: "user", content, timestamp: 1, ...extra } as unknown as AgentMessage;
}

function makeHost(overrides: Partial<TranscriptRenderHost> = {}): TranscriptRenderHost {
	return {
		ui: { requestRender: () => {}, requestLayoutRender: () => {} },
		cwd: process.cwd(),
		hideThinkingBlock: false,
		toolOutputExpanded: false,
		showImages: true,
		readToolResultPreview: false,
		getToolByName: () => undefined,
		...overrides,
	};
}

function renderUserMessage(message: AgentMessage, host: TranscriptRenderHost = makeHost()): UserMessageComponent {
	const components = createTranscriptMessageComponents(message, host);
	expect(components).toHaveLength(1);
	return components[0] as UserMessageComponent;
}

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

beforeAll(async () => {
	await initTheme(false);
});

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	setTerminalImageProtocol(null);
	setKittyTransmitWriter(() => {});
});

afterEach(() => {
	resetSettingsForTest();
	setTerminalImageProtocol(originalImageProtocol);
});

describe("UserMessageComponent inline image preview", () => {
	it("draws Kitty PNG attachments once, in order, below the message text and background", () => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		const transmissions: string[] = [];
		setKittyTransmitWriter(sequence => transmissions.push(sequence));
		const text = "check [image 1] and [image 2]";
		const message = userMessage([{ type: "text", text }, image(RED_PNG, "image/png"), image(BLUE_PNG, "image/png")], {
			synthetic: false,
		});
		const component = renderUserMessage(message, makeHost({ userAnchorId: () => "anchor-42" }));
		try {
			const baseline = new UserMessageComponent(text).render(80);
			const rendered = component.renderWithViewportAnchors(80);
			const lines = rendered.lines;

			expect(lines.slice(0, baseline.length)).toEqual(baseline);
			const placementLines = lines.filter(line => line.includes("\x1b_Ga=p"));
			expect(placementLines).toHaveLength(2);
			expect(placementLines.map(line => Number(/i=(\d+)/.exec(line)?.[1]))).toEqual([
				kittyImageId(RED_PNG),
				kittyImageId(BLUE_PNG),
			]);
			const firstTextRow = lines.findIndex(line => line.includes("check [image 1] and [image 2]"));
			const firstImageRow = lines.findIndex(line => line.includes("\x1b_Ga=p"));
			expect(firstTextRow).toBeGreaterThanOrEqual(0);
			expect(firstImageRow).toBeGreaterThan(firstTextRow);
			expect(rendered.anchors.filter(anchor => anchor?.id === "anchor-42")).toHaveLength(1);

			expect(transmissions.filter(sequence => sequence.includes("a=t"))).toHaveLength(2);
			expect(transmissions.join("")).toContain(`i=${kittyImageId(RED_PNG)}`);
			expect(transmissions.join("")).toContain(`i=${kittyImageId(BLUE_PNG)}`);

			// An ordinary repaint reuses the cached placement without re-transmitting data.
			const repainted = component.render(80);
			expect(repainted).toEqual(lines);
			expect(transmissions.filter(sequence => sequence.includes("a=t"))).toHaveLength(2);
		} finally {
			component.dispose();
		}
	});

	it("converts WebP for Kitty, renders text-only until done, and repaints once", async () => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		const transmissions: string[] = [];
		setKittyTransmitWriter(sequence => transmissions.push(sequence));
		const repainted = Promise.withResolvers<void>();
		const requestRender = vi.fn(() => repainted.resolve());
		const text = "webp [image 1]";
		const message = userMessage([{ type: "text", text }, image(WEBP_BASE64, "image/webp")], { synthetic: false });
		const component = renderUserMessage(message, makeHost({ ui: { requestRender, requestLayoutRender: () => {} } }));
		try {
			const baseline = new UserMessageComponent(text).render(80);
			const initial = component.render(80);
			expect(initial).toEqual(baseline);
			expect(initial.join("\n")).not.toContain("\x1b_Ga=p");

			await repainted.promise;
			const converted = component.render(80);
			expect(converted.join("\n")).toContain("\x1b_Ga=p");
			expect(converted.filter(line => line.includes("\x1b_Ga=p"))).toHaveLength(1);
			expect(converted.slice(0, baseline.length)).toEqual(baseline);
			expect(Bun.stripANSI(converted.join("\n"))).not.toContain("[Image:");
			expect(transmissions.filter(sequence => sequence.includes("a=t"))).toHaveLength(1);
		} finally {
			component.dispose();
		}
	});

	it.each(["reject", "throw"] as const)("leaves text-only output when Kitty conversion fails (%s)", async mode => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		const originalImage = Bun.Image;
		let conversionAttempts = 0;
		class FailingImage {
			constructor() {
				conversionAttempts += 1;
				if (mode === "throw") throw new Error("decode failed");
			}

			png(): { toBase64(): Promise<string> } {
				return { toBase64: () => Promise.reject(new Error("decode failed")) };
			}
		}
		(Bun as unknown as { Image: typeof Bun.Image }).Image = FailingImage as never;
		const requestRender = vi.fn();
		const text = "broken [image 1]";
		const message = userMessage([{ type: "text", text }, image(WEBP_BASE64, "image/webp")], { synthetic: false });
		const component = renderUserMessage(message, makeHost({ ui: { requestRender, requestLayoutRender: () => {} } }));
		try {
			expect(conversionAttempts).toBe(1);
			const baseline = new UserMessageComponent(text).render(80);
			expect(component.render(80)).toEqual(baseline);
			await flushMicrotasks();
			expect(requestRender).not.toHaveBeenCalled();
			const rendered = component.render(80);
			expect(rendered).toEqual(baseline);
			expect(Bun.stripANSI(rendered.join("\n"))).not.toContain("[Image:");
		} finally {
			component.dispose();
			(Bun as unknown as { Image: typeof Bun.Image }).Image = originalImage;
		}
	});

	it.each([
		"resolve",
		"reject",
	] as const)("ignores a Kitty conversion that settles after disposal (%s)", async outcome => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		const originalImage = Bun.Image;
		const conversions: Array<PromiseWithResolvers<string>> = [];
		class DeferredImage {
			png(): { toBase64(): Promise<string> } {
				return {
					toBase64: () => {
						const conversion = Promise.withResolvers<string>();
						conversions.push(conversion);
						return conversion.promise;
					},
				};
			}
		}
		(Bun as unknown as { Image: typeof Bun.Image }).Image = DeferredImage as never;
		const requestRender = vi.fn();
		const text = "dispose [image 1]";
		const message = userMessage([{ type: "text", text }, image(WEBP_BASE64, "image/webp")], { synthetic: false });
		const component = renderUserMessage(message, makeHost({ ui: { requestRender, requestLayoutRender: () => {} } }));
		try {
			expect(conversions).toHaveLength(1);
			const baseline = new UserMessageComponent(text).render(80);
			component.dispose();
			if (outcome === "resolve") conversions[0]?.resolve(WEBP_BASE64);
			else conversions[0]?.reject(new Error("late failure"));
			await flushMicrotasks();
			expect(requestRender).not.toHaveBeenCalled();
			expect(component.render(80)).toEqual(baseline);
		} finally {
			(Bun as unknown as { Image: typeof Bun.Image }).Image = originalImage;
		}
	});

	it("renders iTerm2 and Sixel attachments once below the message text", () => {
		const message = userMessage([{ type: "text", text: "hello image" }, image(RED_PNG, "image/png")], {
			synthetic: false,
		});
		const baseline = new UserMessageComponent("hello image\n\n[image: image/png]").render(60);
		for (const protocol of [ImageProtocol.Iterm2, ImageProtocol.Sixel] as const) {
			setTerminalImageProtocol(protocol);
			const component = renderUserMessage(message);
			try {
				const lines = component.render(60);
				expect(lines.slice(0, baseline.length)).toEqual(baseline);
				const marker = protocol === ImageProtocol.Iterm2 ? "\x1b]1337;File=" : "\x1bP";
				const imageRows = lines.filter(line => line.includes(marker));
				expect(imageRows).toHaveLength(1);
				const textRow = lines.findIndex(line => line.includes("hello image"));
				const imageRow = lines.findIndex(line => line.includes(marker));
				expect(textRow).toBeGreaterThanOrEqual(0);
				expect(imageRow).toBeGreaterThan(textRow);
				expect(Bun.stripANSI(lines.join("\n"))).not.toContain("[Image:");
			} finally {
				component.dispose();
			}
		}
	});

	it("keeps exact text and markers with no blank rows when images are disabled or unsupported", () => {
		const message = userMessage([{ type: "text", text: "hello" }, image(RED_PNG, "image/png")], { synthetic: false });
		const expected = new UserMessageComponent(userMessageDisplayText(message as never)).render(60);

		setTerminalImageProtocol(null);
		const noProtocol = renderUserMessage(message, makeHost({ showImages: true }));
		try {
			const lines = noProtocol.render(60);
			expect(lines).toEqual(expected);
			expect(lines.join("\n")).not.toContain("\x1b_G");
			expect(Bun.stripANSI(lines.join("\n"))).not.toContain("[Image:");
		} finally {
			noProtocol.dispose();
		}

		setTerminalImageProtocol(ImageProtocol.Kitty);
		const hidden = renderUserMessage(message, makeHost({ showImages: false }));
		try {
			const lines = hidden.render(60);
			expect(lines).toEqual(expected);
			expect(lines.join("\n")).not.toContain("\x1b_G");
			expect(Bun.stripANSI(lines.join("\n"))).not.toContain("[Image:");

			hidden.setShowImages(true);
			const shown = hidden.render(60);
			expect(shown.slice(0, expected.length)).toEqual(expected);
			expect(shown.join("\n")).toContain("\x1b_Ga=p");

			hidden.setShowImages(false);
			expect(hidden.render(60)).toEqual(expected);
		} finally {
			hidden.dispose();
		}
	});

	it("respects graphics fallback scopes and inline image size limits", () => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		setKittyTransmitWriter(() => {});
		const message = userMessage([{ type: "text", text: "limits" }, image(RED_PNG, "image/png")], {
			synthetic: false,
		});
		const baseline = new UserMessageComponent("limits\n\n[image: image/png]").render(60);
		const fallbackComponent = renderUserMessage(message);
		try {
			const suppressed = withTerminalGraphicsFallback(() => fallbackComponent.render(60));
			expect(suppressed).toEqual(baseline);
			expect(suppressed.join("\n")).not.toContain("\x1b_G");

			const allowed = withTerminalGraphicsFallback(() => fallbackComponent.render(60), {
				allowCursorNeutralImages: true,
			});
			expect(allowed.join("\n")).toContain("\x1b_Ga=p");

			const fallbackSuppressedIterm = (() => {
				setTerminalImageProtocol(ImageProtocol.Iterm2);
				const itermComponent = renderUserMessage(message);
				try {
					return withTerminalGraphicsFallback(() => itermComponent.render(60));
				} finally {
					itermComponent.dispose();
				}
			})();
			expect(fallbackSuppressedIterm).toEqual(baseline);
			expect(fallbackSuppressedIterm.join("\n")).not.toContain("\x1b]1337;File=");
		} finally {
			fallbackComponent.dispose();
		}

		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		settings.set("tui.maxInlineImageColumns", 4);
		settings.set("tui.maxInlineImageRows", 2);
		const limited = renderUserMessage(message);
		try {
			const lines = limited.render(60);
			const placement = lines.find(line => line.includes("\x1b_Ga=p")) ?? "";
			expect(placement).toContain("c=4");
			expect(placement).toContain("r=2");
			expect(lines.length).toBe(baseline.length + 2);
		} finally {
			limited.dispose();
		}
	});

	it("renders images from a resumed session context and rebuilt transcript", () => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		setKittyTransmitWriter(() => {});
		const sessionManager = SessionManager.inMemory("/tmp/test");
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "resumed [image 1]" }, image(RED_PNG, "image/png")],
			timestamp: 1,
		} as never);
		const context = sessionManager.buildSessionContext();
		const built = buildTranscriptComponents(context.messages, makeHost(), { entryIds: ["entry-1"] });
		expect(built.components).toHaveLength(1);
		const component = built.components[0] as UserMessageComponent;
		try {
			const lines = component.render(60);
			expect(lines.filter(line => line.includes("\x1b_Ga=p"))).toHaveLength(1);
			expect(lines.join("\n")).toContain("resumed [image 1]");
		} finally {
			component.dispose();
		}
	});

	it("renders image-only prompts and rebuilt transcripts with the marker and image", () => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		setKittyTransmitWriter(() => {});
		const message = userMessage([image(RED_PNG, "image/png")], { synthetic: false });
		expect(userMessageDisplayText(message as never)).toBe("[image: image/png]");

		const host = makeHost();
		const built = buildTranscriptComponents([message], host, { entryIds: ["entry-1"] });
		expect(built.components).toHaveLength(1);
		const rebuiltAgain = buildTranscriptComponents([message], host, { entryIds: ["entry-1"] });
		expect(rebuiltAgain.components).toHaveLength(1);
		for (const component of [built.components[0], rebuiltAgain.components[0]] as UserMessageComponent[]) {
			try {
				const lines = component.render(60);
				const text = Bun.stripANSI(lines.join("\n"));
				expect(text).toContain("[image: image/png]");
				expect(lines.filter(line => line.includes("\x1b_Ga=p"))).toHaveLength(1);
				const markerRow = lines.findIndex(line => Bun.stripANSI(line).includes("[image: image/png]"));
				const imageRow = lines.findIndex(line => line.includes("\x1b_Ga=p"));
				expect(markerRow).toBeGreaterThanOrEqual(0);
				expect(imageRow).toBeGreaterThan(markerRow);
			} finally {
				component.dispose();
			}
		}
	});

	it("leaves synthetic and developer messages without images unchanged", () => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		const synthetic = renderUserMessage(
			userMessage("synthetic replay text", { synthetic: true }),
			makeHost({ showImages: true }),
		);
		try {
			expect(synthetic.render(60)).toEqual(new UserMessageComponent("synthetic replay text", true).render(60));
		} finally {
			synthetic.dispose();
		}

		const developerComponent = createTranscriptMessageComponents(
			{ role: "developer", content: "developer note", timestamp: 1 } as unknown as AgentMessage,
			makeHost({ showImages: true }),
		);
		expect(developerComponent).toHaveLength(1);
		try {
			expect(developerComponent[0]!.render(60)).toEqual(new UserMessageComponent("developer note", true).render(60));
		} finally {
			developerComponent[0]!.dispose?.();
		}
	});
});

describe("UserMessageComponent inline images through the real TUI", () => {
	it("emits each image sequence once below the message and keeps later rows clear across a width change", async () => {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		const transmissions: string[] = [];
		setKittyTransmitWriter(sequence => transmissions.push(sequence));
		const terminal = new VirtualTerminal(40, 30, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const message = userMessage([{ type: "text", text: "hi [image 1]" }, image(RED_PNG, "image/png")], {
			synthetic: false,
		});
		const built = buildTranscriptComponents([message], makeHost());
		const components: Component[] = built.components;
		for (const component of components) chat.addChild(component);
		chat.addChild(new Text("LATER_ROW", 1, 0));
		tui.addChild(chat);

		const placementSequences = (text: string): string[] =>
			[...text.matchAll(/\x1b_Ga=p[^\x1b]*/g)].map(match => match[0]);
		const placementRows = (sequence: string): number => Number(/r=(\d+)/.exec(sequence)?.[1] ?? 0);
		try {
			tui.start();
			await terminal.waitForRender();
			await terminal.waitForRender();

			const initialFrame = terminal.getWriteLog().join("");
			const initialPlacements = placementSequences(initialFrame);
			expect(initialPlacements).toHaveLength(1);
			expect(transmissions).toHaveLength(1);
			expect(initialFrame.indexOf("hi [image 1]")).toBeGreaterThanOrEqual(0);
			expect(initialFrame.indexOf("hi [image 1]")).toBeLessThan(initialFrame.indexOf("\x1b_Ga=p"));
			expect(initialFrame.indexOf("\x1b_Ga=p")).toBeLessThan(initialFrame.indexOf("LATER_ROW"));

			const initialRows = plain(terminal.getScrollBuffer());
			const initialUserRow = initialRows.findIndex(line => line.includes("hi [image 1]"));
			const initialLaterRow = initialRows.findIndex(line => line.includes("LATER_ROW"));
			const initialImageRows = placementRows(initialPlacements[0]!);
			expect(initialImageRows).toBeGreaterThan(1);
			expect(initialLaterRow - initialUserRow).toBeGreaterThan(initialImageRows);
			expect(initialRows.slice(initialUserRow + 1, initialLaterRow).every(line => line === "")).toBe(true);

			const chunkCountBeforeRepaint = terminal.getWriteLog().length;
			tui.requestRender();
			await terminal.waitForRender();
			const repaintDelta = terminal.getWriteLog().slice(chunkCountBeforeRepaint).join("");
			expect(repaintDelta).not.toContain("\x1b_Ga=p");
			expect(transmissions).toHaveLength(1);

			const chunkCountBeforeResize = terminal.getWriteLog().length;
			terminal.resize(20, 30);
			await terminal.waitForRender();
			await terminal.waitForRender();
			const resizeDelta = terminal.getWriteLog().slice(chunkCountBeforeResize).join("");
			const resizedPlacements = placementSequences(resizeDelta);
			expect(resizedPlacements).toHaveLength(1);
			expect(placementSequences(terminal.getWriteLog().join(""))).toHaveLength(2);
			expect(transmissions).toHaveLength(1);

			const resizedImageRows = placementRows(resizedPlacements[0]!);
			expect(resizedImageRows).toBeGreaterThan(1);
			expect(resizedImageRows).not.toBe(initialImageRows);
			const resizedRows = plain(terminal.getScrollBuffer());
			const resizedUserRow = resizedRows.findIndex(line => line.includes("hi [image 1]"));
			const resizedLaterRow = resizedRows.findIndex(line => line.includes("LATER_ROW"));
			expect(resizedLaterRow - resizedUserRow).toBeGreaterThan(resizedImageRows);
			expect(resizedRows.slice(resizedUserRow + 1, resizedLaterRow).every(line => line === "")).toBe(true);
		} finally {
			for (const component of components) component.dispose?.();
			tui.stop();
		}
	});

	it("follows the viewport height cap when only the terminal height changes", async () => {
		settings.set("tui.maxInlineImageRows", 0);
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		const transmissions: string[] = [];
		setKittyTransmitWriter(sequence => transmissions.push(sequence));
		const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		const terminal = new VirtualTerminal(80, 30, { isProcessTerminal: true });
		Object.defineProperty(process.stdout, "rows", { configurable: true, get: () => terminal.rows });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const message = userMessage([{ type: "text", text: "hi [image 1]" }, image(RED_PNG, "image/png")], {
			synthetic: false,
		});
		const components = buildTranscriptComponents([message], makeHost()).components;
		for (const component of components) tui.addChild(component);
		tui.addChild(new Text("LATER_ROW", 1, 0));
		const placements = (): Array<{ id: string; rows: number }> =>
			[
				...terminal
					.getWriteLog()
					.join("")
					.matchAll(/\x1b_Ga=p[^\x1b]*/g),
			].map(([sequence]) => ({
				id: /[,;]p=(\d+)/.exec(sequence)?.[1] ?? "",
				rows: Number(/r=(\d+)/.exec(sequence)?.[1]),
			}));
		try {
			tui.start();
			await terminal.waitForRender();
			expect(placements().at(-1)?.rows).toBe(18);
			for (const [height, expected] of [
				[10, 6],
				[30, 18],
			] as const) {
				terminal.resize(80, height);
				await terminal.waitForRender();
				await terminal.waitForRender();
				expect(placements().at(-1)?.rows).toBe(expected);
				const rows = plain(terminal.getScrollBuffer());
				const later = rows.findLastIndex(line => line.includes("LATER_ROW"));
				const user = rows.findLastIndex(line => line.includes("hi [image 1]"));
				expect(later - user).toBeGreaterThan(expected);
				expect(later - user).toBeLessThan(expected + 4);
			}
			// The same placement is resized in place, and its data is sent once.
			expect(new Set(placements().map(placement => placement.id)).size).toBe(1);
			expect(transmissions).toHaveLength(1);
		} finally {
			for (const component of components) component.dispose?.();
			tui.stop();
			if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("keeps preview rows aligned with later content when the transcript occupies native scrollback", async () => {
		settings.set("tui.maxInlineImageRows", 4);
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
		const transmissions: string[] = [];
		setKittyTransmitWriter(sequence => transmissions.push(sequence));
		const terminal = new VirtualTerminal(40, 12, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		for (let index = 0; index < 10; index++) chat.addChild(new Text(`history-${index}`, 1, 0));
		const message = userMessage([{ type: "text", text: "hi [image 1]" }, image(RED_PNG, "image/png")], {
			synthetic: false,
		});
		const components = buildTranscriptComponents([message], makeHost()).components;
		for (const component of components) chat.addChild(component);
		chat.addChild(new Text("LATER_ROW", 1, 0));
		tui.addChild(chat);
		try {
			tui.start();
			await terminal.waitForRender();
			await terminal.waitForRender();
			const frame = terminal.getWriteLog().join("");
			expect([...frame.matchAll(/\x1b_Ga=p/g)]).toHaveLength(1);
			expect(transmissions).toHaveLength(1);
			const rows = plain(terminal.getScrollBuffer());
			for (let index = 0; index < 10; index++) expect(rows).toContain(` history-${index}`);
			const userRow = rows.findIndex(line => line.includes("hi [image 1]"));
			const laterRow = rows.findIndex(line => line.includes("LATER_ROW"));
			const placement = /\x1b_Ga=p[^\x1b]*r=(\d+)/.exec(frame);
			const imageRows = Number(placement?.[1] ?? 0);
			expect(imageRows).toBe(4);
			expect(laterRow - userRow).toBeGreaterThan(imageRows);
			expect(rows.slice(userRow + 1, laterRow).every(line => line === "")).toBe(true);
		} finally {
			for (const component of components) component.dispose?.();
			tui.stop();
		}
	});
});
