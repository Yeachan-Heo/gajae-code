import type { Editor, TUI } from "@gajae-code/tui";
import { getEditorCommand, openInEditor, withExternalEditor } from "../../utils/external-editor";

/** Keep the dialog attached while the rest of the Ctrl-G input chunk is delivered. */
export class HookEditorHandoff {
	#pending?: { finish?: () => void };
	#disposed = false;

	dispose(): void {
		// A remote answer can replace the dialog while the editor owns the tty.
		this.#disposed = true;
	}

	finish(action: () => void): void {
		if (this.#disposed) return;
		if (this.#pending) this.#pending.finish ??= action;
		else action();
	}

	async open(tui: TUI, editor: Editor): Promise<void> {
		if (this.#disposed || this.#pending) return;
		const command = getEditorCommand();
		if (!command) return;

		// Reserve synchronously, but allow text edits until suspend() takes effect.
		const pending: { finish?: () => void } = {};
		this.#pending = pending;
		try {
			await withExternalEditor(
				tui,
				async () => {
					if (this.#disposed) return;
					const result = await openInEditor(command, editor.getExpandedText());
					if (!this.#disposed && result !== null) editor.setText(result);
				},
				{ forceRender: true },
			);
		} finally {
			this.#pending = undefined;
		}
		if (!this.#disposed) pending.finish?.();
	}
}
