import type { Model } from "@gajae-code/ai/core";
import { getKeybindings, Input, matchesKey, truncateToWidth, visibleWidth } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import { theme } from "../theme/theme";

const WINDOW = 8;
const key = (model: Model): string => `${model.provider}/${model.id}`;
const clean = (text: string): string => sanitizeDisplayLine(text).replaceAll("\t", " ");
const number = (value: number): string => (Number.isFinite(value) && value >= 0 ? String(value) : "unknown");

/** Authorized catalog only; recent selectors and badge keys are provider/model IDs. */
export class RoleModelPicker {
	readonly #models: readonly Model[];
	readonly #recent: readonly string[];
	readonly #badges: ReadonlyMap<string, string>;
	readonly #rate: (model: Model) => number | null;
	readonly #providers: string[];
	readonly #search = new Input();
	#group = 0;
	#sidebar = false;
	#selected = 0;
	#image = false;
	#reasoning = false;
	#pinned: Model | undefined;

	constructor(
		models: readonly Model[],
		recent: readonly string[],
		badges: ReadonlyMap<string, string>,
		rate: (model: Model) => number | null,
		initial?: Model,
	) {
		this.#models = [...new Map(models.map(model => [key(model), model])).values()];
		this.#recent = [...new Set(recent)];
		this.#badges = badges;
		this.#rate = rate;
		this.#providers = [...new Set(models.map(model => model.provider))].sort();
		this.#selected = initial
			? Math.max(
					0,
					this.#models.findIndex(model => key(model) === key(initial)),
				)
			: 0;
	}

	#filtered(): Model[] {
		const query = clean(this.#search.getValue()).toLocaleLowerCase().trim();
		const provider = this.#providers[this.#group - 2];
		const models =
			this.#group === 1
				? this.#recent.flatMap(selector => this.#models.filter(model => key(model) === selector))
				: this.#models;
		return models.filter(
			model =>
				(this.#group < 2 || model.provider === provider) &&
				(!this.#image || model.input.includes("image")) &&
				(!this.#reasoning || model.reasoning) &&
				clean(`${key(model)} ${model.name}`)
					.toLocaleLowerCase()
					.includes(query),
		);
	}

	handleInput(data: string): Model | "cancel" | undefined {
		const bindings = getKeybindings();
		if (matchesKey(data, "escape") || bindings.matches(data, "tui.select.cancel")) return "cancel";
		if (bindings.matches(data, "tui.select.confirm")) {
			if (this.#sidebar && this.#group === this.#providers.length + 2) return "cancel";
			if (this.#sidebar) this.#sidebar = false;
			else return this.#filtered()[this.#selected];
			return;
		}
		const direction = bindings.matches(data, "tui.select.up")
			? -1
			: bindings.matches(data, "tui.select.down")
				? 1
				: 0;
		if (direction) {
			if (this.#sidebar) {
				this.#group = (this.#group + direction + this.#providers.length + 3) % (this.#providers.length + 3);
				this.#selected = 0;
			} else {
				const count = this.#filtered().length;
				if (count) this.#selected = (this.#selected + direction + count) % count;
			}
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			this.#sidebar = !this.#sidebar;
			return;
		}
		if (matchesKey(data, "ctrl+v")) {
			this.#image = !this.#image;
			this.#selected = 0;
			return;
		}
		if (matchesKey(data, "ctrl+r")) {
			this.#reasoning = !this.#reasoning;
			this.#selected = 0;
			return;
		}
		if (matchesKey(data, "ctrl+p")) {
			const model = this.#filtered()[this.#selected];
			if (model) this.#pinned = this.#pinned && key(this.#pinned) === key(model) ? undefined : model;
			return;
		}
		const before = this.#search.getValue();
		this.#search.handleInput(data);
		if (before !== this.#search.getValue()) this.#selected = 0;
	}

	#details(model: Model, label: string): string[] {
		const rate = this.#rate(model);
		return [
			`${label}: ${clean(key(model))}`,
			`Catalog $/1M: input ${number(model.cost.input)} / output ${number(model.cost.output)}`,
			`Cache read ${number(model.cost.cacheRead)} / write ${number(model.cost.cacheWrite)}`,
			`Context ${number(model.contextWindow)} / max output ${number(model.maxTokens)}`,
			`Session output: ${rate !== null && Number.isFinite(rate) && rate >= 0 ? `${rate.toFixed(1)} tok/s` : "unknown"}`,
		];
	}

	render(width: number): string[] {
		const columns = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
		if (!columns) return [];
		const fit = (text: string, size = columns): string => truncateToWidth(text, size);
		const models = this.#filtered();
		const groups = ["All", "Recent", ...this.#providers, "Back to Roles"];
		const group = clean(groups[this.#group]);
		const lines = [theme.bold(theme.fg("accent", "Choose role model"))];
		lines.push(
			theme.fg(
				this.#sidebar ? "accent" : "muted",
				`${this.#sidebar ? "> " : ""}Provider: ${group} | ${this.#sidebar ? "providers focused" : "models focused"}`,
			),
		);
		lines.push(`Search: ${clean(this.#search.getValue()) || "(type to search)"}`);
		lines.push(
			theme.fg(
				"muted",
				`Image ${this.#image ? "on" : "off"} | Reasoning ${this.#reasoning ? "on" : "off"} | ${models.length ? this.#selected + 1 : 0}/${models.length}`,
			),
		);
		const size = columns < 56 ? 5 : WINDOW;
		const start = Math.max(0, Math.min(this.#selected - Math.floor(size / 2), models.length - size));
		const groupStart = Math.max(0, Math.min(this.#group - Math.floor(WINDOW / 2), groups.length - WINDOW));
		const sidebarWidth = columns >= 72 ? Math.min(24, Math.floor(columns / 4)) : 0;
		for (let row = 0; row < size; row++) {
			const index = start + row;
			const model = models[index];
			let text = model
				? `${!this.#sidebar && index === this.#selected ? ">" : " "} ${clean(key(model))} · ${clean(model.name)}${this.#badges.has(key(model)) ? ` [${clean(this.#badges.get(key(model))!)}]` : ""}${this.#pinned && key(this.#pinned) === key(model) ? " [pinned]" : ""}`
				: row === 0
					? "No matching models"
					: "";
			if (model && index === this.#selected) text = theme.fg("accent", text);
			if (sidebarWidth) {
				const groupIndex = groupStart + row;
				const label = groups[groupIndex];
				const side = fit(
					label === undefined ? "" : `${this.#sidebar && groupIndex === this.#group ? ">" : " "} ${clean(label)}`,
					sidebarWidth,
				);
				text = `${theme.fg(groupIndex === this.#group ? "accent" : "muted", side)}${" ".repeat(sidebarWidth - visibleWidth(side))} | ${fit(text, columns - sidebarWidth - 3)}`;
			}
			lines.push(text);
		}
		const selected = models[this.#selected];
		const details = (model: Model, label: string) => {
			if (columns >= 56) return this.#details(model, label);
			const rate = this.#rate(model);
			return [
				`${label}: ${clean(key(model))}`,
				`$/1M in ${number(model.cost.input)} out ${number(model.cost.output)}`,
				`Cache R ${number(model.cost.cacheRead)} W ${number(model.cost.cacheWrite)}`,
				`Ctx ${number(model.contextWindow)} max ${number(model.maxTokens)}`,
				`Session ${rate === null ? "unknown" : `${rate.toFixed(1)} tok/s`}`,
			];
		};
		if (selected) lines.push(...details(selected, "Selected").map(line => theme.fg("muted", line)));
		if (this.#pinned)
			lines.push(
				...details(this.#pinned, columns < 56 ? "Pin" : "Pinned comparison").map(line => theme.fg("dim", line)),
			);
		for (const hint of columns < 56
			? ["Tab focus · ↑↓ move", "Enter pick · Esc cancel", "Ctrl+P pin/unpin", "Ctrl+V image", "Ctrl+R reasoning"]
			: [
					"Tab providers/models · ↑↓ move · Enter pick · Esc cancel",
					"Ctrl+V image · Ctrl+R reasoning · Ctrl+P pin/unpin",
				])
			lines.push(theme.fg("dim", hint));
		return lines.map(line => fit(line));
	}
}
