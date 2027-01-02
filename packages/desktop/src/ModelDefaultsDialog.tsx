import type {
	DesktopDefaultsAction,
	DesktopModelDefaults,
	DesktopRoleDefault,
} from "@gajae-code/desktop-host/preferences-protocol";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Button, ErrorBanner, Modal } from "./components";
import { t } from "./i18n";
import { Select } from "./Select";

type Section = "role" | "cycle" | "threshold";

/**
 * How a section's last write ended: `saved` was read back, `unverified` was committed by the SDK
 * but current defaults could not be read afterwards, `error` was refused or failed.
 */
type SectionStatus = { kind: "saved" } | { kind: "unverified" } | { kind: "error"; message: string };

const NO_SECTIONS: ReadonlySet<Section> = new Set();

export interface ModelDefaultsDialogProps {
	defaults: DesktopModelDefaults;
	/** Resolves the read-back defaults, `null` when the write committed without a read-back, and rejects on failure. */
	onApply(action: DesktopDefaultsAction): Promise<DesktopModelDefaults | null>;
	onClose(): void;
	disabled: boolean;
}

function roleKey(entry: Pick<DesktopRoleDefault, "target" | "role">): string {
	return `${entry.target}:${entry.role}`;
}

/** One entry per non-empty line, in the order typed. */
function parseLines(text: string): string[] {
	return text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((item, index) => item === right[index]);
}

function targetLabel(entry: DesktopRoleDefault): string {
	return entry.target === "modelRoles"
		? t("models.defaultsTargetModelRole", { role: entry.role })
		: t("models.defaultsTargetAgent", { role: entry.role });
}

const SOURCE_LABELS: Record<DesktopRoleDefault["source"], () => string> = {
	session: () => t("models.defaultsSourceSession"),
	profile: () => t("models.defaultsSourceProfile"),
	runtime: () => t("models.defaultsSourceRuntime"),
	global: () => t("models.defaultsSourceGlobal"),
	default: () => t("models.defaultsSourceDefault"),
};

const SOURCE_EXPLANATIONS: Record<DesktopRoleDefault["source"], () => string> = {
	session: () => t("models.defaultsSourceSessionHelp"),
	profile: () => t("models.defaultsSourceProfileHelp"),
	runtime: () => t("models.defaultsSourceRuntimeHelp"),
	global: () => t("models.defaultsSourceGlobalHelp"),
	default: () => t("models.defaultsSourceDefaultHelp"),
};

function cycleError(order: readonly string[]): string | null {
	if (order.includes("image")) return t("models.defaultsCycleImage");
	const seen = new Set<string>();
	for (const role of order) {
		if (seen.has(role)) return t("models.defaultsCycleDuplicate", { role });
		seen.add(role);
	}
	return null;
}

/** `compaction.thresholdTokens`: an integer, -1 for the percentage default, 0 for unlimited. */
function parseThreshold(text: string): number | null {
	const trimmed = text.trim();
	if (!/^-?\d+$/.test(trimmed)) return null;
	const value = Number(trimmed);
	return Number.isSafeInteger(value) && value >= -1 ? value : null;
}

function failureMessage(failure: unknown): string {
	return failure instanceof Error && failure.message ? failure.message : t("models.defaultsSaveFailed");
}

function StatusLine({ status }: { status: SectionStatus | undefined }) {
	if (!status) return null;
	if (status.kind === "error") return <ErrorBanner>{status.message}</ErrorBanner>;
	if (status.kind === "unverified")
		return (
			<p className="notice" role="status">
				{t("models.defaultsUnverified")}
			</p>
		);
	return (
		<p className="settings-hint" role="status">
			{t("models.defaultsSaved")}
		</p>
	);
}

/**
 * Durable global model defaults: one role target's ordered selector chain at a time, the role
 * cycle order and the compaction threshold. Each section saves on its own, and only one write is
 * in flight across the dialog, so no save is computed from a value another save is replacing.
 */
export function ModelDefaultsDialog({ defaults, onApply, onClose, disabled }: ModelDefaultsDialogProps) {
	const id = useId();
	/** The defaults shown: the latest read-back, from the parent or from a save's result. */
	const [view, setView] = useState(defaults);
	const [targetKey, setTargetKey] = useState(() => (defaults.roles[0] ? roleKey(defaults.roles[0]) : ""));
	/** A draft belongs to the target it was typed for; another target never shows it. */
	const [roleDraft, setRoleDraft] = useState<{ key: string; text: string } | null>(null);
	const [cycleDraft, setCycleDraft] = useState<string | null>(null);
	const [thresholdDraft, setThresholdDraft] = useState<string | null>(null);
	const [pending, setPending] = useState<Section | null>(null);
	/** The latest read-back or failed write; only one write runs at a time, so one outcome is enough. */
	const [outcome, setOutcome] = useState<{ section: Section; error: string | null } | null>(null);
	/**
	 * Sections whose write committed without a read-back. Their fields keep the written value and
	 * cannot resubmit it until edited again or until the next read-back replaces them.
	 */
	const [unverified, setUnverified] = useState(NO_SECTIONS);
	const unverifiedNow = useRef(unverified);
	unverifiedNow.current = unverified;
	const locked = useRef(false);
	const mounted = useRef(true);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	useEffect(() => {
		setView(defaults);
		const stale = unverifiedNow.current;
		if (stale.size === 0) return;
		if (stale.has("role")) setRoleDraft(null);
		if (stale.has("cycle")) setCycleDraft(null);
		if (stale.has("threshold")) setThresholdDraft(null);
		setUnverified(NO_SECTIONS);
	}, [defaults]);

	/** A read-back is current for every section: drafts kept only to show unverified writes give way to it. */
	function supersedeUnverified() {
		const stale = unverifiedNow.current;
		if (stale.size === 0) return;
		if (stale.has("role")) setRoleDraft(null);
		if (stale.has("cycle")) setCycleDraft(null);
		if (stale.has("threshold")) setThresholdDraft(null);
		setUnverified(NO_SECTIONS);
	}

	const target = view.roles.find(entry => roleKey(entry) === targetKey) ?? view.roles[0];
	const shownKey = target ? roleKey(target) : "";
	const canApply = view.canApply.available;
	const blocked = disabled || !canApply || pending !== null;

	const roleText = roleDraft?.key === shownKey ? roleDraft.text : (target?.global ?? []).join("\n");
	const roleChain = parseLines(roleText);
	const roleChanged = !!target && !sameList(roleChain, target.global);
	const cycleText = cycleDraft ?? view.cycleOrder.join("\n");
	const cycleOrder = parseLines(cycleText);
	const cycleChanged = !sameList(cycleOrder, view.cycleOrder);
	const cycleProblem = cycleChanged ? cycleError(cycleOrder) : null;
	const thresholdText = thresholdDraft ?? String(view.compactionThreshold);
	const threshold = parseThreshold(thresholdText);
	const thresholdChanged = threshold === null || threshold !== view.compactionThreshold;
	const knownRoles = view.roles
		.filter(entry => entry.target === "modelRoles" && entry.role !== "image")
		.map(entry => entry.role);

	function statusOf(section: Section): SectionStatus | undefined {
		if (unverified.has(section)) return { kind: "unverified" };
		if (outcome?.section !== section) return undefined;
		return outcome.error === null ? { kind: "saved" } : { kind: "error", message: outcome.error };
	}

	/** Editing (or retargeting) a section starts a new change: its last outcome no longer describes the field. */
	function edited(section: Section) {
		setUnverified(previous => {
			if (!previous.has(section)) return previous;
			const next = new Set(previous);
			next.delete(section);
			return next;
		});
		setOutcome(previous => (previous?.section === section ? null : previous));
	}

	/**
	 * `clearDraft` runs after a read-back replaces the shown value; `showCommitted` runs when the write
	 * committed without one, so the field shows what was written rather than the stale value.
	 */
	async function apply(
		section: Section,
		action: DesktopDefaultsAction,
		clearDraft: () => void,
		showCommitted?: () => void,
	) {
		if (locked.current) return;
		locked.current = true;
		setOutcome(null);
		setPending(section);
		try {
			const next = await onApply(action);
			if (!mounted.current) return;
			if (next) {
				setView(next);
				supersedeUnverified();
				clearDraft();
				setOutcome({ section, error: null });
			} else {
				// Committed, but nothing was read back: keep the written value on screen and say so.
				showCommitted?.();
				setUnverified(previous => new Set(previous).add(section));
			}
		} catch (failure) {
			if (mounted.current) setOutcome({ section, error: failureMessage(failure) });
		} finally {
			locked.current = false;
			if (mounted.current) setPending(null);
		}
	}

	function selectTarget(key: string) {
		if (key === shownKey) return;
		setRoleDraft(null);
		edited("role");
		setTargetKey(key);
	}

	function saveRole(event: FormEvent) {
		event.preventDefault();
		if (!target || blocked || !roleChanged || roleChain.length === 0 || unverified.has("role")) return;
		void apply("role", { type: "defaults.role", target: target.target, role: target.role, chain: roleChain }, () =>
			setRoleDraft(null),
		);
	}

	function clearRole() {
		if (!target || blocked || target.global.length === 0 || unverified.has("role")) return;
		const key = shownKey;
		void apply(
			"role",
			{ type: "defaults.role", target: target.target, role: target.role, chain: null },
			() => setRoleDraft(null),
			() => setRoleDraft({ key, text: "" }),
		);
	}

	function saveCycle(event: FormEvent) {
		event.preventDefault();
		if (blocked || !cycleChanged || cycleProblem || unverified.has("cycle")) return;
		void apply("cycle", { type: "defaults.cycle", cycleOrder }, () => setCycleDraft(null));
	}

	function saveThreshold(event: FormEvent) {
		event.preventDefault();
		if (blocked || threshold === null || threshold === view.compactionThreshold || unverified.has("threshold"))
			return;
		void apply("threshold", { type: "defaults.threshold", compactionThreshold: threshold }, () =>
			setThresholdDraft(null),
		);
	}

	const roleUnverified = unverified.has("role");
	const cycleUnverified = unverified.has("cycle");
	const thresholdUnverified = unverified.has("threshold");

	return (
		<Modal title={t("models.editDefaults")} className="model-defaults-dialog" onClose={onClose}>
			<p className="muted">{t("models.defaultsIntro")}</p>
			{(!canApply || disabled) && (
				<p className="notice" role="status">
					{(!canApply && view.canApply.reason) || t("models.defaultsUnavailable")}
				</p>
			)}

			<form className="model-defaults-section" aria-labelledby={`${id}-role-heading`} onSubmit={saveRole}>
				<h3 id={`${id}-role-heading`}>{t("models.defaultsRoleHeading")}</h3>
				{target ? (
					<>
						<div className="model-defaults-field">
							<span id={`${id}-target-label`}>{t("models.defaultsTarget")}</span>
							<Select
								value={shownKey}
								options={view.roles.map(entry => ({
									value: roleKey(entry),
									label: targetLabel(entry),
									description: SOURCE_LABELS[entry.source](),
								}))}
								onChange={selectTarget}
								disabled={pending !== null}
								ariaLabel={t("models.defaultsTarget")}
								ariaLabelledby={`${id}-target-label`}
							/>
						</div>
						<p className="model-defaults-source" id={`${id}-source`}>
							<span className="model-defaults-source-label">{SOURCE_LABELS[target.source]()}</span>
							<span className="muted">{SOURCE_EXPLANATIONS[target.source]()}</span>
						</p>
						<div className="model-defaults-field">
							<label htmlFor={`${id}-chain`}>{t("models.defaultsChainLabel")}</label>
							<textarea
								id={`${id}-chain`}
								className="model-defaults-list"
								rows={4}
								spellCheck={false}
								autoCapitalize="off"
								autoCorrect="off"
								placeholder={t("models.defaultsChainPlaceholder")}
								aria-describedby={`${id}-chain-help ${id}-source`}
								value={roleText}
								disabled={blocked}
								onChange={event => {
									edited("role");
									setRoleDraft({ key: shownKey, text: event.target.value });
								}}
							/>
							<small className="muted" id={`${id}-chain-help`}>
								{target.global.length === 0
									? t("models.defaultsChainHelpUnset")
									: t("models.defaultsChainHelp")}
							</small>
						</div>
						<StatusLine status={statusOf("role")} />
						<div className="actions">
							<Button
								type="submit"
								disabled={blocked || !roleChanged || roleChain.length === 0 || roleUnverified}
							>
								{pending === "role" ? t("models.defaultsSaving") : t("models.defaultsSave")}
							</Button>
							<Button
								type="button"
								disabled={blocked || target.global.length === 0 || roleUnverified}
								onClick={clearRole}
							>
								{t("models.defaultsClear")}
							</Button>
						</div>
					</>
				) : (
					<p className="muted">{t("models.defaultsNoTargets")}</p>
				)}
			</form>

			<form className="model-defaults-section" aria-labelledby={`${id}-cycle-heading`} onSubmit={saveCycle}>
				<h3 id={`${id}-cycle-heading`}>{t("models.defaultsCycleHeading")}</h3>
				<div className="model-defaults-field">
					<label htmlFor={`${id}-cycle`}>{t("models.defaultsCycleLabel")}</label>
					<textarea
						id={`${id}-cycle`}
						className="model-defaults-list"
						rows={4}
						spellCheck={false}
						autoCapitalize="off"
						autoCorrect="off"
						aria-describedby={`${id}-cycle-help${cycleProblem ? ` ${id}-cycle-problem` : ""}`}
						aria-invalid={cycleProblem ? true : undefined}
						value={cycleText}
						disabled={blocked}
						onChange={event => {
							edited("cycle");
							setCycleDraft(event.target.value);
						}}
					/>
					<small className="muted" id={`${id}-cycle-help`}>
						{knownRoles.length > 0
							? t("models.defaultsCycleHelpKnown", { roles: knownRoles.join(", ") })
							: t("models.defaultsCycleHelp")}
					</small>
					{cycleProblem && (
						<small className="model-defaults-invalid" id={`${id}-cycle-problem`}>
							{cycleProblem}
						</small>
					)}
				</div>
				<StatusLine status={statusOf("cycle")} />
				<div className="actions">
					<Button type="submit" disabled={blocked || !cycleChanged || !!cycleProblem || cycleUnverified}>
						{pending === "cycle" ? t("models.defaultsSaving") : t("models.defaultsSave")}
					</Button>
				</div>
			</form>

			<form className="model-defaults-section" aria-labelledby={`${id}-threshold-heading`} onSubmit={saveThreshold}>
				<h3 id={`${id}-threshold-heading`}>{t("models.defaultsThresholdHeading")}</h3>
				<div className="model-defaults-field">
					<label htmlFor={`${id}-threshold`}>{t("models.defaultsThresholdLabel")}</label>
					<input
						id={`${id}-threshold`}
						type="number"
						inputMode="numeric"
						min={-1}
						step={1}
						aria-describedby={`${id}-threshold-help${threshold === null ? ` ${id}-threshold-problem` : ""}`}
						aria-invalid={threshold === null ? true : undefined}
						value={thresholdText}
						disabled={blocked}
						onChange={event => {
							edited("threshold");
							setThresholdDraft(event.target.value);
						}}
					/>
					<small className="muted" id={`${id}-threshold-help`}>
						{t("models.defaultsThresholdHelp")}
					</small>
					{threshold === null && (
						<small className="model-defaults-invalid" id={`${id}-threshold-problem`}>
							{t("models.defaultsThresholdInvalid")}
						</small>
					)}
				</div>
				<StatusLine status={statusOf("threshold")} />
				<div className="actions">
					<Button
						type="submit"
						disabled={blocked || threshold === null || !thresholdChanged || thresholdUnverified}
					>
						{pending === "threshold" ? t("models.defaultsSaving") : t("models.defaultsSave")}
					</Button>
				</div>
			</form>
		</Modal>
	);
}
