import * as util from "node:util";
import { ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai/core";
import { getKeybindings, matchesKey, truncateToWidth } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import { buildDurableModelProfileRoleWritePatch } from "../../config/model-profile-ownership";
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
	constructor(
		private settings: Settings,
		private models: () => readonly Model[],
		private auto: Model | undefined,
		private levels: (m: Model) => ThinkingLevel[],
		private rate: (m: Model) => number | null,
		private close: (saved: boolean) => void,
		private redraw: () => void,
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
			if (this.#newName !== undefined) this.#newName = undefined;
			else this.close(false);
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
		if (row && bindings.matches(key, "tui.select.down")) {
			this.#cursor = (this.#cursor + 1) % rows.length;
			return;
		}
		if (row && bindings.matches(key, "tui.select.up")) {
			this.#cursor = (this.#cursor + rows.length - 1) % rows.length;
			return;
		}
		if (row && bindings.matches(key, "tui.select.confirm")) {
			this.#pick(row, false);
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
				const roleWriteRoles: Array<readonly [Path, string]> = [];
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
						roleWriteRoles.push([path, role.name]);
					}
					patches.push({ path, op: "set", value: next });
				}
				const roleWritePatch = buildDurableModelProfileRoleWritePatch(current, roleWriteRoles);
				if (roleWritePatch) patches.push(roleWritePatch);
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
	render(width: number): string[] {
		if (this.#picker) return this.#picker.render(width);
		const models = this.models();
		const rows = this.#rows();
		const start = Math.max(0, Math.min(this.#cursor - 4, rows.length - 9));
		const lines = [
			theme.fg("accent", `Roles · ${filters[this.#filter]} · global defaults`),
			"  Role       Primary model",
		];
		const column = (text: string, effort: string) => {
			const space = Math.max(1, width - effort.length - 1);
			const left = truncateToWidth(clean(text), space);
			return left + " ".repeat(Math.max(1, space - Bun.stringWidth(left) + 1)) + effort;
		};
		lines[1] = column(lines[1], "Effort");
		for (const [i, { role, index }] of rows.slice(start, start + 9).entries()) {
			const selected = i + start === this.#cursor;
			const { base, effort } = split(role.chain[index] ?? "", models);
			const label = index
				? `  ${role.name === "image" ? "alt" : "retry"} ${index}`
				: truncateToWidth(clean(role.name), 10);
			const line = column(
				`${selected ? ">" : " "} ${label}${" ".repeat(Math.max(1, 11 - Bun.stringWidth(label)))}${base || `Auto: ${this.#preview(role)}`}`,
				effort ?? "auto",
			);
			lines.push(selected ? theme.fg("accent", line) : line);
		}
		if (!rows.length) lines.push("No roles · Tab changes filter");
		lines.push(
			`Cycle: ${clean(this.#cycle.join(" > ")) || "none"}`,
			`Compaction: ${this.#limit < 0 ? "default" : `${this.#limit} tokens`}`,
		);
		if (this.#newName !== undefined) lines.push(`New role: ${this.#newName}_`, "Enter pick · Esc cancel");
		if (this.#saving || this.#notice) lines.push(this.#saving ? "Saving…" : theme.fg("warning", this.#notice));
		const image = rows[this.#cursor]?.role.name === "image";
		if (image) lines.push("Image: skip unavailable models only; no retry on request failure");
		if (this.#newName === undefined)
			for (const group of [
				["Enter pick", image ? "f add alternative" : "f add retry", "x clear", "t thinking", "[ ] reorder"],
				["Tab filter", "c cycle", "n new role", "l limit", "s save", "Esc cancel"],
			]) {
				let line = "";
				for (const hint of group) {
					if (line && line.length + hint.length + 3 > width) {
						lines.push(line);
						line = "";
					}
					line += `${line ? " · " : ""}${hint}`;
				}
				lines.push(line);
			}
		return lines.map(line => truncateToWidth(line, width));
	}
}
