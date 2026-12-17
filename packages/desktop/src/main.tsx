import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyTheme, readThemePreference } from "./themes";
import "./styles.css";

/** Input types whose native menu edits text (cut, paste, spelling). */
const TEXT_INPUT_TYPES = new Set(["email", "number", "password", "search", "tel", "text", "url"]);

/**
 * Whether a right click keeps the webview's own menu: editable text keeps cut/copy/paste and
 * spelling, and selected text keeps copy and look-up. Everywhere else WebKit would offer page
 * items such as Reload that act on the whole app, so the click shows no menu. Custom menus
 * (conversations, projects) and response links prevent the native menu themselves.
 */
function keepsNativeMenu(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	const editable = target.closest("input, textarea, [contenteditable]");
	if (editable instanceof HTMLTextAreaElement) return true;
	if (editable instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(editable.type);
	if (editable instanceof HTMLElement && editable.isContentEditable) return true;
	// macOS WebKit selects the word under a context click before dispatching the event, so plain text qualifies.
	const selection = window.getSelection();
	return !!selection && !selection.isCollapsed && selection.containsNode(target, true);
}

// Applied before the first paint so the fallback palette never flashes.
applyTheme(readThemePreference());

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
root.addEventListener("contextmenu", event => {
	if (!keepsNativeMenu(event.target)) event.preventDefault();
});
createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
