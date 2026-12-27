import type {
	DesktopAuthAccount,
	DesktopAuthState,
	DesktopCustomProviderInput,
	DesktopModel,
	DesktopPresetAddInput,
	DesktopProviderCategory,
} from "@gajae-code/desktop-host/protocol";
import { ChevronDown, ChevronLeft, CircleCheck, LoaderCircle, Search, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { Button, ErrorBanner } from "./components";
import { type MessageKey, t } from "./i18n";
import {
	AccountsSection,
	EndpointMethod,
	ExternalMethod,
	KeylessStatus,
	KeyMethod,
	type ProviderKeyState,
	providerErrorText,
} from "./ProviderMethods";
import { CustomStep, ImportStep } from "./ProviderSetupSteps";
import {
	type CustomProviderDraft,
	flowOutcome,
	groupByCategory,
	isActiveFlow,
	modelCounts,
	type ProviderAccountsState,
	type ProviderCustomState,
	type ProviderEndpointState,
	type ProviderGroups,
	type ProviderImportState,
	type ProviderPresetsState,
	type ProviderRow,
	type ProviderStatus,
	type ProviderTool,
	safeAuthorizationUrl,
	searchProviders,
} from "./provider-status";

export type { ProviderKeyState } from "./ProviderMethods";

export interface ProvidersPanelProps {
	groups: ProviderGroups;
	/** Every available model in the snapshot, for the list summary. */
	totalModels: number;
	/** The provider list has been read at least once. */
	loaded: boolean;
	loadError?: string;
	/** The Host is unreachable: every action is disabled. */
	disconnected: boolean;
	/** A request this dialog sent is still in flight. */
	busy: boolean;
	query: string;
	onQueryChange(query: string): void;
	/** The provider whose detail is open; null shows the list. */
	selected: string | null;
	onSelect(provider: string | null): void;
	/** The Host's flow as this dialog may show it: active, or finished and owned. */
	flow: DesktopAuthState | null;
	keyState?: ProviderKeyState | null;
	/** The last request's failure, shown in the step that sent it. */
	error?: string;
	/** The system browser is being asked to open the sign-in page. */
	opening?: boolean;
	/** Receives the search field so an owning dialog can focus it once its modal is shown. */
	searchRef?: RefObject<HTMLInputElement | null>;
	onRetryLoad(): void;
	onSignIn(provider: string): void;
	onAnswer(flowId: string, promptId: string, value: string): void;
	onCancel(flowId: string): void;
	/** Receives the raw draft; the owner validates it and the panel has already cleared the field. */
	onSaveKey(provider: string, draft: string): void;
	onOpenUrl(url: string): void;
	onDone(): void;
	/** A list-level step (import or add a provider) open instead of the list; wins over `selected`. */
	tool?: ProviderTool | null;
	onTool?(tool: ProviderTool | null): void;
	/** The open provider's accounts; absent until the owner reads them. */
	accounts?: ProviderAccountsState | null;
	onRetryAccounts?(provider: string): void;
	onRemoveAccount?(provider: string, account: DesktopAuthAccount): void;
	/** The open provider's endpoint values; absent until the owner reads them. */
	endpoint?: ProviderEndpointState | null;
	onRetryEndpoint?(provider: string): void;
	/** `keepStoredKey` only after the user confirmed changing the address of a provider that has a key. */
	onSaveEndpoint?(provider: string, values: Record<string, string>, keepStoredKey?: boolean): void;
	/** Drops a save that waits on that choice. */
	onCancelEndpointRebind?(provider: string): void;
	/** Opens one provider's detail from a setup step (its Accounts, to remove a stored key). */
	onOpenProvider?(provider: string): void;
	importState?: ProviderImportState | null;
	onDiscoverImports?(): void;
	onApplyImports?(ids: string[]): void;
	presets?: ProviderPresetsState | null;
	onRetryPresets?(): void;
	customState?: ProviderCustomState | null;
	/** The own-server form's last unfinished entry, restored when the add step opens again. */
	customDraft?: CustomProviderDraft | null;
	onAddPreset?(input: DesktopPresetAddInput): void;
	/** `name` is the display name the user typed; the Host takes only the id. */
	onAddCustom?(input: DesktopCustomProviderInput, name: string): void;
	/** Sends again, confirmed, the add refused because the provider has a key for another address. */
	onConfirmAddRebind?(): void;
	onCancelAddRebind?(): void;
	/** Opens the model picker; absent when there is no conversation to choose a model for. */
	onChooseModel?(): void;
}

function counted(count: number, one: MessageKey, many: MessageKey): string {
	return count === 1 ? t(one) : t(many, { count });
}

const statusWords: Record<Exclude<ProviderStatus, "ready">, MessageKey> = {
	connecting: "providers.statusConnecting",
	failed: "providers.statusFailed",
	configured: "providers.statusConfigured",
	external: "providers.statusExternal",
	none: "providers.statusNone",
};

const categoryWords: Record<DesktopProviderCategory, MessageKey> = {
	subscription: "providers.categorySubscription",
	"api-key": "providers.categoryApiKey",
	cloud: "providers.categoryCloud",
	gateway: "providers.categoryGateway",
	local: "providers.categoryLocal",
	"search-tool": "providers.categorySearchTool",
};

export function providerStatusLabel(row: ProviderRow): string {
	// Nothing to connect: the row is there for what is saved, so it does not read as an offer.
	if (row.removalOnly && row.status === "none") return t("providers.statusRemovalOnly");
	return row.status === "ready"
		? counted(row.models, "providers.statusReadyOne", "providers.statusReady")
		: t(statusWords[row.status]);
}

function StatusPill({ row }: { row: ProviderRow }) {
	return (
		<span className="provider-status" data-state={row.status}>
			{providerStatusLabel(row)}
		</span>
	);
}

/** At most two tags naming how the provider is set up, the most common way first. */
function methodTags(row: ProviderRow): MessageKey[] {
	const { methods } = row;
	const tags: MessageKey[] = [];
	// A local server's sign-in is its Connect action, not an account sign-in.
	if (methods.signIn && !methods.keyless) tags.push("providers.methodSignIn");
	if (methods.apiKey) tags.push("providers.methodKey");
	if (methods.keyless) tags.push("providers.methodLocal");
	else if (methods.endpoint && !methods.signIn && !methods.apiKey) tags.push("providers.methodAddress");
	if (methods.external) tags.push("providers.methodOutside");
	return tags.slice(0, 2);
}

function MethodTags({ row }: { row: ProviderRow }) {
	const tags = methodTags(row);
	if (tags.length === 0) return null;
	return (
		<span className="model-role-tags provider-methods">
			{tags.map(tag => (
				<span key={tag} className="model-role-tag">
					{t(tag)}
				</span>
			))}
		</span>
	);
}

/** ArrowUp/ArrowDown/Home/End move between rows, as in the model picker; Enter is the button's own. */
function navigateRows(event: KeyboardEvent<HTMLDivElement>) {
	if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
	const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".provider-row:not(:disabled)")];
	const index = document.activeElement instanceof HTMLButtonElement ? rows.indexOf(document.activeElement) : -1;
	if (index < 0) return;
	event.preventDefault();
	const next =
		event.key === "Home"
			? 0
			: event.key === "End"
				? rows.length - 1
				: Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
	rows[next]?.focus();
	rows[next]?.scrollIntoView({ block: "nearest" });
}

function ProviderList(
	props: ProvidersPanelProps & {
		listRef: RefObject<HTMLDivElement | null>;
		footerRef: RefObject<HTMLDivElement | null>;
	},
) {
	const { groups, query } = props;
	const results = query.trim() ? searchProviders(groups, query) : null;
	const connectedCount = groups.connected.length;
	const total = groups.connected.length + groups.available.length;
	const summary = !props.loaded
		? props.disconnected
			? t("providers.hostRequired")
			: props.loadError
				? ""
				: t("providers.loading")
		: props.disconnected
			? t("providers.hostLost")
			: connectedCount > 0
				? `${t("providers.summaryConnected", { count: connectedCount })} · ${counted(props.totalModels, "providers.summaryModelsOne", "providers.summaryModels")}`
				: t("providers.summaryNone");
	const rowsDisabled = !props.loaded || props.disconnected;
	const group = (key: string, label: string, rows: ProviderRow[]) =>
		rows.length > 0 && (
			<section key={key} className="provider-group" aria-label={label}>
				<h3 className="provider-group-heading">{label}</h3>
				<ul className="provider-rows">
					{rows.map(row => (
						<li key={row.id}>
							<Button
								className="provider-row"
								data-provider-id={row.id}
								disabled={rowsDisabled}
								onClick={() => props.onSelect(row.id)}
							>
								<span className="provider-row-main">
									<strong>{row.name}</strong>
									{row.name !== row.id && <small className="provider-id">{row.id}</small>}
								</span>
								<span className="provider-row-meta">
									<StatusPill row={row} />
									<MethodTags row={row} />
								</span>
							</Button>
						</li>
					))}
				</ul>
			</section>
		);
	return (
		<>
			<div className="model-toolbar">
				<label className="model-search">
					<span className="sr-only">{t("providers.searchLabel")}</span>
					<Search size={16} aria-hidden="true" />
					<input
						ref={props.searchRef}
						value={query}
						placeholder={t("providers.searchPlaceholder")}
						autoComplete="off"
						spellCheck={false}
						onChange={event => props.onQueryChange(event.target.value)}
						onKeyDown={event => {
							if (event.key !== "ArrowDown") return;
							const first =
								props.listRef.current?.querySelector<HTMLButtonElement>(".provider-row:not(:disabled)");
							if (!first) return;
							event.preventDefault();
							first.focus();
						}}
					/>
				</label>
			</div>
			<p className="provider-summary" role="status">
				{summary}
			</p>
			{props.loadError && !props.loaded && (
				<div className="provider-load-error">
					<ErrorBanner>{props.loadError}</ErrorBanner>
					<Button disabled={props.disconnected} onClick={props.onRetryLoad}>
						{t("providers.retry")}
					</Button>
				</div>
			)}
			{props.loaded && (
				<div
					ref={props.listRef}
					className="provider-list"
					role="group"
					aria-label={t("providers.resultsLabel")}
					onKeyDown={navigateRows}
				>
					{total === 0 ? (
						<p className="provider-empty">{t("providers.noProviders")}</p>
					) : results ? (
						results.length === 0 ? (
							<p className="provider-empty">{t("providers.noMatches")}</p>
						) : (
							group("results", t("providers.groupResults"), results)
						)
					) : (
						<>
							{group("connected", t("providers.groupConnected"), groups.connected)}
							{groupByCategory(groups.available).map(item =>
								group(
									item.category ?? "all",
									item.category ? t(categoryWords[item.category]) : t("providers.groupAll"),
									item.rows,
								),
							)}
						</>
					)}
				</div>
			)}
			<div className="provider-footer" ref={props.footerRef}>
				<Button
					className="provider-link"
					data-tool="import"
					disabled={rowsDisabled}
					onClick={() => props.onTool?.("import")}
				>
					{t("providers.importAction")}
				</Button>
				<Button
					className="provider-link"
					data-tool="custom"
					disabled={rowsDisabled}
					onClick={() => props.onTool?.("custom")}
				>
					{t("providers.customAction")}
				</Button>
			</div>
		</>
	);
}

function FlowActions({ children }: { children: ReactNode }) {
	return <div className="provider-actions">{children}</div>;
}

/** The input type for a prompt's answer; an answer of unknown kind is treated as a secret. */
function promptInputType(kind: NonNullable<DesktopAuthState["prompt"]>["kind"]): string {
	return kind === "code" || kind === "text"
		? "text"
		: kind === "email"
			? "email"
			: kind === "url"
				? "url"
				: "password";
}

/** The single authorization flow (or this dialog's key save) for the open provider. */
function FlowCard({
	row,
	flow,
	keySaved,
	locked,
	opening,
	onAnswer,
	onCancel,
	onOpenUrl,
	onSignIn,
	onBack,
	onDone,
	onChooseModel,
}: {
	row: ProviderRow;
	flow: DesktopAuthState | null;
	/** Set when this dialog just saved a key for the provider. */
	keySaved?: { catalogRefreshed: boolean };
	locked: boolean;
	opening: boolean;
	onAnswer(flowId: string, promptId: string, value: string): void;
	onCancel(flowId: string): void;
	onOpenUrl(url: string): void;
	onSignIn(): void;
	onBack(): void;
	onDone(): void;
	onChooseModel?(): void;
}) {
	const headingId = useId();
	const answerId = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const warningHeading = useRef<HTMLHeadingElement>(null);
	const answerInput = useRef<HTMLInputElement>(null);
	const [answer, setAnswer] = useState("");
	const [pasteCode, setPasteCode] = useState(false);
	const outcome = flow
		? flowOutcome(flow)
		: keySaved?.catalogRefreshed === false
			? "saved-refresh-failed"
			: "connected";
	const active = outcome === "active";
	const waiting = flow?.status === "waiting";
	const prompt = active ? flow?.prompt : undefined;
	// The Host sends a warning only while the flow waits on it; Continue needs that waiting state.
	const warning = active && !prompt ? flow?.warning : undefined;
	const url = active ? safeAuthorizationUrl(flow?.url) : undefined;
	const insecure = active && !!flow?.url && !url;
	const code = active ? flow?.verificationCode : undefined;
	// The provider's own instructions, unless they only repeat the device code shown as its own block.
	const instructions =
		active && flow?.instructions && flow.instructions !== `Verification code: ${code}`
			? flow.instructions
			: undefined;
	// A manual-code fallback beside a sign-in page is optional: the page stays the main step and
	// the code field opens only on request.
	const optionalPrompt = !!prompt?.fallback && !!url;
	const showPrompt = !!prompt && (!optionalPrompt || pasteCode);
	const view = warning
		? "warning"
		: prompt && !optionalPrompt
			? "prompt"
			: url || insecure || code
				? "browser"
				: outcome;
	const viewKey = `${flow?.id ?? "key"}:${view}:${prompt?.id ?? ""}:${warning?.id ?? ""}`;
	useEffect(() => {
		// The answer belongs to one prompt: a new prompt or flow starts empty.
		setAnswer("");
		setPasteCode(false);
		if (view === "warning") warningHeading.current?.focus();
		else if (view === "prompt") answerInput.current?.focus();
		else heading.current?.focus();
	}, [viewKey]);
	useEffect(() => {
		if (pasteCode) answerInput.current?.focus();
	}, [pasteCode]);
	const name = row.name;
	const headings: Record<string, string> = {
		warning: t("providers.flowWarningHeading"),
		prompt: t("providers.flowPromptHeading"),
		browser: t("providers.flowBrowserHeading"),
		active: t("providers.flowStartingHeading", { name }),
		connected: t("providers.flowConnectedHeading"),
		"saved-refresh-failed": t("providers.flowSavedHeading"),
		failed: t("providers.flowFailedHeading"),
		cancelled: t("providers.flowCancelledHeading"),
	};
	// Failed has its error banner instead, and cancelled says everything in its heading.
	const statusLine =
		view === "warning"
			? t("providers.flowWarningStatus", { name })
			: view === "prompt"
				? t("providers.flowPromptStatus", { name })
				: view === "browser"
					? code
						? t("providers.flowCodeStatus")
						: t("providers.flowBrowserStatus")
					: view === "active"
						? t("providers.flowStartingStatus", { name })
						: view === "connected"
							? row.models > 0
								? counted(row.models, "providers.flowConnectedModelsOne", "providers.flowConnectedModels")
								: t("providers.flowConnectedNoModels")
							: view === "saved-refresh-failed"
								? t("providers.flowSavedNoRefresh")
								: "";
	const tone =
		view === "warning" || view === "saved-refresh-failed" || (view === "connected" && row.models === 0)
			? "waiting"
			: view === "connected"
				? "done"
				: view === "failed"
					? "error"
					: active
						? "running"
						: "muted";
	const chooseModel = view === "connected" && row.models > 0 && onChooseModel;
	return (
		<section className="provider-flow" data-view={view} data-tone={tone} aria-labelledby={headingId}>
			<h4 id={headingId} ref={heading} tabIndex={-1} className="provider-flow-heading">
				{view === "connected" && row.models > 0 ? (
					<CircleCheck aria-hidden="true" />
				) : view === "connected" || view === "saved-refresh-failed" ? (
					<TriangleAlert aria-hidden="true" />
				) : active && view !== "warning" ? (
					<LoaderCircle aria-hidden="true" />
				) : null}
				{headings[view]}
			</h4>
			{statusLine && (
				<p className="provider-flow-status" role="status">
					{statusLine}
				</p>
			)}
			{instructions && <p className="provider-hint provider-progress">{instructions}</p>}
			{active && flow?.progress && <p className="provider-hint provider-progress">{flow.progress}</p>}
			{view === "failed" && (
				<ErrorBanner>
					{flow?.errorCode ? providerErrorText(flow.errorCode, name) : flow?.error || t("providers.flowFailed")}
				</ErrorBanner>
			)}
			{code && (
				<div className="provider-code">
					<span>{t("providers.flowCodeLabel")}</span>
					<output className="provider-code-value">{code}</output>
				</div>
			)}
			{url && (
				<div className="provider-browser">
					<Button className="primary" disabled={locked || opening} onClick={() => onOpenUrl(url)}>
						{t("providers.flowOpen")}
					</Button>
					<p className="provider-url">
						<span className="sr-only">{t("providers.flowUrlLabel")} </span>
						{url}
					</p>
				</div>
			)}
			{insecure && <ErrorBanner>{t("providers.flowInsecureUrl")}</ErrorBanner>}
			{warning && flow && (
				<div className="provider-warning" role="group" aria-labelledby={`${headingId}-warning`}>
					<h5 id={`${headingId}-warning`} ref={warningHeading} tabIndex={-1}>
						<TriangleAlert aria-hidden="true" />
						{t("providers.flowWarningGroup", { name })}
					</h5>
					<p>{warning.message}</p>
					{waiting && (
						<FlowActions>
							<Button
								className="primary"
								disabled={locked}
								onClick={() => onAnswer(flow.id, warning.id, "confirm")}
							>
								{t("providers.flowContinue")}
							</Button>
							<Button disabled={locked} onClick={() => onCancel(flow.id)}>
								{t("providers.flowCancel")}
							</Button>
						</FlowActions>
					)}
				</div>
			)}
			{optionalPrompt && !pasteCode && (
				<Button
					className="provider-disclosure"
					aria-expanded={false}
					disabled={locked}
					onClick={() => setPasteCode(true)}
				>
					<ChevronDown aria-hidden="true" />
					{t("providers.flowPasteCode")}
				</Button>
			)}
			{prompt && flow && showPrompt && (
				<form
					className="provider-prompt"
					onSubmit={event => {
						event.preventDefault();
						if (locked || (!prompt.allowEmpty && !answer)) return;
						const value = answer;
						setAnswer("");
						onAnswer(flow.id, prompt.id, value);
					}}
				>
					<label htmlFor={answerId}>{prompt.message}</label>
					{optionalPrompt && <p className="provider-hint">{t("providers.flowPasteCodeHint")}</p>}
					<div className="provider-field-row">
						<input
							id={answerId}
							ref={answerInput}
							type={promptInputType(prompt.kind)}
							autoComplete={prompt.kind === "code" ? "one-time-code" : "off"}
							spellCheck={false}
							placeholder={prompt.placeholder}
							value={answer}
							disabled={locked}
							required={!prompt.allowEmpty}
							onChange={event => setAnswer(event.target.value)}
						/>
						<Button type="submit" className="primary" disabled={locked || (!prompt.allowEmpty && !answer)}>
							{t("providers.flowSubmit")}
						</Button>
					</div>
				</form>
			)}
			{active && !(warning && waiting) && flow && (
				<FlowActions>
					<Button disabled={locked} onClick={() => onCancel(flow.id)}>
						{t("providers.flowCancel")}
					</Button>
				</FlowActions>
			)}
			{(view === "connected" || view === "saved-refresh-failed") && (
				<FlowActions>
					{chooseModel && (
						<Button className="primary" onClick={onChooseModel}>
							{t("providers.chooseModel")}
						</Button>
					)}
					<Button className={chooseModel ? "" : "primary"} onClick={onDone}>
						{t("providers.done")}
					</Button>
					<Button onClick={onBack}>{t("providers.backToProviders")}</Button>
				</FlowActions>
			)}
			{(view === "failed" || view === "cancelled") && (
				<FlowActions>
					<Button className="primary" disabled={locked || !row.canSignIn} onClick={onSignIn}>
						{t("providers.tryAgain")}
					</Button>
					<Button onClick={onBack}>{t("providers.backToProviders")}</Button>
				</FlowActions>
			)}
		</section>
	);
}

const signInHints = {
	browser: "providers.signInHintBrowser",
	device: "providers.signInHintDevice",
	"key-page": "providers.signInHintKeyPage",
	"email-code": "providers.signInHintEmailCode",
} as const satisfies Record<NonNullable<ProviderRow["methods"]["signIn"]>["kind"], MessageKey>;

/** Done (and Choose a model) after a setup step that is not a sign-in reported its result. */
function SetupDoneActions({ onDone, onChooseModel }: { onDone(): void; onChooseModel?(): void }) {
	return (
		<FlowActions>
			{onChooseModel && (
				<Button className="primary" onClick={onChooseModel}>
					{t("providers.chooseModel")}
				</Button>
			)}
			<Button className={onChooseModel ? "" : "primary"} onClick={onDone}>
				{t("providers.done")}
			</Button>
		</FlowActions>
	);
}

function ProviderDetail(
	props: ProvidersPanelProps & { row: ProviderRow; heading: RefObject<HTMLHeadingElement | null> },
) {
	const { row, flow, keyState } = props;
	const headingId = useId();
	const locked = props.disconnected || !props.loaded || props.busy;
	const ownFlow = flow?.provider === row.id ? flow : null;
	const otherFlow = flow && isActiveFlow(flow) && flow.provider !== row.id ? flow : null;
	const otherName =
		otherFlow &&
		([...props.groups.connected, ...props.groups.available].find(item => item.id === otherFlow.provider)?.name ??
			otherFlow.provider);
	const ownKey = keyState?.provider === row.id ? keyState : null;
	const keySaved = ownKey?.status === "saved" ? { catalogRefreshed: ownKey.catalogRefreshed } : undefined;
	// A connected outcome states this provider's models itself, so the note does not repeat them.
	const outcomeCountsModels = ownFlow ? flowOutcome(ownFlow) === "connected" : keySaved?.catalogRefreshed === true;
	const signedIn = row.credentialKinds.includes("oauth");
	const accounts = props.accounts?.provider === row.id ? props.accounts : null;
	const endpoint = props.endpoint?.provider === row.id ? props.endpoint : null;
	const { methods } = row;
	// A local server's sign-in only asks for an optional key: it is offered as Connect in the
	// server's own section, and the key field below reads as optional rather than as an alternative.
	const signIn = methods.keyless ? undefined : methods.signIn;
	const back = () => props.onSelect(null);
	const chooseModel = row.models > 0 ? props.onChooseModel : undefined;
	return (
		<div className="provider-detail">
			<Button className="provider-back" onClick={back}>
				<ChevronLeft aria-hidden="true" />
				{t("providers.back")}
			</Button>
			<header className="provider-detail-head">
				<div className="provider-detail-title">
					<h3 id={headingId} ref={props.heading} tabIndex={-1}>
						{row.name}
					</h3>
					{row.name !== row.id && <small className="provider-id">{row.id}</small>}
				</div>
				<StatusPill row={row} />
			</header>
			{row.connected && !methods.keyless && (
				<div className="provider-detail-note">
					{!outcomeCountsModels && (
						<p>
							{row.models > 0
								? counted(row.models, "providers.detailModelsOne", "providers.detailModels")
								: t("providers.detailNoModels")}
						</p>
					)}
					{/* Effective auth without a stored credential, whether or not it has models yet. */}
					{row.configured && !row.stored && <p>{t("providers.externalNote")}</p>}
					<p>{t("providers.sharedCredentials")}</p>
				</div>
			)}
			{/* A credential in the store that is not in effect, as after a confirmed address change. A */}
			{/* server that needs no key says so itself. */}
			{row.removalOnly && (
				<div className="provider-detail-note">
					<p>
						{t(row.configured ? "providers.removalOnlyInUseNote" : "providers.removalOnlyNote", {
							name: row.name,
						})}
					</p>
				</div>
			)}
			{row.stored && !row.configured && !methods.keyless && !row.removalOnly && (
				<div className="provider-detail-note">
					<p>
						{t(signedIn ? "providers.storedSignInUnusedNote" : "providers.storedKeyUnusedNote", {
							name: row.name,
						})}
					</p>
				</div>
			)}
			{props.error && <ErrorBanner>{props.error}</ErrorBanner>}
			{ownFlow || keySaved ? (
				<FlowCard
					key={ownFlow?.id ?? "key"}
					row={row}
					flow={ownFlow}
					keySaved={keySaved}
					locked={locked}
					opening={!!props.opening}
					onAnswer={props.onAnswer}
					onCancel={props.onCancel}
					onOpenUrl={props.onOpenUrl}
					onSignIn={() => props.onSignIn(row.id)}
					onBack={back}
					onDone={props.onDone}
					onChooseModel={props.onChooseModel}
				/>
			) : (
				<>
					{otherFlow && otherName && (
						<p className="provider-blocked" role="status">
							{t("providers.otherFlowActive", { name: otherName })}{" "}
							<Button className="provider-link" onClick={() => props.onSelect(otherFlow.provider)}>
								{t("providers.goToFlow", { name: otherName })}
							</Button>
						</p>
					)}
					{methods.keyless && (
						<KeylessStatus
							row={row}
							disabled={locked || !!otherFlow}
							onConnect={methods.signIn ? () => props.onSignIn(row.id) : undefined}
						/>
					)}
					{accounts && (
						<AccountsSection
							state={accounts}
							locked={locked || !!otherFlow}
							unused={!row.configured}
							onRetry={() => props.onRetryAccounts?.(row.id)}
							onRemove={account => props.onRemoveAccount?.(row.id, account)}
						/>
					)}
					{signIn && (
						<section className="provider-method" aria-labelledby={`${headingId}-sign-in`}>
							<h4 id={`${headingId}-sign-in`}>{t("providers.signInHeading")}</h4>
							<p className="provider-hint">
								{t(
									signIn.kind === "browser" && signIn.manualCodeOnly
										? "providers.signInHintManualCode"
										: signInHints[signIn.kind],
									{ name: row.name },
								)}
								{signIn.kind === "browser" && signIn.manualCodeFallback && (
									<> {t("providers.signInHintFallback")}</>
								)}
							</p>
							<div className="provider-actions">
								<Button
									className="primary"
									disabled={locked || !!otherFlow}
									onClick={() => props.onSignIn(row.id)}
								>
									{signedIn ? t("providers.addAccount") : t("providers.signIn")}
								</Button>
							</div>
						</section>
					)}
					{/* Where the provider is comes before how to authenticate to it. */}
					{methods.endpoint && (
						<EndpointMethod
							row={row}
							state={endpoint}
							locked={locked || !!otherFlow}
							onSave={(values, keepStoredKey) => props.onSaveEndpoint?.(row.id, values, keepStoredKey)}
							onCancelRebind={() => props.onCancelEndpointRebind?.(row.id)}
							onRetry={() => props.onRetryEndpoint?.(row.id)}
							actions={<SetupDoneActions onDone={props.onDone} onChooseModel={chooseModel} />}
						/>
					)}
					{methods.apiKey && (
						<KeyMethod
							row={row}
							alternative={!!signIn}
							keyState={ownKey}
							locked={locked || !!otherFlow}
							disconnected={props.disconnected}
							opening={!!props.opening}
							onSaveKey={props.onSaveKey}
							onOpenUrl={props.onOpenUrl}
						/>
					)}
					{methods.external && <ExternalMethod row={row} opening={!!props.opening} onOpenUrl={props.onOpenUrl} />}
					{!signIn &&
						!methods.apiKey &&
						!methods.endpoint &&
						!methods.external &&
						!methods.keyless &&
						!row.removalOnly && <p className="provider-hint">{t("providers.noMethods")}</p>}
				</>
			)}
		</div>
	);
}

function ToolStep(props: ProvidersPanelProps & { tool: ProviderTool; heading: RefObject<HTMLHeadingElement | null> }) {
	const locked = props.disconnected || !props.loaded || props.busy || isActiveFlow(props.flow);
	const rows = [...props.groups.connected, ...props.groups.available];
	const nameOf = (id: string) => rows.find(row => row.id === id)?.name ?? id;
	const added =
		props.customState?.status === "saved" &&
		(props.customState.credential !== "unavailable" || props.customState.catalogRefreshed === true)
			? props.customState.provider
			: undefined;
	const addedModels = added ? (rows.find(row => row.id === added)?.models ?? 0) : 0;
	const imported = props.importState?.results?.some(result => result.outcome === "imported");
	return (
		<div className="provider-detail">
			<Button className="provider-back" onClick={() => props.onTool?.(null)}>
				<ChevronLeft aria-hidden="true" />
				{t("providers.back")}
			</Button>
			{props.tool === "import" ? (
				<ImportStep
					state={props.importState ?? { status: "idle", candidates: [] }}
					locked={locked}
					heading={props.heading}
					providerName={nameOf}
					onDiscover={() => props.onDiscoverImports?.()}
					onApply={ids => props.onApplyImports?.(ids)}
					actions={
						<SetupDoneActions
							onDone={props.onDone}
							onChooseModel={imported && props.totalModels > 0 ? props.onChooseModel : undefined}
						/>
					}
				/>
			) : (
				<CustomStep
					presets={props.presets ?? null}
					state={props.customState ?? null}
					locked={locked}
					heading={props.heading}
					models={addedModels}
					onRetryPresets={() => props.onRetryPresets?.()}
					onAddPreset={input => props.onAddPreset?.(input)}
					onAddCustom={(input, name) => props.onAddCustom?.(input, name)}
					onOpenProvider={props.onOpenProvider}
					onConfirmRebind={props.onConfirmAddRebind}
					onCancelRebind={props.onCancelAddRebind}
					draft={props.customDraft}
					actions={
						<SetupDoneActions
							onDone={props.onDone}
							onChooseModel={addedModels > 0 ? props.onChooseModel : undefined}
						/>
					}
				/>
			)}
		</div>
	);
}

/**
 * The providers dialog body: a searchable list, one provider's detail, and the import and
 * add-a-provider steps. It owns only drafts and focus; the dialog (or a showcase fixture) owns
 * the data, the step and every request.
 */
export function ProvidersPanel(props: ProvidersPanelProps) {
	const listRef = useRef<HTMLDivElement>(null);
	const footerRef = useRef<HTMLDivElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const searchFallback = useRef<HTMLInputElement>(null);
	const search = props.searchRef ?? searchFallback;
	const tool = props.tool ?? null;
	const step = tool ? `tool:${tool}` : props.selected ? `provider:${props.selected}` : null;
	const previous = useRef(step);
	useEffect(() => {
		const from = previous.current;
		previous.current = step;
		if (from === step) return;
		if (step) {
			// A flow card already moved focus to its own target (warning, prompt or heading).
			if (!heading.current?.closest(".provider-detail")?.querySelector(".provider-flow")) heading.current?.focus();
			return;
		}
		// Back returns to what opened the step: the provider's row, or the footer action. A row the
		// search filters out leaves focus on the search field.
		const target = from?.startsWith("tool:")
			? footerRef.current?.querySelector<HTMLButtonElement>(`[data-tool="${from.slice(5)}"]`)
			: [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".provider-row") ?? [])].find(
					item => from && item.dataset.providerId === from.slice(9),
				);
		if (target && !target.disabled) {
			target.focus();
			target.scrollIntoView({ block: "nearest" });
		} else search.current?.focus();
	}, [step, search]);
	const rows = [...props.groups.connected, ...props.groups.available];
	const selectedRow: ProviderRow | null =
		!tool && props.selected
			? (rows.find(row => row.id === props.selected) ?? {
					id: props.selected,
					name: props.selected,
					methods: {},
					status: "none",
					models: 0,
					connected: false,
					configured: false,
					stored: false,
					credentialKinds: [],
					canSignIn: false,
					canStoreKey: false,
				})
			: null;
	return (
		<div className="providers-panel" data-step={tool ? "setup" : selectedRow ? "detail" : "list"}>
			{tool ? (
				<ToolStep {...props} tool={tool} heading={heading} />
			) : selectedRow ? (
				<ProviderDetail key={selectedRow.id} {...props} row={selectedRow} heading={heading} />
			) : (
				<ProviderList {...props} searchRef={search} listRef={listRef} footerRef={footerRef} />
			)}
		</div>
	);
}

/** The Settings -> Account summary: what the snapshot can use now, and the way to change it. */
export function ProvidersSummary({
	models,
	disabled,
	onManage,
}: {
	models: readonly DesktopModel[];
	disabled?: boolean;
	onManage(): void;
}) {
	const providers = modelCounts(models).size;
	return (
		<div className="providers-summary">
			{models.length > 0 ? (
				<p role="status">
					{counted(providers, "providers.summaryProvidersOne", "providers.summaryProviders")} ·{" "}
					{counted(models.length, "providers.summaryModelsOne", "providers.summaryModels")}
				</p>
			) : (
				<p className="providers-summary-empty" role="status">
					<TriangleAlert aria-hidden="true" />
					{t("providers.summaryEmpty")}
				</p>
			)}
			<div className="provider-actions">
				<Button className="primary" disabled={disabled} onClick={onManage}>
					{t("providers.manage")}
				</Button>
			</div>
		</div>
	);
}
