import type { Editor, TUI } from "@gajae-code/tui";
import { getEditorCommand, openInEditor, withExternalEditor } from "../../utils/external-editor";

/** Keep the dialog attached while the rest of the Ctrl-G input chunk is delivered. */
export class HookEditorHandoff {
	#pending?: { finish?: () => void };

	finish(action: () => void): void {
		if (this.#pending) this.#pending.finish ??= action;
		else action();
	}

	async open(tui: TUI, editor: Editor): Promise<void> {
		if (this.#pending) return;
		const command = getEditorCommand();
		if (!command) return;

		// Reserve synchronously, but allow text edits until suspend() takes effect.
		const pending: { finish?: () => void } = {};
		this.#pending = pending;
		try {
			await withExternalEditor(
				tui,
				async () => {
					const result = await openInEditor(command, editor.getExpandedText());
					if (result !== null) editor.setText(result);
				},
				{ forceRender: true },
			);
		} finally {
			this.#pending = undefined;
		}
		pending.finish?.();
	}
}
