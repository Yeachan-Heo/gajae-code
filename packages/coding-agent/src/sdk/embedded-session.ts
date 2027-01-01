import * as path from "node:path";
import { pathIdentityKey } from "@gajae-code/utils";
import { releaseSettingsScope } from "../capability";
import {
	applyModelProfileRuntimeBindings,
	isProjectSourcedModelProfileDefault,
} from "../config/model-profile-activation";
import { resolveModelProfileName } from "../config/model-profile-contract";
import type { ModelProfileDefinition } from "../config/model-profiles";
import { ModelRegistry } from "../config/model-registry";
import { normalizeModelSelectorValue } from "../config/model-selector-value";
import { Settings } from "../config/settings";
import { loadSlashCommands } from "../extensibility/slash-commands";
import { initializeLocalRoot } from "../internal-urls";
import { type InitializeExtensionsOptions, initializeExtensions } from "../modes/runtime-init";
import { AgentRegistry } from "../registry/agent-registry";
import { type PrimaryControlSurface, setPrimaryControlSurface } from "../session/primary-control-surface";
import { assertConfinementSupported } from "../session/session-confinement";
import { type SessionContext, SessionManager } from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import { type SessionOwnershipMode, sessionOwnershipModeFor } from "../session/session-ownership-mode";
import { confinedStoragePlacementRefusal } from "../tools/workspace-confine";
import { startEmbeddedRoot } from "./agent-registration";
import { createSdkPreferenceControls } from "./preference-controls";
import {
	type EmbeddedRevisionInput,
	type EmbeddedRevisionOptions,
	reviseSession,
	SdkRevisionError,
	type SdkRevisionResult,
} from "./revision-controls";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "./session";

export interface EmbeddedAgentSessionOptions
	extends Omit<CreateAgentSessionOptions, "sessionManager" | "settings" | "modelRegistry" | "embeddedModelSelectors"> {
	cwd: string;
	agentDir: string;
	/** `{ manager }` hands over an already open/claimed manager: the factory adopts its cwd, path, destination and claim, and owns closing it. */
	storage:
		| { directory: string; file?: string }
		| { managed: true; file?: string }
		| { persist: false }
		| { manager: CreateAgentSessionResult["session"]["sessionManager"] };
	/** Share IRC only across trusted roots with distinct agent IDs. Omit for an isolated registry per root. */
	agentRegistry?: AgentRegistry;
	/** Trusted factory injection for embedding integration tests. */
	createSession?: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>;
	/** Control-only sessions own no transcript, extensions, MCP connections or project discovery. */
	controlOnly?: boolean;
	/**
	 * Which surface controls the session first, as its SDK endpoint reports it to remote clients.
	 * `"cli"`: the embedding's own UI does (it answers permissions and owns the session's lifetime),
	 * so a remote client such as ACP attaches beside it and its close only detaches. Default `"sdk"`.
	 */
	primaryControlSurface?: PrimaryControlSurface;
	/** A private copy awaiting a branch decision must not persist a default profile on cancellation. */
	branchPending?: boolean;
}

export interface EmbeddedAgentSessionResult extends CreateAgentSessionResult {
	/** Branch through the native lifecycle and bind revision authority to its settled successor. */
	branch(entryId: string): Promise<{ selectedText: string; cancelled: boolean }>;
	/** Called only after durable and live publication, outside the rollback window. */
	applyPublishedForkProfile?(): Promise<string | undefined>;
	/** Factory-bound canonical same-session edit or exact answered-branch selection. */
	revise(input: EmbeddedRevisionInput, options?: EmbeddedRevisionOptions): Promise<SdkRevisionResult>;
	/** Initialize once per extension runner; later contexts only rebind the UI. May await an interactive session_start. */
	initializeUI(options: InitializeExtensionsOptions): Promise<void>;
	/** Refresh file-command discovery through the SDK without publishing a retired identity. */
	refreshCommands(): Promise<void>;
	/** Refresh this factory owner's credential-scoped catalog. */
	refreshModels(strategy: "online" | "offline"): Promise<void>;
	/** Join actual teardown and release scoped dependencies. Success does not certify transcript durability; observe dispose separately. */
	releaseResources(): Promise<void>;
	modelProfileWarning?: string;
}

/** Initialization failure with retained resources; `releaseResources` retries deferred cleanup. */
export interface EmbeddedSessionInitializationError extends AggregateError {
	/** Retry failed cleanup, including joining failed session disposal and releasing the factory's scoped dependencies. */
	releaseResources(): Promise<void>;
}

/** The claim decision for a manager an embedding factory builds: its `owner` surface, else the process's, under the scoped settings mode. */
function embeddedOwnership(
	owner: { readonly surface: SessionOwnerSurface } | undefined,
	settings: Settings,
): { readonly surface: SessionOwnerSurface; readonly mode: SessionOwnershipMode } {
	return {
		surface: owner?.surface ?? sessionOwnerSurface(),
		mode: sessionOwnershipModeFor(settings.getGlobal("session.ownership.mode")),
	};
}

function assertSessionProject(cwd: string | undefined, expectedCwd: string): void {
	// A linked project folder or macOS /var alias can give the same directory different spellings.
	if (!cwd || pathIdentityKey(cwd) !== pathIdentityKey(expectedCwd))
		throw new Error("Session project does not match catalog");
}

/**
 * The legacy session profile identity `restorePersistedSessionModelProfile` will restore from a
 * profile-activation default chain when the transcript has no session profile state and no global
 * preset. Embedded discovery must include its role mappings before restore preflight runs.
 */
function legacyRestorableModelProfile(
	registry: ModelRegistry,
	settings: Settings,
	context: SessionContext | undefined,
): ModelProfileDefinition | undefined {
	if (!context || context.sessionModelProfileState !== undefined) return undefined;
	if (settings.get("session.resumeModelBehavior") === "useCurrentDefault") return undefined;
	if (settings.get("modelProfile.default") !== undefined) return undefined;
	const chain = context.configuredModelChains.default;
	if (chain?.origin !== "profile-activation" || !chain.identity) return undefined;
	const resolved = resolveModelProfileName(chain.identity, registry.getModelProfiles());
	return registry.getModelProfile(resolved);
}

/** Admit either an explicit local writer or the canonical verified managed/shared-session writer. */
export async function createEmbeddedAgentSession(
	options: EmbeddedAgentSessionOptions,
): Promise<EmbeddedAgentSessionResult> {
	const {
		storage,
		createSession = createAgentSession,
		controlOnly = false,
		primaryControlSurface,
		branchPending = false,
		...sessionOptions
	} = options;
	const destination =
		"manager" in storage
			? undefined
			: "persist" in storage
				? undefined
				: "managed" in storage
					? SessionManager.managedDestination(sessionOptions.cwd, sessionOptions.agentDir)
					: storage.directory;
	let preflightManager: SessionManager | undefined;
	let preflightSettings: Settings | undefined;
	try {
		// Adopt a supplied manager before any fallible operation so a settings-load or confinement
		// failure still closes the transferred writer.
		const suppliedManager = "manager" in storage ? storage.manager : undefined;
		if (suppliedManager) preflightManager = suppliedManager;
		if (controlOnly && (!("persist" in storage) || storage.persist !== false || suppliedManager || branchPending))
			throw new Error("Control-only sessions require in-memory storage and cannot stage a branch");
		// A confined root or transcript is model-writable, so its settings layer must not configure
		// the host (task-isolation guidance, plugins, MCP); match createAgentSession's
		// supplied-manager safeguard. File-backed confinement is persisted in the transcript header,
		// so read it before loading project settings or running credential-backed selector refresh.
		const confinedManager = suppliedManager?.isFilesystemConfined() === true;
		const fileTranscriptPath = "manager" in storage || "persist" in storage ? undefined : storage.file;
		// Sample the explicit transcript before awaiting settings, then bind that exact identity,
		// cwd, and confinement to the open so a concurrent replacement cannot supply project
		// settings to a confined session or hydrate after the sample changed.
		const preflightTranscript =
			fileTranscriptPath !== undefined
				? SessionManager.inspectTranscriptOpenPreflight(fileTranscriptPath)
				: undefined;
		const confinedTranscript = confinedManager || preflightTranscript?.confined === true;
		if (confinedTranscript) {
			assertConfinementSupported();
			const placement =
				confinedManager && suppliedManager
					? {
							root: suppliedManager.getCwd(),
							sessionDir: suppliedManager.getSessionDir() || undefined,
							sessionFile: suppliedManager.getSessionFile(),
						}
					: {
							root: preflightTranscript?.cwd ?? sessionOptions.cwd,
							sessionDir: typeof destination === "string" ? destination : destination?.directory,
							sessionFile: fileTranscriptPath,
						};
			// Reuse the shared confinement admission before any settings, credential, or manager side effect.
			const refusal = confinedStoragePlacementRefusal(placement.root, {
				sessionDir: placement.sessionDir,
				sessionFile: placement.sessionFile,
				agentDir: sessionOptions.agentDir,
			});
			if (refusal) throw new Error(refusal);
		}
		// Loading scoped settings can migrate project files. Only a missing transcript has no project yet.
		if (suppliedManager) assertSessionProject(suppliedManager.getCwd(), sessionOptions.cwd);
		else if (preflightTranscript?.fileExists) assertSessionProject(preflightTranscript.cwd, sessionOptions.cwd);
		// Load the scoped settings before opening a persistent manager: its ownership mode decides
		// whether a held transcript is refused, exactly as createAgentSession derives it.
		preflightSettings = await Settings.loadForScope({
			cwd: sessionOptions.cwd,
			agentDir: sessionOptions.agentDir,
			...(confinedTranscript || controlOnly ? { projectSettings: false } : {}),
		});
		// A manager this factory builds claims its session under the embedding's `owner` surface and
		// scoped settings mode, as one `createAgentSession` builds does; a held session throws
		// `SessionHeldError` here, before any write.
		if (!("manager" in storage)) {
			if ("persist" in storage) preflightManager = SessionManager.inMemory(sessionOptions.cwd);
			else {
				const ownership = embeddedOwnership(sessionOptions.owner, preflightSettings);
				preflightManager = storage.file
					? await SessionManager.open(
							storage.file,
							destination,
							undefined,
							undefined,
							preflightSettings.get("sessionMemory.mode"),
							ownership,
							confinedTranscript ? "resume" : "none",
							sessionOptions.cwd,
							confinedTranscript ? sessionOptions.cwd : undefined,
							sessionOptions.cwd,
							preflightTranscript,
						)
					: SessionManager.create(sessionOptions.cwd, destination, undefined, ownership);
			}
		}
		if (!preflightManager) throw new Error("Embedding preflight did not establish a session manager");
		const candidate = preflightManager;
		if (candidate.isFilesystemConfined() && !confinedTranscript) {
			const staleSettings = preflightSettings;
			preflightSettings = undefined;
			try {
				await staleSettings.close();
			} finally {
				releaseSettingsScope(staleSettings);
			}
			preflightSettings = await Settings.loadForScope({
				cwd: sessionOptions.cwd,
				agentDir: sessionOptions.agentDir,
				projectSettings: false,
			});
		}
		assertSessionProject(candidate.getCwd(), sessionOptions.cwd);
		// Factory injection does not bypass the managed local:// migration barrier.
		await initializeLocalRoot({
			getArtifactsDir: () => candidate.getArtifactsDir(),
			isManagedDestination: () => candidate.isManagedDestination(),
			getManagedLegacyLocalMigrationSource: () => candidate.getManagedLegacyLocalMigrationSource(),
			getSessionId: () => candidate.getSessionId(),
		});
	} catch (error) {
		const failures: unknown[] = [error];
		const pendingManager = preflightManager;
		const pendingSettings = preflightSettings;
		let managerClosed = pendingManager === undefined;
		let settingsClosed = pendingSettings === undefined;
		let settingsScopeReleased = pendingSettings === undefined;
		const cleanupPending = async (): Promise<unknown[]> => {
			const cleanupFailures: unknown[] = [];
			if (pendingManager && !managerClosed) {
				try {
					await pendingManager.close();
					managerClosed = true;
				} catch (cleanupError) {
					cleanupFailures.push(cleanupError);
				}
			}
			if (pendingSettings && !settingsClosed) {
				try {
					await pendingSettings.close();
					settingsClosed = true;
				} catch (cleanupError) {
					cleanupFailures.push(cleanupError);
				}
			}
			if (pendingSettings && !settingsScopeReleased) {
				try {
					releaseSettingsScope(pendingSettings);
					settingsScopeReleased = true;
				} catch (cleanupError) {
					cleanupFailures.push(cleanupError);
				}
			}
			return cleanupFailures;
		};
		failures.push(...(await cleanupPending()));
		if (failures.length > 1) {
			const aggregate = new AggregateError(failures, "Embedding preflight and writer release failed");
			let releasing: Promise<void> | undefined;
			Object.defineProperty(aggregate, "releaseResources", {
				value: () => {
					if (releasing) return releasing;
					const release = (async () => {
						const cleanupFailures = await cleanupPending();
						if (cleanupFailures.length) {
							throw new AggregateError(cleanupFailures, "Embedding preflight cleanup failed");
						}
					})();
					releasing = release;
					void release.catch(() => {
						if (releasing === release) releasing = undefined;
					});
					return release;
				},
			});
			throw aggregate as EmbeddedSessionInitializationError;
		}
		throw error;
	}
	if (!preflightManager || !preflightSettings)
		throw new Error("Embedding preflight did not establish session resources");
	const manager = preflightManager;
	const settings = preflightSettings;
	let closingSettings: Promise<void> | undefined;
	let settingsScopeReleased = false;
	const closeSettings = (): Promise<void> => {
		if (closingSettings) return closingSettings;
		const closing = (async () => {
			try {
				await settings.close();
			} finally {
				if (!settingsScopeReleased) {
					settingsScopeReleased = true;
					releaseSettingsScope(settings);
				}
			}
		})();
		closingSettings = closing;
		void closing.catch(() => {
			if (closingSettings === closing) closingSettings = undefined;
		});
		return closing;
	};
	let registry: ModelRegistry | undefined;
	let result: CreateAgentSessionResult | undefined;
	const releaseDependencies = async (created?: CreateAgentSessionResult): Promise<void> => {
		if (created) {
			try {
				await created.session.awaitDisposeCompletion();
			} catch (error) {
				if (!created.session.canReleaseDependenciesAfterDisposeFailure(error)) throw error;
			}
		}
		const outcomes = await Promise.allSettled([Promise.resolve().then(() => registry?.dispose()), closeSettings()]);
		const failures = outcomes.flatMap(outcome => (outcome.status === "rejected" ? [outcome.reason] : []));
		if (failures.length) throw new AggregateError(failures, "Session dependencies failed to release");
	};
	try {
		const authStorage = sessionOptions.authStorage;
		// Leave auth construction and registry creation to the SDK factory when this is the root control owner.
		if (authStorage) {
			registry = new ModelRegistry(authStorage, path.join(sessionOptions.agentDir, "models.yml"), settings, {
				agentDir: sessionOptions.agentDir,
			});
			// Even offline discovery can refresh expired OAuth tokens. Load only static
			// definitions until createAgentSession has established the credential scope.
			await registry.refreshStatic();
		}
		const persistedContext = controlOnly ? undefined : manager.buildSessionContext();
		const persistedProfileState = persistedContext?.sessionModelProfileState;
		const persistedSelectors = [
			...(persistedProfileState?.presetRoles?.defaultSelector !== undefined
				? [persistedProfileState.presetRoles.defaultSelector]
				: []),
			...Object.values(persistedProfileState?.presetRoles?.modelRoles ?? {}),
			...Object.values(persistedProfileState?.presetRoles?.agentModelOverrides ?? {}),
			...Object.values(persistedProfileState?.roleOverrides.modelRoles ?? {}).filter(
				(value): value is string | readonly string[] => value !== null,
			),
			...Object.values(persistedProfileState?.roleOverrides.agentModelOverrides ?? {}).filter(
				(value): value is string | readonly string[] => value !== null,
			),
			...Object.values(persistedContext?.configuredModelChains ?? {}).flatMap(chain => chain.entries),
		];
		const profile = registry?.getModelProfiles().get(settings.get("modelProfile.default") ?? "");
		const legacyProfile = registry ? legacyRestorableModelProfile(registry, settings, persistedContext) : undefined;
		// Online discovery belongs to the factory after it has replayed the session's pins. The
		// factory-owned registry needs the persisting transcript's role selectors too.
		const embeddedModelSelectors = controlOnly
			? []
			: [
					...Object.values(profile?.modelMapping ?? {}),
					...Object.values(legacyProfile?.modelMapping ?? {}),
					...Object.values(settings.get("modelRoles") ?? {}),
					...Object.values(settings.get("task.agentModelOverrides") ?? {}),
					...persistedSelectors,
				].flatMap(normalizeModelSelectorValue);
		const persistedSessionContext: SessionContext | undefined = persistedContext;
		const factoryOptions: CreateAgentSessionOptions = {
			...sessionOptions,
			...(controlOnly
				? {
						// Reuse the native no-discovery path: it also excludes plugin declarations,
						// workspace scans, explicit extension paths and inherited MCP managers.
						trustedPromptOnly: true,
						systemPrompt: [],
						skipIgnoreFiles: true,
						workspaceTree: undefined,
						extensions: [],
						disableExtensionDiscovery: true,
						disableBundledExtensions: true,
						skills: [],
						rules: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						customTools: [],
						enableMCP: false,
						enableMcpAutoload: false,
						deferModelProfileActivation: true,
						deferOptionalModelRefresh: true,
						enableLsp: false,
						skipPythonPreflight: true,
						toolNames: [],
						notificationHostModeSupported: false,
						sdkHostModeSupported: false,
					}
				: {}),
			settings,
			...(registry ? { modelRegistry: registry } : {}),
			embeddedModelSelectors,
			agentRegistry: sessionOptions.agentRegistry ?? new AgentRegistry(),
			sessionManager: manager,
		};
		// The factory reads the surface from the options object it is given.
		if (primaryControlSurface) setPrimaryControlSurface(factoryOptions, primaryControlSurface);
		// Explicit startup models and inherited profiles are factory decisions the global default must not replace.
		const startupOwnsModel =
			sessionOptions.model !== undefined ||
			sessionOptions.modelPattern !== undefined ||
			sessionOptions.activeModelProfile !== undefined;
		result = await startEmbeddedRoot(factoryOptions, createSession);
		const created = result;
		const staleProfileActivationRetired = created.session.wasStaleSessionProfileActivationRetired?.() === true;
		const savedDefaultChain = persistedSessionContext?.configuredModelChains.default;
		const savedProfileState = persistedSessionContext?.sessionModelProfileState;
		const savedChainGlobalOwnedProfile =
			savedDefaultChain?.origin === "profile-activation" &&
			savedDefaultChain.identity !== undefined &&
			savedProfileState?.sessionScoped !== true;
		const savedChainLegacyGlobalProfile = savedChainGlobalOwnedProfile && savedProfileState === undefined;
		// Mirror the factory's restore inputs: a reopened transcript with a saved
		// default model/chain keeps it (and any persisted profile) unless resume asks for the current default.
		const savedContext =
			!controlOnly &&
			settings.get("modelProfile.default") &&
			settings.get("session.resumeModelBehavior") !== "useCurrentDefault"
				? (persistedSessionContext ?? manager.buildSessionContext())
				: undefined;
		const restoresSavedDefault =
			!staleProfileActivationRetired &&
			!savedChainLegacyGlobalProfile &&
			Boolean(savedContext?.configuredModelChains.default?.entries?.length || savedContext?.models.default);
		let revisionIdentity = manager.getSessionIdentityGeneration();
		let teardownStarted = false;
		const ownsRevisionIdentity = () =>
			!controlOnly &&
			!teardownStarted &&
			created.session.sessionManager === manager &&
			manager.getSessionIdentityGeneration() === revisionIdentity;
		const loadSessionSlashCommands = (cwd: string) =>
			loadSlashCommands({
				cwd,
				agentDir: sessionOptions.agentDir,
				settings,
				// A confined root is model-writable; its command files must not become prompts.
				includeProject: !manager.isFilesystemConfined(),
			});
		// The native factory establishes the scoped discovery context before capability reads.
		if (!controlOnly && sessionOptions.slashCommands === undefined)
			created.session.setSlashCommands(await loadSessionSlashCommands(sessionOptions.cwd));
		const defaultProfile = settings.get("modelProfile.default");
		const projectSourcedDefault = isProjectSourcedModelProfileDefault(
			settings,
			defaultProfile,
			created.session.modelRegistry.getModelProfiles?.() ?? new Map(),
		);
		// A role-only session profile can restore without a saved default chain/model, so the
		// saved-default guard alone must not let global activation replace the restored preset.
		// An inherited global activation is not a restored session choice and stays replaceable.
		const restoredSessionProfile = created.session.wasSessionProfileRestored?.() === true;
		// A global-owned saved default chain keeps the saved default model, but its stale
		// profile snapshot must not suppress resolving the current global profile's roles.
		const savedProfileExplicitlyCleared =
			savedDefaultChain?.origin === "model_selection" && savedProfileState?.preset === null;
		const savedDefaultAppliesGlobalRoleLayer =
			restoresSavedDefault &&
			!savedProfileExplicitlyCleared &&
			savedProfileState?.sessionScoped !== true &&
			(savedChainGlobalOwnedProfile || savedDefaultChain?.origin !== "profile-activation");
		let pendingProfile =
			!controlOnly && !!defaultProfile && !restoresSavedDefault && !startupOwnsModel && !restoredSessionProfile;
		let pendingGlobalRuntimeBindings =
			!controlOnly &&
			!!defaultProfile &&
			savedDefaultAppliesGlobalRoleLayer &&
			!startupOwnsModel &&
			!restoredSessionProfile;
		const applyDefaultProfile = async (): Promise<string | undefined> => {
			if (!pendingProfile || !defaultProfile) return undefined;
			pendingProfile = false;
			const controls = createSdkPreferenceControls(created.session);
			try {
				const outcome = await controls.selectProfile(
					{ name: defaultProfile, scope: "session" },
					{
						recordSessionScoped: false,
						...(projectSourcedDefault ? { projectSourcedDefault: true } : {}),
					},
				);
				if (!outcome.applied)
					return `Could not apply the default model profile (${defaultProfile}). Choose a model in settings.`;
			} catch (error) {
				return `Could not apply the default model profile (${defaultProfile}): ${String(error).slice(0, 300)}`;
			} finally {
				controls.dispose();
			}
			return undefined;
		};
		const applyGlobalProfileRuntimeBindings = async (): Promise<string | undefined> => {
			if (!pendingGlobalRuntimeBindings || !defaultProfile) return undefined;
			pendingGlobalRuntimeBindings = false;
			const session = created.session;
			try {
				await applyModelProfileRuntimeBindings(
					{
						session,
						modelRegistry: session.modelRegistry,
						settings,
						profileName: defaultProfile,
						...(projectSourcedDefault ? { projectSourcedDefault: true } : {}),
					},
					() =>
						!session.sessionLifecycle.disposed &&
						!session.sessionLifecycle.transitioning &&
						session.sessionManager === manager &&
						manager.getSessionIdentityGeneration() === revisionIdentity,
				);
			} catch (error) {
				return `Could not apply the default model profile (${defaultProfile}): ${String(error).slice(0, 300)}`;
			}
			return undefined;
		};
		const applyPendingProfile = async (): Promise<string | undefined> =>
			(await applyDefaultProfile()) ?? (await applyGlobalProfileRuntimeBindings());
		const modelProfileWarning = branchPending ? undefined : await applyPendingProfile();
		let initializedRunner: CreateAgentSessionResult["session"]["extensionRunner"];
		let initialization: Promise<void> | undefined;
		let releasing: Promise<void> | undefined;
		const pendingModelRefreshes = new Set<Promise<void>>();
		// Extend the actual result so lazy factory resource getters retain their exact ownership.
		return Object.assign(created, {
			...(modelProfileWarning ? { modelProfileWarning } : {}),
			...(branchPending && (pendingProfile || pendingGlobalRuntimeBindings)
				? {
						applyPublishedForkProfile: async (): Promise<string | undefined> => {
							if (
								!ownsRevisionIdentity() ||
								created.session.sessionLifecycle.disposed ||
								created.session.sessionLifecycle.transitioning
							)
								throw new SdkRevisionError("resource_gone");
							const warning = await applyPendingProfile();
							return warning;
						},
					}
				: {}),
			async branch(entryId: string): Promise<{ selectedText: string; cancelled: boolean }> {
				const session = created.session;
				if (!ownsRevisionIdentity() || session.sessionLifecycle.disposed)
					throw new SdkRevisionError("resource_gone");
				if (session.sessionLifecycle.transitioning) throw new SdkRevisionError("busy");
				const identity = revisionIdentity;
				const generation = session.sessionLifecycle.generation;
				// AgentSession.sessionId may be a pinned providerSessionId that survives branching.
				const sessionId = manager.getSessionId();
				const agent = session.agent;
				// A copy may be published unchanged. Once branching starts, only a successful
				// successor may consume its deferred profile, never a cancelled or failed attempt.
				const deferredProfile = pendingProfile;
				pendingProfile = false;
				const result = await session.branch(entryId);
				const lifecycle = session.sessionLifecycle;
				// Native branch commits one prepared identity and one lifecycle transition;
				// reject any intervening adoption instead of trusting its mutable current token.
				if (
					teardownStarted ||
					created.session !== session ||
					session.sessionManager !== manager ||
					session.agent !== agent ||
					lifecycle.disposed ||
					lifecycle.transitioning ||
					manager.getSessionIdentityGeneration() !== identity + (result.cancelled ? 0 : 1) ||
					lifecycle.generation !== generation + (result.cancelled ? 0 : 1) ||
					(manager.getSessionId() === sessionId) !== result.cancelled
				)
					throw new SdkRevisionError("resource_gone");
				// A failure (including post-commit failure) never reaches this renewal.
				if (!result.cancelled) {
					revisionIdentity = identity + 1;
					pendingProfile = deferredProfile;
				}
				return result;
			},
			revise(
				input: EmbeddedRevisionInput,
				revisionOptions: EmbeddedRevisionOptions = {},
			): Promise<SdkRevisionResult> {
				const session = created.session;
				if (!ownsRevisionIdentity()) return Promise.reject(new SdkRevisionError("resource_gone"));
				if (Object.hasOwn(input, "sessionId")) return Promise.reject(new SdkRevisionError("invalid_input"));
				return reviseSession(
					session,
					{ ...input, sessionId: session.sessionId },
					{
						onRunAccepted: revisionOptions.onRunAccepted,
						onPreflightAcceptCommit: revisionOptions.onPreflightAcceptCommit,
					},
				);
			},
			initializeUI(uiOptions: InitializeExtensionsOptions): Promise<void> {
				const lifecycle = created.session.sessionLifecycle;
				if (lifecycle.disposed || lifecycle.transitioning || teardownStarted)
					throw new Error("Session changed before extension initialization");
				if (uiOptions.uiContext) created.setToolUIContext(uiOptions.uiContext, true);
				const runner = created.session.extensionRunner;
				const generation = lifecycle.generation;
				if (initialization && initializedRunner === runner) {
					if (uiOptions.uiContext) runner?.setUIContext(uiOptions.uiContext);
					return initialization;
				}
				initializedRunner = runner;
				let attempt: Promise<void> | undefined;
				const started = Promise.resolve().then(() => {
					const current = created.session.sessionLifecycle;
					if (
						current.disposed ||
						current.transitioning ||
						teardownStarted ||
						current.generation !== generation ||
						created.session.extensionRunner !== runner
					) {
						if (initialization === attempt) {
							initialization = undefined;
							initializedRunner = undefined;
						}
						throw new Error("Session changed before extension initialization");
					}
					return initializeExtensions(created.session, uiOptions);
				});
				attempt = started;
				initialization = started;
				return started;
			},
			async refreshCommands(): Promise<void> {
				if (controlOnly) throw new Error("Command discovery is unavailable for control-only sessions");
				const session = created.session;
				const before = session.sessionLifecycle;
				if (before.disposed || before.transitioning) throw new Error("Session changed before refreshing commands");
				const generation = before.generation;
				const sessionId = session.sessionId;
				const cwd = manager.getCwd();
				const commands = await loadSessionSlashCommands(cwd);
				const lifecycle = session.sessionLifecycle;
				if (
					lifecycle.disposed ||
					lifecycle.transitioning ||
					lifecycle.generation !== generation ||
					session.sessionManager !== manager ||
					session.sessionId !== sessionId ||
					manager.getCwd() !== cwd
				)
					throw new Error("Session changed while refreshing commands");
				session.setSlashCommands(commands);
			},
			async refreshModels(strategy: "online" | "offline"): Promise<void> {
				const session = created.session;
				const generation = session.sessionLifecycle.generation;
				const sessionId = session.sessionId;
				const ownerRegistry = session.modelRegistry;
				const assertCurrent = () => {
					const lifecycle = session.sessionLifecycle;
					if (
						lifecycle.disposed ||
						lifecycle.transitioning ||
						teardownStarted ||
						lifecycle.generation !== generation ||
						session.sessionManager !== manager ||
						session.sessionId !== sessionId ||
						session.modelRegistry !== ownerRegistry
					)
						throw new Error("Session changed while refreshing models");
				};
				assertCurrent();
				const refresh = controlOnly
					? ownerRegistry.refresh(strategy)
					: ownerRegistry.refresh(strategy, session.credentialSessionId);
				pendingModelRefreshes.add(refresh);
				try {
					await refresh;
				} finally {
					pendingModelRefreshes.delete(refresh);
				}
				assertCurrent();
			},
			releaseResources(): Promise<void> {
				if (releasing) return releasing;
				teardownStarted = true;
				const pendingInitialization = initialization;
				releasing = (async () => {
					if (pendingInitialization) {
						try {
							await pendingInitialization;
						} catch {
							/* Initialization failure remains with its caller; teardown still joins it. */
						}
					}
					// A refresh still publishes models and credentials through these dependencies.
					// Its failure remains with its caller.
					await Promise.allSettled(pendingModelRefreshes);
					await releaseDependencies(created);
				})();
				void releasing.catch(() => {
					releasing = undefined;
				});
				return releasing;
			},
		});
	} catch (error) {
		if (!result) {
			const failures: unknown[] = [error];
			let managerClosed = false;
			let dependenciesReleased = false;
			const cleanupPending = async (): Promise<unknown[]> => {
				const cleanupFailures: unknown[] = [];
				if (!managerClosed) {
					try {
						await manager.close();
						managerClosed = true;
					} catch (failure) {
						cleanupFailures.push(failure);
					}
				}
				if (!dependenciesReleased) {
					try {
						await releaseDependencies();
						dependenciesReleased = true;
					} catch (failure) {
						cleanupFailures.push(failure);
					}
				}
				return cleanupFailures;
			};
			failures.push(...(await cleanupPending()));
			if (failures.length > 1) {
				const aggregate = new AggregateError(failures, "Embedding initialization and cleanup failed");
				let releasing: Promise<void> | undefined;
				Object.defineProperty(aggregate, "releaseResources", {
					value: () => {
						if (releasing) return releasing;
						const release = (async () => {
							const cleanupFailures = await cleanupPending();
							if (cleanupFailures.length) {
								throw new AggregateError(cleanupFailures, "Embedding initialization cleanup failed");
							}
						})();
						releasing = release;
						void release.catch(() => {
							if (releasing === release) releasing = undefined;
						});
						return release;
					},
				});
				throw aggregate as EmbeddedSessionInitializationError;
			}
			throw error;
		}
		const created = result;
		const failures: unknown[] = [error];
		const addFailure = (failure: unknown): void => {
			if (!failures.includes(failure)) failures.push(failure);
		};
		let disposeOutcome: Promise<{ ok: true } | { ok: false; error: unknown }>;
		try {
			disposeOutcome = created.session.dispose().then(
				() => ({ ok: true }) as const,
				failure => ({ ok: false, error: failure }) as const,
			);
		} catch (failure) {
			disposeOutcome = Promise.resolve({ ok: false, error: failure } as const);
		}
		// Inspect the bounded disposal outcome before joining the retained teardown owner:
		// a timed-out teardown can remain pending past the public dispose deadline, and
		// its cleanup handle must still reach the caller promptly.
		const disposeResult = await disposeOutcome;
		if (!disposeResult.ok) {
			addFailure(disposeResult.error);
			let releasing: Promise<void> | undefined;
			const aggregate = new AggregateError(failures, "Embedding initialization and cleanup failed");
			Object.defineProperty(aggregate, "releaseResources", {
				value: () => {
					if (releasing) return releasing;
					const release = releaseDependencies(created);
					releasing = release;
					void release.catch(() => {
						if (releasing === release) releasing = undefined;
					});
					return release;
				},
			});
			throw aggregate as EmbeddedSessionInitializationError;
		}
		let releaseDependenciesAllowed = true;
		try {
			await created.session.awaitDisposeCompletion();
		} catch (failure) {
			if (!created.session.canReleaseDependenciesAfterDisposeFailure(failure)) releaseDependenciesAllowed = false;
			addFailure(failure);
		}
		let cleanupComplete = false;
		let cleanupIncomplete = !releaseDependenciesAllowed;
		let retryCleanup: () => Promise<void>;
		if (releaseDependenciesAllowed) {
			try {
				await releaseDependencies();
				cleanupComplete = true;
			} catch (failure) {
				cleanupIncomplete = true;
				addFailure(failure);
			}
			retryCleanup = async () => {
				if (cleanupComplete) return;
				await releaseDependencies();
				cleanupComplete = true;
			};
		} else {
			retryCleanup = () => releaseDependencies(created);
		}
		if (cleanupIncomplete || failures.length > 1) {
			const aggregate = new AggregateError(failures, "Embedding initialization and cleanup failed");
			Object.defineProperty(aggregate, "releaseResources", { value: retryCleanup });
			throw aggregate as EmbeddedSessionInitializationError;
		}
		throw error;
	}
}
