import { Container, type SelectItem, SelectList } from "@gajae-code/tui";
import type { JobsSnapshot } from "../jobs-observer";
import { getSelectListTheme } from "../theme/theme";
import { DynamicBorder } from "./dynamic-border";
import {
	buildConfirmItems,
	buildJobDetailItems,
	buildJobsListItems,
	type JobRef,
	parseJobRef,
} from "./jobs-overlay-model";

/**
 * Generic single-level selector used by the jobs overlay. The selector
 * controller mounts a fresh instance per navigation level (list -> detail ->
 * confirm); focus is placed on the inner SelectList, matching the existing
 * selector components (e.g. ThemeSelectorComponent).
 */
export class JobsSelectorComponent extends Container {
	#selectList: SelectList;

	constructor(items: SelectItem[], onSelect: (item: SelectItem) => void, onCancel: () => void, maxVisible = 12) {
		super();
		this.addChild(new DynamicBorder());
		this.#selectList = new SelectList(items, maxVisible, getSelectListTheme());
		this.#selectList.onSelect = onSelect;
		this.#selectList.onCancel = onCancel;
		this.addChild(this.#selectList);
		this.addChild(new DynamicBorder());
	}

	getSelectList(): SelectList {
		return this.#selectList;
	}
}

export interface JobsOverlayController {
	onChange?(listener: () => void): () => void;
	acknowledgeFailures(): void;
	getSnapshot(): JobsSnapshot;
	getMonitorOutput(id: string): string;
	cancelMonitor(id: string): boolean;
	deleteCron(id: string): boolean;
}

export interface JobsOverlayCallbacks {
	close(): void;
	requestRender(): void;
}

type JobsOverlayView = "list" | "detail" | "confirm";
type JobsOverlayAction = "cancel" | "delete";

export class JobsOverlayComponent extends Container {
	readonly #controller: JobsOverlayController;
	readonly #callbacks: JobsOverlayCallbacks;
	readonly #embedded: boolean;
	readonly #includeSessionBacked: boolean;
	#viewportHeight: number | undefined;
	#suppressRender = false;
	#view: JobsOverlayView = "list";
	#ref: JobRef | undefined;
	#action: JobsOverlayAction | undefined;
	#selectList: SelectList | undefined;
	#listSelection: string | undefined;

	constructor(
		controller: JobsOverlayController,
		callbacks: JobsOverlayCallbacks,
		options: { embedded?: boolean; includeSessionBacked?: boolean } = {},
	) {
		super();
		this.#controller = controller;
		this.#callbacks = callbacks;
		this.#embedded = options.embedded === true;
		this.#includeSessionBacked = options.includeSessionBacked !== false;
		this.#controller.acknowledgeFailures();
		this.#renderList();
	}

	getFocus(): SelectList {
		if (!this.#selectList) throw new Error("Jobs overlay has no focusable list");
		return this.#selectList;
	}

	get confirming(): boolean {
		return this.#view === "confirm";
	}
	get inDetail(): boolean {
		return this.#view === "detail";
	}
	focusJob(id: string): boolean {
		const items = buildJobsListItems(this.#controller.getSnapshot(), {
			includeSessionBacked: this.#includeSessionBacked,
		}).filter(item => parseJobRef(item.value)?.id === id);
		if (items.length !== 1) return false;
		this.getFocus().onSelect?.(items[0]);
		return true;
	}

	back(): void {
		if (this.#view === "detail") this.#renderList();
		else this.handleInput("\x1b");
	}

	resume(): void {
		this.#controller.acknowledgeFailures();
		this.refresh();
	}

	/** Rebuild the current view without changing its navigation or selected row. */
	refresh(): void {
		this.#renderCurrentView();
	}

	/** Bound an embedded selector's viewport to the host's available body height. */
	setViewportHeight(height: number): void {
		if (!this.#embedded) return;
		const next = Math.max(1, Math.floor(height));
		if (this.#viewportHeight === next) return;
		this.#viewportHeight = next;
		this.#suppressRender = true;
		try {
			this.#renderCurrentView();
		} finally {
			this.#suppressRender = false;
		}
	}

	#renderCurrentView(): void {
		const selected = this.#selectList?.getSelectedItem();
		if (this.#view === "confirm" && this.#action) this.#renderConfirm(this.#action, selected?.value);
		else if (this.#view === "list") this.#renderList();
		else this.#renderDetail(this.#ref, selected ?? undefined);
	}

	handleInput(data: string): void {
		if (this.#view === "confirm") {
			const key = data.toLowerCase();
			if (key === "y") {
				this.#confirmYes();
				return;
			}
			if (key === "n") {
				this.#renderDetail();
				return;
			}
		}
		this.#selectList?.handleInput(data === "j" ? "\x1b[B" : data === "k" ? "\x1b[A" : data);
	}

	#replaceList(
		items: SelectItem[],
		onSelect: (item: SelectItem) => void,
		onCancel: () => void,
		maxVisible = 12,
		selectedValue?: string,
	): void {
		this.clear();
		if (!this.#embedded) this.addChild(new DynamicBorder());
		const visible =
			this.#embedded && this.#viewportHeight !== undefined
				? Math.max(1, Math.min(maxVisible, this.#viewportHeight))
				: maxVisible;
		this.#selectList = new SelectList(items, visible, getSelectListTheme());
		this.#selectList.onSelect = onSelect;
		this.#selectList.onCancel = onCancel;
		const selectedIndex = items.findIndex(item => item.value === selectedValue);
		if (selectedIndex >= 0) this.#selectList.setSelectedIndex(selectedIndex);
		this.addChild(this.#selectList);
		if (!this.#embedded) this.addChild(new DynamicBorder());
		if (!this.#suppressRender) this.#callbacks.requestRender();
	}

	#renderList(): void {
		if (this.#view === "list") this.#listSelection = this.#selectList?.getSelectedItem()?.value;
		this.#view = "list";
		this.#ref = undefined;
		this.#action = undefined;
		const snapshot = this.#controller.getSnapshot();
		const built = buildJobsListItems(snapshot, { includeSessionBacked: this.#includeSessionBacked });
		const items = built.length > 0 ? built : [{ value: "close", label: "No running or recent jobs" }];
		if (this.#listSelection && !items.some(item => item.value === this.#listSelection)) {
			const previous = parseJobRef(this.#listSelection);
			if (previous?.generation) {
				this.#listSelection = items.find(item => {
					const ref = parseJobRef(item.value);
					return ref?.id === previous.id && ref.generation === previous.generation;
				})?.value;
			}
		}
		this.#replaceList(
			items,
			item => {
				const ref = parseJobRef(item.value);
				if (ref?.kind === "monitor") ref.generation = snapshot.monitors.find(job => job.id === ref.id)?.generation;
				if (ref) this.#renderDetail(ref);
				else this.#callbacks.close();
			},
			() => this.#callbacks.close(),
			12,
			this.#listSelection,
		);
	}

	#renderDetail(ref = this.#ref, selected?: SelectItem): void {
		if (!ref) {
			this.#renderList();
			return;
		}
		if (this.#view === "list") this.#listSelection = this.#selectList?.getSelectedItem()?.value;
		this.#view = "detail";
		this.#ref = ref;
		this.#action = undefined;
		const output = ref.kind === "monitor" ? this.#controller.getMonitorOutput(ref.id) : "";
		const items = buildJobDetailItems(this.#controller.getSnapshot(), ref, output);
		this.#replaceList(
			items,
			item => {
				if (item.value === "action:cancel") this.#renderConfirm("cancel");
				else if (item.value === "action:delete") this.#renderConfirm("delete");
				else if (item.value === "back") this.#renderList();
			},
			() => this.#callbacks.close(),
		);
		const selectedIndex = items.findIndex(item => item.value === selected?.value && item.label === selected?.label);
		if (selectedIndex >= 0) this.#selectList?.setSelectedIndex(selectedIndex);
	}

	#renderConfirm(action: JobsOverlayAction, selectedValue?: string): void {
		if (!this.#supportsAction(action)) {
			this.#renderDetail();
			return;
		}
		this.#view = "confirm";
		this.#action = action;
		const label = action === "cancel" ? "cancel this monitor" : "delete this cron";
		this.#replaceList(
			buildConfirmItems(label),
			item => {
				if (item.value === "yes") this.#confirmYes();
				else this.#renderDetail();
			},
			() => this.#renderDetail(),
			4,
			selectedValue,
		);
	}

	#confirmYes(): void {
		if (!this.#ref || !this.#action) {
			this.#renderList();
			return;
		}
		if (!this.#supportsAction(this.#action)) {
			this.#renderDetail();
			return;
		}
		if (this.#action === "cancel") this.#controller.cancelMonitor(this.#ref.id);
		else this.#controller.deleteCron(this.#ref.id);
		this.#renderList();
	}

	#supportsAction(action: JobsOverlayAction): boolean {
		return (
			this.#ref !== undefined &&
			buildJobDetailItems(this.#controller.getSnapshot(), this.#ref).some(item => item.value === `action:${action}`)
		);
	}
}
