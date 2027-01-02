import { isDirectLoopbackUrlHostname, urlSuffix, validEndpointUrl } from "@gajae-code/ai/utils/provider-input";
import type {
	DesktopCustomProviderInput,
	DesktopPresetAddInput,
	DesktopProviderPreset,
} from "@gajae-code/desktop-host/protocol";
import { CircleCheck, LoaderCircle, TriangleAlert } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { Button, ErrorBanner } from "./components";
import { type MessageKey, t } from "./i18n";
import { catalogStatusText, SecretInput, showQuestion, urlSuffixError, useFocusFallback } from "./ProviderMethods";
import {
	type CustomProviderDraft,
	customProviderId,
	isExactCustomProviderId,
	type OpenAiApiFormat,
	type ProviderCustomState,
	type ProviderImportState,
	type ProviderPresetsState,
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
	"skipped-existing": "providers.importSkipped",
	invalid: "providers.importInvalid",
	unsupported: "providers.importUnsupported",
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

/**
 * An address the SDK accepts for a server: https, or http only for this computer, without
 * credentials in it.
 */
export function serverAddressAllowed(value: string): boolean {
	if (!validEndpointUrl(value) || urlSuffix(value)) return false;
	const url = new URL(value.trim());
	return url.protocol === "https:" || isDirectLoopbackUrlHostname(url.hostname);
}

/**
 * One ready-made provider: its description, an address field when it needs one, and a key field
 * when no key is set up for it yet, or an optional one that replaces a saved key. One already added
 * is replaced, and says so; without a new key the saved one stays in use.
 */
function PresetCard({
	preset,
	locked,
	onAdd,
}: {
	preset: DesktopProviderPreset;
	locked: boolean;
	onAdd(input: Omit<DesktopPresetAddInput, "presetId">): void;
}) {
	const keyId = useId();
	const urlId = useId();
	const [key, setKey] = useState("");
	// Replacing a preset that takes an address starts from the one it is saved with.
	const [baseUrl, setBaseUrl] = useState((preset.requiresBaseUrl && preset.configuredBaseUrl) || "");
	const [urlError, setUrlError] = useState("");
	const action = preset.configured
		? t("providers.presetReplace", { name: preset.name })
		: t("providers.presetAdd", { name: preset.name });
	const ready = !locked && (!preset.needsKey || !!key.trim()) && (!preset.requiresBaseUrl || !!baseUrl.trim());
	return (
		<li className="provider-preset">
			<form
				className="provider-preset-form"
				noValidate
				onSubmit={event => {
					event.preventDefault();
					if (!ready) return;
					if (preset.requiresBaseUrl && !serverAddressAllowed(baseUrl)) {
						setUrlError(urlSuffixError(baseUrl) ?? t("providers.errorUnsafeUrl"));
						return;
					}
					const submitted = key.trim();
					// The key never outlives the submit.
					setKey("");
					setUrlError("");
					onAdd({
						...(submitted ? { apiKey: submitted } : {}),
						...(preset.requiresBaseUrl ? { baseUrl: baseUrl.trim() } : {}),
						...(preset.configured ? { replace: true } : {}),
					});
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
						{preset.configured && <span className="model-role-tag">{t("providers.presetConfigured")}</span>}
					</span>
				</span>
				{preset.requiresBaseUrl && (
					<div className="provider-field">
						<label htmlFor={urlId}>{t("providers.customBaseUrl")}</label>
						<input
							id={urlId}
							type="url"
							autoComplete="off"
							spellCheck={false}
							placeholder={t("providers.customBaseUrlPlaceholder")}
							value={baseUrl}
							disabled={locked}
							aria-invalid={urlError ? true : undefined}
							aria-describedby={urlError ? `${urlId}-error` : undefined}
							onChange={event => {
								setBaseUrl(event.target.value);
								setUrlError("");
							}}
						/>
						{urlError && (
							<p className="provider-field-error" id={`${urlId}-error`} role="alert">
								{urlError}
							</p>
						)}
					</div>
				)}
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
							<Button type="submit" disabled={!ready}>
								{action}
							</Button>
						</div>
					</>
				) : preset.keyStored ? (
					// A saved key keeps being used when the field stays empty; a key typed here replaces it.
					<>
						<p className="provider-hint">{t("providers.presetKeySaved")}</p>
						<label htmlFor={keyId}>{t("providers.presetKeyReplaceLabel")}</label>
						<div className="provider-field-row">
							<SecretInput
								id={keyId}
								placeholder={t("providers.presetKeyReplacePlaceholder")}
								value={key}
								disabled={locked}
								onChange={event => setKey(event.target.value)}
							/>
							<Button type="submit" disabled={!ready}>
								{action}
							</Button>
						</div>
					</>
				) : (
					<div className="provider-actions">
						<Button type="submit" disabled={!ready}>
							{action}
						</Button>
						<span className="provider-hint">{t("providers.presetNoKey")}</span>
					</div>
				)}
			</form>
		</li>
	);
}

/**
 * The own-server form: a name (kept as the provider id when it is a valid one, else saved under the
 * id it suggests), an address, the API it speaks, its key,
 * and model names unless an OpenAI-compatible server is asked for them.
 */
function CustomForm({
	locked,
	heading,
	draft,
	onAdd,
}: {
	locked: boolean;
	/** The form's heading, which the step's jump link focuses. */
	heading: RefObject<HTMLHeadingElement | null>;
	/** What the form held when its last add did not succeed; read only when the form mounts. */
	draft?: CustomProviderDraft | null;
	/** `name` is the display name the user typed, kept only to report the result. */
	onAdd(input: DesktopCustomProviderInput, name: string): void;
}) {
	const formId = useId();
	const [name, setName] = useState(draft?.name ?? "");
	const [baseUrl, setBaseUrl] = useState(draft?.baseUrl ?? "");
	const [compatibility, setCompatibility] = useState<DesktopCustomProviderInput["compatibility"]>(
		draft?.compatibility ?? "openai",
	);
	const [apiKey, setApiKey] = useState("");
	const [models, setModels] = useState(draft?.models ?? "");
	const [apiChoice, setApi] = useState<OpenAiApiFormat>(draft?.api ?? "openai-responses");
	const [discoverChoice, setDiscover] = useState(draft?.discover ?? true);
	const [replace, setReplace] = useState(draft?.replace ?? false);
	const [errors, setErrors] = useState<{ name?: string; baseUrl?: string; key?: string; models?: string }>({});
	const id = customProviderId(name);
	// Only an OpenAI-compatible server can be asked for its models.
	const discover = compatibility === "openai" && discoverChoice;
	const field = (key: string) => `${formId}-${key}`;
	return (
		<form
			className="provider-method provider-custom"
			aria-labelledby={field("heading")}
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (locked) return;
				const key = apiKey.trim();
				const listed = models
					.split(",")
					.map(item => item.trim())
					.filter(Boolean);
				const next = {
					...(id ? {} : { name: t("providers.customNameInvalid") }),
					...(serverAddressAllowed(baseUrl)
						? {}
						: {
								baseUrl:
									urlSuffixError(baseUrl) ??
									(validEndpointUrl(baseUrl) ? t("providers.errorUnsafeUrl") : t("providers.fieldInvalidUrl")),
							}),
					...(key ? {} : { key: t("providers.customKeyRequired") }),
					...(listed.length || discover ? {} : { models: t("providers.customModelsRequired") }),
				};
				setErrors(next);
				if (Object.keys(next).length) return;
				// The key never outlives the submit; the other fields stay for a retry.
				setApiKey("");
				onAdd(
					{
						id,
						compatibility,
						// An Anthropic-compatible server speaks only Messages, the SDK's default for it.
						...(compatibility === "openai" ? { api: apiChoice } : {}),
						baseUrl: baseUrl.trim(),
						apiKey: key,
						...(listed.length ? { models: listed } : {}),
						...(discover ? { discover: true } : {}),
						...(replace ? { replace: true } : {}),
					},
					name.trim(),
				);
			}}
		>
			<h4 id={field("heading")} ref={heading} tabIndex={-1}>
				{t("providers.customOwnHeading")}
			</h4>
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
							{isExactCustomProviderId(name)
								? t("providers.customId", { id })
								: t("providers.customIdSuggested", { id })}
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
			{compatibility === "openai" && (
				<fieldset
					className="provider-field provider-segmented"
					disabled={locked}
					aria-describedby={field("api-hint")}
				>
					<legend>{t("providers.customApiFormat")}</legend>
					{(["openai-responses", "openai-completions"] as const).map(value => (
						<label key={value} className="provider-choice">
							<input
								type="radio"
								name={field("api")}
								value={value}
								checked={apiChoice === value}
								onChange={() => setApi(value)}
							/>
							{value === "openai-responses"
								? t("providers.customApiResponses")
								: t("providers.customApiCompletions")}
						</label>
					))}
				</fieldset>
			)}
			{compatibility === "openai" && (
				<p className="provider-hint" id={field("api-hint")}>
					{t("providers.customApiHint")}
				</p>
			)}
			<div className="provider-field">
				<label htmlFor={field("key")}>{t("providers.customKey")}</label>
				<SecretInput
					id={field("key")}
					placeholder={t("providers.keyPlaceholder")}
					value={apiKey}
					disabled={locked}
					aria-invalid={errors.key ? true : undefined}
					aria-describedby={errors.key ? field("key-error") : undefined}
					onChange={event => setApiKey(event.target.value)}
				/>
				{errors.key && (
					<p className="provider-field-error" id={field("key-error")} role="alert">
						{errors.key}
					</p>
				)}
			</div>
			{compatibility === "openai" && (
				<label className="provider-choice">
					<input
						type="checkbox"
						checked={discoverChoice}
						disabled={locked}
						onChange={event => setDiscover(event.target.checked)}
					/>
					{t("providers.customDiscover")}
				</label>
			)}
			<div className="provider-field">
				<label htmlFor={field("models")}>
					{discover ? t("providers.customModelsOptional") : t("providers.customModels")}
				</label>
				<input
					id={field("models")}
					autoComplete="off"
					spellCheck={false}
					value={models}
					disabled={locked}
					aria-invalid={errors.models ? true : undefined}
					aria-describedby={errors.models ? field("models-error") : field("models-hint")}
					onChange={event => setModels(event.target.value)}
				/>
				{errors.models ? (
					<p className="provider-field-error" id={field("models-error")} role="alert">
						{errors.models}
					</p>
				) : (
					<p className="provider-hint" id={field("models-hint")}>
						{t("providers.customModelsHint")}
					</p>
				)}
			</div>
			<label className="provider-choice">
				<input
					type="checkbox"
					checked={replace}
					disabled={locked}
					onChange={event => setReplace(event.target.checked)}
				/>
				{t("providers.customReplace")}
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
	onOpenProvider,
	onConfirmRebind,
	onCancelRebind,
	draft,
	actions,
}: {
	presets: ProviderPresetsState | null;
	state: ProviderCustomState | null;
	locked: boolean;
	heading: RefObject<HTMLHeadingElement | null>;
	/** Available models of the provider the last add created. */
	models: number;
	onRetryPresets(): void;
	onAddPreset(input: DesktopPresetAddInput): void;
	onAddCustom(input: DesktopCustomProviderInput, name: string): void;
	/** Opens one provider's detail, where signed-in accounts that block a pasted key can be removed. */
	onOpenProvider?(provider: string): void;
	/** Sends again, confirmed, the add refused because the provider has a key for another address. */
	onConfirmRebind?(): void;
	onCancelRebind?(): void;
	/** The own-server form's last unfinished entry, restored when the form mounts. */
	draft?: CustomProviderDraft | null;
	actions?: ReactNode;
}) {
	const headingId = useId();
	const presetsId = useId();
	// The refusal whose way out is in the provider's Accounts: signed-in accounts a pasted key would replace.
	const accountsFix = state?.status === "error" && state.code === "signed_in_accounts" ? state.provider : undefined;
	// The provider has a key for another address; the same add can be sent again, confirmed.
	const rebind = state?.status === "error" && state.rebind === true;
	const storedKeyUnavailable = state?.status === "saved" && state.credential === "unavailable";
	const awaitingCatalog = storedKeyUnavailable && state.catalogRefreshed !== true;
	const rebindId = useId();
	const result = useRef<HTMLHeadingElement>(null);
	const ownHeading = useRef<HTMLHeadingElement>(null);
	const saving = state?.status === "saving";
	/** Focus lands on the form's heading, so the next Tab enters its first field. */
	const jumpToOwn = () => {
		ownHeading.current?.focus({ preventScroll: true });
		ownHeading.current?.closest("form")?.scrollIntoView({ block: "start" });
	};
	// The forms sit below the result card, so a settled add moves focus (and the view) up to it.
	useEffect(() => {
		if (state?.status === "error" && state.rebind) showQuestion(rebindId);
		else if (state && state.status !== "saving") result.current?.focus();
	}, [state, rebindId]);
	// Cancel removes the button that answered; focus then goes to the step's heading, not the page.
	useFocusFallback(heading, `${rebind}:${state?.status ?? ""}`);
	return (
		<section className="provider-step" aria-labelledby={headingId}>
			<h3 id={headingId} ref={heading} tabIndex={-1}>
				{t("providers.customHeading")}
			</h3>
			<p className="provider-hint">{t("providers.customFileHint")}</p>
			{/* The own-server form follows every ready-made provider; this reaches it without the scroll. */}
			{/* Coming back (from removing a stored key, say) finds the last unfinished entry kept below. */}
			{draft && !state && (
				<p className="provider-hint" role="status">
					{t("providers.customDraftKept", { name: draft.name })}
				</p>
			)}
			<div className="provider-actions">
				<Button className="provider-link" onClick={jumpToOwn}>
					{t("providers.customJumpToOwn")}
				</Button>
			</div>
			{state && (
				<div
					className="provider-flow"
					data-tone={
						state.status === "saved"
							? // A reason for the missing model list is a follow-up, not a failed add.
								awaitingCatalog || (state.catalogRefreshed === false && !state.catalogStatus)
								? "waiting"
								: "done"
							: rebind
								? "waiting"
								: state.status === "error"
									? "error"
									: "running"
					}
				>
					<h4 className="provider-flow-heading" ref={result} tabIndex={-1}>
						{awaitingCatalog ? (
							<TriangleAlert aria-hidden="true" />
						) : state.status === "saved" ? (
							<CircleCheck aria-hidden="true" />
						) : state.status === "saving" ? (
							<LoaderCircle aria-hidden="true" />
						) : null}
						{state.status === "saving" && t("providers.customAdding")}
						{state.status === "error" && state.name}
						{state.status === "saved" &&
							(!awaitingCatalog && models > 0
								? counted(models, "providers.customAddedModelsOne", "providers.customAddedModels", {
										name: state.name,
									})
								: t("providers.customAdded", { name: state.name }))}
					</h4>
					{/* The id the add wrote (or would write), when it differs from the typed name: what a retry or replace targets. */}
					{state.source === "custom" && state.provider && state.provider !== state.name && (
						<p className="provider-hint">{t("providers.customId", { id: state.provider })}</p>
					)}
					{/* An unavailable key can leave discovery idle, not rejected by a server. */}
					{state.status === "saved" &&
					state.catalogStatus &&
					(!storedKeyUnavailable || state.catalogStatus === "config_error") ? (
						<p className="provider-flow-status" role="status">
							{catalogStatusText(state.catalogStatus, state.source === "custom")}
						</p>
					) : (
						state.status === "saved" &&
						!storedKeyUnavailable &&
						state.catalogRefreshed === false && (
							<p className="provider-flow-status" role="status">
								{t("providers.flowSavedNoRefresh")}
							</p>
						)
					)}
					{storedKeyUnavailable && (
						<p className="provider-hint" role="status">
							{t("providers.customCredentialUnavailable", { name: state.name })}
						</p>
					)}
					{state.status === "saved" && state.credential === "unverified" && (
						<p className="provider-hint">{t("providers.customCredentialUnverified", { name: state.name })}</p>
					)}
					{state.error && <ErrorBanner>{state.error}</ErrorBanner>}
					{rebind && (
						<div className="provider-confirm" role="group" aria-labelledby={rebindId}>
							<h5 id={rebindId} tabIndex={-1}>
								<TriangleAlert aria-hidden="true" />
								{t("providers.addRebindHeading", { name: state.name })}
							</h5>
							<p>{t("providers.addRebindBody", { name: state.name })}</p>
							<div className="provider-actions">
								<Button disabled={locked} onClick={() => onConfirmRebind?.()}>
									{t("providers.addRebindConfirm")}
								</Button>
								<Button onClick={() => onCancelRebind?.()}>{t("providers.endpointRebindCancel")}</Button>
							</div>
						</div>
					)}
					{accountsFix && onOpenProvider && (
						<>
							<p className="provider-hint">
								{/* Only the own-server form keeps its entries while the user is away. */}
								{state.source === "custom"
									? t("providers.customSignedInHint")
									: t("providers.customSignedInHintPreset")}
							</p>
							<div className="provider-actions">
								<Button className="primary" disabled={locked} onClick={() => onOpenProvider(accountsFix)}>
									{t("providers.customRebindOpen", { name: state.name })}
								</Button>
							</div>
						</>
					)}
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
									locked={locked || saving || rebind}
									onAdd={input => onAddPreset({ presetId: preset.id, ...input })}
								/>
							))}
						</ul>
					))}
			</section>
			{/* A provider added from the form starts the next one from empty fields. */}
			<CustomForm
				key={state?.status === "saved" && state.source === "custom" ? state.provider : "form"}
				// Locked while the question is open, so its answer covers exactly the request that was refused.
				locked={locked || saving || rebind}
				heading={ownHeading}
				draft={draft}
				onAdd={onAddCustom}
			/>
		</section>
	);
}
