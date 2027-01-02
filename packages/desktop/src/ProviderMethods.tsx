import { urlSuffix, validEndpointUrl } from "@gajae-code/ai/utils/provider-input";
import type {
	DesktopAuthAccount,
	DesktopAuthErrorCode,
	DesktopCatalogStatus,
	DesktopProviderEndpointField,
} from "@gajae-code/desktop-host/protocol";
import { Eye, EyeOff, TriangleAlert } from "lucide-react";
import { type InputHTMLAttributes, type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { Button, ErrorBanner } from "./components";
import { type MessageKey, t } from "./i18n";
import { type ProviderAccountsState, type ProviderEndpointState, type ProviderRow } from "./provider-status";

const errorWords: Record<DesktopAuthErrorCode, MessageKey> = {
	invalid_key: "providers.errorInvalidKey",
	network: "providers.errorNetwork",
	timeout: "providers.errorTimeout",
	provider_rejected: "providers.errorProviderRejected",
	cancelled: "providers.errorCancelled",
	unsafe_url: "providers.errorUnsafeUrl",
	unavailable: "providers.errorUnavailable",
	discovery_failed: "providers.errorDiscoveryFailed",
	already_exists: "providers.errorAlreadyExists",
	busy: "providers.errorBusy",
	settings_locked: "providers.errorSettingsLocked",
	provider_unavailable: "providers.errorProviderUnavailable",
	signed_in_accounts: "providers.errorSignedInAccounts",
	broker_managed: "providers.errorBrokerManaged",
	broker_key_unsupported: "providers.errorBrokerKey",
	credential_required: "providers.errorCredentialRequired",
	credential_origin_required: "providers.errorAddressFirst",
	credential_rebind_required: "providers.errorCredentialRebind",
	unsupported_endpoint: "providers.errorUnsupportedEndpoint",
	resource_gone: "providers.errorResourceGone",
	provider_setup_failed: "providers.errorSetupFailed",
	unknown: "providers.errorUnknown",
};

const catalogWords: Record<DesktopCatalogStatus, MessageKey> = {
	unreachable: "providers.catalogUnreachable",
	unauthenticated: "providers.catalogUnauthenticated",
	empty: "providers.catalogEmpty",
	stale: "providers.catalogStale",
	config_error: "providers.catalogConfigError",
	key_required: "providers.catalogKeyRequired",
};

/**
 * The follow-up line after a save whose models could not be listed; the save itself stands. A
 * custom provider keeps the models saved with it even when its server doesn't answer, so its
 * `unreachable` line does not call the provider broken.
 */
export function catalogStatusText(status: DesktopCatalogStatus, custom = false): string {
	return t(custom && status === "unreachable" ? "providers.catalogUnreachableCustom" : catalogWords[status]);
}

/** The fixed sentence for a provider error code; `name` is the provider the request was about. */
export function providerErrorText(code: DesktopAuthErrorCode, name: string): string {
	return t(errorWords[code], { name });
}

function counted(count: number, one: MessageKey, many: MessageKey, params: Record<string, string> = {}): string {
	return count === 1 ? t(one, params) : t(many, { ...params, count });
}

/**
 * A confirmation opens below the control that asked for it, often past the bottom of the dialog.
 * Its question takes focus (never the button that acts), without the browser's own scroll, and the
 * whole group, answers included, is then scrolled into view.
 */
export function showQuestion(questionId: string): void {
	const question = document.getElementById(questionId);
	question?.focus({ preventScroll: true });
	question?.closest(".provider-confirm")?.scrollIntoView({ block: "nearest" });
}

/**
 * Answering a question removes the button that answered it, and a save disables the one that
 * started it; either drops focus to the page, where Tab restarts at the top of the dialog. When
 * `phase` changes and focus was lost that way, it goes to the section's heading instead.
 */
export function useFocusFallback(heading: RefObject<HTMLElement | null>, phase: string) {
	const shown = useRef(phase);
	useEffect(() => {
		if (shown.current === phase) return;
		shown.current = phase;
		if (document.activeElement === document.body) heading.current?.focus();
	}, [heading, phase]);
}

/**
 * A secret field with a show/hide toggle. It is hidden again whenever its value empties, so a
 * cleared field never reveals the next key typed into it.
 */
export function SecretInput({
	revealLabel,
	...props
}: InputHTMLAttributes<HTMLInputElement> & { value: string; revealLabel?: { show: string; hide: string } }) {
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		if (!props.value) setVisible(false);
	}, [props.value]);
	const labels = revealLabel ?? { show: t("providers.keyShow"), hide: t("providers.keyHide") };
	return (
		<span className="provider-secret">
			<input {...props} type={visible ? "text" : "password"} autoComplete="off" spellCheck={false} />
			<Button
				className="provider-reveal"
				aria-label={visible ? labels.hide : labels.show}
				aria-pressed={visible}
				title={visible ? labels.hide : labels.show}
				disabled={props.disabled}
				onClick={() => setVisible(value => !value)}
			>
				{visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
			</Button>
		</span>
	);
}

/** The state of this dialog's own key save for one provider. */
export type ProviderKeyState =
	| { provider: string; status: "invalid"; reason: "empty" | "command" }
	| { provider: string; status: "saving" }
	| { provider: string; status: "saved"; catalogRefreshed: boolean }
	| { provider: string; status: "error"; error: string; code?: DesktopAuthErrorCode };

/**
 * Paste an API key. A provider with signed-in accounts asks first, because a saved key replaces
 * them; the key waits in this component only for that answer and is cleared either way.
 */
export function KeyMethod({
	row,
	alternative,
	keyState,
	locked,
	disconnected,
	opening,
	onSaveKey,
	onOpenUrl,
}: {
	row: ProviderRow;
	/** A sign-in is offered above, so the key reads as the other way in. */
	alternative: boolean;
	/** A link is being handed to the system browser. */
	opening: boolean;
	onOpenUrl(url: string): void;
	keyState: ProviderKeyState | null;
	/** Save is refused: a request runs, the Host is away, or another flow is active. */
	locked: boolean;
	disconnected: boolean;
	onSaveKey(provider: string, draft: string): void;
}) {
	const headingId = useId();
	const keyId = useId();
	const keyErrorId = useId();
	const confirmId = useId();
	const [draft, setDraft] = useState("");
	const [confirming, setConfirming] = useState(false);
	const apiKey = row.methods.apiKey;
	const invalid = keyState?.status === "invalid" ? keyState.reason : null;
	const rejected = keyState?.status === "error" && keyState.code === "invalid_key";
	const fieldError = invalid
		? invalid === "empty"
			? t("providers.keyEmpty")
			: t("providers.keyCommand")
		: rejected
			? providerErrorText("invalid_key", row.name)
			: null;
	const replacesSignIn = row.credentialKinds.includes("oauth");
	const submit = (value: string) => {
		setDraft("");
		setConfirming(false);
		onSaveKey(row.id, value);
	};
	useEffect(() => {
		// The question takes focus, never the button that removes the sign-in.
		if (confirming) showQuestion(`${confirmId}-heading`);
	}, [confirming, confirmId]);
	const heading = useRef<HTMLHeadingElement>(null);
	useFocusFallback(heading, `${confirming}:${keyState?.status ?? ""}`);
	return (
		<form
			className="provider-method provider-key"
			aria-labelledby={headingId}
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (locked || confirming) return;
				// A key that would replace a sign-in waits for the answer; anything else goes now and
				// never survives the submit, even a refused one.
				if (replacesSignIn && draft.trim()) setConfirming(true);
				else submit(draft);
			}}
		>
			<h4 id={headingId} ref={heading} tabIndex={-1}>
				{alternative
					? t("providers.keyHeadingAlternative")
					: apiKey?.required === false
						? t("providers.keyHeadingOptional")
						: t("providers.keyHeading")}
			</h4>
			<p className="provider-hint">
				{t("providers.keyHint")}
				{apiKey?.validates && <> {t("providers.keyHintValidates", { name: row.name })}</>}
			</p>
			<SetupPageLink row={row} label="providers.setupPageLinkKey" disabled={opening} onOpenUrl={onOpenUrl} />
			<label htmlFor={keyId} className="sr-only">
				{t("providers.keyLabel", { name: row.name })}
			</label>
			<div className="provider-field-row">
				<SecretInput
					id={keyId}
					placeholder={t("providers.keyPlaceholder")}
					value={draft}
					disabled={disconnected || confirming}
					aria-invalid={fieldError ? true : undefined}
					aria-describedby={fieldError ? keyErrorId : undefined}
					onChange={event => setDraft(event.target.value)}
				/>
				<Button type="submit" disabled={locked || confirming || !draft}>
					{t("providers.saveKey")}
				</Button>
			</div>
			{fieldError && (
				<p className="provider-field-error" id={keyErrorId} role="alert">
					{fieldError}
				</p>
			)}
			{confirming && (
				<div className="provider-confirm" role="group" aria-labelledby={`${confirmId}-heading`}>
					<h5 id={`${confirmId}-heading`} tabIndex={-1}>
						<TriangleAlert aria-hidden="true" />
						{t("providers.keyReplaceHeading")}
					</h5>
					<p>{t("providers.keyReplaceBody", { name: row.name })}</p>
					<div className="provider-actions">
						<Button className="danger" disabled={locked} onClick={() => submit(draft)}>
							{t("providers.keyReplaceConfirm")}
						</Button>
						<Button
							onClick={() => {
								setDraft("");
								setConfirming(false);
							}}
						>
							{t("providers.keyReplaceCancel")}
						</Button>
					</div>
				</div>
			)}
			{keyState?.status === "saving" && (
				<p className="provider-hint" role="status">
					{apiKey?.validates ? t("providers.checkingKey", { name: row.name }) : t("providers.savingKey")}
				</p>
			)}
			{keyState?.status === "error" && !rejected && <ErrorBanner>{keyState.error}</ErrorBanner>}
			{apiKey && apiKey.envVars.length > 0 && (
				<p className="provider-hint provider-secondary">
					{t("providers.keyEnvHint", { vars: apiKey.envVars.join(", ") })}
				</p>
			)}
		</form>
	);
}

/** The provider's stored accounts, each removable after a confirmation. */
export function AccountsSection({
	state,
	locked,
	unused,
	onRetry,
	onRemove,
}: {
	state: ProviderAccountsState;
	locked: boolean;
	/** No stored credential is in effect for the provider, so none is marked as in use. */
	unused?: boolean;
	onRetry(): void;
	onRemove(account: DesktopAuthAccount): void;
}) {
	const headingId = useId();
	const questionId = useId();
	const [confirming, setConfirming] = useState<string | null>(null);
	// Only an explicit `removable: false` hides Remove; a missing flag still offers it, and the SDK's
	// `broker_managed` refusal then settles it.
	const confirmFor = state.accounts.find(account => account.id === confirming && account.removable !== false);
	useEffect(() => {
		if (confirming && !confirmFor) setConfirming(null);
	}, [confirming, confirmFor]);
	useEffect(() => {
		// The question takes focus, never the button that removes the account.
		if (confirming) showQuestion(questionId);
	}, [confirming, questionId]);
	const heading = useRef<HTMLHeadingElement>(null);
	useFocusFallback(heading, `${confirming ?? ""}:${state.removing ?? ""}:${state.status}`);
	return (
		<section className="provider-method provider-accounts" aria-labelledby={headingId}>
			<h4 id={headingId} ref={heading} tabIndex={-1}>
				{t("providers.accountsHeading")}
			</h4>
			{state.status === "loading" && (
				<p className="provider-hint" role="status">
					{t("providers.accountsLoading")}
				</p>
			)}
			{state.error && <ErrorBanner>{state.error}</ErrorBanner>}
			{state.status === "error" && !state.unavailable && (
				<div className="provider-actions">
					<Button disabled={locked} onClick={onRetry}>
						{t("providers.accountsRetry")}
					</Button>
				</div>
			)}
			{state.removed && (
				<p className="provider-hint" role="status">
					{t("providers.accountRemoved", { label: state.removed.label })}
				</p>
			)}
			{state.accounts.length > 0 && (
				<ul className="provider-account-list" aria-label={t("providers.accountsHeading")}>
					{state.accounts.map(account => (
						<li key={account.id} className="provider-account">
							<span className="provider-account-main">
								<strong>{account.label}</strong>
								<span className="model-role-tags">
									{/* A key's label already says it is a key ("API key …1234"). */}
									{account.kind === "oauth" && (
										<span className="model-role-tag">{t("providers.accountKindOAuth")}</span>
									)}
									{account.active && !unused && (
										<span className="model-role-tag">{t("providers.accountActive")}</span>
									)}
								</span>
							</span>
							{state.removing === account.id ? (
								<span className="provider-hint" role="status">
									{t("providers.accountRemoving")}
								</span>
							) : account.removable === false ? (
								// A broker's account is removed on the broker host; Remove would only be refused.
								<span className="provider-hint">{t("providers.accountBrokerManaged")}</span>
							) : (
								<Button
									aria-label={t("providers.accountRemoveLabel", { label: account.label })}
									disabled={locked || !!state.removing || confirming === account.id}
									onClick={() => setConfirming(account.id)}
								>
									{t("providers.accountRemove")}
								</Button>
							)}
						</li>
					))}
				</ul>
			)}
			{confirmFor && (
				<div className="provider-confirm" role="group" aria-labelledby={questionId}>
					<p id={questionId} tabIndex={-1}>
						{t("providers.accountRemoveConfirm", { label: confirmFor.label })}
					</p>
					<div className="provider-actions">
						<Button
							className="danger"
							disabled={locked}
							onClick={() => {
								setConfirming(null);
								onRemove(confirmFor);
							}}
						>
							{t("providers.accountRemoveConfirmAction")}
						</Button>
						<Button onClick={() => setConfirming(null)}>{t("providers.accountRemoveCancel")}</Button>
					</div>
				</div>
			)}
		</section>
	);
}

/** Why an address can't be sent as an endpoint because of its query or fragment, else undefined. */
export function urlSuffixError(value: string): string | undefined {
	const suffix = urlSuffix(value);
	return suffix === "query"
		? t("providers.fieldUrlQuery")
		: suffix === "fragment"
			? t("providers.fieldUrlFragment")
			: undefined;
}

/** Trimmed endpoint values with the empty optional ones left out; errors per field id. */
export function checkEndpointValues(
	fields: readonly DesktopProviderEndpointField[],
	values: Record<string, string>,
): { values: Record<string, string>; errors: Record<string, string> } {
	const clean: Record<string, string> = {};
	const errors: Record<string, string> = {};
	for (const field of fields) {
		const value = (values[field.id] ?? "").trim();
		if (!value) {
			if (field.required) errors[field.id] = t("providers.fieldRequired", { label: field.label });
			continue;
		}
		const suffix = field.kind === "url" ? urlSuffixError(value) : undefined;
		if (suffix) errors[field.id] = suffix;
		else if (field.kind === "url" && !validEndpointUrl(value)) errors[field.id] = t("providers.fieldInvalidUrl");
		clean[field.id] = value;
	}
	return { values: clean, errors };
}

/** The values a provider needs besides a credential (address, resource, account), from its catalog fields. */
export function EndpointMethod({
	row,
	state,
	locked,
	onSave,
	onCancelRebind,
	onRetry,
	actions,
}: {
	row: ProviderRow;
	state: ProviderEndpointState | null;
	locked: boolean;
	/** `keepStoredKey` only once the user confirmed changing the address of a provider that has a key. */
	onSave(values: Record<string, string>, keepStoredKey?: boolean): void;
	/** Drops a save that waits on that choice. */
	onCancelRebind?(): void;
	onRetry(): void;
	/** Shown after a save, such as Choose a model. */
	actions?: ReactNode;
}) {
	const headingId = useId();
	const formId = useId();
	const rebindId = useId();
	const rebind = state?.rebind;
	useEffect(() => {
		// The question takes focus, never the button that confirms the change.
		if (rebind) showQuestion(rebindId);
	}, [rebind, rebindId]);
	const heading = useRef<HTMLHeadingElement>(null);
	useFocusFallback(heading, `${!!rebind}:${state?.status ?? ""}`);
	const fields = row.methods.endpoint?.fields ?? [];
	const [values, setValues] = useState<Record<string, string>>({});
	const [errors, setErrors] = useState<Record<string, string>>({});
	// Only a new reading (or a save's result) replaces the fields. The reading object outlives a save
	// in flight and a refused one, so what the user typed stays to be corrected or retried.
	const loaded = state?.endpoint;
	useEffect(() => {
		if (loaded) setValues({ ...loaded.values });
	}, [loaded]);
	// Saving waits on a request, or cannot happen at all when the Host has no endpoint support yet.
	// While the current values load, the fields stay closed: the reading would overwrite what was typed.
	const saving = state?.status === "saving" || state?.status === "loading" || !!state?.unavailable;
	return (
		<form
			className="provider-method provider-endpoint"
			aria-labelledby={headingId}
			noValidate
			onSubmit={event => {
				event.preventDefault();
				if (locked || saving || rebind) return;
				const checked = checkEndpointValues(fields, values);
				setErrors(checked.errors);
				if (Object.keys(checked.errors).length === 0) onSave(checked.values);
			}}
		>
			<h4 id={headingId} ref={heading} tabIndex={-1}>
				{row.methods.keyless ? t("providers.endpointHeadingLocal") : t("providers.endpointHeading")}
			</h4>
			<p className="provider-hint">{t("providers.endpointHint")}</p>
			{state?.status === "loading" && (
				<p className="provider-hint" role="status">
					{t("providers.endpointLoading")}
				</p>
			)}
			{fields.map(field => {
				const id = `${formId}-${field.id}`;
				const error = errors[field.id];
				const fromEnv = state?.endpoint?.source[field.id] === "env" && field.envVar;
				return (
					<div className="provider-field" key={field.id}>
						<label htmlFor={id}>{field.label}</label>
						<input
							id={id}
							type={field.kind === "url" ? "url" : "text"}
							autoComplete="off"
							spellCheck={false}
							placeholder={field.placeholder}
							value={values[field.id] ?? ""}
							// While the question is open, confirming sends exactly the values it was asked about.
							disabled={locked || saving || !!rebind}
							required={field.required}
							aria-invalid={error ? true : undefined}
							aria-describedby={error ? `${id}-error` : fromEnv ? `${id}-source` : undefined}
							onChange={event => {
								const value = event.target.value;
								setValues(previous => ({ ...previous, [field.id]: value }));
								if (error) setErrors(previous => ({ ...previous, [field.id]: "" }));
							}}
						/>
						{error ? (
							<p className="provider-field-error" id={`${id}-error`} role="alert">
								{error}
							</p>
						) : (
							fromEnv && (
								<p className="provider-hint" id={`${id}-source`}>
									{t("providers.endpointFromEnv", { envVar: field.envVar ?? "" })}
								</p>
							)
						)}
					</div>
				);
			})}
			<div className="provider-actions">
				<Button type="submit" className="primary" disabled={locked || saving || !!rebind || fields.length === 0}>
					{state?.status === "saving" ? t("providers.endpointSaving") : t("providers.endpointSave")}
				</Button>
				{state?.status === "error" && !state.endpoint && !state.unavailable && (
					<Button disabled={locked} onClick={onRetry}>
						{t("providers.accountsRetry")}
					</Button>
				)}
			</div>
			{rebind && (
				<div className="provider-confirm" role="group" aria-labelledby={rebindId}>
					<h5 id={rebindId} tabIndex={-1}>
						<TriangleAlert aria-hidden="true" />
						{t("providers.endpointRebindHeading")}
					</h5>
					<p>{t("providers.endpointRebindBody", { name: row.name })}</p>
					<div className="provider-actions">
						<Button disabled={locked} onClick={() => onSave(rebind, true)}>
							{t("providers.endpointRebindKeep")}
						</Button>
						<Button onClick={() => onCancelRebind?.()}>{t("providers.endpointRebindCancel")}</Button>
					</div>
				</div>
			)}
			{state?.error && <ErrorBanner>{state.error}</ErrorBanner>}
			{state?.status === "saved" && (
				<>
					<p className="provider-flow-status" role="status">
						{state.catalogStatus
							? t("providers.endpointSaved")
							: state.catalogRefreshed === false
								? t("providers.endpointSavedNoRefresh")
								: row.models > 0
									? counted(row.models, "providers.endpointSavedModelsOne", "providers.endpointSavedModels")
									: t("providers.endpointSaved")}
					</p>
					{/* The save stands; this only says why its models aren't listed yet. */}
					{state.catalogStatus && <p className="provider-hint">{catalogStatusText(state.catalogStatus)}</p>}
					{/* Only a saved key can be tied to the old address; environment and settings keys follow. */}
					{/* With nothing in effect here, the detail's note already says the saved key is unused. */}
					{state.rebound && row.configured && row.credentialKinds.includes("api_key") && (
						<p className="provider-field-note">{t("providers.endpointRebindSaved", { name: row.name })}</p>
					)}
					{state.shadowedBy === "env" && (
						<p className="provider-field-note" role="status">
							{t("providers.endpointShadowed", {
								vars: fields.flatMap(field => (field.envVar ? [field.envVar] : [])).join(", "),
							})}
						</p>
					)}
					{actions}
				</>
			)}
			{/* A stored key that isn't in effect here (bound to another address) would not be picked up by a save. */}
			{state?.endpoint?.keyless &&
				row.configured &&
				row.credentialKinds.includes("api_key") &&
				state.status !== "saving" && <p className="provider-hint">{t("providers.endpointKeylessWithKey")}</p>}
			{row.methods.endpoint?.hint && <p className="provider-hint provider-secondary">{row.methods.endpoint.hint}</p>}
			<p className="provider-hint provider-secondary">{t("providers.endpointFileHint")}</p>
		</form>
	);
}

/**
 * The provider's own page for a key or its setup, opened in the system browser. The link names
 * the site it opens, so the destination is known before the click.
 */
export function SetupPageLink({
	row,
	label,
	disabled,
	onOpenUrl,
}: {
	row: ProviderRow;
	/** Beside a key field the page is where a key comes from; elsewhere it is only how to set up. */
	label: "providers.setupPageLinkKey" | "providers.setupPageLink";
	disabled: boolean;
	onOpenUrl(url: string): void;
}) {
	const url = row.docsUrl;
	if (!url) return null;
	return (
		<p className="provider-hint provider-secondary">
			<Button className="provider-link" disabled={disabled} onClick={() => onOpenUrl(url)}>
				{t(label, { host: new URL(url).hostname })}
			</Button>
		</p>
	);
}

/** Credentials that only come from outside the app: what to do, with the catalog's hint as detail. */
export function ExternalMethod({
	row,
	opening,
	onOpenUrl,
}: {
	row: ProviderRow;
	/** A link is being handed to the system browser. */
	opening: boolean;
	onOpenUrl(url: string): void;
}) {
	const headingId = useId();
	const hint = row.methods.external?.hint;
	return (
		<section className="provider-method provider-external" aria-labelledby={headingId}>
			<h4 id={headingId}>{t("providers.externalHeading")}</h4>
			<p>{t("providers.externalBody", { name: row.name })}</p>
			{hint && <p className="provider-hint provider-secondary">{hint}</p>}
			{/* Beside a key field the link sits there instead. */}
			{!row.methods.apiKey && (
				<SetupPageLink row={row} label="providers.setupPageLink" disabled={opening} onOpenUrl={onOpenUrl} />
			)}
			<p className="provider-hint">{t("providers.externalRestart")}</p>
		</section>
	);
}

/** A keyless local server: whether its models reached the catalog, and that nothing else is needed. */
export function KeylessStatus({
	row,
	disabled,
	onConnect,
}: {
	row: ProviderRow;
	disabled: boolean;
	/** The server's own sign-in, which connects without a key; absent when it has none. */
	onConnect?(): void;
}) {
	const headingId = useId();
	return (
		<section className="provider-method provider-keyless" aria-labelledby={headingId}>
			<h4 id={headingId}>{t("providers.keylessHeading")}</h4>
			<p className="provider-keyless-status" data-detected={row.models > 0 ? "" : undefined}>
				{row.models > 0
					? counted(row.models, "providers.keylessDetectedOne", "providers.keylessDetected")
					: row.methods.endpoint
						? t("providers.keylessMissing", { name: row.name })
						: t("providers.keylessMissingNoAddress", { name: row.name })}
			</p>
			<p className="provider-hint">
				{onConnect ? t("providers.keylessConnectHint", { name: row.name }) : t("providers.keylessNoKey")}
			</p>
			{onConnect && (
				<div className="provider-actions">
					<Button className="primary" disabled={disabled} onClick={onConnect}>
						{t("providers.keylessConnect")}
					</Button>
				</div>
			)}
		</section>
	);
}
