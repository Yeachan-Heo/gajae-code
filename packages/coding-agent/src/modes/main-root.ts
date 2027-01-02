import type { Component } from "@gajae-code/tui";
import { Container } from "@gajae-code/tui";
import type { CustomEditor } from "./components/custom-editor";
import type { StatusLineComponent } from "./components/tool-status-header";

/**
 * The rendering/focus surface a MainRoot mounts into. TUI implements this
 * directly today; a pane host can implement the same contract later without
 * duplicating the root's tree or state.
 */
export interface MainRootHost {
	addChild(component: Component): void;
	setViewportAnchorComponent(component: Component | null): void;
	setBottomPinnedComponent(component: Component | null): void;
	setFocus(component: Component | null): void;
	requestRender(force?: boolean): void;
}

export interface MainRootOptions {
	host: MainRootHost;
	editor: CustomEditor;
	statusLine: StatusLineComponent;
	/** Pet-aware composer remount; returns false when the plain editor should be remounted. */
	restoreComposerMount?: () => boolean;
}

/**
 * The main interactive TUI tree. Its direct children preserve the contiguous
 * root anatomy from modes/DESIGN.md:
 *
 * chat, pending messages, status, todo, btw, statusLine (pin boundary),
 * hook widgets above, editor slot, pet floor, hook widgets below.
 *
 * The TUI host renders these direct children unchanged today so viewport
 * anchors, sticky-suffix rendering, render caching and native scrollback stay
 * identical. Transient dialogs mount in the editor slot through this root, and
 * focus/render requests route through its host boundary.
 */
export class MainRoot extends Container {
	readonly chatContainer = new Container();
	readonly pendingMessagesContainer = new Container();
	readonly statusContainer = new Container();
	readonly todoContainer = new Container();
	readonly btwContainer = new Container();
	readonly hookWidgetContainerAbove = new Container();
	readonly editorContainer = new Container();
	readonly petFloorContainer = new Container();
	readonly hookWidgetContainerBelow = new Container();
	readonly statusLine: StatusLineComponent;

	#editor: CustomEditor;
	#host: MainRootHost;
	#restoreComposerMount?: () => boolean;
	#mounted = false;
	#transientActive = false;
	#transientListener: ((active: boolean) => void) | undefined;

	constructor(options: MainRootOptions) {
		super();
		this.#host = options.host;
		this.#editor = options.editor;
		this.statusLine = options.statusLine;
		this.#restoreComposerMount = options.restoreComposerMount;
		this.editorContainer.addChild(this.#editor);

		// Ordered direct-root anatomy; do not wrap, reorder, or independently pin these regions.
		this.addChild(this.chatContainer);
		this.addChild(this.pendingMessagesContainer);
		this.addChild(this.statusContainer);
		this.addChild(this.todoContainer);
		this.addChild(this.btwContainer);
		this.addChild(this.statusLine);
		this.addChild(this.hookWidgetContainerAbove);
		this.addChild(this.editorContainer);
		this.addChild(this.petFloorContainer);
		this.addChild(this.hookWidgetContainerBelow);
	}

	get editor(): CustomEditor {
		return this.#editor;
	}

	/** Append the root's direct children to the host and register its anchor and pin boundary. */
	mount(): void {
		if (this.#mounted) return;
		for (const child of this.children) this.#host.addChild(child);
		this.#host.setViewportAnchorComponent(this.chatContainer);
		this.#host.setBottomPinnedComponent(this.statusLine);
		this.#mounted = true;
	}

	get transientActive(): boolean {
		return this.#transientActive;
	}

	/** Observe whether Main currently has a transient prompt mounted in its composer slot. */
	setTransientListener(listener: ((active: boolean) => void) | undefined): void {
		this.#transientListener = listener;
		listener?.(this.#transientActive);
	}

	#setTransientActive(active: boolean): void {
		if (this.#transientActive === active) return;
		this.#transientActive = active;
		this.#transientListener?.(active);
	}

	replaceEditor(editor: CustomEditor): void {
		this.editorContainer.clear();
		this.#editor = editor;
		this.editorContainer.addChild(editor);
	}

	/** Mount transient UI in the editor slot, take focus, and request a render. */
	mountTransient(component: Component, focus: Component): void {
		// Detach (not dispose) the reusable editor before mounting the transient UI, so the
		// disposing clear() only tears down a prior transient — the editor is re-added intact on close.
		this.editorContainer.detachChild(this.#editor);
		this.editorContainer.clear();
		this.editorContainer.addChild(component);
		this.#setTransientActive(true);
		this.focus(focus);
		this.requestRender();
	}

	restoreComposer(): void {
		if (!this.#restoreComposerMount?.()) {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.#editor);
		}
		this.#setTransientActive(false);
		// Re-mounting after a cancelled action must invalidate the editor so the
		// inline prompt suggestion is rendered again on the restored composer.
		this.#editor.invalidate();
		this.focusComposer();
		this.requestRender();
	}

	/** Restore the bare editor slot without the composer-restore invalidation/render policy. */
	restoreEditorSlot(): void {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.#editor);
		this.#setTransientActive(false);
		this.focusComposer();
	}

	focus(component: Component): void {
		this.#host.setFocus(component);
	}

	focusComposer(): void {
		this.focus(this.#editor);
	}

	requestRender(force = false): void {
		this.#host.requestRender(force);
	}
}
