import { getKeybindings, matchesKey } from "@gajae-code/tui";
import type { InteractiveModeContext } from "../types";

export function autocompleteOwnsInterrupt(
	editor: Pick<InteractiveModeContext["editor"], "isShowingAutocomplete">,
	data: string,
): boolean {
	// The TUI editor reserves Ctrl+C for the app before checking autocomplete cancellation.
	if (!editor.isShowingAutocomplete() || matchesKey(data, "ctrl+c")) return false;
	return getKeybindings().matches(data, "tui.select.cancel");
}

/** Ordinary focused UI owns interrupt/back before background work does. */
export function focusedUiOwnsInterrupt(
	ctx: Pick<InteractiveModeContext, "ui" | "editor" | "hookSelector" | "hookInput" | "hookEditor">,
	data: string,
): boolean {
	const focused = ctx.ui.getFocusedComponent?.();
	if (!focused?.handleInput) return false;
	if (focused === ctx.editor) return autocompleteOwnsInterrupt(ctx.editor, data);
	// Non-inline hook prompts deliberately retain workflow-level interruption.
	if (focused === ctx.hookSelector) return ctx.hookSelector.hasActiveInlineInput();
	return focused !== ctx.hookInput && focused !== ctx.hookEditor;
}
