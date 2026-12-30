import type { AssistantMessage, ImageContent, Usage } from "@gajae-code/ai/core";
import {
	type Component,
	Container,
	Image,
	ImageProtocol,
	isCursorNeutralImagePermittedInFallback,
	isTerminalGraphicsFallbackActive,
	isViewportAnchorSourceRenderer,
	Markdown,
	type MarkdownTheme,
	Spacer,
	TERMINAL,
	Text,
	type ViewportAnchorSource,
} from "@gajae-code/tui";
import { SvgFigure } from "@gajae-code/tui/chat/svg-figure";
import { formatNumber } from "@gajae-code/utils";
import { settings } from "../../config/settings";
import { renderDeepInterviewAssistantText } from "../../deep-interview/render-middleware";
import { getMarkdownTheme, theme } from "../../modes/theme/theme";
import { isSilentAbort } from "../../session/messages";
import {
	isProviderSafetyStop,
	type ProviderSafetyStopHintSession,
	resolveProviderSafetyStopHint,
} from "../../session/provider-safety-stop-hint";
import { resolveImageOptions } from "../../tools/render-utils";

const THINKING_REPETITION_ELIDE_MIN_RUN = 24;
const THINKING_REPETITION_VISIBLE_TOKENS = 3;
const THINKING_REPETITION_TOKEN_PATTERN = /[\p{L}\p{N}_'-]{1,32}/gu;

/** @internal Performance counters exposed for streaming regression tests. */
export const __assistantMessagePerfCounters = {
	elideThinkingCalls: 0,
	reset(): void {
		this.elideThinkingCalls = 0;
	},
};

function trimIfNeeded(text: string): string {
	const len = text.length;
	if (len === 0) return "";
	const first = text.charCodeAt(0);
	const last = text.charCodeAt(len - 1);
	if (first > 0x20 && first < 0x7f && last > 0x20 && last < 0x7f) return text;
	return text.trim();
}

interface VisibleBlockEntry {
	readonly kind: "text" | "thinking" | "thinking-hidden";
	readonly raw: string;
	readonly display: string;
}

interface VisibleContentSnapshot {
	readonly streamingMode: "none" | "streaming" | "final";
	readonly blocks: readonly VisibleBlockEntry[];
	readonly statusKind: "none" | "aborted" | "error" | "message-error";
	readonly statusMessage: string;
	readonly safetyHint: string | undefined;
	readonly hasUsage: boolean;
	readonly usageInput: number;
	readonly usageCacheWrite: number;
	readonly usageOutput: number;
	readonly usageCacheRead: number;
	readonly toolImagesRevision: number;
	readonly convertedToolImagesRevision: number;
}

function sameVisibleSnapshot(a: VisibleContentSnapshot, b: VisibleContentSnapshot): boolean {
	if (
		a.streamingMode !== b.streamingMode ||
		a.statusKind !== b.statusKind ||
		a.statusMessage !== b.statusMessage ||
		a.safetyHint !== b.safetyHint ||
		a.hasUsage !== b.hasUsage ||
		a.usageInput !== b.usageInput ||
		a.usageCacheWrite !== b.usageCacheWrite ||
		a.usageOutput !== b.usageOutput ||
		a.usageCacheRead !== b.usageCacheRead ||
		a.toolImagesRevision !== b.toolImagesRevision ||
		a.convertedToolImagesRevision !== b.convertedToolImagesRevision ||
		a.blocks.length !== b.blocks.length
	) {
		return false;
	}
	for (let i = 0; i < a.blocks.length; i += 1) {
		const ab = a.blocks[i]!;
		const bb = b.blocks[i]!;
		if (ab.kind !== bb.kind) return false;
		if (ab.raw !== bb.raw && ab.display !== bb.display) return false;
	}
	return true;
}

let assistantMarkdownThemeBase: MarkdownTheme | undefined;
let cachedAssistantMarkdownTheme: MarkdownTheme | undefined;

function getAssistantMarkdownTheme(): MarkdownTheme {
	const base = getMarkdownTheme();
	if (base === assistantMarkdownThemeBase && cachedAssistantMarkdownTheme) return cachedAssistantMarkdownTheme;
	assistantMarkdownThemeBase = base;
	cachedAssistantMarkdownTheme = {
		...base,
		resolveSvgFigure: (source, context) => {
			if (!settings.get("terminal.showImages")) return null;
			const graphicsSuppressed =
				isTerminalGraphicsFallbackActive() &&
				!(TERMINAL.imageProtocol === ImageProtocol.Kitty && isCursorNeutralImagePermittedInFallback());
			if (!TERMINAL.imageProtocol) return null; // Stable environment: cache the code fallback.
			if (graphicsSuppressed) return undefined; // The suppression scope can end; retry on repaint.
			const palette = theme.getSvgPalette();
			const previous = context.previous instanceof SvgFigure ? context.previous : undefined;
			const figure =
				previous ??
				new SvgFigure({
					theme: { fallbackColor: (text: string) => theme.fg("toolOutput", text) },
					palette,
					onChange: context.onChange,
				});
			figure.update(source, context.closed || !context.streaming, context.closed, palette);
			if (figure.retryable) {
				// A failed preview remains a code block, but must observe layout changes
				// so a smaller terminal canvas can retry the same source.
				figure.render(context.width);
				return undefined;
			}
			return figure.failed ? null : figure;
		},
	};
	return cachedAssistantMarkdownTheme;
}

interface ThinkingRepetitionToken {
	text: string;
	normalized: string;
	start: number;
	end: number;
}

function elideRunawayThinkingRepetition(text: string): string {
	__assistantMessagePerfCounters.elideThinkingCalls += 1;
	const tokens: ThinkingRepetitionToken[] = [];
	for (const match of text.matchAll(THINKING_REPETITION_TOKEN_PATTERN)) {
		if (match.index === undefined) continue;
		tokens.push({
			text: match[0],
			normalized: match[0].toLocaleLowerCase("en-US"),
			start: match.index,
			end: match.index + match[0].length,
		});
	}

	let runStart = 0;
	for (let i = 1; i <= tokens.length; i++) {
		const current = tokens[i];
		const previous = tokens[i - 1];
		if (current && previous && current.normalized === previous.normalized) continue;

		const runLength = i - runStart;
		if (runLength >= THINKING_REPETITION_ELIDE_MIN_RUN) {
			const first = tokens[runStart];
			const last = tokens[i - 1];
			if (!first || !last) return text;

			const visibleCount = Math.min(THINKING_REPETITION_VISIBLE_TOKENS, runLength);
			const visible = Array.from({ length: visibleCount }, () => first.text).join(" ");
			const omitted = runLength - visibleCount;
			const marker = `${visible} … [thinking loop elided: "${first.text}" repeated ${omitted} more times]`;
			return `${text.slice(0, first.start)}${marker}${text.slice(last.end)}`.trim();
		}

		runStart = i;
	}

	return text;
}

interface AssistantMessageUpdateOptions {
	streaming?: boolean;
}

type AssistantChildDescriptor = {
	key: string;
	component: Component;
	anchorSource?: ViewportAnchorSource;
};

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	#contentContainer: Container;
	#lastMessage?: AssistantMessage;
	#toolImagesByCallId = new Map<string, ImageContent[]>();
	#usageInfo?: Usage;
	#convertedKittyImages = new Map<string, ImageContent & { source: string }>();
	#kittyConversionsInFlight = new Map<string, string>();
	#toolImageGenerations = new Map<string, number>();
	#unsubscribeSettings?: () => void;

	#responseHeader = new Text(theme.bold(theme.fg("statusLineModel", "gajae")), 1, 0);
	#contentBlocksCache = new WeakMap<object, { source: string; component: Component }>();
	#processedThinkingCache = new WeakMap<object, { raw: string; display: string }>();
	#lastStreaming = false;
	#childComponents = new Map<string, Component>();
	#contentBlockKeys = new WeakMap<object, string>();
	#nextContentBlockKey = 0;
	#reusableChildren = new WeakSet<Component>();
	#viewportAnchorId?: string;
	#visibleSnapshot?: VisibleContentSnapshot;
	#visibleSignatureInitialized = false;
	#toolImagesRevision = 0;
	#convertedToolImagesRevision = 0;
	#disposed = false;
	// Cached Markdown children can outlive their attachment to this assistant.
	// Session/live-parent validity belongs to the owner, not the paint lifetime.
	readonly #requestRepaint?: () => void;
	constructor(
		message?: AssistantMessage,
		private hideThinkingBlock = false,
		onImageUpdate?: () => void,
		viewportAnchorId?: string,
		private readonly onVisibleMutation?: () => void,
		private readonly hintSession?: ProviderSafetyStopHintSession,
	) {
		super();
		this.#viewportAnchorId = viewportAnchorId;
		if (onImageUpdate) {
			this.#requestRepaint = () => {
				if (!this.#disposed) onImageUpdate();
			};
		}

		this.#contentContainer = new Container();
		this.addChild(this.#contentContainer);

		if (message) {
			this.updateContent(message);
		} else {
			this.#visibleSnapshot = this.#buildVisibleSnapshot();
		}
		this.#visibleSignatureInitialized = true;
		this.#unsubscribeSettings = settings.onChanged(path => {
			if (path !== "terminal.showImages") return;
			for (const block of this.#lastMessage?.content ?? []) {
				if (block.type !== "text") continue;
				const cached = this.#contentBlocksCache.get(block);
				if (cached?.component instanceof Markdown) cached.component.invalidate();
			}
			this.#requestRepaint?.();
		});
	}

	#displayThinking(block: { thinking: string }, prevBlock?: VisibleBlockEntry): string {
		const raw = block.thinking;
		if (prevBlock && prevBlock.kind === "thinking" && prevBlock.raw === raw) {
			return prevBlock.display;
		}
		const cached = this.#processedThinkingCache.get(block);
		if (cached?.raw === raw) {
			return cached.display;
		}
		const prevBlocks = this.#visibleSnapshot?.blocks;
		if (prevBlocks) {
			for (let i = 0; i < prevBlocks.length; i += 1) {
				const entry = prevBlocks[i]!;
				if (entry.kind === "thinking" && entry.raw === raw) {
					this.#processedThinkingCache.set(block, { raw, display: entry.display });
					return entry.display;
				}
			}
		}
		const trimmed = trimIfNeeded(raw);
		const display = trimmed ? elideRunawayThinkingRepetition(trimmed) : "";
		this.#processedThinkingCache.set(block, { raw, display });
		return display;
	}

	#buildVisibleSnapshot(): VisibleContentSnapshot {
		const message = this.#lastMessage;
		const prevBlocks = this.#visibleSnapshot?.blocks;
		const blocks: VisibleBlockEntry[] = [];
		let hasMarkdownContent = false;
		let hasToolCalls = false;

		for (const block of message?.content ?? []) {
			if (block.type === "toolCall") {
				hasToolCalls = true;
			} else if (block.type === "text") {
				const raw = block.text;
				const prevBlock = prevBlocks?.[blocks.length];
				const display =
					prevBlock && prevBlock.kind === "text" && prevBlock.raw === raw ? prevBlock.display : trimIfNeeded(raw);
				if (display) {
					blocks.push({ kind: "text", raw, display });
					hasMarkdownContent = true;
				}
			} else if (block.type === "thinking") {
				const raw = block.thinking;
				const prevBlock = prevBlocks?.[blocks.length];
				if (this.hideThinkingBlock) {
					const hasText =
						prevBlock && prevBlock.kind === "thinking-hidden" && prevBlock.raw === raw
							? true
							: trimIfNeeded(raw).length > 0;
					if (hasText) {
						blocks.push({ kind: "thinking-hidden", raw, display: "" });
					}
				} else {
					const display = this.#displayThinking(block, prevBlock);
					if (display) {
						blocks.push({ kind: "thinking", raw, display });
						hasMarkdownContent = true;
					}
				}
			}
		}

		const streamingMode: VisibleContentSnapshot["streamingMode"] = hasMarkdownContent
			? this.#lastStreaming
				? "streaming"
				: "final"
			: "none";

		let statusKind: VisibleContentSnapshot["statusKind"] = "none";
		let statusMessage = "";
		if (!hasToolCalls && message?.stopReason === "aborted" && !isSilentAbort(message.errorMessage)) {
			statusKind = "aborted";
			statusMessage = message.errorMessage ?? "";
		} else if (!hasToolCalls && message?.stopReason === "error") {
			statusKind = "error";
			statusMessage = message.errorMessage ?? "";
		} else if (
			message?.errorMessage &&
			!isSilentAbort(message.errorMessage) &&
			message.stopReason !== "aborted" &&
			message.stopReason !== "error"
		) {
			statusKind = "message-error";
			statusMessage = message.errorMessage;
		}

		const safetyHint =
			message && !hasToolCalls && isProviderSafetyStop(message)
				? (resolveProviderSafetyStopHint(message, this.hintSession) ?? "")
				: undefined;

		const showUsage = Boolean(settings.get("display.showTokenUsage") && this.#usageInfo);
		const usage = showUsage ? this.#usageInfo : undefined;

		return {
			streamingMode,
			blocks,
			statusKind,
			statusMessage,
			safetyHint,
			hasUsage: showUsage,
			usageInput: usage?.input ?? 0,
			usageCacheWrite: usage?.cacheWrite ?? 0,
			usageOutput: usage?.output ?? 0,
			usageCacheRead: usage?.cacheRead ?? 0,
			toolImagesRevision: this.#toolImagesRevision,
			convertedToolImagesRevision: this.#convertedToolImagesRevision,
		};
	}

	#notifyVisibleMutation(): void {
		if (this.#disposed) return;
		const after = this.#buildVisibleSnapshot();
		if (this.#visibleSnapshot && sameVisibleSnapshot(this.#visibleSnapshot, after)) return;
		this.#visibleSnapshot = after;
		if (this.#visibleSignatureInitialized) this.onVisibleMutation?.();
	}

	#contentAnchorSource(
		index: number,
		kind: "text" | "thinking" | "thinking-hidden",
	): ViewportAnchorSource | undefined {
		return this.#viewportAnchorId ? { id: `${this.#viewportAnchorId}:content:${index}:${kind}` } : undefined;
	}

	override invalidate(): void {
		if (this.#disposed) return;
		super.invalidate();
		if (this.#lastMessage) {
			this.updateContent(this.#lastMessage, { streaming: this.#lastStreaming });
		}
	}

	setHideThinkingBlock(hide: boolean): void {
		if (this.#disposed) return;
		if (this.hideThinkingBlock === hide) return;
		this.hideThinkingBlock = hide;
		this.#notifyVisibleMutation();
	}

	get imageRevision(): string {
		return `${this.#toolImagesRevision}:${this.#convertedToolImagesRevision}`;
	}

	setToolResultImages(toolCallId: string, images: ImageContent[]): void {
		if (this.#disposed || !toolCallId) return;
		const validImages = images.filter(img => img.type === "image" && img.data && img.mimeType);
		const previousImages = this.#toolImagesByCallId.get(toolCallId);
		if (
			(previousImages?.length ?? 0) === validImages.length &&
			(previousImages?.every(
				(image, index) =>
					image.type === validImages[index]?.type &&
					image.data === validImages[index]?.data &&
					image.mimeType === validImages[index]?.mimeType,
			) ??
				true)
		) {
			return;
		}
		for (const key of Array.from(this.#convertedKittyImages.keys())) {
			if (key.startsWith(`${toolCallId}:`)) this.#convertedKittyImages.delete(key);
		}
		for (const key of Array.from(this.#kittyConversionsInFlight.keys())) {
			if (key.startsWith(`${toolCallId}:`)) this.#kittyConversionsInFlight.delete(key);
		}
		this.#toolImageGenerations.set(toolCallId, (this.#toolImageGenerations.get(toolCallId) ?? 0) + 1);

		this.#toolImagesRevision += 1;
		if (validImages.length === 0) {
			this.#toolImagesByCallId.delete(toolCallId);
		} else {
			this.#toolImagesByCallId.set(toolCallId, validImages);
			this.#convertToolImagesForKitty(toolCallId, validImages);
		}
		if (this.#lastMessage) {
			this.updateContent(this.#lastMessage, { streaming: this.#lastStreaming });
		}
	}

	#toolImageSource(image: ImageContent): string {
		return `${image.mimeType}\u0000${image.data}`;
	}

	#convertToolImagesForKitty(toolCallId: string, images: ImageContent[]): void {
		if (TERMINAL.imageProtocol !== ImageProtocol.Kitty) return;
		const generation = this.#toolImageGenerations.get(toolCallId) ?? 0;
		for (const [index, image] of images.entries()) {
			if (image.mimeType === "image/png") continue;
			const key = `${toolCallId}:${index}`;
			const source = this.#toolImageSource(image);
			if (
				this.#convertedKittyImages.get(key)?.source === source ||
				this.#kittyConversionsInFlight.get(key) === source
			)
				continue;
			this.#kittyConversionsInFlight.set(key, source);
			new Bun.Image(Buffer.from(image.data, "base64"))
				.png()
				.toBase64()
				.then(data => {
					const currentImage = this.#toolImagesByCallId.get(toolCallId)?.[index];
					if (
						this.#disposed ||
						this.#toolImageGenerations.get(toolCallId) !== generation ||
						this.#kittyConversionsInFlight.get(key) !== source ||
						!currentImage ||
						this.#toolImageSource(currentImage) !== source
					)
						return;
					this.#kittyConversionsInFlight.delete(key);
					this.#convertedKittyImages.set(key, { type: "image", data, mimeType: "image/png", source });
					this.#convertedToolImagesRevision += 1;
					if (this.#lastMessage) this.updateContent(this.#lastMessage, { streaming: this.#lastStreaming });
					this.#requestRepaint?.();
				})
				.catch(() => {
					if (
						this.#disposed ||
						this.#toolImageGenerations.get(toolCallId) !== generation ||
						this.#kittyConversionsInFlight.get(key) !== source
					)
						return;
					this.#kittyConversionsInFlight.delete(key);
				});
		}
	}

	setUsageInfo(usage: Usage): void {
		if (this.#disposed) return;
		this.#usageInfo = usage;
		if (this.#lastMessage) {
			this.updateContent(this.#lastMessage, { streaming: this.#lastStreaming });
		}
	}

	#contentBlockKey(content: object): string {
		let key = this.#contentBlockKeys.get(content);
		if (!key) {
			key = `block:${this.#nextContentBlockKey++}`;
			this.#contentBlockKeys.set(content, key);
		}
		return key;
	}

	#cachedChild<T extends Component>(key: string, create: () => T): T {
		const cached = this.#childComponents.get(key);
		if (cached) return cached as T;
		const component = create();
		this.#childComponents.set(key, component);
		this.#reusableChildren.add(component);
		return component;
	}

	#renderTextBlock(content: { text: string }, streaming: boolean): Component {
		const cached = this.#contentBlocksCache.get(content);
		if (cached?.source === content.text) {
			if (cached.component instanceof Markdown) {
				cached.component.setOnStaleThrottle(this.#requestRepaint);
				cached.component.setStreaming(streaming);
			}
			return cached.component;
		}
		const trimmed = trimIfNeeded(content.text);
		const deepInterview = renderDeepInterviewAssistantText(trimmed, theme);
		// Reuse the same Markdown instance across streaming chunks (update text in place)
		// instead of constructing a new one each chunk; combined with the markdown
		// per-code-block highlight cache, appends no longer re-highlight the whole prefix.
		if (!deepInterview && cached && cached.component instanceof Markdown) {
			cached.component.setOnStaleThrottle(this.#requestRepaint);
			cached.component.setText(trimmed, { streaming });
			cached.source = content.text;
			return cached.component;
		}
		const component = deepInterview ?? new Markdown(trimmed, 1, 0, getAssistantMarkdownTheme());
		if (component instanceof Markdown) {
			component.setOnStaleThrottle(this.#requestRepaint);
			component.setStreaming(streaming);
		}
		this.#contentBlocksCache.set(content, { source: content.text, component });
		this.#reusableChildren.add(component);
		return component;
	}

	#renderThinkingBlock(content: { thinking: string }, streaming: boolean): Markdown {
		const cached = this.#contentBlocksCache.get(content);
		if (cached?.source === content.thinking) {
			if (cached.component instanceof Markdown) {
				cached.component.setOnStaleThrottle(this.#requestRepaint);
				cached.component.setStreaming(streaming);
			}
			return cached.component as Markdown;
		}
		const trimmed = this.#displayThinking(content);
		if (cached?.component instanceof Markdown) {
			cached.component.setOnStaleThrottle(this.#requestRepaint);
			cached.component.setText(trimmed, { streaming });
			cached.source = content.thinking;
			return cached.component;
		}
		const component = new Markdown(trimmed, 1, 0, getMarkdownTheme(), {
			color: (text: string) => theme.fg("thinkingText", text),
			italic: true,
		});
		component.setOnStaleThrottle(this.#requestRepaint);
		component.setStreaming(streaming);
		this.#contentBlocksCache.set(content, { source: content.thinking, component });
		this.#reusableChildren.add(component);
		return component;
	}

	#toolImageDescriptors(): AssistantChildDescriptor[] {
		const imageEntries = Array.from(this.#toolImagesByCallId.entries()).flatMap(([toolCallId, images]) =>
			images.map((image, index) => ({ image, key: `${toolCallId}:${index}` })),
		);
		if (imageEntries.length === 0) return [];

		const descriptors: AssistantChildDescriptor[] = [
			{ key: "tool-images:spacer", component: this.#cachedChild("tool-images:spacer", () => new Spacer(1)) },
		];
		for (const { image, key } of imageEntries) {
			const displayImage =
				TERMINAL.imageProtocol === ImageProtocol.Kitty && image.mimeType !== "image/png"
					? this.#convertedKittyImages.get(key)
					: image;
			if (TERMINAL.imageProtocol && displayImage) {
				const imageKey = `tool-image:${key}:${displayImage.mimeType}:${displayImage.data}`;
				descriptors.push({
					key: imageKey,
					component: this.#cachedChild(
						imageKey,
						() =>
							new Image(
								displayImage.data,
								displayImage.mimeType,
								{ fallbackColor: (text: string) => theme.fg("toolOutput", text) },
								{ ...resolveImageOptions(), refetch: () => displayImage.data },
							),
					),
				});
				continue;
			}
			const fallbackKey = `tool-image-fallback:${key}:${image.mimeType}`;
			descriptors.push({
				key: fallbackKey,
				component: this.#cachedChild(
					fallbackKey,
					() => new Text(theme.fg("toolOutput", `[Image: ${image.mimeType}]`), 1, 0),
				),
			});
		}
		return descriptors;
	}

	#reconcileChildren(descriptors: AssistantChildDescriptor[]): void {
		for (const child of this.#contentContainer.children) this.#contentContainer.setViewportAnchorSource(child, null);
		for (const descriptor of descriptors) {
			if (descriptor.anchorSource && isViewportAnchorSourceRenderer(descriptor.component)) {
				this.#contentContainer.setViewportAnchorSource(descriptor.component, descriptor.anchorSource);
			}
		}
		const nextChildren = descriptors.map(descriptor => descriptor.component);
		if (
			nextChildren.length === this.#contentContainer.children.length &&
			nextChildren.every((child, index) => child === this.#contentContainer.children[index])
		) {
			return;
		}

		const nextSet = new Set(nextChildren);
		for (const child of this.#contentContainer.children) {
			if (!nextSet.has(child) && !this.#reusableChildren.has(child)) {
				child.dispose?.();
			}
		}
		this.#contentContainer.replaceChildren(nextChildren);
		for (const descriptor of descriptors) {
			if (descriptor.anchorSource && isViewportAnchorSourceRenderer(descriptor.component)) {
				this.#contentContainer.setViewportAnchorSource(descriptor.component, descriptor.anchorSource);
			}
		}
	}

	updateContent(message: AssistantMessage, options?: AssistantMessageUpdateOptions): void {
		if (this.#disposed) return;
		this.#lastMessage = message;
		this.#lastStreaming = options?.streaming ?? false;

		const visibleContentAfter = new Array<boolean>(message.content.length).fill(false);
		let hasVisibleContentAfter = false;
		let hasVisibleContent = false;
		let activeContentIndex = -1;
		for (let i = message.content.length - 1; i >= 0; i--) {
			visibleContentAfter[i] = hasVisibleContentAfter;
			const content = message.content[i];
			const isVisible =
				(content.type === "text" && trimIfNeeded(content.text).length > 0) ||
				(content.type === "thinking" && trimIfNeeded(content.thinking).length > 0);
			if (isVisible) {
				hasVisibleContent = true;
				hasVisibleContentAfter = true;
				if (this.#lastStreaming && activeContentIndex === -1) {
					activeContentIndex = i;
				}
			}
		}

		const streaming = this.#lastStreaming;
		const descriptors: AssistantChildDescriptor[] = [];
		if (hasVisibleContent) {
			descriptors.push({
				key: "response-header:spacer",
				component: this.#cachedChild("response-header:spacer", () => new Spacer(1)),
			});
			descriptors.push({ key: "response-header", component: this.#responseHeader });
		}

		// Render content in order
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			const blockKey = this.#contentBlockKey(content);
			if (content.type === "text" && trimIfNeeded(content.text).length > 0) {
				descriptors.push({
					key: `${blockKey}:text`,
					component: this.#renderTextBlock(content, streaming && i === activeContentIndex),
					anchorSource: this.#contentAnchorSource(i, "text"),
				});
			} else if (content.type === "thinking" && trimIfNeeded(content.thinking).length > 0) {
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				if (this.hideThinkingBlock) {
					// Show static "Thinking..." label when hidden
					descriptors.push({
						key: `${blockKey}:thinking-hidden`,
						component: this.#cachedChild(
							`${blockKey}:thinking-hidden`,
							() => new Text(theme.italic(theme.fg("thinkingText", "Thinking...")), 1, 0),
						),
						anchorSource: this.#contentAnchorSource(i, "thinking-hidden"),
					});
				} else {
					descriptors.push({
						key: `${blockKey}:thinking`,
						component: this.#renderThinkingBlock(content, streaming && i === activeContentIndex),
						anchorSource: this.#contentAnchorSource(i, "thinking"),
					});
				}
				if (visibleContentAfter[i]) {
					descriptors.push({
						key: `${blockKey}:thinking-spacer`,
						component: this.#cachedChild(`${blockKey}:thinking-spacer`, () => new Spacer(1)),
					});
				}
			}
		}

		descriptors.push(...this.#toolImageDescriptors());

		const isTerminal = !streaming || Boolean(message.stopReason);
		if (isTerminal) {
			// Check if aborted - show after partial content
			// But only if there are no tool calls (tool execution components will show the error)
			const hasToolCalls = message.content.some(c => c.type === "toolCall");
			if (!hasToolCalls) {
				if (message.stopReason === "aborted" && !isSilentAbort(message.errorMessage)) {
					const abortMessage =
						message.errorMessage && message.errorMessage !== "Request was aborted"
							? message.errorMessage
							: "Operation aborted";
					descriptors.push({
						key: "abort:spacer",
						component: this.#cachedChild("abort:spacer", () => new Spacer(1)),
					});
					descriptors.push({
						key: `abort:text:${abortMessage}`,
						component: this.#cachedChild(
							`abort:text:${abortMessage}`,
							() => new Text(theme.fg("error", abortMessage), 1, 0),
						),
					});
				} else if (message.stopReason === "error") {
					const errorMsg = message.errorMessage || "Unknown error";
					descriptors.push({
						key: "error:spacer",
						component: this.#cachedChild("error:spacer", () => new Spacer(1)),
					});
					descriptors.push({
						key: `error:text:${errorMsg}`,
						component: this.#cachedChild(
							`error:text:${errorMsg}`,
							() => new Text(theme.fg("error", `Error: ${errorMsg}`), 1, 0),
						),
					});
					// Provider safety stops stay terminal (no retry, no second
					// dispatch); append bounded, presentation-only guidance after
					// the raw provider refusal (#4650). Never replaces the refusal.
					const safetyStopHint = isProviderSafetyStop(message)
						? resolveProviderSafetyStopHint(message, this.hintSession)
						: undefined;
					if (safetyStopHint) {
						descriptors.push({
							key: `error:safety-hint:${safetyStopHint}`,
							component: this.#cachedChild(
								`error:safety-hint:${safetyStopHint}`,
								() => new Text(theme.fg("dim", safetyStopHint), 1, 0),
							),
						});
					}
				}
			}
			if (
				message.errorMessage &&
				!isSilentAbort(message.errorMessage) &&
				message.stopReason !== "aborted" &&
				message.stopReason !== "error"
			) {
				descriptors.push({
					key: "message-error:spacer",
					component: this.#cachedChild("message-error:spacer", () => new Spacer(1)),
				});
				descriptors.push({
					key: `message-error:text:${message.errorMessage}`,
					component: this.#cachedChild(
						`message-error:text:${message.errorMessage}`,
						() => new Text(theme.fg("error", `Error: ${message.errorMessage}`), 1, 0),
					),
				});
			}

			// Token usage metadata
			if (settings.get("display.showTokenUsage") && this.#usageInfo) {
				const usage = this.#usageInfo;
				const totalInput = usage.input + usage.cacheWrite;
				const parts: string[] = [];
				parts.push(`${theme.icon.input} ${formatNumber(totalInput)}`);
				parts.push(`${theme.icon.output} ${formatNumber(usage.output)}`);
				if (usage.cacheRead > 0) {
					parts.push(`cache: ${formatNumber(usage.cacheRead)}`);
				}
				const usageText = parts.join("  ");
				descriptors.push({
					key: "usage:spacer",
					component: this.#cachedChild("usage:spacer", () => new Spacer(1)),
				});
				descriptors.push({
					key: `usage:text:${usageText}`,
					component: this.#cachedChild(
						`usage:text:${usageText}`,
						() => new Text(theme.fg("dim", usageText), 1, 0),
					),
				});
			}
		}

		this.#reconcileChildren(descriptors);
		this.#notifyVisibleMutation();
	}

	override dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#unsubscribeSettings?.();
		this.#unsubscribeSettings = undefined;
		this.#toolImageGenerations.clear();
		this.#kittyConversionsInFlight.clear();
		this.#convertedKittyImages.clear();
		super.dispose();
	}
}
