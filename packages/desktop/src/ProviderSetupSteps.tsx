import type { DesktopCustomProviderInput, DesktopProviderPreset } from "@gajae-code/desktop-host/protocol";
import { CircleCheck, LoaderCircle } from "lucide-react";
import { type ReactNode, type RefObject, useId, useState } from "react";
import { Button, ErrorBanner } from "./components";
import { type MessageKey, t } from "./i18n";
import { SecretInput } from "./ProviderMethods";
import {
	type ProviderCustomState,
	type ProviderImportState,
	type ProviderPresetsState,
	customProviderId,
	validEndpointUrl,
} from "./provider-status";

const originNames: [prefix: string, name: MessageKey][] = [
	["claude-code", "providers.importOriginClaudeCode"],
	["codex", "providers.importOriginCodex"],
	["kiro", "providers.importOriginKiro"],
];

/** The tool a sign-in was found in (`claude-code-keychain` is Claude Code); an unknown origin is shown verbatim. */
export function importOriginName(origin: string): string {
	const key = originNames.find(([prefix]) => origin === prefix || origin.startsWith(`${prefix}-`))?.[1];
	return key ? t(key) : origin;
}

function counted(count: number, one: MessageKey, many: MessageKey, params: Record<string, string> = {}): string {
	return count === 1 ? t(one, params) : t(many, { ...params, count });
}

const importOutcomeWords = {
	imported: "providers.importImported",
	updated: "providers.importUpdated",
	"skipped-existing": "providers.importSkipped",
	invalid: "providers.importInvalid",
	failed: "providers.importFailed",
} as const satisfies Record<NonNullable<ProviderImportState["results"]>[number]["outcome"], MessageKey>;

/**
 * Import sign-ins other tools on this computer already hold. Nothing is read until the user asks:
 * discovery may read the keychain, so it runs from the button, never on open.
 */
export function ImportStep({
	state,
	locked,
	heading,
	providerName,
	onDiscover,
	onApply,
	actions,
}: {
	state: ProviderImportState;
	locked: boolean;
	heading: RefObject<HTMLHeadingElement | null>;
	/** The display name for a provider id. */
	providerName(id: string): string;
	onDiscover(): void;
	onApply(ids: string[]): void;
	/** Shown once an import finished, such as Choose a model. */
	actions?: ReactNode;
}) {
	const headingId = useId();
	const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null);
	// Everything found starts checked except an expired credential, which would not work.
	const selected =
		chosen ?? new Set(state.candidates.filter(candidate => !candidate.expired).map(candidate => candidate.id));
	const busy = state.status === "discovering" || state.status === "applying";
	return (
		<section className="provider-step" aria-labelledby={headingId}>
			<h3 id={headingId} ref={heading} tabIndex={-1}>
				{t("providers.importHeading")}
			</h3>
			<p>{t("providers.importBody")}</p>
			<p className="provider-hint">{t("providers.importKeychainHint")}</p>
			{(state.status === "idle" || state.status === "discovering" || state.status === "error") && (
				<div className="provider-actions">
					<Button
						className="primary"
						disabled={locked || busy || !!state.unavailable}
						onClick={() => {
							setChosen(null);
							onDiscover();
						}}
					>
						{state.status === "discovering" ? t("providers.importDiscovering") : t("providers.importDiscover")}
					</Button>
				</div>
			)}
			{state.error && <ErrorBanner>{state.error}</ErrorBanner>}
			{(state.status === "found" || state.status === "applying") &&
				(state.candidates.length === 0 ? (
					<>
						<p className="provider-flow-status" role="status">
							{t("providers.importNone")}
						</p>
						<div className="provider-actions">
							<Button disabled={locked} onClick={onDiscover}>
								{t("providers.importAgain")}
							</Button>
						</div>
					</>
				) : (
					<form
						className="provider-method"
						onSubmit={event => {
							event.preventDefault();
							if (locked || busy || selected.size === 0) return;
							onApply(state.candidates.filter(candidate => selected.has(candidate.id)).map(item => item.id));
						}}
					>
						<p className="provider-flow-status" role="status">
							{counted(state.candidates.length, "providers.importFoundOne", "providers.importFound")}
						</p>
						<fieldset className="provider-choices" disabled={locked || busy}>
							<legend className="sr-only">{t("providers.importListLabel")}</legend>
							{state.candidates.map(candidate => (
								<label key={candidate.id} className="provider-choice">
									<input
										type="checkbox"
										checked={selected.has(candidate.id)}
										onChange={event => {
											const next = new Set(selected);
											if (event.target.checked) next.add(candidate.id);
											else next.delete(candidate.id);
											setChosen(next);
										}}
									/>
									<span className="provider-choice-main">
										{/* The label already names the product and the account; the tool leads. */}
										<strong>{importOriginName(candidate.origin)}</strong>
										<small>{candidate.label}</small>
										{candidate.expired && (
											<span className="model-role-tags">
												<span className="model-role-tag">{t("providers.importExpired")}</span>
											</span>
										)}
									</span>
								</label>
							))}
						</fieldset>
						<div className="provider-actions">
							<Button type="submit" className="primary" disabled={locked || busy || selected.size === 0}>
								{state.status === "applying" ? t("providers.importApplying") : t("providers.importApply")}
							</Button>
						</div>
					</form>
				))}
			{state.status === "applied" && state.results && (
				<div className="provider-flow" data-tone="done">
					<h4 className="provider-flow-heading">
						<CircleCheck aria-hidden="true" />
						{t("providers.importApplied")}
					</h4>
					<ul className="provider-account-list">
						{state.results.map(result => (
							<li key={result.id} className="provider-account" data-outcome={result.outcome}>
								<span className="provider-account-main">
									<strong>{providerName(result.provider)}</strong>
									<span className="provider-hint">{t(importOutcomeWords[result.outcome])}</span>
								</span>
							</li>
						))}
					</ul>
					{actions}
				</div>
			)}
		</section>
	);
}

/** One ready-made provider: its description and, when it needs one, the key field. */
function PresetCard({
	preset,
	locked,
	onAdd,
}: {
	preset: DesktopProviderPreset;
	locked: boolean;
	onAdd(apiKey: string | undefined): void;
}) {
	const keyId = useId();
	const [key, setKey] = useState("");
	return (
		<li className="provider-preset">
			<form
				className="provider-preset-form"
				noValidate
				onSubmit={event => {
					event.preventDefault();
					if (locked || (preset.needsKey && !key.trim())) return;
					const submitted = key.trim();
					setKey("");
					onAdd(submitted || undefined);
				}}
			>
				<span className="provider-account-main">
					<strong>{preset.name}</strong>
					<span className="provider-hint">{preset.description}</span>
					<span className="model-role-tags">
						<span className="model-role-tag">
							{preset.compatibility === "anthropic"
								? t("providers.compatibilityAnthropic")
								: t("providers.compatibilityOpenai")}
						</span>
					</span>
				</span>
				{preset.needsKey ? (
					<>
						<label htmlFor={keyId} className="sr-only">
							{t("providers.presetKeyLabel", { name: preset.name })}
						</label>
						<div className="provider-field-row">
							<SecretInput
								id={keyId}
								placeholder={t("providers.keyPlaceholder")}
								value={key}
								disabled={locked}
								onChange={event => setKey(event.target.value)}
							/>
							<Button type="submit" disabled={locked || !key.trim()}>
								{t("providers.presetAdd", { name: preset.name })}
							</Button>
						</div>
					</>
				) : (
					<div className="provider-actions">
						<Button type="submit" disabled={locked}>
							{t("providers.presetAdd", { name: preset.name })}
						</Button>
						<span className="provider-hint">{t("providers.presetNoKey")}</span>
					</div>
				)}
			</form>
		</li>
	);
}

/** The own-server form: a name, an address and the API it speaks; the rest is optional. */
function CustomForm({ locked, onAdd }: { locked: boolean; onAdd(input: DesktopCustomProviderInput): void }) {
	const formId = useId();
	const [name, setName] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [compatibility, setCompatibility] = useState<DesktopCustomProviderInput["compatibility"]>("openai");
	const [apiKey, setApiKey] = useState("");
	const [models, setModels] = useState("");
	const [discover, setDiscover] = useState(true);
	const [errors, setErrors] = useState<{ name?: string; baseUrl?: string }>({});
	const id = customProviderId(name);
	const field = (key: string) => `${formId}-${key}`;
	return (
		<form
			className="provider-method provider-custom"
			aria-labelledby={field("heading")}
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (locked) return;
				const next = {
					...(id ? {} : { name: t("providers.customNameInvalid") }),
					...(validEndpointUrl(baseUrl) ? {} : { baseUrl: t("providers.fieldInvalidUrl") }),
				};
				setErrors(next);
				if (next.name || next.baseUrl) return;
				const key = apiKey.trim();
				const listed = models
					.split(",")
					.map(item => item.trim())
					.filter(Boolean);
				// The key never outlives the submit; the other fields stay for a retry.
				setApiKey("");
				onAdd({
					id,
					name: name.trim(),
					compatibility,
					baseUrl: baseUrl.trim(),
					...(key ? { apiKey: key } : {}),
					...(listed.length ? { models: listed } : {}),
					discover,
				});
			}}
		>
			<h4 id={field("heading")}>{t("providers.customOwnHeading")}</h4>
			<p className="provider-hint">{t("providers.customOwnHint")}</p>
			<div className="provider-field">
				<label htmlFor={field("name")}>{t("providers.customName")}</label>
				<input
					id={field("name")}
					autoComplete="off"
					placeholder={t("providers.customNamePlaceholder")}
					value={name}
					disabled={locked}
					aria-invalid={errors.name ? true : undefined}
					aria-describedby={errors.name ? field("name-error") : field("name-id")}
					onChange={event => setName(event.target.value)}
				/>
				{errors.name ? (
					<p className="provider-field-error" id={field("name-error")} role="alert">
						{errors.name}
					</p>
				) : (
					id && (
						<p className="provider-hint" id={field("name-id")}>
							{t("providers.customId", { id })}
						</p>
					)
				)}
			</div>
			<div className="provider-field">
				<label htmlFor={field("url")}>{t("providers.customBaseUrl")}</label>
				<input
					id={field("url")}
					type="url"
					autoComplete="off"
					spellCheck={false}
					placeholder={t("providers.customBaseUrlPlaceholder")}
					value={baseUrl}
					disabled={locked}
					aria-invalid={errors.baseUrl ? true : undefined}
					aria-describedby={errors.baseUrl ? field("url-error") : undefined}
					onChange={event => setBaseUrl(event.target.value)}
				/>
				{errors.baseUrl && (
					<p className="provider-field-error" id={field("url-error")} role="alert">
						{errors.baseUrl}
					</p>
				)}
			</div>
			<fieldset className="provider-field provider-segmented" disabled={locked}>
				<legend>{t("providers.customCompatibility")}</legend>
				{(["openai", "anthropic"] as const).map(value => (
					<label key={value} className="provider-choice">
						<input
							type="radio"
							name={field("compatibility")}
							value={value}
							checked={compatibility === value}
							onChange={() => setCompatibility(value)}
						/>
						{value === "openai"
							? t("providers.customCompatibilityOpenai")
							: t("providers.customCompatibilityAnthropic")}
					</label>
				))}
			</fieldset>
			<div className="provider-field">
				<label htmlFor={field("key")}>{t("providers.customKey")}</label>
				<SecretInput
					id={field("key")}
					placeholder={t("providers.keyPlaceholder")}
					value={apiKey}
					disabled={locked}
					onChange={event => setApiKey(event.target.value)}
				/>
			</div>
			<div className="provider-field">
				<label htmlFor={field("models")}>{t("providers.customModels")}</label>
				<input
					id={field("models")}
					autoComplete="off"
					spellCheck={false}
					value={models}
					disabled={locked}
					aria-describedby={field("models-hint")}
					onChange={event => setModels(event.target.value)}
				/>
				<p className="provider-hint" id={field("models-hint")}>
					{t("providers.customModelsHint")}
				</p>
			</div>
			<label className="provider-choice">
				<input
					type="checkbox"
					checked={discover}
					disabled={locked}
					onChange={event => setDiscover(event.target.checked)}
				/>
				{t("providers.customDiscover")}
			</label>
			<div className="provider-actions">
				<Button type="submit" className="primary" disabled={locked}>
					{t("providers.customAdd")}
				</Button>
			</div>
		</form>
	);
}

/** Add a ready-made provider or the user's own OpenAI- or Anthropic-compatible server. */
export function CustomStep({
	presets,
	state,
	locked,
	heading,
	models,
	onRetryPresets,
	onAddPreset,
	onAddCustom,
	actions,
}: {
	presets: ProviderPresetsState | null;
	state: ProviderCustomState | null;
	locked: boolean;
	heading: RefObject<HTMLHeadingElement | null>;
	/** Available models of the provider the last add created. */
	models: number;
	onRetryPresets(): void;
	onAddPreset(presetId: string, apiKey: string | undefined): void;
	onAddCustom(input: DesktopCustomProviderInput): void;
	actions?: ReactNode;
}) {
	const headingId = useId();
	const presetsId = useId();
	const saving = state?.status === "saving";
	return (
		<section className="provider-step" aria-labelledby={headingId}>
			<h3 id={headingId} ref={heading} tabIndex={-1}>
				{t("providers.customHeading")}
			</h3>
			<p className="provider-hint">{t("providers.customFileHint")}</p>
			{state && (
				<div
					className="provider-flow"
					data-tone={
						state.status === "saved"
							? state.catalogRefreshed === false
								? "waiting"
								: "done"
							: state.status === "error"
								? "error"
								: "running"
					}
				>
					<h4 className="provider-flow-heading">
						{state.status === "saved" ? (
							<CircleCheck aria-hidden="true" />
						) : state.status === "saving" ? (
							<LoaderCircle aria-hidden="true" />
						) : null}
						{state.status === "saving"
							? t("providers.customAdding")
							: state.status === "saved"
								? models > 0
									? counted(models, "providers.customAddedModelsOne", "providers.customAddedModels", {
											name: state.name,
										})
									: t("providers.customAdded", { name: state.name })
								: state.name}
					</h4>
					{state.status === "saved" && state.catalogRefreshed === false && (
						<p className="provider-flow-status" role="status">
							{t("providers.flowSavedNoRefresh")}
						</p>
					)}
					{state.error && <ErrorBanner>{state.error}</ErrorBanner>}
					{state.status === "saved" && actions}
				</div>
			)}
			<section className="provider-presets" aria-labelledby={presetsId}>
				<h4 id={presetsId}>{t("providers.presetsHeading")}</h4>
				{presets?.status === "loading" && (
					<p className="provider-hint" role="status">
						{t("providers.presetsLoading")}
					</p>
				)}
				{presets?.error && <ErrorBanner>{presets.error}</ErrorBanner>}
				{presets?.status === "error" && !presets.unavailable && (
					<div className="provider-actions">
						<Button disabled={locked} onClick={onRetryPresets}>
							{t("providers.accountsRetry")}
						</Button>
					</div>
				)}
				{presets?.status === "ready" &&
					(presets.presets.length === 0 ? (
						<p className="provider-hint">{t("providers.presetsEmpty")}</p>
					) : (
						<ul className="provider-account-list" aria-label={t("providers.presetsListLabel")}>
							{presets.presets.map(preset => (
								<PresetCard
									key={preset.id}
									preset={preset}
									locked={locked || saving}
									onAdd={apiKey => onAddPreset(preset.id, apiKey)}
								/>
							))}
						</ul>
					))}
			</section>
			{/* A provider added from the form starts the next one from empty fields. */}
			<CustomForm
				key={state?.status === "saved" && state.source === "custom" ? state.provider : "form"}
				locked={locked || saving}
				onAdd={onAddCustom}
			/>
		</section>
	);
}
