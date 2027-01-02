/**
 * Lightweight MainRoot double for controller unit tests that use mock
 * containers/TUI objects. Production behavior is covered end to end by the
 * real MainRoot characterization tests.
 */
export interface MainRootStubOptions {
	editor: unknown;
	editorContainer: {
		clear(): void;
		addChild(child: unknown): void;
		detachChild?(child: unknown): void;
	};
	ui: {
		setFocus(component: unknown): void;
		requestRender(force?: boolean): void;
	};
	/** Deferred composer restore (pet-aware in production contexts). */
	getRestoreComposer?: () => (() => void) | undefined;
}

export function createMainRootStub(options: MainRootStubOptions) {
	const { editor, editorContainer, ui } = options;
	let transientActive = false;
	return {
		editor,
		editorContainer,
		get transientActive(): boolean {
			return transientActive;
		},
		setTransientListener(_listener: ((active: boolean) => void) | undefined): void {},
		focus(component: unknown): void {
			ui.setFocus(component);
		},
		focusComposer(): void {
			ui.setFocus(editor);
		},
		requestRender(force = false): void {
			ui.requestRender(force);
		},
		mountTransient(component: unknown, focus: unknown): void {
			editorContainer.detachChild?.(editor);
			editorContainer.clear();
			editorContainer.addChild(component);
			transientActive = true;
			ui.setFocus(focus);
			ui.requestRender();
		},
		restoreEditorSlot(): void {
			editorContainer.clear();
			editorContainer.addChild(editor);
			transientActive = false;
			ui.setFocus(editor);
		},
		restoreComposer(): void {
			const restore = options.getRestoreComposer?.();
			if (restore) restore();
			else {
				editorContainer.clear();
				editorContainer.addChild(editor);
			}
			transientActive = false;
			ui.setFocus(editor);
			ui.requestRender();
		},
	};
}
