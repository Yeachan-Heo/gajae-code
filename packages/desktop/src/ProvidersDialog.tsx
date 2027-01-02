import type {
	DesktopAccountRemoveResult,
	DesktopAuthAccount,
	DesktopAuthErrorCode,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopCredentialSaveResult,
	DesktopCustomProviderInput,
	DesktopEndpointSetInput,
	DesktopImportCandidate,
	DesktopImportResult,
	DesktopModel,
	DesktopPresetAddInput,
	DesktopProviderEndpoint,
	DesktopProviderPreset,
	DesktopProviderSetupResult,
} from "@gajae-code/desktop-host/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { DesktopRequestError, openExternalUrl } from "./bridge";
import { Modal } from "./components";
import { t } from "./i18n";
import { providerErrorText } from "./ProviderMethods";
import { type ProviderKeyState, ProvidersPanel } from "./ProvidersPanel";
import {
	type CustomProviderDraft,
	customProviderDraft,
	isActiveFlow,
	modelCounts,
	nameProviders,
	normalizeApiKeyDraft,
	type ProviderAccountsState,
	type ProviderCustomState,
	type ProviderEndpointState,
	type ProviderImportState,
	type ProviderPresetsState,
	type ProviderTool,
	projectProviders,
	providerMethods,
	visibleFlow,
} from "./provider-status";
import { useWorkspaceBridge } from "./RemoteWorkspace";

export interface ProvidersDialogProps {
	connected: boolean;
	/** `snapshot.models`: the available models, counted per provider. */
	models: readonly DesktopModel[];
	onClose(): void;
	/** Opens the model picker after a provider connects; absent when there is no conversation to choose for. */
	onChooseModel?(): void;
}

function failureMessage(failure: unknown, fallback: string): string {
	return failure instanceof Error && failure.message ? failure.message : fallback;
}

/** A provider request's failure as the dialog words it: the code's fixed text, else the Host's message. */
function failureText(failure: unknown, name: string, fallback: string): string {
	return failure instanceof DesktopRequestError && failure.errorCode
		? providerErrorText(failure.errorCode, name)
		: failureMessage(failure, fallback);
}

/** A read writes nothing: the SDK's unconfirmed-change code there means the settings couldn't be read. */
function readFailureText(failure: unknown, name: string): string {
	return errorCode(failure) === "provider_setup_failed"
		? t("providers.catalogConfigError")
		: failureText(failure, name, t("providers.requestFailed"));
}

/** The failure's fixed code, when the Host sent one. */
function errorCode(failure: unknown): DesktopAuthErrorCode | undefined {
	return failure instanceof DesktopRequestError ? failure.errorCode : undefined;
}

/** The Host refused because it cannot do this at all yet; retrying would only repeat the refusal. */
function unavailable(failure: unknown): boolean {
	return errorCode(failure) === "unavailable";
}

/**
 * The Host's single authorization flow as one mounted dialog sees it.
 *
 * On open it reads `auth.state` once: an active flow is resumed (and owned), a finished one is
 * history. Only owned flows may report success or failure. `generation` retires every read and
 * request from a previous connection, `revision` lets a newer `auth` frame win over a slower
 * response, and `locked` admits one request at a time. Closing never cancels a flow.
 */
function useProviderAuthorization(connected: boolean, models: readonly DesktopModel[]) {
	const { request, subscribe } = useWorkspaceBridge();
	const [providers, setProviders] = useState<DesktopAuthProvider[]>([]);
	/** Display names typed for providers this dialog added, by provider id. */
	const [typedNames, setTypedNames] = useState<ReadonlyMap<string, string>>(() => new Map());
	const [loaded, setLoaded] = useState(false);
	const [loadError, setLoadError] = useState("");
	const [ready, setReady] = useState(false);
	const [auth, setAuth] = useState<DesktopAuthState | null>(null);
	const [owned, setOwned] = useState<ReadonlySet<string>>(() => new Set());
	const [busy, setBusy] = useState(false);
	const [opening, setOpening] = useState(false);
	const [error, setError] = useState("");
	const [keyState, setKeyState] = useState<ProviderKeyState | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	/** The provider open now, for a removal that settles after the user moved around. */
	const shownProvider = useRef(selected);
	shownProvider.current = selected;
	const [tool, setTool] = useState<ProviderTool | null>(null);
	const [accounts, setAccounts] = useState<ProviderAccountsState | null>(null);
	const [endpoint, setEndpoint] = useState<ProviderEndpointState | null>(null);
	const [importState, setImportState] = useState<ProviderImportState>({ status: "idle", candidates: [] });
	const [presets, setPresets] = useState<ProviderPresetsState | null>(null);
	const [customState, setCustomState] = useState<ProviderCustomState | null>(null);
	const [customDraft, setCustomDraft] = useState<CustomProviderDraft | null>(null);
	/** The add refused because the provider has a key for another address, until the user answers. */
	const refusedAdd = useRef<{
		source: string;
		name: string;
		provider: string;
		send(keepStoredKey: boolean): Promise<DesktopProviderSetupResult>;
	} | null>(null);
	const [reload, setReload] = useState(0);
	const [providersRevision, setProvidersRevision] = useState(0);
	const [accountsRevision, setAccountsRevision] = useState(0);
	const [endpointRevision, setEndpointRevision] = useState(0);
	const generation = useRef(0);
	const revision = useRef(0);
	const locked = useRef(false);
	const current = useRef<DesktopAuthState | null>(null);
	const resumed = useRef(false);
	const providerReads = useRef(0);
	/** The latest accounts read; an answer from an earlier one is dropped. */
	const accountRead = useRef<{ provider: string } | null>(null);
	/** What the provider list was last read for: model counts and settled-flow revision. */
	const readFor = useRef("");
	const readKey = useRef("");

	const own = useCallback((flowId: string) => setOwned(previous => new Set(previous).add(flowId)), []);
	const apply = useCallback((state: DesktopAuthState | null) => {
		const previous = current.current;
		current.current = state;
		setAuth(state);
		// A flow seen settling may have changed which credentials exist; the first read is not one.
		if (previous && state && !isActiveFlow(state) && (previous.id !== state.id || isActiveFlow(previous))) {
			setProvidersRevision(value => value + 1);
			setAccountsRevision(value => value + 1);
		}
	}, []);

	useEffect(() => {
		const scope = ++generation.current;
		let unsubscribe: (() => void) | undefined;
		let failed = false;
		setReady(false);
		setLoadError("");
		setBusy(false);
		setOpening(false);
		setError("");
		locked.current = false;
		// A question about an add from an earlier connection has nothing left to resend.
		refusedAdd.current = null;
		setCustomState(previous => (previous?.rebind ? null : previous));
		const alive = () => generation.current === scope;
		if (connected) {
			void (async () => {
				try {
					const stop = await subscribe(frame => {
						if (!alive()) return;
						if (frame.type === "auth") {
							revision.current += 1;
							apply(frame.auth);
						} else if (frame.type === "fatal") {
							failed = true;
							revision.current += 1;
							setReady(false);
						}
					});
					if (!alive()) {
						stop();
						return;
					}
					unsubscribe = stop;
					const version = revision.current;
					const read = ++providerReads.current;
					readFor.current = readKey.current;
					// `auth.state` is read only here: on a settled flow with stored credentials the Host
					// refreshes catalogs and publishes a snapshot, so re-reading it on model changes loops.
					const [state, list] = await Promise.all([
						request<DesktopAuthState | null>("auth.state"),
						request<DesktopAuthProvider[]>("auth.providers"),
					]);
					if (!alive() || failed) return;
					if (revision.current === version) apply(state);
					if (read === providerReads.current) setProviders(list);
					setLoaded(true);
					const flow = current.current;
					if (!resumed.current) {
						resumed.current = true;
						if (flow && isActiveFlow(flow)) {
							own(flow.id);
							setSelected(flow.provider);
						}
					}
					setReady(true);
				} catch {
					if (alive() && !failed) setLoadError(t("providers.loadFailed"));
				}
			})();
		}
		return () => {
			generation.current += 1;
			refusedAdd.current = null;
			unsubscribe?.();
		};
	}, [connected, reload, apply, own]);

	// Presence and counts follow models and settled flows; only the provider list is re-read.
	const key = `${[...modelCounts(models)]
		.map(([provider, count]) => `${provider}:${count}`)
		.sort()
		.join(",")}|${providersRevision}`;
	readKey.current = key;
	useEffect(() => {
		if (!connected || !ready || readFor.current === key) return;
		readFor.current = key;
		const scope = generation.current;
		const read = ++providerReads.current;
		void request<DesktopAuthProvider[]>("auth.providers").then(
			list => {
				if (generation.current === scope && read === providerReads.current) setProviders(list);
			},
			() => {
				/* The last list stays; the next settled flow or model change reads again. */
			},
		);
	}, [connected, ready, key]);

	const named = nameProviders(providers, typedNames);
	const selectedProvider = selected ? named.find(provider => provider.id === selected) : undefined;
	const nameOf = (id: string) => named.find(provider => provider.id === id)?.name ?? typedNames.get(id) ?? id;

	// The open provider's accounts, re-read after anything that may have changed them.
	const accountsFor = ready && connected && selectedProvider?.stored ? selectedProvider.id : null;
	const removalOnly = selectedProvider?.removalOnly === true;
	useEffect(() => {
		if (!accountsFor) {
			// A read still in flight is for a provider with nothing stored any more: its answer, a
			// refusal once the provider has left the list, must not land.
			accountRead.current = null;
			// Removing the last account leaves nothing stored; its result stays until the user moves on.
			setAccounts(previous =>
				previous?.removed && previous.provider === selected
					? { provider: previous.provider, status: "ready", accounts: [], removed: previous.removed }
					: null,
			);
			return;
		}
		const scope = generation.current;
		const read = { provider: accountsFor };
		accountRead.current = read;
		setAccounts(previous => ({
			provider: accountsFor,
			status: "loading",
			accounts: previous?.provider === accountsFor ? previous.accounts : [],
			...(previous?.provider === accountsFor && previous.removed ? { removed: previous.removed } : {}),
		}));
		void request<DesktopAuthAccount[]>("auth.accounts.list", { provider: accountsFor }).then(
			list => {
				// Only the latest read lands: an older list must not bring back a row removed since.
				if (generation.current !== scope || read !== accountRead.current) return;
				setAccounts(previous =>
					previous?.provider === accountsFor
						? { ...previous, status: "ready", accounts: Array.isArray(list) ? list : [], error: undefined }
						: previous,
				);
			},
			failure => {
				if (generation.current !== scope || read !== accountRead.current) return;
				const showError = () => {
					if (generation.current !== scope || read !== accountRead.current) return;
					setAccounts(previous =>
						previous?.provider === accountsFor
							? {
									...previous,
									status: "error",
									error: failureText(failure, nameOf(accountsFor), t("providers.requestFailed")),
									unavailable: unavailable(failure),
								}
							: previous,
					);
				};
				if (!removalOnly) return showError();
				// The SDK refuses to list a retired provider once nothing is stored under it (removed here
				// or in the terminal). Only the catalog can say that is why: if it no longer lists the
				// provider, the row leaves with it and there is nothing to report.
				const catalogRead = ++providerReads.current;
				void request<DesktopAuthProvider[]>("auth.providers").then(list => {
					if (generation.current !== scope) return;
					const stored = list.some(item => item.id === accountsFor && item.stored);
					// Read after the refusal, its answer on this provider holds even if a later read is pending.
					if (catalogRead === providerReads.current) setProviders(list);
					else if (!stored) setProviders(current => current.filter(item => item.id !== accountsFor));
					if (stored) showError();
				}, showError);
			},
		);
	}, [accountsFor, accountsRevision, selected, removalOnly]);

	// The open provider's endpoint values, read when its detail opens.
	const endpointFor =
		ready && connected && selectedProvider && providerMethods(selectedProvider).endpoint ? selectedProvider.id : null;
	useEffect(() => {
		if (!endpointFor) {
			setEndpoint(null);
			return;
		}
		const scope = generation.current;
		setEndpoint({ provider: endpointFor, status: "loading" });
		void request<DesktopProviderEndpoint>("provider.endpoint.get", { provider: endpointFor }).then(
			value => {
				if (generation.current === scope)
					setEndpoint(previous =>
						previous?.provider === endpointFor
							? { provider: endpointFor, status: "ready", ...(value ? { endpoint: value } : {}) }
							: previous,
					);
			},
			failure => {
				if (generation.current === scope)
					setEndpoint(previous =>
						previous?.provider === endpointFor
							? {
									provider: endpointFor,
									status: "error",
									error: readFailureText(failure, nameOf(endpointFor)),
									unavailable: unavailable(failure),
								}
							: previous,
					);
			},
		);
	}, [endpointFor, endpointRevision]);

	/** One mutation at a time, retired by a reconnect; `run` resolves undefined when it was not admitted. */
	async function exclusive<T>(run: () => Promise<T>): Promise<{ value: T } | { failure: unknown } | undefined> {
		if (!ready || !connected || locked.current) return undefined;
		locked.current = true;
		setBusy(true);
		setError("");
		const scope = generation.current;
		try {
			const value = await run();
			return generation.current === scope ? { value } : undefined;
		} catch (failure) {
			return generation.current === scope ? { failure } : undefined;
		} finally {
			if (generation.current === scope) {
				locked.current = false;
				setBusy(false);
			}
		}
	}

	async function act(method: "auth.login" | "auth.answer" | "auth.cancel", params: Record<string, unknown>) {
		const version = revision.current;
		const outcome = await exclusive(() => request<DesktopAuthState>(method, params));
		if (!outcome) return;
		if ("failure" in outcome) {
			setError(failureMessage(outcome.failure, t("providers.requestFailed")));
			return;
		}
		if (method === "auth.login") own(outcome.value.id);
		if (revision.current === version) apply(outcome.value);
	}

	async function saveKey(provider: string, draft: string) {
		const result = normalizeApiKeyDraft(draft);
		if (!result.ok) {
			setKeyState({ provider, status: "invalid", reason: result.reason });
			return;
		}
		if (!ready || !connected || locked.current) return;
		setKeyState({ provider, status: "saving" });
		const outcome = await exclusive(() =>
			request<DesktopCredentialSaveResult>("auth.setKey", { provider, key: result.key }),
		);
		if (!outcome) return;
		if ("failure" in outcome) {
			const code = outcome.failure instanceof DesktopRequestError ? outcome.failure.errorCode : undefined;
			setKeyState({
				provider,
				status: "error",
				error: failureText(outcome.failure, nameOf(provider), t("providers.keySaveFailed")),
				...(code ? { code } : {}),
			});
		} else {
			setKeyState({ provider, status: "saved", catalogRefreshed: outcome.value.catalogRefreshed });
			// The key just saved is bound to the address in effect, so the hint to save it again is done.
			setEndpoint(previous =>
				previous?.provider === provider && previous.rebound ? { ...previous, rebound: undefined } : previous,
			);
		}
		setProvidersRevision(value => value + 1);
		setAccountsRevision(value => value + 1);
	}

	async function removeAccount(provider: string, account: DesktopAuthAccount) {
		setAccounts(previous => (previous?.provider === provider ? { ...previous, removing: account.id } : previous));
		const outcome = await exclusive(() =>
			request<DesktopAccountRemoveResult>("auth.accounts.remove", { provider, accountId: account.id }),
		);
		// The user can open another provider while the removal is in flight. Leave its read alone.
		const refreshAccounts = accountRead.current?.provider === provider;
		if (outcome && "value" in outcome && refreshAccounts) accountRead.current = null;
		setAccounts(previous => {
			if (previous?.provider !== provider) {
				// Reopened meanwhile, and a read already showed nothing is stored: still say what went.
				return !previous && outcome && "value" in outcome && shownProvider.current === provider
					? { provider, status: "ready", accounts: [], removed: { label: account.label } }
					: previous;
			}
			const { removing: _, ...rest } = previous;
			if (!outcome) return rest;
			if ("failure" in outcome) {
				const error = failureText(outcome.failure, nameOf(provider), t("providers.requestFailed"));
				// The SDK's refusal is the authority: an account a broker holds stops offering Remove.
				if (errorCode(outcome.failure) === "broker_managed")
					return {
						...rest,
						error,
						accounts: rest.accounts.map(item => (item.id === account.id ? { ...item, removable: false } : item)),
					};
				return { ...rest, error };
			}
			return {
				...rest,
				status: "ready",
				error: undefined,
				accounts: rest.accounts.filter(item => item.id !== account.id),
				removed: { label: account.label },
			};
		});
		if (outcome && "value" in outcome) {
			// A catalog read sent before the removal must not bring its row back.
			providerReads.current++;
			setProvidersRevision(value => value + 1);
			if (refreshAccounts) setAccountsRevision(value => value + 1);
		}
	}

	/**
	 * `keepStoredKey` is sent only after the user confirmed changing the address of a provider that has
	 * a key; without it the SDK refuses such a save and the values wait for that answer. Confirming does
	 * not move a saved key: legacy keys are bound to the old address before the change. Environment
	 * and settings credentials may still apply at the new address.
	 */
	async function saveEndpoint(provider: string, values: Record<string, string>, keepStoredKey = false) {
		setEndpoint(previous =>
			previous?.provider === provider
				? { ...previous, status: "saving", error: undefined, rebind: undefined }
				: previous,
		);
		const input: DesktopEndpointSetInput = { provider, values, ...(keepStoredKey ? { keepStoredKey: true } : {}) };
		const outcome = await exclusive(() => request<DesktopProviderSetupResult>("provider.endpoint.set", { ...input }));
		setEndpoint(previous => {
			if (previous?.provider !== provider) return previous;
			if (!outcome) return { ...previous, status: previous.endpoint ? "ready" : "error" };
			if ("failure" in outcome) {
				const status = previous.endpoint ? "ready" : "error";
				if (!keepStoredKey && errorCode(outcome.failure) === "credential_rebind_required")
					return { ...previous, status, rebind: values };
				return {
					...previous,
					status,
					error: failureText(outcome.failure, nameOf(provider), t("providers.requestFailed")),
					unavailable: unavailable(outcome.failure),
				};
			}
			return {
				provider,
				status: "saved",
				// A save recomputes whether a local server sends a stored key, so the old reading is dropped.
				// The SDK builds the endpoint from the sent values alone: a field left empty was cleared.
				endpoint: previous.endpoint && {
					...previous.endpoint,
					values: { ...values },
					keyless: undefined,
				},
				catalogRefreshed: outcome.value.catalogRefreshed,
				...(outcome.value.catalogStatus ? { catalogStatus: outcome.value.catalogStatus } : {}),
				...(outcome.value.shadowedBy ? { shadowedBy: outcome.value.shadowedBy } : {}),
				...(keepStoredKey ? { rebound: true as const } : {}),
			};
		});
		if (outcome && "value" in outcome) setProvidersRevision(value => value + 1);
	}

	/** The user kept the current address: the refused values are dropped, the form keeps them. */
	function cancelEndpointRebind(provider: string) {
		setEndpoint(previous => (previous?.provider === provider ? { ...previous, rebind: undefined } : previous));
	}

	async function discoverImports() {
		setImportState({ status: "discovering", candidates: [] });
		const outcome = await exclusive(() => request<DesktopImportCandidate[]>("auth.import.discover"));
		if (!outcome) setImportState({ status: "idle", candidates: [] });
		else if ("failure" in outcome)
			setImportState({
				status: "error",
				candidates: [],
				// Discovery is busy only while an earlier search (perhaps a keychain prompt) is still stopping.
				error:
					errorCode(outcome.failure) === "busy"
						? t("providers.importBusy")
						: failureText(outcome.failure, "", t("providers.requestFailed")),
				unavailable: unavailable(outcome.failure),
			});
		else setImportState({ status: "found", candidates: Array.isArray(outcome.value) ? outcome.value : [] });
	}

	async function applyImports(ids: string[]) {
		setImportState(previous => ({ ...previous, status: "applying", error: undefined }));
		const outcome = await exclusive(() => request<DesktopImportResult>("auth.import.apply", { ids }));
		setImportState(previous => {
			if (!outcome) return { ...previous, status: "found" };
			if ("failure" in outcome)
				return {
					...previous,
					status: "found",
					error: failureText(outcome.failure, "", t("providers.requestFailed")),
				};
			return { ...previous, status: "applied", results: outcome.value.results };
		});
		if (outcome && "value" in outcome) setProvidersRevision(value => value + 1);
	}

	/**
	 * Listing presets may run stored key commands, so it happens only when the step opens, on Retry,
	 * and once after a ready-made provider is added (`refresh`). A refresh keeps the cards on screen
	 * and, should it fail, the list it already had.
	 */
	function loadPresets(refresh = false) {
		const scope = generation.current;
		if (!refresh) setPresets({ status: "loading", presets: [] });
		void request<DesktopProviderPreset[]>("provider.presets.list").then(
			list => {
				if (generation.current === scope) setPresets({ status: "ready", presets: Array.isArray(list) ? list : [] });
			},
			failure => {
				if (generation.current === scope && !refresh)
					setPresets({
						status: "error",
						presets: [],
						error: readFailureText(failure, ""),
						unavailable: unavailable(failure),
					});
			},
		);
	}

	/**
	 * `provider` is the id the add writes: the preset's provider, or the custom short name. An add
	 * refused because the provider has a key for another address keeps `send` (with the key
	 * the user pasted) only until it is answered: confirming sends exactly that request again with
	 * `keepStoredKey`, so a later edit of the form can't take the confirmation with it.
	 */
	async function addProvider(
		source: string,
		name: string,
		provider: string,
		send: (keepStoredKey: boolean) => Promise<DesktopProviderSetupResult>,
		keepStoredKey = false,
	): Promise<void> {
		refusedAdd.current = null;
		setCustomState({ status: "saving", source, name, provider });
		const outcome = await exclusive(() => send(keepStoredKey));
		if (!outcome) {
			setCustomState(null);
			return;
		}
		const code = "failure" in outcome ? errorCode(outcome.failure) : undefined;
		// The Host names a custom provider by its id; this dialog keeps calling it what the user typed.
		// An add refused because the id is taken says nothing about that provider, so it keeps its name.
		if (name && name !== provider && code !== "already_exists")
			setTypedNames(previous => new Map(previous).set(provider, name));
		if ("failure" in outcome) {
			if (!keepStoredKey && code === "credential_rebind_required") {
				refusedAdd.current = { source, name, provider, send };
				setCustomState({ status: "error", source, name, provider, code, rebind: true });
				return;
			}
			setCustomState({
				status: "error",
				source,
				name,
				provider,
				error:
					code === "broker_key_unsupported" && source === "custom"
						? t("providers.errorBrokerKeyCustom", { name })
						: failureText(outcome.failure, name, t("providers.requestFailed")),
				...(code ? { code } : {}),
			});
		} else {
			setCustomState({
				status: "saved",
				source,
				name,
				provider: outcome.value.provider,
				catalogRefreshed: outcome.value.catalogRefreshed,
				...(outcome.value.catalogStatus ? { catalogStatus: outcome.value.catalogStatus } : {}),
				...(outcome.value.credential ? { credential: outcome.value.credential } : {}),
			});
			// The next own-server entry starts empty (the form remounts under the added provider's key).
			if (source === "custom") setCustomDraft(null);
			// The card now shows it as added (a second add replaces it) and whether a key is saved.
			else loadPresets(true);
			setProvidersRevision(value => value + 1);
		}
	}

	/** Continue on a refused add: the same request again, confirmed. */
	function confirmAddRebind() {
		const held = refusedAdd.current;
		if (held) void addProvider(held.source, held.name, held.provider, held.send, true);
	}

	/** Cancel on a refused add: nothing is sent, and the held request (with its key) is dropped. */
	function cancelAddRebind() {
		refusedAdd.current = null;
		setCustomState(null);
	}

	/** Leaves the add step for one provider's detail, where its signed-in accounts can be removed. */
	function openProvider(provider: string) {
		openTool(null);
		select(provider);
	}

	function openUrl(url: string) {
		const scope = generation.current;
		setOpening(true);
		setError("");
		void openExternalUrl(url)
			.catch(failure => {
				if (generation.current === scope) setError(failureMessage(failure, t("providers.flowOpenFailed")));
			})
			.finally(() => {
				if (generation.current === scope) setOpening(false);
			});
	}

	/** Leaving a provider dismisses the finished result it was showing, so its methods return. */
	function select(next: string | null) {
		const flow = current.current;
		if (flow && !isActiveFlow(flow) && flow.provider === selected && next !== selected)
			setOwned(previous => {
				const remaining = new Set(previous);
				remaining.delete(flow.id);
				return remaining;
			});
		setKeyState(null);
		setError("");
		setSelected(next);
	}

	/** Opening a step starts it fresh; presets are read when the add-a-provider step opens. */
	function openTool(next: ProviderTool | null) {
		setError("");
		if (next === "import") setImportState({ status: "idle", candidates: [] });
		refusedAdd.current = null;
		if (next === "custom") {
			setCustomState(null);
			loadPresets();
		}
		setTool(next);
	}

	return {
		groups: projectProviders(named, models, auth, owned),
		flow: visibleFlow(auth, owned),
		loaded,
		loadError: loadError || undefined,
		busy: busy || (loaded && !ready && connected),
		opening,
		error,
		keyState,
		selected,
		select,
		tool,
		openTool,
		accounts,
		endpoint,
		importState,
		presets,
		customState,
		retry: () => setReload(value => value + 1),
		signIn: (provider: string) => {
			setKeyState(null);
			void act("auth.login", { provider });
		},
		answer: (flowId: string, promptId: string, value: string) => void act("auth.answer", { flowId, promptId, value }),
		cancel: (flowId: string) => void act("auth.cancel", { flowId }),
		saveKey: (provider: string, draft: string) => void saveKey(provider, draft),
		openUrl,
		retryAccounts: () => setAccountsRevision(value => value + 1),
		removeAccount: (provider: string, account: DesktopAuthAccount) => void removeAccount(provider, account),
		retryEndpoint: () => setEndpointRevision(value => value + 1),
		saveEndpoint: (provider: string, values: Record<string, string>, keepStoredKey?: boolean) =>
			void saveEndpoint(provider, values, keepStoredKey),
		cancelEndpointRebind,
		openProvider,
		discoverImports: () => void discoverImports(),
		applyImports: (ids: string[]) => void applyImports(ids),
		retryPresets: () => loadPresets(),
		addPreset: (input: DesktopPresetAddInput) => {
			const preset = presets?.presets.find(item => item.id === input.presetId);
			void addProvider(
				input.presetId,
				preset?.name ?? input.presetId,
				preset?.provider ?? input.presetId,
				keepStoredKey =>
					request<DesktopProviderSetupResult>("provider.preset.add", {
						...input,
						...(keepStoredKey ? { keepStoredKey: true } : {}),
					}),
			);
		},
		customDraft,
		addCustom: (input: DesktopCustomProviderInput, name: string) => {
			// Kept until an add succeeds, so leaving the step (to remove signed-in accounts) loses nothing but the key.
			setCustomDraft(customProviderDraft(input, name));
			void addProvider("custom", name || input.id, input.id, keepStoredKey =>
				request<DesktopProviderSetupResult>("provider.custom.add", {
					...input,
					...(keepStoredKey ? { keepStoredKey: true } : {}),
				}),
			);
		},
		confirmAddRebind,
		cancelAddRebind,
	};
}

/** Provider registration: one modal that owns the app's authorization requests while it is open. */
export function ProvidersDialog({ connected, models, onClose, onChooseModel }: ProvidersDialogProps) {
	const authorization = useProviderAuthorization(connected, models);
	const [query, setQuery] = useState("");
	const search = useRef<HTMLInputElement>(null);
	// Runs after the modal's own effect has shown it, so the search field keeps the focus.
	useEffect(() => {
		search.current?.focus();
	}, []);
	return (
		<Modal title={t("providers.dialogTitle")} className="providers-dialog" onClose={onClose}>
			<ProvidersPanel
				groups={authorization.groups}
				totalModels={models.length}
				loaded={authorization.loaded}
				loadError={authorization.loadError}
				disconnected={!connected}
				busy={authorization.busy}
				query={query}
				onQueryChange={setQuery}
				selected={authorization.selected}
				onSelect={authorization.select}
				flow={authorization.flow}
				keyState={authorization.keyState}
				error={authorization.error}
				opening={authorization.opening}
				searchRef={search}
				onRetryLoad={authorization.retry}
				onSignIn={authorization.signIn}
				onAnswer={authorization.answer}
				onCancel={authorization.cancel}
				onSaveKey={authorization.saveKey}
				onOpenUrl={authorization.openUrl}
				onDone={onClose}
				tool={authorization.tool}
				onTool={authorization.openTool}
				accounts={authorization.accounts}
				onRetryAccounts={authorization.retryAccounts}
				onRemoveAccount={authorization.removeAccount}
				endpoint={authorization.endpoint}
				onRetryEndpoint={authorization.retryEndpoint}
				onSaveEndpoint={authorization.saveEndpoint}
				onCancelEndpointRebind={authorization.cancelEndpointRebind}
				onOpenProvider={authorization.openProvider}
				importState={authorization.importState}
				onDiscoverImports={authorization.discoverImports}
				onApplyImports={authorization.applyImports}
				presets={authorization.presets}
				onRetryPresets={authorization.retryPresets}
				customState={authorization.customState}
				customDraft={authorization.customDraft}
				onAddPreset={authorization.addPreset}
				onAddCustom={authorization.addCustom}
				onConfirmAddRebind={authorization.confirmAddRebind}
				onCancelAddRebind={authorization.cancelAddRebind}
				onChooseModel={onChooseModel}
			/>
		</Modal>
	);
}
