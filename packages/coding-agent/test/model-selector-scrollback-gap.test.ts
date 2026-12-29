import { describe, expect, it } from "bun:test";
import { getBundledModel, type Model } from "@gajae-code/ai";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { setThemeInstance, theme } from "@gajae-code/coding-agent/modes/theme/theme";
import { type Component, Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { loadTestTheme } from "./helpers/test-theme";

interface HostOptions {
	reflow?: "all" | "except-cursor" | "clip";
	anchor?: "bottom";
	reflowCursorLine?: boolean;
}

class Host extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	constructor(cols: number, rows: number, options: HostOptions) {
		super(cols, rows, {
			isProcessTerminal: true,
			reflowCursorLine: options.reflowCursorLine ?? options.reflow === "all",
		});
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
	}
}

function cardLines(id: string, body: string[], width: number): string[] {
	const blockWidth = Math.max(1, width - 2);
	const inner = Math.max(1, blockWidth - 3);
	const label = ` ${id} `;
	const top = `┌───${label}${"─".repeat(Math.max(0, blockWidth - 4 - label.length - 1))}┐`;
	const rows = [
		top,
		...body.map(line => `│ ${line.padEnd(inner).slice(0, inner)}│`),
		`└${"─".repeat(Math.max(0, blockWidth - 2))}┘`,
	];
	return rows.map(row => ` \x1b[48;5;236m${row.padEnd(blockWidth).slice(0, blockWidth)}\x1b[49m `);
}

function makeCard(id: string, body: string[]) {
	return {
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render: (width: number) => cardLines(id, body, width),
	};
}

function makeSelector(tui: TUI, model: Model) {
	const registry = {
		refresh: () => Promise.resolve(),
		getError: () => undefined,
		getAvailable: () => [model],
		getAll: () => [model],
		getModelProfiles: () => new Map(),
		getCanonicalModelSelections: () => [],
		getDiscoverableProviders: () => [],
		hasConfiguredProviderAuth: () => false,
		isSelectorCircuitOpen: () => false,
		onCatalogChanged: () => () => {},
	} as unknown as ModelRegistry;
	return new ModelSelectorComponent(
		tui,
		model,
		Settings.isolated(),
		registry,
		[],
		() => {},
		() => {},
		{
			temporaryOnly: true,
		},
	);
}

async function verifyModelSelector(options: HostOptions) {
	const term = new Host(120, 24, options);
	const tui = new TUI(term, undefined, { widthSettleMs: 0 });
	const chat = new Container();
	const expected: string[] = [];
	const appendCard = (index: number) => {
		const body = [`[card-${index}-a]`, `[card-${index}-b]`, `[card-${index}-c]`, `[card-${index}-d]`];
		expected.push(`card-${index}`, ...body);
		chat.addChild(makeCard(`card-${index}`, body));
	};
	for (let index = 0; index < 7; index++) appendCard(index);
	const status = { render: () => ["[status]"], invalidate() {} };
	const editor: Component = {
		invalidate() {},
		render: () => ["[editor-0]", "[editor-1]"],
	};
	const composer = new Container();
	composer.addChild(editor);
	tui.addChild(chat);
	tui.addChild(status);
	tui.addChild(composer);
	tui.setViewportAnchorComponent(chat);
	tui.setBottomPinnedComponent(status);
	tui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const model = getBundledModel("openai", "gpt-4o");
	let selector: ModelSelectorComponent | undefined;
	try {
		tui.start();
		await term.waitForRender();
		const before = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());

		selector = makeSelector(tui, model);
		composer.detachChild(editor);
		composer.addChild(selector);
		tui.setTemporaryBottomChrome(true);
		tui.setFocus(selector);
		tui.requestRender();
		await term.waitForRender();
		const opened = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(opened.length).toBe(before.length);

		tui.setTemporaryBottomChrome(false);
		selector.dispose();
		composer.detachChild(selector);
		selector = undefined;
		composer.addChild(editor);
		tui.requestRender();
		await term.waitForRender();
		const closed = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(closed).toEqual(before);

		selector = makeSelector(tui, model);
		composer.detachChild(editor);
		composer.addChild(selector);
		tui.setTemporaryBottomChrome(true);
		tui.setFocus(selector);
		tui.requestRender();
		await term.waitForRender();
		for (let index = 7; index < 10; index++) {
			appendCard(index);
			tui.setViewportOutputSource({ identity: "chat", revision: BigInt(index - 6) });
			tui.requestRender();
			await term.waitForRender();
		}
		expect(term.getScrollBuffer().length).toBe(10 * 6 + 3);

		tui.setTemporaryBottomChrome(false);
		selector.dispose();
		composer.detachChild(selector);
		selector = undefined;
		composer.addChild(editor);
		tui.requestRender();
		await term.waitForRender();
		const closedAfterStream = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(closedAfterStream.length).toBe(10 * 6 + 3);
		expect(closedAfterStream.filter(line => line.length === 0)).toEqual([]);
		const markers = closedAfterStream
			.map(line => /\[card-\d+-[a-z]+\]|card-\d+/.exec(line)?.[0])
			.filter((value): value is string => value !== undefined);
		expect(markers).toEqual(expected);
	} finally {
		selector?.dispose();
		tui.stop();
	}
}

describe("model selector scrollback", () => {
	it("keeps transcript rows deferred until close on Herdr, tmux, and plain hosts", async () => {
		const previousTheme = theme;
		const testTheme = await loadTestTheme();
		setThemeInstance(testTheme);
		try {
			await verifyModelSelector({ reflow: "all", anchor: "bottom" });
			await verifyModelSelector({ reflow: "all" });
			await verifyModelSelector({ reflow: undefined, reflowCursorLine: false });
		} finally {
			setThemeInstance(previousTheme);
		}
	});
});
