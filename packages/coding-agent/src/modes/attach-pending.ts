import { Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import {
	type AttachedGateInteraction,
	type AttachedInteraction,
	type AttachedPermissionInteraction,
	type AttachedSession,
	attachedGateValueForFreeText,
	attachedPermissionActionDetails,
	describeAttachedError,
} from "../sdk/attached-session";
import { DynamicBorder } from "./components/dynamic-border";
import { theme } from "./theme/theme";

function clean(text: string): string {
	return sanitizeDisplayLine(text).replace(/\t/g, " ");
}

function wrap(text: string, width: number): string[] {
	const cleaned = clean(text);
	return cleaned.length === 0 ? [""] : wrapTextWithAnsi(cleaned, Math.max(1, width));
}

function interactionLabel(interaction: AttachedInteraction): string {
	if (interaction.kind === "ask") return "ASK";
	if (interaction.kind === "permission") return "PERMISSION";
	return "WORKFLOW GATE";
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function interactionTitle(interaction: AttachedInteraction): string {
	if (interaction.kind === "ask") return interaction.question || "(question)";
	if (interaction.kind === "permission") {
		const details = attachedPermissionActionDetails(interaction);
		return details.title ?? `${details.toolName} permission`;
	}
	return interaction.title;
}

const PERMISSION_PREVIEW_LINES = 5;
const GATE_OTHER_LABEL = "Other (type your own)";
const GATE_CLARIFY_LABEL = "Clarify (ask a question)";

type GateAlternativeKind = "other" | "clarify";

interface GateAlternative {
	readonly kind: GateAlternativeKind;
	readonly label: string;
}

function gateSchemaProperties(gate: AttachedGateInteraction): Record<string, unknown>[] {
	const schema = gate.schema;
	const nodes: Record<string, unknown>[] = [schema];
	for (const branch of Array.isArray(schema.anyOf) ? schema.anyOf : []) {
		if (isRecordValue(branch)) nodes.push(branch);
	}
	return nodes
		.map(node => (isRecordValue(node.properties) ? node.properties : undefined))
		.filter((properties): properties is Record<string, unknown> => properties !== undefined);
}

function gateAllowsOther(gate: AttachedGateInteraction): boolean {
	return gateSchemaProperties(gate).some(
		properties => isRecordValue(properties.custom) && Object.hasOwn(properties, "other"),
	);
}

function gateAllowsClarification(gate: AttachedGateInteraction): boolean {
	return gateSchemaProperties(gate).some(properties => {
		const action = properties.action;
		const allowsClarify =
			isRecordValue(action) &&
			(action.const === "clarify" || (Array.isArray(action.enum) && action.enum.includes("clarify")));
		return allowsClarify && isRecordValue(properties.question);
	});
}

function gateAlternatives(gate: AttachedGateInteraction): GateAlternative[] {
	const alternatives: GateAlternative[] = [];
	if (gateAllowsOther(gate)) alternatives.push({ kind: "other", label: GATE_OTHER_LABEL });
	if (gateAllowsClarification(gate)) alternatives.push({ kind: "clarify", label: GATE_CLARIFY_LABEL });
	return alternatives;
}

export class AttachPendingComponent {
	#session: AttachedSession;
	#requestRender: () => void;
	#onClose: () => void;
	#selectedKey?: string;
	#answering = false;
	#choiceIndex = 0;
	#input = new Input();
	#inputActive = false;
	#sending = false;
	#notice = "";
	#multiSelections = new Map<string, Set<string>>();
	#commentGate?: { key: string; value: unknown; label: string };
	#gateText?: { key: string; kind: GateAlternativeKind };
	#detailsOpen = false;
	#detailScroll = 0;
	#detailMaxScroll = 0;
	#detailPageSize = 5;
	#unsubscribe?: () => void;

	constructor(session: AttachedSession, onClose: () => void, requestRender: () => void) {
		this.#session = session;
		this.#onClose = onClose;
		this.#requestRender = requestRender;
		this.#input.focused = true;
		this.#input.onSubmit = text => {
			void this.#submitFreeText(text);
		};
		this.#unsubscribe = session.onChange(() => this.#syncSelection());
		this.#syncSelection();
	}

	dispose(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
	}

	setNotice(text: string): void {
		this.#notice = text;
		this.#requestRender();
	}

	/** True while the selected pending interaction is accepting free-text input. */
	get acceptsTextInput(): boolean {
		return this.#answering && this.#inputActive;
	}

	#syncSelection(): void {
		const pending = this.#session.pendingInteractions();
		if (pending.length === 0) {
			this.#selectedKey = undefined;
			this.#answering = false;
			this.#inputActive = false;
			this.#notice = "";
			this.#commentGate = undefined;
			this.#gateText = undefined;
			this.#multiSelections.clear();
			this.#detailsOpen = false;
			this.#detailScroll = 0;
			this.#requestRender();
			return;
		}
		const pendingKeys = new Set(pending.map(interaction => interaction.key));
		for (const key of this.#multiSelections.keys()) {
			if (!pendingKeys.has(key)) this.#multiSelections.delete(key);
		}
		if (this.#commentGate && !pendingKeys.has(this.#commentGate.key)) this.#commentGate = undefined;
		if (this.#gateText && !pendingKeys.has(this.#gateText.key)) this.#gateText = undefined;
		if (!this.#selectedKey || !pending.some(interaction => interaction.key === this.#selectedKey)) {
			this.#selectedKey = pending[0]!.key;
			this.#answering = false;
			this.#inputActive = false;
			this.#choiceIndex = 0;
			this.#commentGate = undefined;
			this.#gateText = undefined;
			this.#detailsOpen = false;
			this.#detailScroll = 0;
		}
		const selected = this.#selected();
		if (
			this.#detailsOpen &&
			(selected?.kind !== "permission" || !attachedPermissionActionDetails(selected).available)
		) {
			this.#detailsOpen = false;
			this.#detailScroll = 0;
		}
		this.#requestRender();
	}

	#selected(): AttachedInteraction | undefined {
		const pending = this.#session.pendingInteractions();
		return pending.find(interaction => interaction.key === this.#selectedKey) ?? pending[0];
	}

	#choices(interaction: AttachedInteraction): readonly string[] {
		if (interaction.kind === "ask") return interaction.interaction === "selector" ? interaction.options : [];
		if (interaction.kind === "permission") return interaction.options.map(option => option.name);
		if (interaction.kind === "gate") {
			return [
				...interaction.choices.map(choice => choice.label),
				...gateAlternatives(interaction).map(alternative => alternative.label),
			];
		}
		return [];
	}

	#enterAnswer(interaction: AttachedInteraction): void {
		if (!this.#session.controlMode) {
			this.#notice = "Read-only attach · press c to enable controls.";
			this.#requestRender();
			return;
		}
		if (interaction.kind === "permission" && !attachedPermissionActionDetails(interaction).available) {
			this.#notice = "Permission action details unavailable; approval is disabled.";
			this.#requestRender();
			return;
		}
		this.#answering = true;
		this.#choiceIndex = Math.max(0, interaction.kind === "ask" ? (interaction.recommendedIndex ?? 0) : 0);
		this.#commentGate = undefined;
		this.#gateText = undefined;
		this.#notice = "";
		if (interaction.kind === "ask" && interaction.interaction !== "selector") {
			this.#input.setValue(interaction.editor?.prefill ?? "");
			this.#inputActive = true;
		} else if (interaction.kind === "gate" && interaction.choices.length === 0) {
			this.#input.setValue("");
			this.#inputActive = true;
		} else {
			this.#inputActive = false;
		}
		this.#requestRender();
	}

	handleInput(data: string): void {
		if (this.#sending) return;
		const interaction = this.#selected();
		if (!interaction) {
			if (matchesKey(data, "escape")) this.#onClose();
			return;
		}
		if (this.#detailsOpen) {
			if (matchesKey(data, "escape") || data === "d") {
				this.#detailsOpen = false;
				this.#detailScroll = 0;
				this.#requestRender();
			} else if (data === "j" || matchesKey(data, "down")) {
				this.#detailScroll = Math.min(this.#detailMaxScroll, this.#detailScroll + 1);
				this.#requestRender();
			} else if (data === "k" || matchesKey(data, "up")) {
				this.#detailScroll = Math.max(0, this.#detailScroll - 1);
				this.#requestRender();
			} else if (matchesKey(data, "pageDown")) {
				this.#detailScroll = Math.min(this.#detailMaxScroll, this.#detailScroll + this.#detailPageSize);
				this.#requestRender();
			} else if (matchesKey(data, "pageUp")) {
				this.#detailScroll = Math.max(0, this.#detailScroll - this.#detailPageSize);
				this.#requestRender();
			}
			return;
		}
		if (data === "d" && interaction.kind === "permission" && !this.#inputActive) {
			if (!attachedPermissionActionDetails(interaction).available) {
				this.#notice = "Permission action details unavailable; approval is disabled.";
			} else {
				this.#detailsOpen = true;
				this.#detailScroll = 0;
				this.#notice = "";
			}
			this.#requestRender();
			return;
		}
		if (this.#answering) {
			if (this.#inputActive) {
				if (matchesKey(data, "escape")) {
					this.#answering = false;
					this.#inputActive = false;
					this.#commentGate = undefined;
					this.#gateText = undefined;
					this.#notice = "";
					this.#requestRender();
					return;
				}
				this.#input.handleInput(data);
				this.#requestRender();
				return;
			}
			const choices = this.#choices(interaction);
			const multiGate = interaction.kind === "gate" && interaction.multi;
			if (matchesKey(data, "escape")) {
				this.#answering = false;
				this.#commentGate = undefined;
				this.#gateText = undefined;
				this.#notice = "";
				this.#requestRender();
			} else if (data === "j" || matchesKey(data, "down")) {
				if (choices.length > 0) this.#choiceIndex = (this.#choiceIndex + 1) % choices.length;
				this.#requestRender();
			} else if (data === "k" || matchesKey(data, "up")) {
				if (choices.length > 0)
					this.#choiceIndex = (Math.max(this.#choiceIndex, 0) + choices.length - 1) % choices.length;
				this.#requestRender();
			} else if (multiGate && data === " ") {
				const gate = interaction as AttachedGateInteraction;
				const label = choices[this.#choiceIndex];
				if (label !== undefined && this.#choiceIndex < gate.choices.length) {
					const selection = this.#multiSelection(gate);
					if (selection.has(label)) selection.delete(label);
					else selection.add(label);
					this.#notice = "";
				}
				this.#requestRender();
			} else if (matchesKey(data, "enter")) {
				void this.#submitChoice(interaction, choices[this.#choiceIndex]);
			} else if (data === "n" && interaction.kind === "ask") {
				const control = interaction.controls.find(
					candidate => candidate.enabled && candidate.id === "navigation_forward",
				);
				if (control) void this.#submitAskControl(interaction, control.id);
			}
			return;
		}
		const pending = this.#session.pendingInteractions();
		const index = Math.max(
			0,
			pending.findIndex(candidate => candidate.key === this.#selectedKey),
		);
		if (matchesKey(data, "escape") || data === "q") {
			this.#onClose();
			return;
		}
		if (data === "j" || matchesKey(data, "down") || matchesKey(data, "tab")) {
			if (pending.length > 1) {
				const next = pending[(index + 1) % pending.length]!;
				this.#selectedKey = next.key;
				this.#answering = false;
				this.#notice = "";
			}
			this.#requestRender();
			return;
		}
		if (data === "k" || matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
			if (pending.length > 1) {
				const next = pending[(index - 1 + pending.length) % pending.length]!;
				this.#selectedKey = next.key;
				this.#answering = false;
				this.#notice = "";
			}
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.#enterAnswer(interaction);
			return;
		}
		if (/^[1-9]$/.test(data)) {
			const target = pending[Number(data) - 1];
			if (target) {
				this.#selectedKey = target.key;
				this.#answering = false;
				this.#notice = "";
				this.#requestRender();
			}
		}
	}

	async #submitAskValue(interaction: AttachedInteraction, value: string): Promise<void> {
		await this.#runSubmit(async () => {
			const result = await this.#session.answerAsk(interaction.key, { kind: "value", value });
			const kind = typeof result.kind === "string" ? result.kind : undefined;
			return kind === "resolved_without_commit" || kind === "invalid" ? "Selection updated." : "Answer submitted.";
		});
	}

	async #submitAskControl(interaction: AttachedInteraction, controlId: string): Promise<void> {
		await this.#runSubmit(async () => {
			await this.#session.answerAsk(interaction.key, { kind: "control", controlId });
			return "Selection committed.";
		});
	}

	#multiSelection(gate: AttachedGateInteraction): Set<string> {
		let selection = this.#multiSelections.get(gate.key);
		if (!selection) {
			selection = new Set();
			this.#multiSelections.set(gate.key, selection);
		}
		return selection;
	}

	#multiGateValue(gate: AttachedGateInteraction, selection: ReadonlySet<string>): unknown {
		const chosen = gate.choices.filter(choice => selection.has(choice.label));
		const baseValue = chosen[0]?.value ?? gate.choices[0]?.value;
		const base = isRecordValue(baseValue) ? { ...baseValue } : {};
		const selected: string[] = [];
		for (const choice of chosen) {
			if (isRecordValue(choice.value) && Array.isArray(choice.value.selected)) {
				for (const item of choice.value.selected) if (typeof item === "string") selected.push(item);
			} else {
				selected.push(choice.label);
			}
		}
		return { ...base, selected };
	}

	async #submitChoice(interaction: AttachedInteraction, choice: string | undefined): Promise<void> {
		if (interaction.kind === "ask") {
			if (choice === undefined) return;
			await this.#submitAskValue(interaction, choice);
			return;
		}
		if (interaction.kind === "permission") {
			if (!attachedPermissionActionDetails(interaction).available) {
				this.#notice = "Permission action details unavailable; approval is disabled.";
				this.#requestRender();
				return;
			}
			const option = interaction.options[this.#choiceIndex];
			if (!option) return;
			await this.#runSubmit(async () => {
				await this.#session.answerPermission(interaction.key, option.optionId);
				return "Permission response submitted.";
			});
			return;
		}
		const gate = interaction as AttachedGateInteraction;
		if (this.#choiceIndex >= gate.choices.length) {
			const alternative = gateAlternatives(gate)[this.#choiceIndex - gate.choices.length];
			if (!alternative) return;
			this.#gateText = { key: gate.key, kind: alternative.kind };
			this.#input.setValue("");
			this.#inputActive = true;
			this.#notice = alternative.kind === "other" ? "Enter a custom answer." : "Enter a clarification question.";
			this.#requestRender();
			return;
		}
		if (gate.multi) {
			const selection = this.#multiSelection(gate);
			if (selection.size === 0 && !gate.allowEmpty) {
				this.#notice = "Select at least one option.";
				this.#requestRender();
				return;
			}
			const value = this.#multiGateValue(gate, selection);
			await this.#runSubmit(async () => {
				await this.#session.answerGate(gate.key, value);
				return "Workflow gate answer submitted.";
			});
			return;
		}
		const selected = gate.choices[this.#choiceIndex];
		if (!selected) return;
		if (selected.requiresComments) {
			this.#commentGate = { key: gate.key, value: selected.value, label: selected.label };
			this.#input.setValue("");
			this.#inputActive = true;
			this.#notice = `Enter non-empty comments for ${selected.label}.`;
			this.#requestRender();
			return;
		}
		await this.#runSubmit(async () => {
			await this.#session.answerGate(gate.key, selected.value);
			return "Workflow gate answer submitted.";
		});
	}

	async #submitFreeText(text: string): Promise<void> {
		const interaction = this.#selected();
		if (!interaction) return;
		if (this.#commentGate) {
			if (interaction.kind !== "gate" || interaction.key !== this.#commentGate.key) {
				this.#commentGate = undefined;
				return;
			}
			if (!text.trim()) {
				this.#notice = "Enter non-empty comments.";
				this.#requestRender();
				return;
			}
			const gateKey = this.#commentGate.key;
			const base = this.#commentGate.value;
			const value = isRecordValue(base) ? { ...base, comments: text } : { comments: text };
			await this.#runSubmit(async () => {
				await this.#session.answerGate(gateKey, value);
				return "Workflow gate answer submitted.";
			});
			return;
		}
		if (this.#gateText) {
			if (interaction.kind !== "gate" || interaction.key !== this.#gateText.key) {
				this.#gateText = undefined;
				return;
			}
			if (!text.trim()) {
				this.#notice =
					this.#gateText.kind === "other" ? "Enter a custom answer." : "Enter a clarification question.";
				this.#requestRender();
				return;
			}
			const gateKey = this.#gateText.key;
			const kind = this.#gateText.kind;
			const value =
				kind === "other"
					? attachedGateValueForFreeText((interaction as AttachedGateInteraction).schema, text)
					: { action: "clarify", question: text };
			await this.#runSubmit(async () => {
				await this.#session.answerGate(gateKey, value);
				return "Workflow gate answer submitted.";
			});
			return;
		}
		if (interaction.kind === "ask") {
			if (!text.trim()) {
				this.#notice = "Enter a non-empty answer.";
				this.#requestRender();
				return;
			}
			await this.#submitAskValue(interaction, text);
			return;
		}
		if (interaction.kind === "gate") {
			const gate = interaction as AttachedGateInteraction;
			if (!text.trim()) {
				this.#notice = "Enter a non-empty answer.";
				this.#requestRender();
				return;
			}
			const value = attachedGateValueForFreeText(gate.schema, text);
			await this.#runSubmit(async () => {
				await this.#session.answerGate(gate.key, value);
				return "Workflow gate answer submitted.";
			});
		}
	}

	async #runSubmit(action: () => Promise<string>): Promise<void> {
		if (!this.#session.controlMode) {
			this.#notice = "Read-only attach · press c to enable controls.";
			this.#requestRender();
			return;
		}
		if (this.#sending) return;
		this.#sending = true;
		this.#notice = "Sending answer…";
		this.#requestRender();
		try {
			const success = await action();
			this.#answering = false;
			this.#inputActive = false;
			this.#commentGate = undefined;
			this.#gateText = undefined;
			if (this.#session.pendingCount === 0) {
				this.#sending = false;
				this.#onClose();
				return;
			}
			this.#notice = success;
		} catch (error) {
			const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
			if (code === "stale_request" || code === "resource_gone") {
				this.#answering = false;
				this.#inputActive = false;
				this.#commentGate = undefined;
				this.#gateText = undefined;
				this.#notice = "That request changed; list refreshed.";
				void this.#session.refreshPending().catch(() => {});
			} else {
				this.#notice = describeAttachedError(error);
			}
		} finally {
			this.#sending = false;
			this.#requestRender();
		}
	}

	render(width: number): string[] {
		const height = Math.max(10, process.stdout.rows || 40);
		const pending = this.#session.pendingInteractions();
		const selected = this.#selected();
		const line = (text: string) => truncateToWidth(text, width);
		const modeLabel = this.#session.controlMode ? theme.fg("success", "CONTROL") : theme.fg("warning", "READ-ONLY");
		const lines: string[] = [
			...new DynamicBorder().render(width),
			line(
				` ${theme.bold(theme.fg("accent", "Pending interactions"))} [${pending.length}] · ${modeLabel} · ${clean(this.#session.label)}`,
			),
			...new DynamicBorder().render(width),
		];
		const footer: string[] = [];
		if (this.#notice) footer.push(line(theme.fg("warning", ` ${clean(this.#notice)}`)));
		const selectedPermission = selected?.kind === "permission" && attachedPermissionActionDetails(selected).available;
		const detailMode = this.#detailsOpen && selected?.kind === "permission" && selectedPermission;
		const multiGateAnswering = this.#answering && !this.#inputActive && selected?.kind === "gate" && selected.multi;
		const detailHint = !detailMode && selectedPermission && !this.#inputActive ? "  d:details" : "";
		const hint = detailMode
			? "j/k:scroll  PgUp/PgDn:page  d/Esc:back to list"
			: this.#answering
				? this.#inputActive
					? "Enter:submit  Esc:back to list"
					: multiGateAnswering
						? "j/k:move  Space:toggle  Enter:submit  Esc:back to list"
						: `j/k:choose  Enter:submit${detailHint}  Esc:back to list`
				: `j/k:select  Enter:answer${detailHint}  Esc:back${pending.length > 0 ? "  p:back" : ""}`;
		const hintLineIndex = footer.length;
		footer.push(line(theme.fg("dim", ` ${hint}`)));
		footer.push(...new DynamicBorder().render(width).map(border => line(border)));

		const bodyHeight = Math.max(1, height - lines.length - footer.length);
		const body: string[] = [];
		let scrollRange = "";
		if (detailMode && selected?.kind === "permission") {
			const detailLines = this.#permissionDetailLines(selected, width);
			this.#detailMaxScroll = Math.max(0, detailLines.length - bodyHeight);
			this.#detailPageSize = Math.max(1, bodyHeight - 1);
			this.#detailScroll = Math.max(0, Math.min(this.#detailScroll, this.#detailMaxScroll));
			body.push(...detailLines.slice(this.#detailScroll, this.#detailScroll + bodyHeight));
			if (detailLines.length > bodyHeight) {
				const first = this.#detailScroll + 1;
				const last = Math.min(detailLines.length, this.#detailScroll + bodyHeight);
				scrollRange = `  ${first}-${last}/${detailLines.length}`;
			}
		} else if (pending.length === 0) {
			body.push(truncateToWidth(theme.fg("dim", " No pending questions, permissions, or workflow gates."), width));
		} else {
			for (let index = 0; index < pending.length; index += 1) {
				const interaction = pending[index]!;
				const isSelected = interaction.key === selected?.key;
				const summary = `${isSelected ? ">" : " "} ${index + 1}. [${interactionLabel(interaction)}] ${clean(interactionTitle(interaction))}`;
				body.push(
					truncateToWidth(isSelected ? theme.fg("accent", theme.bold(summary)) : theme.fg("text", summary), width),
				);
				if (!isSelected) continue;
				body.push(...this.#renderDetails(interaction, width));
			}
		}
		if (scrollRange) footer[hintLineIndex] = line(theme.fg("dim", ` ${hint}${scrollRange}`));
		const visibleBody = body.slice(0, bodyHeight);
		while (visibleBody.length < bodyHeight) visibleBody.push("");
		return [...lines, ...visibleBody.map(entry => truncateToWidth(entry, width)), ...footer].slice(0, height);
	}

	#permissionDetailLines(permission: AttachedPermissionInteraction, width: number): string[] {
		const details = attachedPermissionActionDetails(permission);
		const indent = "     ";
		const lines: string[] = [];
		const pushWrapped = (text: string, style?: (text: string) => string, prefix = indent) => {
			for (const entry of wrap(text, Math.max(1, width - prefix.length))) {
				lines.push(`${prefix}${style ? style(entry) : entry}`);
			}
		};
		if (!details.available) {
			pushWrapped("Action details unavailable; approval is disabled.", value => theme.fg("warning", value));
			return lines;
		}
		pushWrapped(`Tool: ${details.toolName}`, value => theme.fg("muted", value));
		if (details.title) pushWrapped(`Requested action: ${details.title}`, value => theme.fg("text", value));
		if (details.inputLines.length > 0) {
			pushWrapped("Input:", value => theme.fg("muted", value));
			for (const inputLine of details.inputLines) {
				pushWrapped(inputLine, value => theme.fg("text", value), `${indent}  `);
			}
		}
		return lines;
	}

	#renderDetails(interaction: AttachedInteraction, width: number): string[] {
		const lines: string[] = [];
		const indent = "     ";
		const pushWrapped = (text: string, style?: (text: string) => string) => {
			for (const entry of wrap(text, Math.max(1, width - indent.length))) {
				lines.push(`${indent}${style ? style(entry) : entry}`);
			}
		};
		const choices = this.#choices(interaction);
		if (interaction.kind === "ask") {
			if (interaction.interaction !== "selector") {
				pushWrapped(interaction.editor?.title ?? "Answer", value => theme.fg("muted", value));
			}
			if (this.#answering && this.#inputActive) {
				lines.push(...this.#input.render(Math.max(1, width - indent.length)).map(entry => `${indent}${entry}`));
			} else if (choices.length > 0) {
				for (let index = 0; index < choices.length; index += 1) {
					const choice = choices[index]!;
					const chosen = interaction.selectedOptions.includes(choice);
					const cursor = this.#answering && index === this.#choiceIndex ? ">" : " ";
					const marker = interaction.multi ? (chosen ? "[x]" : "[ ]") : chosen ? "(x)" : "( )";
					lines.push(
						truncateToWidth(
							theme.fg(
								this.#answering && index === this.#choiceIndex ? "accent" : "text",
								`${indent}${cursor} ${marker} ${clean(choice)}`,
							),
							width,
						),
					);
				}
			}
			if (interaction.controls.some(control => control.enabled)) {
				const nav = interaction.controls.find(control => control.enabled);
				lines.push(truncateToWidth(theme.fg("dim", `${indent}n:${clean(nav?.label ?? "Continue")}`), width));
			}
		} else if (interaction.kind === "permission") {
			const permission = interaction as AttachedPermissionInteraction;
			const details = attachedPermissionActionDetails(permission);
			const detailLines = this.#permissionDetailLines(permission, width);
			const preview = detailLines.slice(0, PERMISSION_PREVIEW_LINES);
			lines.push(...preview);
			if (detailLines.length > preview.length) {
				lines.push(
					truncateToWidth(
						theme.fg("dim", `${indent}… ${detailLines.length - preview.length} more lines · d:full details`),
						width,
					),
				);
			}
			if (!details.available) return lines;
			for (let index = 0; index < permission.options.length; index += 1) {
				const option = permission.options[index]!;
				const cursor = this.#answering && index === this.#choiceIndex ? ">" : " ";
				lines.push(
					truncateToWidth(
						theme.fg(
							this.#answering && index === this.#choiceIndex ? "accent" : "text",
							`${indent}${cursor} ${clean(option.name)}`,
						),
						width,
					),
				);
			}
		} else {
			const gate = interaction as AttachedGateInteraction;
			if (gate.prompt) pushWrapped(gate.prompt, value => theme.fg("muted", value));
			if (this.#answering && this.#inputActive) {
				if (this.#commentGate) {
					pushWrapped(`Comments for ${this.#commentGate.label}:`, value => theme.fg("muted", value));
				}
				lines.push(...this.#input.render(Math.max(1, width - indent.length)).map(entry => `${indent}${entry}`));
			} else {
				const alternatives = gateAlternatives(gate);
				const total = gate.choices.length + alternatives.length;
				if (total > 0) {
					const selection = gate.multi ? this.#multiSelection(gate) : undefined;
					for (let index = 0; index < total; index += 1) {
						const alternative =
							index >= gate.choices.length ? alternatives[index - gate.choices.length] : undefined;
						const label = alternative ? alternative.label : gate.choices[index]!.label;
						const description = alternative ? undefined : gate.choices[index]!.description;
						const cursor = this.#answering && index === this.#choiceIndex ? ">" : " ";
						const marker = selection && !alternative ? (selection.has(label) ? "[x] " : "[ ] ") : "";
						const commentHint =
							!alternative && gate.choices[index]!.requiresComments ? " (comments required)" : "";
						lines.push(
							truncateToWidth(
								theme.fg(
									this.#answering && index === this.#choiceIndex ? "accent" : "text",
									`${indent}${cursor} ${marker}${clean(label)}${description ? ` — ${clean(description)}` : ""}${commentHint}`,
								),
								width,
							),
						);
					}
				} else {
					pushWrapped("Enter an answer.", value => theme.fg("dim", value));
				}
			}
		}
		return lines;
	}
}
