import {
	Container,
	Markdown,
	type MarkdownTheme,
	type MouseEvent,
	matchesKey,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@gajae-code/tui";
import { sanitizeText } from "@gajae-code/utils";
import { getMarkdownTheme, theme } from "../theme/theme";
import type { TranscriptItemRegistry, TranscriptSourcePayload } from "../transcript-item-registry";
import { DynamicBorder } from "./dynamic-border";
import {
	buildToolTranscriptEntry,
	createToolTranscriptRenderDescriptor,
	renderToolDisplayLines,
	type ToolTranscriptRenderDescriptor,
} from "./tool-transcript-format";

const INDENT = "    ";
const PAGE_SIZE = 15;
const PREVIEW_LINES = 4;

export type TranscriptViewerEntry = {
	id: string;
	kind: string;
	label?: string;
	payload: TranscriptSourcePayload;
	copyable?: boolean;
	foldable?: boolean;
	rawViewable?: boolean;
	getDisplayText?: (expanded: boolean) => string;
	renderDescriptor?: ToolTranscriptRenderDescriptor;
	richRenderEligible?: boolean;
	/** Whether the underlying component starts in its expanded state. */
	defaultExpanded?: boolean;
	/** Main-TUI component rendering for embedded Agent Hub transcripts. */
	renderMainLines?: (width: number, expanded: boolean, raw: boolean) => string[];
	renderMainVersion?: string;
	/** Apply a fold toggle to the real component(s) before re-rendering main lines. */
	toggleExpanded?: (expanded: boolean) => void;
};

export type TranscriptViewerOverlayOptions = {
	title?: string;
	getEntries: () => readonly TranscriptViewerEntry[];
	onClose: () => void;
	requestRender?: () => void;
	copyToClipboard?: (text: string) => void;
	onError?: (message: string) => void;
	enterExpands?: boolean;
	initialSelection?: "first" | "latest";
	followTail?: boolean;
	getHeaderLines?: () => readonly string[];
	getFooterLines?: () => readonly string[];
	maxExpandedLines?: number;
	footerControls?: string;
	getEntryText?: (entry: TranscriptViewerEntry, expanded: boolean) => string;
};

type RenderedEntry = { lineStart: number; lineCount: number };

export type TranscriptViewState = {
	selectedEntryId?: string;
	selectedIndex: number;
	scrollOffset: number;
	scrollAnchorId?: string;
	scrollAnchorOffset: number;
	expandedEntryIds: readonly string[];
	rawEntryIds: readonly string[];
	fullscreen: boolean;
	followingTail: boolean;
};

export const __transcriptViewerPerfCounters = {
	enabled: false,
	layoutCacheHits: 0,
	layoutCacheMisses: 0,
	refreshRuns: 0,
	rebuildRuns: 0,
	snapshot() {
		return {
			layoutCacheHits: this.layoutCacheHits,
			layoutCacheMisses: this.layoutCacheMisses,
			refreshRuns: this.refreshRuns,
			rebuildRuns: this.rebuildRuns,
		};
	},
	enable(): void {
		this.enabled = true;
	},
	disable(): void {
		this.enabled = false;
	},
	reset(): void {
		this.layoutCacheHits = 0;
		this.layoutCacheMisses = 0;
		this.refreshRuns = 0;
		this.rebuildRuns = 0;
	},
};

/** Message-agnostic, modal transcript browser over resolved projection entries. */
export class TranscriptViewerOverlay extends Container {
	#options: TranscriptViewerOverlayOptions;
	#entries: readonly TranscriptViewerEntry[] = [];
	#renderedEntries: RenderedEntry[] = [];
	#expanded = new Set<string>();
	#foldSeen = new Set<string>();
	#raw = new Set<string>();
	#selected = 0;
	#scrollOffset = 0;
	#viewportHeight = 20;
	#lines: string[] = [];
	#fullscreen = false;
	#mdTheme: MarkdownTheme = getMarkdownTheme();
	#width = 80;
	#initialized = false;
	#contentOrigin = 3;
	#followTailPending = false;
	#skipFollowTailOnce = false;
	#followTailActive = false;
	#layoutCache = new Map<string, Map<string, string[]>>();
	#embedded = false;

	constructor(options: TranscriptViewerOverlayOptions) {
		super();
		this.#options = options;
		this.#followTailActive = options.followTail === true;
		this.refresh();
	}

	get selectedEntryId(): string | undefined {
		return this.#entries[this.#selected]?.id;
	}
	get isFullscreen(): boolean {
		return this.#fullscreen;
	}
	get followingTail(): boolean {
		return this.#followTailActive;
	}
	/** Scroll the embedded or full-screen transcript by rows, suspending follow on upward motion. */
	scrollByLines(delta: number): void {
		if (!Number.isFinite(delta)) return;
		const lines = Math.trunc(delta);
		if (lines === 0) return;
		if (lines < 0) {
			this.#followTailActive = false;
			this.#followTailPending = false;
		}
		const maxScroll = Math.max(0, this.#lines.length - this.#viewportHeight);
		const next = Math.max(0, Math.min(this.#scrollOffset + lines, maxScroll));
		if (next === this.#scrollOffset) return;
		this.#scrollOffset = next;
		this.#requestRender();
	}
	captureView(): TranscriptViewState {
		const anchorIndex = this.#renderedEntries.findIndex(
			entry => this.#scrollOffset >= entry.lineStart && this.#scrollOffset < entry.lineStart + entry.lineCount,
		);
		const anchor = this.#renderedEntries[anchorIndex];
		return {
			selectedEntryId: this.selectedEntryId,
			selectedIndex: this.#selected,
			scrollOffset: this.#scrollOffset,
			scrollAnchorId: anchor ? this.#entries[this.#fullscreen ? this.#selected : anchorIndex]?.id : undefined,
			scrollAnchorOffset: anchor ? this.#scrollOffset - anchor.lineStart : 0,
			expandedEntryIds: [...this.#expanded],
			rawEntryIds: [...this.#raw],
			fullscreen: this.#fullscreen,
			followingTail: this.#followTailActive,
		};
	}
	/** Restore a target's view after refresh() has loaded that target's entries. */
	restoreView(state: TranscriptViewState): void {
		const selectedIndex = this.#entries.findIndex(entry => entry.id === state.selectedEntryId);
		this.#selected =
			selectedIndex >= 0 ? selectedIndex : Math.max(0, Math.min(state.selectedIndex, this.#entries.length - 1));
		this.#expanded = new Set(state.expandedEntryIds);
		this.#foldSeen = new Set(this.#entries.map(entry => entry.id));
		this.#raw = new Set(state.rawEntryIds);
		this.#fullscreen = state.fullscreen;
		this.#followTailActive = state.followingTail;
		this.#followTailPending = state.followingTail;
		this.#skipFollowTailOnce = false;
		if (state.followingTail) this.#selected = Math.max(0, this.#entries.length - 1);
		this.#rebuild();
		const anchorIndex = this.#entries.findIndex(entry => entry.id === state.scrollAnchorId);
		const anchor =
			anchorIndex >= 0 && (!this.#fullscreen || anchorIndex === this.#selected)
				? this.#renderedEntries[this.#fullscreen ? 0 : anchorIndex]
				: undefined;
		this.#scrollOffset = anchor
			? anchor.lineStart + Math.max(0, Math.min(state.scrollAnchorOffset, anchor.lineCount - 1))
			: state.scrollOffset;
		this.#requestRender();
	}
	/** True when the saved selection and scroll anchor are present in the loaded entries. */
	canRestoreView(state: TranscriptViewState): boolean {
		const hasEntry = (id: string | undefined) => id === undefined || this.#entries.some(entry => entry.id === id);
		return hasEntry(state.selectedEntryId) && hasEntry(state.scrollAnchorId);
	}
	refresh(identityMap?: ReadonlyMap<string, string>, preserveLayoutCache = false): void {
		if (__transcriptViewerPerfCounters.enabled) __transcriptViewerPerfCounters.refreshRuns++;
		// Incremental sources explicitly invalidate same-id payload patches before requesting a
		// preserving refresh. Other source changes conservatively drop all layout variants.
		if (!preserveLayoutCache) this.#layoutCache.clear();
		const previous = this.selectedEntryId;
		const previousPosition = this.#selected;
		const reconciledPrevious = previous ? (identityMap?.get(previous) ?? previous) : undefined;
		const wasAtTail = this.#selected >= this.#entries.length - 1;
		this.#entries = this.#options.getEntries();
		for (const entry of this.#entries) {
			if (!this.#foldSeen.has(entry.id)) {
				this.#foldSeen.add(entry.id);
				if (entry.defaultExpanded) this.#expanded.add(entry.id);
			}
		}
		const reconciledIndex = reconciledPrevious
			? this.#entries.findIndex(entry => entry.id === reconciledPrevious)
			: -1;
		if (this.#options.initialSelection === "latest" && !this.#initialized)
			this.#selected = Math.max(0, this.#entries.length - 1);
		else if (reconciledIndex >= 0) this.#selected = reconciledIndex;
		else this.#selected = Math.min(previousPosition, Math.max(0, this.#entries.length - 1));
		this.#followTailPending = Boolean(
			this.#followTailActive && !this.#skipFollowTailOnce && (wasAtTail || !this.#initialized),
		);
		if (this.#initialized && this.#followTailActive && wasAtTail && !this.#skipFollowTailOnce)
			this.#selected = Math.max(0, this.#entries.length - 1);
		this.#skipFollowTailOnce = false;
		const selectionDisplaced = this.#selected !== previousPosition || this.selectedEntryId !== previous;
		const wasInitialized = this.#initialized;
		this.#initialized = true;
		this.#rebuild();
		if (wasInitialized && selectionDisplaced) this.#revealSelected();
	}
	invalidateLayoutEntries(entryIds: readonly string[]): void {
		for (const id of entryIds) this.#layoutCache.delete(id);
	}
	override render(width: number): string[] {
		this.#embedded = false;
		const nextWidth = Math.max(1, width);
		const widthChanged = nextWidth !== this.#width;
		this.#width = nextWidth;
		if (widthChanged) this.#layoutCache.clear();
		if (widthChanged || getMarkdownTheme() !== this.#mdTheme) this.#rebuild();
		const defaultHeader = this.#fullscreen
			? [theme.fg("accent", "Transcript block")]
			: [theme.fg("accent", sanitizeText(this.#options.title ?? "Transcript"))];
		const header = this.#fullscreen
			? defaultHeader
			: [...defaultHeader, ...(this.#options.getHeaderLines?.() ?? []).map(sanitizeText)];
		const defaultFooter = this.#fullscreen
			? [theme.fg("dim", "Esc:back  j/k:scroll  PgUp/PgDn:page")]
			: [
					theme.fg(
						"dim",
						sanitizeText(
							this.#options.footerControls ??
								"j/k:select  Space:expand  Enter:fullscreen  y:copy  Y:metadata  r:raw  g/G:top/bottom  Esc:close",
						),
					),
				];
		const footer = this.#fullscreen ? [] : (this.#options.getFooterLines?.() ?? []).map(sanitizeText).filter(Boolean);
		const available = (process.stdout.rows || 40) - header.length - footer.length - defaultFooter.length - 5;
		const showRange = !this.#fullscreen && this.#lines.length > Math.max(5, available);
		this.#viewportHeight = Math.max(5, available - Number(showRange));
		this.#contentOrigin = header.length + 2;
		const maxScroll = Math.max(0, this.#lines.length - this.#viewportHeight);
		if (this.#followTailPending) {
			this.#scrollOffset = maxScroll;
			this.#followTailPending = false;
		}
		this.#scrollOffset = Math.max(0, Math.min(this.#scrollOffset, maxScroll));
		const visible = this.#lines.slice(this.#scrollOffset, this.#scrollOffset + this.#viewportHeight);
		if (showRange)
			footer.push(
				theme.fg("dim", `[${this.#scrollOffset + 1}-${this.#scrollOffset + visible.length}/${this.#lines.length}]`),
			);
		footer.push(...defaultFooter);
		const lines = [
			...new DynamicBorder().render(this.#width),
			...header.map(line => ` ${line}`),
			...new DynamicBorder().render(this.#width),
		];
		lines.push(...visible.map(line => ` ${line}`));
		for (let i = visible.length; i < this.#viewportHeight; i++) lines.push("");
		lines.push("", ...footer.map(line => ` ${line}`), ...new DynamicBorder().render(this.#width));
		return lines.map(line => truncateToWidth(line, this.#width));
	}

	/** Render only the scrolling transcript rows for an embedding host. */
	renderEmbedded(width: number, viewportHeight: number, contentOrigin = 0): { lines: string[]; range?: string } {
		this.#embedded = true;
		const nextWidth = Math.max(1, width);
		const widthChanged = nextWidth !== this.#width;
		this.#width = nextWidth;
		if (widthChanged) this.#layoutCache.clear();
		if (widthChanged || getMarkdownTheme() !== this.#mdTheme) this.#rebuild();
		this.#viewportHeight = Math.max(1, viewportHeight);
		this.#contentOrigin = Math.max(0, contentOrigin);
		const maxScroll = Math.max(0, this.#lines.length - this.#viewportHeight);
		if (this.#followTailPending) {
			this.#scrollOffset = maxScroll;
			this.#followTailPending = false;
		}
		this.#scrollOffset = Math.max(0, Math.min(this.#scrollOffset, maxScroll));
		const visible = this.#lines.slice(this.#scrollOffset, this.#scrollOffset + this.#viewportHeight);
		const range =
			this.#lines.length > this.#viewportHeight
				? `[${this.#scrollOffset + 1}-${this.#scrollOffset + visible.length}/${this.#lines.length}]`
				: undefined;
		return { lines: visible.map(line => truncateToWidth(line, this.#width)), range };
	}

	handleMouse(event: MouseEvent): void {
		if (event.kind === "wheel") {
			this.scrollByLines((event.direction ?? 0) * 3);
			return;
		}
		if (event.kind !== "click" || this.#fullscreen) return;
		// Render has a border, header, and border before the first viewport row.
		const contentLine = this.#scrollOffset + (event.localY ?? event.y) - this.#contentOrigin;
		const index = this.#renderedEntries.findIndex(
			entry => contentLine >= entry.lineStart && contentLine < entry.lineStart + entry.lineCount,
		);
		if (index < 0) return;
		this.#followTailActive = false;
		this.#selected = index;
		this.#move(0);
		this.#requestRender();
	}
	/** Scroll the embedded/viewer transcript by raw rows (wheel or pane-aware host). */
	scrollByLines(delta: number): boolean {
		if (!Number.isFinite(delta)) return false;
		const step = Math.trunc(delta);
		if (step === 0) return false;
		const maxScroll = Math.max(0, this.#lines.length - this.#viewportHeight);
		const next = Math.max(0, Math.min(maxScroll, this.#scrollOffset + step));
		if (next === this.#scrollOffset) return false;
		this.#followTailActive = false;
		this.#followTailPending = false;
		this.#scrollOffset = next;
		this.#requestRender();
		return true;
	}

	handleInput(keyData: string): void {
		if (matchesKey(keyData, "escape")) {
			if (this.#fullscreen) {
				this.#fullscreen = false;
				this.#scrollOffset = 0;
				this.#rebuild();
				this.#requestRender();
			} else this.#options.onClose();
			return;
		}
		if (this.#fullscreen) {
			this.#scroll(keyData);
			return;
		}
		const count = this.#entries.length;
		if (keyData === "j" || matchesKey(keyData, "down")) {
			this.#move(1);
			return;
		}
		if (keyData === "k" || matchesKey(keyData, "up")) {
			this.#move(-1);
			return;
		}
		if (matchesKey(keyData, "pageDown")) {
			this.#page(1);
			return;
		}
		if (matchesKey(keyData, "pageUp")) {
			this.#page(-1);
			return;
		}
		if (keyData === "g") {
			this.#followTailActive = false;
			this.#followTailPending = false;
			this.#selected = 0;
			this.#rebuild();
			this.#scrollOffset = 0;
			this.#requestRender();
			return;
		}
		if (keyData === "G") {
			this.#followTailActive = true;
			this.#followTailPending = true;
			this.#selected = Math.max(0, count - 1);
			this.#rebuild();
			this.#scrollOffset = this.#lines.length;
			this.#requestRender();
			return;
		}
		if (keyData === " " || (this.#options.enterExpands && (matchesKey(keyData, "enter") || keyData === "\r"))) {
			this.#toggleExpand();
			return;
		}
		if (!this.#options.enterExpands && (matchesKey(keyData, "enter") || keyData === "\r")) {
			this.#followTailActive = false;
			this.#fullscreen = true;
			this.#scrollOffset = 0;
			this.#rebuild();
			this.#requestRender();
			return;
		}
		if (keyData === "y") {
			this.#copy(false);
			return;
		}
		if (keyData === "Y") {
			this.#copy(true);
			return;
		}
		if (keyData === "r") {
			const entry = this.#entries[this.#selected];
			if (entry?.rawViewable !== false) {
				this.#raw.has(entry.id) ? this.#raw.delete(entry.id) : this.#raw.add(entry.id);
				this.#rebuild();
				this.#requestRender();
			}
		}
	}

	#scroll(keyData: string): void {
		this.#followTailActive = false;
		this.#followTailPending = false;
		if (keyData === "j" || matchesKey(keyData, "down") || matchesKey(keyData, "pageDown"))
			this.#scrollOffset += PAGE_SIZE;
		if (keyData === "k" || matchesKey(keyData, "up") || matchesKey(keyData, "pageUp"))
			this.#scrollOffset -= PAGE_SIZE;
		this.#requestRender();
	}
	#revealSelected(): void {
		const entry = this.#renderedEntries[this.#fullscreen ? 0 : this.#selected];
		if (!entry) return;
		const viewportHeight = Math.max(1, this.#viewportHeight);
		const entryBottom = entry.lineStart + entry.lineCount;
		if (entry.lineCount >= viewportHeight) {
			if (this.#scrollOffset + viewportHeight <= entry.lineStart)
				this.#scrollOffset = Math.max(0, entry.lineStart - 1);
			else if (this.#scrollOffset >= entryBottom) this.#scrollOffset = Math.max(0, entryBottom - viewportHeight);
		} else {
			if (entry.lineStart < this.#scrollOffset) this.#scrollOffset = Math.max(0, entry.lineStart - 1);
			if (entryBottom > this.#scrollOffset + viewportHeight)
				this.#scrollOffset = Math.max(0, entryBottom - viewportHeight + 1);
		}
	}
	#move(delta: number): void {
		this.#selected = Math.max(0, Math.min(this.#selected + delta, this.#entries.length - 1));
		if (delta !== 0) {
			this.#followTailActive = false;
			this.#followTailPending = false;
		}
		this.#rebuild();
		this.#revealSelected();
		this.#requestRender();
	}
	#page(direction: 1 | -1): void {
		this.#followTailActive = false;
		this.#followTailPending = false;
		this.#selected = Math.max(0, Math.min(this.#selected + direction * 5, this.#entries.length - 1));
		this.#rebuild();
		this.#scrollOffset += direction * PAGE_SIZE;
		this.#requestRender();
	}
	#toggleExpand(): void {
		this.#followTailActive = false;
		const entry = this.#entries[this.#selected];
		if (!entry || entry.foldable === false) return;
		const expanding = !this.#expanded.has(entry.id);
		if (expanding) this.#expanded.add(entry.id);
		else this.#expanded.delete(entry.id);
		entry.toggleExpanded?.(expanding);
		if (entry.renderMainLines) this.invalidateLayoutEntries([entry.id]);
		this.#rebuild();
		if (expanding) {
			this.#scrollOffset = this.#renderedEntries[this.#selected]?.lineStart ?? 0;
			this.#skipFollowTailOnce = true;
		}
		this.#requestRender();
	}
	resetSourceState(): void {
		this.#expanded.clear();
		this.#foldSeen.clear();
		this.#raw.clear();
		this.#scrollOffset = 0;
		this.#initialized = false;
		this.#fullscreen = false;
		this.#skipFollowTailOnce = false;
		this.#followTailPending = false;
		this.#followTailActive = this.#options.followTail === true;
	}

	#copy(metadata: boolean): void {
		const entry = this.#entries[this.#selected];
		if (!entry || entry.copyable === false) return;
		try {
			this.#options.copyToClipboard?.(
				metadata ? JSON.stringify(entry.payload.metadata, null, 2) : entry.payload.text,
			);
		} catch {
			this.#options.onError?.("Failed to copy transcript entry to clipboard.");
		}
	}
	#requestRender(): void {
		this.#options.requestRender?.();
	}
	#rebuild(): void {
		if (__transcriptViewerPerfCounters.enabled) __transcriptViewerPerfCounters.rebuildRuns++;
		// Theme is tracked by reference outside the variant key; a reference change clears
		// the whole cache so plain and markdown layouts pick up new markdown colors.
		const currentMdTheme = getMarkdownTheme();
		if (currentMdTheme !== this.#mdTheme) {
			this.#mdTheme = currentMdTheme;
			this.#layoutCache.clear();
		}
		const lines: string[] = [];
		this.#renderedEntries = [];
		const display = this.#fullscreen ? this.#entries.slice(this.#selected, this.#selected + 1) : this.#entries;
		const contentWidth = Math.max(1, this.#width - INDENT.length - 1);
		for (const entry of display) {
			const start = lines.length;
			const entryLines = this.#renderEntryLines(entry, contentWidth);
			lines.push(...entryLines);
			// Cumulative positions are recomputed from cached line lengths on every rebuild
			// so PR2c can later separate virtual coordinates from materialized lines.
			this.#renderedEntries.push({ lineStart: start, lineCount: entryLines.length });
		}
		this.#lines = lines.length ? lines : [theme.fg("dim", "No transcript entries yet.")];
	}
	#renderEntryLines(entry: TranscriptViewerEntry, contentWidth: number): string[] {
		const selected = entry.id === this.selectedEntryId;
		const expanded = this.#fullscreen || this.#expanded.has(entry.id);
		const raw = this.#raw.has(entry.id);
		if (entry.renderMainLines) {
			const richWidth = this.#embedded ? this.#width : Math.max(1, this.#width - 1);
			const richKey = `main|${expanded ? 1 : 0}|${raw ? 1 : 0}|${entry.renderMainVersion ?? ""}|${richWidth}`;
			let richVariants = this.#layoutCache.get(entry.id);
			const richCached = richVariants?.get(richKey);
			if (richCached) {
				if (__transcriptViewerPerfCounters.enabled) __transcriptViewerPerfCounters.layoutCacheHits++;
				return richCached;
			}
			if (__transcriptViewerPerfCounters.enabled) __transcriptViewerPerfCounters.layoutCacheMisses++;
			const richLines = entry.renderMainLines(richWidth, expanded, raw);
			if (!richVariants) {
				richVariants = new Map();
				this.#layoutCache.set(entry.id, richVariants);
			}
			richVariants.set(richKey, richLines);
			return richLines;
		}
		const variantKey = `${expanded ? 1 : 0}|${raw ? 1 : 0}|${selected ? 1 : 0}|${contentWidth}`;
		let variants = this.#layoutCache.get(entry.id);
		if (variants) {
			const cached = variants.get(variantKey);
			if (cached) {
				if (__transcriptViewerPerfCounters.enabled) __transcriptViewerPerfCounters.layoutCacheHits++;
				return cached;
			}
		}
		if (__transcriptViewerPerfCounters.enabled) __transcriptViewerPerfCounters.layoutCacheMisses++;
		const lines: string[] = [];
		lines.push("");
		lines.push(
			`${selected ? theme.fg("accent", "▶") : " "} ${theme.fg("muted", `[${sanitizeText(entry.label ?? entry.kind)}]`)}`,
		);
		if (
			!raw &&
			expanded &&
			selected &&
			entry.kind === "tool" &&
			entry.richRenderEligible === true &&
			entry.renderDescriptor
		) {
			for (const line of renderToolDisplayLines(entry.renderDescriptor, contentWidth, theme))
				lines.push(`${INDENT}${line}`);
		} else {
			const text = sanitizeText(
				(raw
					? entry.payload.text
					: (this.#options.getEntryText?.(entry, expanded) ??
						entry.getDisplayText?.(expanded) ??
						entry.payload.text)
				).trim(),
			);
			if (raw)
				for (const line of text.split("\n"))
					for (const wrapped of wrapTextWithAnsi(line, contentWidth)) lines.push(`${INDENT}${wrapped}`);
			else if (expanded) {
				const rendered = this.#markdown(text, contentWidth);
				const limit = this.#options.maxExpandedLines ?? Number.POSITIVE_INFINITY;
				lines.push(...rendered.slice(0, limit));
				if (rendered.length > limit)
					lines.push(`${INDENT}${theme.fg("dim", `... ${rendered.length - limit} more lines`)}`);
			} else {
				const preview = text.split("\n").slice(0, PREVIEW_LINES);
				for (const line of preview) lines.push(`${INDENT}${truncateToWidth(line, contentWidth)}`);
				if (text.split("\n").length > PREVIEW_LINES) lines.push(`${INDENT}${theme.fg("dim", "... more (Space)")}`);
			}
		}
		if (!variants) {
			variants = new Map();
			this.#layoutCache.set(entry.id, variants);
		}
		variants.set(variantKey, lines);
		return lines;
	}
	#markdown(text: string, width: number): string[] {
		return new Markdown(text, 0, 0, this.#mdTheme).render(width).map(line => `${INDENT}${line.trimEnd()}`);
	}
}

type ToolTranscriptMetadata = {
	name: string;
	arguments: Record<string, unknown>;
	intent?: unknown;
	resultText: string;
	isError: boolean;
	hasResult: boolean;
};

function hasToolTranscriptMetadata(
	metadata: Readonly<Record<string, unknown>>,
): metadata is Readonly<ToolTranscriptMetadata> {
	return (
		typeof metadata.name === "string" &&
		metadata.arguments !== null &&
		typeof metadata.arguments === "object" &&
		!Array.isArray(metadata.arguments) &&
		typeof metadata.resultText === "string" &&
		typeof metadata.isError === "boolean" &&
		typeof metadata.hasResult === "boolean"
	);
}

/** Main-session adapter over the registry's canonical payload resolver. */
export function transcriptViewerEntries(registry: TranscriptItemRegistry): TranscriptViewerEntry[] {
	return registry.items().flatMap(item => {
		const payload = registry.resolveSourcePayload(item.id);
		if (!payload) return [];
		const capabilities = registry.capabilities(item.id);
		const label =
			item.kind === "assistant-text"
				? "Response"
				: item.kind === "assistant-thinking"
					? "Thinking"
					: item.kind === "tool"
						? String(payload.metadata.name ?? "Tool")
						: item.kind === "user"
							? "User"
							: item.kind;
		const toolMetadata = hasToolTranscriptMetadata(payload.metadata) ? payload.metadata : undefined;
		if (item.kind === "tool" && toolMetadata)
			return [
				buildToolTranscriptEntry({
					canonicalPayload: payload,
					renderDescriptor: createToolTranscriptRenderDescriptor({
						name: toolMetadata.name,
						args: toolMetadata.arguments,
						intent: toolMetadata.intent,
						resultContent: toolMetadata.resultText,
						detailsData: payload.metadata.detailsData,
						isError: toolMetadata.isError,
						hasResult: toolMetadata.hasResult,
					}),
					capabilities: capabilities ?? { copyable: true, foldable: true, rawViewable: true },
					identity: { id: item.id, label },
				}),
			];
		return [{ id: item.id, kind: item.kind, label, payload, ...capabilities }];
	});
}
