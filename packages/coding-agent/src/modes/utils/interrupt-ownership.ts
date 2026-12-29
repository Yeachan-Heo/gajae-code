import { Editor } from "@gajae-code/tui";
import type { InteractiveModeContext } from "../types";

/** Matches popup cancellation; callers must give configured app.clear precedence. */
export function autocompleteOwnsCancellation(
	editor: Pick<InteractiveModeContext["editor"], "isShowingAutocomplete">,
	data: string,
): boolean {
	return editor.isShowingAutocomplete() && Editor.isAutocompleteCancelKey(data);
}

/** Ordinary focused UI owns interrupt/back before background work does. */
export function focusedUiOwnsInterrupt(
	ctx: Pick<InteractiveModeContext, "ui" | "editor" | "hookSelector" | "hookInput" | "hookEditor">,
	data: string,
): boolean {
	const focused = ctx.ui.getFocusedComponent?.();
	if (ctx.ui.shellPaneOwnsInput) return true;
	if (!focused?.handleInput) return false;
	if (focused === ctx.editor) return autocompleteOwnsCancellation(ctx.editor, data);
	// Non-inline hook prompts deliberately retain workflow-level interruption.
	if (focused === ctx.hookSelector) return ctx.hookSelector.hasActiveInlineInput();
	return focused !== ctx.hookInput && focused !== ctx.hookEditor;
}
