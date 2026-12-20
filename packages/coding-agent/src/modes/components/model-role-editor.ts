import * as util from "node:util";
import { ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai/core";
import { getKeybindings, matchesKey, truncateToWidth, visibleWidth } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import {
	GJC_MODEL_ASSIGNMENT_TARGET_IDS,
	GJC_MODEL_ASSIGNMENT_TARGETS,
	getKnownRoleIds,
} from "../../config/model-registry";
import { formatModelSelectorValue } from "../../config/model-resolver";
import { type ModelSelectorValue, normalizeModelSelectorValue } from "../../config/model-selector-value";
import type { Settings, SettingsAtomicPatch } from "../../config/settings";
import { parseThinkingLevel } from "../../thinking";
import { theme } from "../theme/theme";
import { RoleModelPicker } from "./role-model-picker";

const filters = ["All", "Assigned", "Auto", "Agents", "Cycle"];
const limits = [-1, 25000, 50000, 100000, 150000, 200000, 300000, 500000];
const id = (m: Model) => `${m.provider}/${m.id}`;
const clean = (s: string) => sanitizeDisplayLine(s).replaceAll("\t", " ");
type Path = "modelRoles" | "task.agentModelOverrides";
interface Role {
	name: string;
	path: Path;
	chain: string[];
	original: string[];
}
interface Row {
	role: Role;
	index: number;
}
interface ProviderSummary {
	id: string;
	count: number;
	authenticated: boolean;
}
export interface ModelRoleEditorOptions {
	/** Switch the surrounding selector into model browsing for all models or one provider. */
	browse?: (provider?: string) => void;
	/** Open the preset switcher without discarding the global role model editor contract. */
	presets?: () => void;
	/** Effective active preset label shown beside the edited global defaults. */
	presetLabel?: () => string;
	/** Whether a provider is authenticated; defaults to true for providers with available models. */
	providerStatus?: (providerId: string) => boolean;
}
function split(value: string, models: readonly Model[]) {
	const colon = value.lastIndexOf(":");
	const effort =
		colon > 0 && !models.some(m => id(m) === value) ? parseThinkingLevel(value.slice(colon + 1)) : undefined;
	return { base: effort ? value.slice(0, colon) : value, effort };
}

/** Global config draft. Session/profile overrides are never copied into durable settings. */
export class ModelRoleEditor {
	#roles: Role[] = [];
	#cursor = 0;
	#filter = 0;
	#cycle: string[];
	#limit: number;
	#originalCycle?: string[];
	#originalLimit?: number;
	#picker?: RoleModelPicker;
	#add = false;
	#saving = false;
	#notice = "";
	#newName?: string;
	#scopeFocus = false;
	#scopeIndex = 0;
	constructor(
		private settings: Settings,
		private models: () => readonly Model[],
		private auto: Model | undefined,
		private levels: (m: Model) => ThinkingLevel[],
		private rate: (m: Model) => number | null,
		private close: (saved: boolean) => void,
		private redraw: () => void,
		private options: ModelRoleEditorOptions = {},
	) {
		this.#originalCycle = settings.getGlobal("cycleOrder");
		this.#cycle = [...(this.#originalCycle ?? ["default"])];
		this.#originalLimit = settings.getGlobal("compaction.thresholdTokens");
		this.#limit = this.#originalLimit ?? -1;
		const add = (name: string, path: Path) => {
			const chain = normalizeModelSelectorValue(settings.getGlobal(path)?.[name]);
			this.#roles.push({ name, path, chain, original: [...chain] });
		};
		for (const name of GJC_MODEL_ASSIGNMENT_TARGET_IDS) add(name, GJC_MODEL_ASSIGNMENT_TARGETS[name].settingsPath);
		for (const name of new Set([
			...getKnownRoleIds(settings),
			...this.#cycle,
			...Object.keys(settings.getGlobal("modelRoles") ?? {}),
		])) {
			if (!this.#roles.some(r => r.name === name && r.path === "modelRoles")) add(name, "modelRoles");
		}
	}
	setAuto(model: Model | undefined) {
		this.auto = model;
	}
	#rows(): Row[] {
		const roles = this.#roles.filter(r => {
			switch (filters[this.#filter]) {
				case "Assigned":
					return r.chain.length > 0;
				case "Auto":
					return !r.chain.length;
				case "Agents":
					return r.path === "task.agentModelOverrides";
				case "Cycle":
					return r.path === "modelRoles" && this.#cycle.includes(r.name);
				default:
					return true;
			}
		});
		if (filters[this.#filter] === "Cycle")
			roles.sort((a, b) => this.#cycle.indexOf(a.name) - this.#cycle.indexOf(b.name));
		return roles.flatMap(role =>
			Array.from({ length: Math.max(1, role.chain.length) }, (_, index) => ({ role, index })),
		);
	}
	#available(role: Role) {
		return this.models().filter(m =>
			role.name === "image" ? m.output?.includes("image") : !m.output || m.output.includes("text"),
		);
	}
	#preview(role: Role) {
		if (role.name === "image") return "provider policy";
		if (role.name === "default") return this.auto ? id(this.auto) : "unavailable";
		if (role.path === "modelRoles") return "unset";
		const head = this.#roles.find(r => r.name === "default")?.chain[0];
		return head ?? (this.auto ? id(this.auto) : "session default");
	}
	#assignmentLabel(role: Role): string {
		if (role.name === "image") return "Auto: provider policy";
		if (role.name === "default") {
			const preview = this.#preview(role);
			return preview === "unavailable" ? "-" : `Auto: ${preview}`;
		}
		if (role.path === "task.agentModelOverrides") {
			const preview = this.#preview(role);
			return preview === "session default" || preview === "unavailable" ? "-" : `Inherited: ${preview}`;
		}
		const preview = this.#preview(role);
		return preview === "unset" || preview === "unavailable" ? "-" : `Auto: ${preview}`;
	}
	#thinkingLabel(role: Role, effort: ThinkingLevel | undefined): string {
		if (effort) return effort;
		return role.path === "task.agentModelOverrides" && !role.chain.length ? "inherit" : "auto";
	}
	#providerSummaries(): ProviderSummary[] {
		const counts = new Map<string, number>();
		for (const model of this.models()) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
		return [...counts.entries()]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([provider, count]) => ({
				id: provider,
				count,
				authenticated: this.options.providerStatus?.(provider) ?? true,
			}));
	}
	#scopeLabels(): string[] {
		return ["Roles", "All models", ...this.#providerSummaries().map(provider => provider.id)];
	}
	#assignedCount(): number {
		return this.#roles.filter(role => role.chain.length > 0).length;
	}
	#pick(row: Row, add: boolean) {
		const { role, index } = row;
		if (add && !role.chain.length) {
			this.#notice = "Pick a primary first";
			return;
		}
		this.#add = add;
		const models = this.#available(role);
		const badges = new Map<string, string>();
		for (const r of this.#roles)
			for (const value of r.chain) {
				const key = split(value, models).base;
				badges.set(key, [badges.get(key), r.name].filter(Boolean).join(" "));
			}
		const current = split(role.chain[index] ?? "", models).base;
		this.#picker = new RoleModelPicker(
			models,
			this.settings.getStorage()?.getModelUsageOrder() ?? [],
			badges,
			this.rate,
			add ? undefined : models.find(m => id(m) === current),
		);
	}
	handleInput(key: string) {
		if (this.#saving) return;
		this.#notice = "";
		const rows = this.#rows();
		const onNew = rows.length === 0 ? this.#cursor === 0 : this.#cursor === rows.length;
		const row = rows[this.#cursor];
		if (this.#picker && row) {
			const choice = this.#picker.handleInput(key);
			if (!choice) return;
			this.#picker = undefined;
			if (choice === "cancel") return;
			const { role, index } = row;
			const models = this.#available(role);
			if (!models.some(m => id(m) === id(choice))) {
				this.#notice = "Model no longer available";
				return;
			}
			const target = this.#add ? role.chain.length : index;
			if (role.chain.some((s, i) => i !== target && split(s, models).base === id(choice))) {
				this.#notice = "Already in chain";
				return;
			}
			if (split(role.chain[target] ?? "", models).base !== id(choice)) role.chain[target] = id(choice);
			this.#focus(role, target);
			return;
		}
		const bindings = getKeybindings();
		if (matchesKey(key, "escape") || bindings.matches(key, "tui.select.cancel")) {
			if (this.#scopeFocus) this.#scopeFocus = false;
			else if (this.#newName !== undefined) this.#newName = undefined;
			else this.close(false);
			return;
		}
		if (this.#scopeFocus) {
			const scopes = this.#scopeLabels();
			if (this.#scopeIndex >= scopes.length) this.#scopeIndex = 0;
			const up = matchesKey(key, "up") || bindings.matches(key, "tui.select.up");
			const down = matchesKey(key, "down") || bindings.matches(key, "tui.select.down");
			if (up) {
				this.#scopeIndex = (this.#scopeIndex + scopes.length - 1) % scopes.length;
				return;
			}
			if (down) {
				this.#scopeIndex = (this.#scopeIndex + 1) % scopes.length;
				return;
			}
			if (matchesKey(key, "left")) {
				this.#scopeFocus = false;
				return;
			}
			if (matchesKey(key, "enter") || matchesKey(key, "return") || key === "\n" || matchesKey(key, "right")) {
				if (this.#scopeIndex === 0) {
					this.#scopeFocus = false;
					return;
				}
				const provider = this.#scopeIndex === 1 ? undefined : scopes[this.#scopeIndex];
				if (this.options.browse) this.options.browse(provider);
				else this.#notice = "Model browser unavailable";
			}
			return;
		}
		if (this.#newName !== undefined) {
			if (matchesKey(key, "backspace")) this.#newName = this.#newName.slice(0, -1);
			else if (bindings.matches(key, "tui.select.confirm")) {
				const name = this.#newName;
				if (
					!/^[a-z][a-z0-9_-]*$/.test(name) ||
					name in Object.prototype ||
					this.#roles.some(r => r.name === name)
				) {
					this.#notice = "Choose a unique lowercase name";
					return;
				}
				this.#newName = undefined;
				const role: Role = { name, path: "modelRoles", chain: [], original: [] };
				this.#roles.push(role);
				this.#focus(role, 0);
				this.#pick({ role, index: 0 }, false);
			} else if (/^[a-z0-9_-]$/.test(key) && this.#newName.length < 32) this.#newName += key;
			return;
		}
		if (matchesKey(key, "left")) {
			this.#scopeFocus = true;
			return;
		}
		const total = rows.length + 1;
		if (this.#cursor > rows.length) this.#cursor = rows.length;
		if (bindings.matches(key, "tui.select.down")) {
			this.#cursor = (this.#cursor + 1) % total;
			return;
		}
		if (bindings.matches(key, "tui.select.up")) {
			this.#cursor = (this.#cursor + total - 1) % total;
			return;
		}
		if (bindings.matches(key, "tui.select.confirm")) {
			if (onNew) {
				this.#newName = "";
				return;
			}
			if (row) this.#pick(row, false);
			return;
		}
		if (key === "s") {
			void this.#save();
			return;
		}
		if (key === "n") {
			this.#newName = "";
			return;
		}
		if (key === "p" && this.options.presets) {
			this.options.presets();
			return;
		}
		if (key === "l") {
			this.#limit = limits[(limits.indexOf(this.#limit) + 1) % limits.length];
			return;
		}
		if (matchesKey(key, "tab")) {
			this.#filter = (this.#filter + 1) % filters.length;
			this.#cursor = 0;
			return;
		}
		if (!row) return;
		const { role, index } = row;
		const chain = role.chain;
		if (key === "f") this.#pick(row, true);
		else if (key === "x") {
			if (index === 0) chain.length = 0;
			else chain.splice(index, 1);
			this.#focus(role, Math.max(0, index - 1));
		} else if (key === "t") {
			const models = this.#available(role);
			const { base, effort } = split(chain[index] ?? "", models);
			const model = models.find(m => id(m) === base);
			const levels = model ? [ThinkingLevel.Inherit, ...this.levels(model)] : [];
			if (levels.length < 2) {
				this.#notice = "No selectable effort";
				return;
			}
			chain[index] = formatModelSelectorValue(
				base,
				levels[(levels.indexOf(effort ?? ThinkingLevel.Inherit) + 1) % levels.length],
			);
		} else if (key === "c") {
			if (role.path !== "modelRoles" || role.name === "image") {
				this.#notice = "Cycle uses text model roles only";
				return;
			}
			if (this.#cycle.includes(role.name)) this.#cycle = this.#cycle.filter(n => n !== role.name);
			else this.#cycle.push(role.name);
			this.#focus(role, index);
		} else if (key === "[" || key === "]") {
			const order = index === 0 ? this.#cycle : chain;
			const from = index === 0 && role.path === "modelRoles" ? order.indexOf(role.name) : index || -1;
			const to = from + (key === "[" ? -1 : 1);
			if (from < 0 || to < (index === 0 ? 0 : 1) || to >= order.length) return;
			[order[from], order[to]] = [order[to], order[from]];
			this.#focus(role, index === 0 ? 0 : to);
		}
	}
	#focus(role: Role, index: number) {
		const find = () => this.#rows().findIndex(r => r.role === role && r.index === index);
		if (find() < 0) this.#filter = 0;
		this.#cursor = Math.max(0, find());
	}
	async #save() {
		this.#saving = true;
		try {
			await this.settings.commitAtomicBatchWithCurrent(current => {
				const patches: SettingsAtomicPatch[] = [];
				for (const path of ["modelRoles", "task.agentModelOverrides"] as const) {
					const changed = this.#roles.filter(r => r.path === path && !util.isDeepStrictEqual(r.chain, r.original));
					if (!changed.length) continue;
					const raw =
						path === "modelRoles"
							? current.modelRoles
							: (current.task as Record<string, unknown> | undefined)?.agentModelOverrides;
					if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw)))
						throw new Error("invalid role config");
					const next: Record<string, ModelSelectorValue> = { ...(raw as Record<string, ModelSelectorValue>) };
					for (const role of changed) {
						if (!util.isDeepStrictEqual(normalizeModelSelectorValue(next[role.name]), role.original))
							throw new Error("conflict");
						if (role.chain.length) next[role.name] = role.chain.length === 1 ? role.chain[0] : role.chain;
						else delete next[role.name];
					}
					patches.push({ path, op: "set", value: next });
				}
				if (!util.isDeepStrictEqual(this.#cycle, this.#originalCycle ?? ["default"])) {
					if (!util.isDeepStrictEqual(current.cycleOrder, this.#originalCycle)) throw new Error("conflict");
					patches.push({ path: "cycleOrder", op: "set", value: this.#cycle });
				}
				if (this.#limit !== (this.#originalLimit ?? -1)) {
					if ((current.compaction as Record<string, unknown> | undefined)?.thresholdTokens !== this.#originalLimit)
						throw new Error("conflict");
					patches.push({ path: "compaction.thresholdTokens", op: "set", value: this.#limit });
				}
				return patches;
			});
		} catch {
			this.#saving = false;
			this.#notice = "Save failed; check config or reopen";
			this.redraw();
			return;
		}
		this.close(true);
	}
	#sidebarLines(): string[] {
		const providers = this.#providerSummaries();
		const total = this.#roles.length;
		const assigned = this.#assignedCount();
		const lines = [theme.bold(theme.fg("accent", "Models"))];
		const scopeLine = (index: number, text: string, active: boolean) => {
			const focused = this.#scopeFocus && this.#scopeIndex === index;
			const marker = focused ? ">" : active ? "●" : " ";
			return theme.fg(focused || active ? "accent" : "muted", `${marker} ${text}`);
		};
		lines.push(scopeLine(0, `Roles ${assigned}/${total}`, true));
		lines.push(scopeLine(1, `All models ${this.models().length}`, false));
		lines.push("");
		for (let i = 0; i < providers.length; i++) {
			const provider = providers[i]!;
			const dot = provider.authenticated ? "●" : "○";
			lines.push(scopeLine(2 + i, `${dot} ${clean(provider.id)} ${provider.count}`, false));
		}
		return lines;
	}
	#mainLines(width: number): string[] {
		const models = this.models();
		const rows = this.#rows();
		const total = rows.length + 1;
		if (this.#cursor > rows.length) this.#cursor = rows.length;
		const start = Math.max(0, Math.min(this.#cursor - 4, total - 9));
		const end = Math.min(start + 9, total);
		const column = (text: string, right: string) => {
			const space = Math.max(1, width - visibleWidth(right) - 1);
			const left = truncateToWidth(clean(text), space);
			return left + " ".repeat(Math.max(1, space - visibleWidth(left) + 1)) + right;
		};
		const filterLine = `Roles: ${filters
			.map((name, index) => (index === this.#filter ? theme.fg("accent", name.toLowerCase()) : name.toLowerCase()))
			.join(" | ")}`;
		const lines = [
			`${theme.bold(theme.fg("accent", "Model roles"))} ${theme.fg("muted", "· global defaults")}`,
			filterLine,
			`Preset: ${clean(this.options.presetLabel?.() ?? "custom")}`,
			"",
		];
		for (let i = start; i < end; i++) {
			const selected = i === this.#cursor;
			if (i === rows.length) {
				const label = `${selected ? ">" : " "} + New role...`;
				lines.push(selected ? theme.fg("accent", label) : theme.fg("muted", label));
				continue;
			}
			const { role, index } = rows[i]!;
			const { base, effort } = split(role.chain[index] ?? "", models);
			let line: string;
			if (index === 0) {
				const modelText = base || this.#assignmentLabel(role);
				const dot = role.chain.length > 0 ? "●" : modelText === "-" ? "·" : "○";
				const effortLabel = this.#thinkingLabel(role, effort);
				const fallbackCount = role.chain.length > 1 ? ` · ${role.chain.length - 1}` : "";
				const roleLabel = truncateToWidth(clean(role.name.toUpperCase()), 10);
				const paddedRole = `${roleLabel}${" ".repeat(Math.max(1, 11 - visibleWidth(roleLabel)))}`;
				line = column(`${selected ? ">" : " "} ${dot} ${paddedRole}${modelText}`, `${effortLabel}${fallbackCount}`);
			} else {
				const tree = index === role.chain.length - 1 ? "└─" : "├─";
				const label = role.name === "image" ? `alt ${index}` : `retry ${index}`;
				line = column(`  ${tree} ${label} ${base}`, this.#thinkingLabel(role, effort));
			}
			lines.push(selected ? theme.fg("accent", line) : line);
		}
		if (!rows.length) lines.push("No roles · Tab changes filter");
		lines.push(
			theme.fg("muted", `Cycle: ${clean(this.#cycle.join(" > ")) || "none"}`),
			theme.fg("muted", `Compaction: ${this.#limit < 0 ? "default" : `${this.#limit} tokens`}`),
		);
		if (this.#newName !== undefined) lines.push(`New role: ${this.#newName}_`, "Enter pick · Esc cancel");
		if (this.#saving || this.#notice) lines.push(this.#saving ? "Saving…" : theme.fg("warning", this.#notice));
		const image = rows[this.#cursor]?.role.name === "image";
		if (image) {
			const warning = "Image: skip unavailable models only; no retry on request failure";
			if (visibleWidth(warning) <= width) lines.push(warning);
			else lines.push("Image: skip unavailable models only;", "no retry on request failure");
		}
		if (this.#newName === undefined) {
			const primaryHints = image
				? ["↑↓ rows", "Enter pick", "f add alternative", "x clear", "t thinking", "n new"]
				: ["↑↓ rows", "Enter pick", "f fallback", "x clear", "t thinking", "n new"];
			if (this.options.presets) primaryHints.push("p preset");
			primaryHints.push("s save preset");
			const secondaryHints = [
				...(this.options.browse ? ["← scopes"] : []),
				"Tab filter",
				"c cycle",
				"[ ] reorder",
				"Esc cancel",
			];
			for (const group of [primaryHints, secondaryHints]) {
				let line = "";
				for (const hint of group) {
					if (line && visibleWidth(line) + hint.length + 3 > width) {
						lines.push(line);
						line = "";
					}
					line += `${line ? " · " : ""}${hint}`;
				}
				lines.push(line);
			}
		}
		return lines.map(line => truncateToWidth(line, width));
	}
	render(width: number): string[] {
		if (this.#picker) return this.#picker.render(width);
		const columns = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
		if (!columns) return [];
		if (columns >= 72) {
			const sidebarWidth = Math.min(24, Math.floor(columns / 4));
			const sidebar = this.#sidebarLines();
			const main = this.#mainLines(columns - sidebarWidth - 3);
			const height = Math.max(sidebar.length, main.length);
			const lines: string[] = [];
			for (let i = 0; i < height; i++) {
				const left = truncateToWidth(sidebar[i] ?? "", sidebarWidth);
				const pad = " ".repeat(Math.max(0, sidebarWidth - visibleWidth(left)));
				const right = truncateToWidth(main[i] ?? "", columns - sidebarWidth - 3);
				lines.push(truncateToWidth(`${left}${pad} | ${right}`, columns));
			}
			return lines;
		}
		const scopes = this.#scopeLabels();
		const scope = scopes[Math.min(this.#scopeIndex, scopes.length - 1)] ?? "Roles";
		const heading = theme.fg("muted", `Models · ${clean(scope)}`);
		return [truncateToWidth(heading, columns), ...this.#mainLines(columns)];
	}
}
