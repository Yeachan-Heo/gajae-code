import * as path from "node:path";
import { pathIdentityKey } from "@gajae-code/utils";
import { releaseSettingsScope } from "../capability";
import { createRegistrySelectorIndex, ModelRegistry, registrySelectorResolvesToModel } from "../config/model-registry";
import { normalizeModelSelectorValue } from "../config/model-selector-value";
import { Settings } from "../config/settings";
import { loadSlashCommands } from "../extensibility/slash-commands";
import { initializeLocalRoot } from "../internal-urls";
import { type InitializeExtensionsOptions, initializeExtensions } from "../modes/runtime-init";
import { AgentRegistry } from "../registry/agent-registry";
import { type PrimaryControlSurface, setPrimaryControlSurface } from "../session/primary-control-surface";
import { SessionManager } from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import { createSdkPreferenceControls } from "./preference-controls";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "./session";

export interface EmbeddedAgentSessionOptions
	extends Omit<CreateAgentSessionOptions, "sessionManager" | "settings" | "modelRegistry" | "agentRegistry"> {
	cwd: string;
	agentDir: string;
	/** `{ manager }` hands over an already open/claimed manager: the factory adopts its cwd, path, destination and claim, and owns closing it. */
	storage:
		| { directory: string; file?: string }
		| { managed: true; file?: string }
		| { persist: false }
		| { manager: CreateAgentSessionResult["session"]["sessionManager"] };
	/** Trusted factory injection for embedding integration tests. */
	createSession?: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>;
	/**
	 * Which surface controls the session first, as its SDK endpoint reports it to remote clients.
	 * `"cli"`: the embedding's own UI does (it answers permissions and owns the session's lifetime),
	 * so a remote client such as ACP attaches beside it and its close only detaches. Default `"sdk"`.
	 */
	primaryControlSurface?: PrimaryControlSurface;
}

export interface EmbeddedAgentSessionResult extends CreateAgentSessionResult {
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

/** Initialization failure after a session was constructed; `releaseResources` retries deferred cleanup. */
export interface EmbeddedSessionInitializationError extends AggregateError {
	/** Retry joining failed session disposal and releasing the factory's scoped dependencies. */
	releaseResources(): Promise<void>;
}

/** The claim decision for a manager an embedding factory builds: its `owner` surface, else the process's. */
function embeddedOwnership(owner: { readonly surface: SessionOwnerSurface } | undefined): {
	readonly surface: SessionOwnerSurface;
} {
	return { surface: owner?.surface ?? sessionOwnerSurface() };
}

/** Admit either an explicit local writer or the canonical verified managed/shared-session writer. */
export async function createEmbeddedAgentSession(
	options: EmbeddedAgentSessionOptions,
): Promise<EmbeddedAgentSessionResult> {
	const {
		storage,
		createSession = createAgentSession,
		primaryControlSurface,
		...sessionOptions
	} = options;
	const destination =
		"manager" in storage
			? undefined
			: "persist" in storage
				? undefined
				: "managed" in storage
					? SessionManager.managedDestination(options.cwd, options.agentDir)
					: storage.directory;
	// A manager this factory builds claims its session under the embedding's `owner` surface, as one
	// `createAgentSession` builds does; a held session throws `SessionHeldError` here, before any write.
	const ownership = embeddedOwnership(options.owner);
	const manager =
		"manager" in storage
			? storage.manager
			: "persist" in storage
				? SessionManager.inMemory(options.cwd)
				: storage.file
					? await SessionManager.open(storage.file, destination, undefined, undefined, undefined, ownership)
					: SessionManager.create(options.cwd, destination, undefined, ownership);
	let settings: Settings;
	try {
		// The same directory, not the same spelling: a transcript a terminal wrote through a symlinked
		// path (macOS `/var` for `/private/var`, a linked project folder) belongs to the project too.
		if (pathIdentityKey(manager.getCwd()) !== pathIdentityKey(options.cwd))
			throw new Error("Session project does not match catalog");
		// Factory injection does not bypass the managed local:// migration barrier.
		await initializeLocalRoot({
			getArtifactsDir: () => manager.getArtifactsDir(),
			isManagedDestination: () => manager.isManagedDestination(),
			getManagedLegacyLocalMigrationSource: () => manager.getManagedLegacyLocalMigrationSource(),
			getSessionId: () => manager.getSessionId(),
		});
		settings = await Settings.loadForScope({ cwd: options.cwd, agentDir: options.agentDir });
	} catch (error) {
		try {
			await manager.close();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Embedding preflight and writer release failed");
		}
		throw error;
	}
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
		const outcomes = await Promise.allSettled([
			Promise.resolve().then(() => registry?.dispose()),
			closeSettings(),
		]);
		const failures = outcomes.flatMap(outcome => (outcome.status === "rejected" ? [outcome.reason] : []));
		if (failures.length) throw new AggregateError(failures, "Session dependencies failed to release");
	};
	try {
		const authStorage = options.authStorage;
		// Leave auth construction to the SDK factory when this is the root control owner.
		if (authStorage) {
			registry = new ModelRegistry(authStorage, path.join(options.agentDir, "models.yml"), settings, {
				agentDir: options.agentDir,
			});
			await registry.refresh("offline");
			const profile = registry.getModelProfiles().get(settings.get("modelProfile.default") ?? "");
			const selectors = [
				...Object.values(profile?.modelMapping ?? {}),
				...Object.values(settings.get("modelRoles") ?? {}),
				...Object.values(settings.get("task.agentModelOverrides") ?? {}),
			].flatMap(normalizeModelSelectorValue);
			const index = createRegistrySelectorIndex(registry.getAll());
			if (selectors.some(selector => selector.includes("/") && !registrySelectorResolvesToModel(selector, index))) {
				try {
					await registry.refresh("online");
				} catch {
					/* Construction reports unresolved selectors. */
				}
			}
		}
		const factoryOptions: CreateAgentSessionOptions = {
			...sessionOptions,
			settings,
			...(registry ? { modelRegistry: registry } : {}),
			agentRegistry: new AgentRegistry(),
			sessionManager: manager,
		};
		// The factory reads the surface from the options object it is given.
		if (primaryControlSurface) setPrimaryControlSurface(factoryOptions, primaryControlSurface);
		// Mirror the factory's restore inputs before it runs: a reopened transcript with a saved
		// default model/chain keeps it (and any persisted profile) unless resume asks for the current default.
		const savedContext =
			settings.get("modelProfile.default") &&
			settings.get("session.resumeModelBehavior") !== "useCurrentDefault"
				? manager.buildSessionContext()
				: undefined;
		const restoresSavedDefault = Boolean(
			savedContext?.configuredModelChains.default?.entries?.length || savedContext?.models.default,
		);
		// Explicit startup models and inherited profiles are factory decisions the global default must not replace.
		const startupOwnsModel =
			sessionOptions.model !== undefined ||
			sessionOptions.modelPattern !== undefined ||
			sessionOptions.activeModelProfile !== undefined;
		result = await createSession(factoryOptions);
		const created = result;
		// The native factory establishes the scoped discovery context before capability reads.
		if (sessionOptions.slashCommands === undefined)
			created.session.setSlashCommands(await loadSlashCommands({ cwd: options.cwd }));
		let modelProfileWarning: string | undefined;
		const defaultProfile = settings.get("modelProfile.default");
		if (defaultProfile && !restoresSavedDefault && !startupOwnsModel) {
			const controls = createSdkPreferenceControls(created.session);
			try {
				const outcome = await controls.selectProfile({ name: defaultProfile, scope: "session" });
				if (!outcome.applied)
					modelProfileWarning = `Could not apply the default model profile (${defaultProfile}). Choose a model in settings.`;
			} catch (error) {
				modelProfileWarning = `Could not apply the default model profile (${defaultProfile}): ${String(error).slice(0, 300)}`;
			} finally {
				controls.dispose();
			}
		}
		let initializedRunner: CreateAgentSessionResult["session"]["extensionRunner"];
		let initialization: Promise<void> | undefined;
		let releasing: Promise<void> | undefined;
		// Extend the actual result so lazy factory resource getters retain their exact ownership.
		return Object.assign(created, {
			...(modelProfileWarning ? { modelProfileWarning } : {}),
			initializeUI(uiOptions: InitializeExtensionsOptions): Promise<void> {
				const lifecycle = created.session.sessionLifecycle;
				if (lifecycle.disposed || lifecycle.transitioning)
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
				const session = created.session;
				const before = session.sessionLifecycle;
				if (before.disposed || before.transitioning) throw new Error("Session changed before refreshing commands");
				const generation = before.generation;
				const sessionId = session.sessionId;
				const cwd = manager.getCwd();
				const commands = await loadSlashCommands({ cwd });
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
						lifecycle.generation !== generation ||
						session.sessionManager !== manager ||
						session.sessionId !== sessionId ||
						session.modelRegistry !== ownerRegistry
					)
						throw new Error("Session changed while refreshing models");
				};
				assertCurrent();
				await ownerRegistry.refresh(strategy, session.credentialSessionId);
				assertCurrent();
			},
			releaseResources(): Promise<void> {
				if (releasing) return releasing;
				releasing = releaseDependencies(created);
				void releasing.catch(() => {
					releasing = undefined;
				});
				return releasing;
			},
		});
	} catch (error) {
		if (!result) {
			const failures: unknown[] = [error];
			try {
				await manager.close();
			} catch (failure) {
				failures.push(failure);
			}
			try {
				await releaseDependencies();
			} catch (failure) {
				failures.push(failure);
			}
			if (failures.length > 1) throw new AggregateError(failures, "Embedding initialization and cleanup failed");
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
		let releaseDependenciesAllowed = true;
		try {
			await created.session.awaitDisposeCompletion();
		} catch (failure) {
			if (!created.session.canReleaseDependenciesAfterDisposeFailure(failure)) releaseDependenciesAllowed = false;
			addFailure(failure);
		}
		const disposeResult = await disposeOutcome;
		if (!disposeResult.ok) addFailure(disposeResult.error);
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
