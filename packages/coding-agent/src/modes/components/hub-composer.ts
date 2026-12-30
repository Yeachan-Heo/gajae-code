import {
	type Component,
	Editor,
	type Focusable,
	getKeybindings,
	isBareLineFeed,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@gajae-code/tui";
import { getEditorTheme } from "../theme/theme";

/**
 * Agent Hub prompt field styled with the same Editor component and editor
 * theme as the main TUI input. Exposes the small value/submit surface the hub
 * composer previously used.
 */
export class HubComposer implements Component, Focusable {
	#editor = new Editor(getEditorTheme());
	#placeholder?: string;
	#topContent?: string;
	#appliedTopContent?: string;
	#appliedTopWidth?: number;

	focused = false;
	onSubmit?: (text: string) => void;
	onEscape?: () => void;
	onEdit?: () => void;

	constructor() {
		// Submission is owned here so the nested editor never clears drafts on its own.
		this.#editor.disableSubmit = true;
	}

	setTopBorder(content: string | undefined): void {
		this.#topContent = content;
	}

	setPlaceholder(placeholder: string | undefined): void {
		const next = placeholder?.trim() || undefined;
		if (next !== this.#placeholder) {
			this.#placeholder = next;
			this.#editor.setPlaceholder(next);
		}
	}

	getValue(): string {
		return this.#editor.getExpandedText();
	}

	setValue(value: string): void {
		this.#editor.setText(value);
	}

	clearSubmitted(): void {
		this.#editor.clear();
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.onEscape?.();
			return;
		}
		if (
			!isBareLineFeed(data) &&
			(matchesKey(data, "enter") || matchesKey(data, "return") || getKeybindings().matches(data, "tui.input.submit"))
		) {
			this.onSubmit?.(this.#editor.getExpandedText());
			return;
		}
		this.#editor.handleInput(data);
		this.onEdit?.();
	}

	invalidate(): void {
		this.#editor.invalidate();
	}

	render(width: number): string[] {
		const maxWidth = Math.max(1, width);
		this.#editor.focused = this.focused;
		const top = this.#topContent;
		const available = this.#editor.getTopBorderAvailableWidth(maxWidth);
		const clipped = top === undefined ? undefined : truncateToWidth(top, Math.max(0, available));
		const topWidth = clipped === undefined ? undefined : visibleWidth(clipped);
		if (clipped !== this.#appliedTopContent || topWidth !== this.#appliedTopWidth) {
			this.#appliedTopContent = clipped;
			this.#appliedTopWidth = topWidth;
			this.#editor.setTopBorder(clipped === undefined ? undefined : { content: clipped, width: topWidth ?? 0 });
		}
		return this.#editor.render(maxWidth);
	}

	dispose(): void {
		this.#editor.dispose();
	}
}
