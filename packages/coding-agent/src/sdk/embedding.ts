import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import { pathIdentityKey, postmortem } from "@gajae-code/utils";
import { releaseSettingsScope } from "../capability";
import { isSessionCredentialPinBlocking } from "../config/model-profile-activation";
import { createRegistrySelectorIndex, ModelRegistry, registrySelectorResolvesToModel } from "../config/model-registry";
import { normalizeModelSelectorValue } from "../config/model-selector-value";
import { Settings } from "../config/settings";
import { validateSettingPatch } from "../config/settings-schema";
import { loadSlashCommands } from "../extensibility/slash-commands";
import { initializeLocalRoot } from "../internal-urls";
import { type InitializeExtensionsOptions, initializeExtensions } from "../modes/runtime-init";
import { AgentRegistry } from "../registry/agent-registry";
import { ManagedCommittedMutationError } from "../session/internal/managed-session-storage";
import { type PrimaryControlSurface, setPrimaryControlSurface } from "../session/primary-control-surface";
import {
	buildSessionContext,
	type FileEntry,
	migrateSessionEntries,
	parseSessionEntries,
	RESUME_TRANSCRIPT_MAX_BYTES,
	type SessionEntry,
	SessionManager,
} from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import { FileSessionStorage } from "../session/session-storage";
import { createSdkPreferenceControls } from "./preference-controls";
import type { SdkRevisionInput, SdkRevisionResult } from "./protocol/revision-contracts";
import { reviseSession, SdkRevisionError, type SdkRevisionRuntimeOptions } from "./revision-controls";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "./session";

export type EmbeddedRevisionInput =
	| Omit<Extract<SdkRevisionInput, { action?: "edit" }>, "sessionId">
	| Omit<Extract<SdkRevisionInput, { action: "select" }>, "sessionId">;
export type EmbeddedRevisionOptions = Pick<SdkRevisionRuntimeOptions, "onRunAccepted" | "onPreflightAcceptCommit">;
export type { SdkRevisionResult } from "./protocol/revision-contracts";
export { SdkRevisionError } from "./revision-controls";

/** Answered sibling prompt revisions; identifiers are exact transcript entry IDs. */
export interface EmbeddedPromptRevision {
	index: number;
	count: number;
	previous?: string;
	next?: string;
}

const promptRevisionCache = new WeakMap<
	SessionManager,
	{
		identity: number;
		leaf: string | null;
		revisions: Map<string, EmbeddedPromptRevision | null>;
	}
>();

const isUserPrompt = (entry: SessionEntry | undefined): boolean =>
	entry?.type === "message" && entry.message.role === "user";
const isConversation = (entry: SessionEntry): boolean =>
	entry.type === "message" ||
	entry.type === "custom_message" ||
	entry.type === "compaction" ||
	entry.type === "branch_summary";

/** Oldest first, retaining manager order for ties and unreadable timestamps. */
function orderedRevisionEntries(entries: SessionEntry[]): SessionEntry[] {
	return entries
		.map((entry, order) => ({ entry, order, time: Date.parse(entry.timestamp) }))
		.sort((left, right) => {
			const elapsed = left.time - right.time;
			return (Number.isNaN(elapsed) ? 0 : elapsed) || left.order - right.order;
		})
		.map(item => item.entry);
}

/** Public read-only projection. Revision navigation belongs exclusively to the factory's revise control. */
export function getEmbeddedPromptRevision(
	session: CreateAgentSessionResult["session"],
	entryId: string,
): EmbeddedPromptRevision | undefined {
	if (session.sessionLifecycle.disposed || session.sessionLifecycle.transitioning) return undefined;
	const manager = session.sessionManager;
	const identity = manager.getSessionIdentityGeneration();
	const leaf = manager.getLeafId();
	let cache = promptRevisionCache.get(manager);
	if (!cache || cache.identity !== identity) {
		cache = { identity, leaf, revisions: new Map() };
		promptRevisionCache.set(manager, cache);
	} else if (cache.leaf !== leaf) {
		let current = leaf;
		let answersOnly = false;
		for (let steps = 0; current && steps < 64; steps++) {
			const entry = manager.getEntry(current);
			if (!entry || isUserPrompt(entry)) break;
			if (current === cache.leaf) {
				answersOnly = true;
				break;
			}
			current = entry.parentId;
		}
		if (!answersOnly) cache.revisions.clear();
		cache.leaf = leaf;
	}
	const cached = cache.revisions.get(entryId);
	if (cached !== undefined) return cached ? { ...cached } : undefined;
	const entry = manager.getEntry(entryId);
	if (!entry || !isUserPrompt(entry)) return undefined;
	let anchor = entry.parentId;
	while (anchor) {
		const parent = manager.getEntry(anchor);
		if (!parent || isConversation(parent)) break;
		anchor = parent.parentId;
	}
	const children = (id: string | null) =>
		orderedRevisionEntries(id === null ? manager.getTree().map(node => node.entry) : manager.getChildren(id));
	const prompts: SessionEntry[] = [];
	const pending = children(anchor);
	for (let index = 0; index < pending.length; index++) {
		const candidate = pending[index]!;
		if (isUserPrompt(candidate)) prompts.push(candidate);
		else if (!isConversation(candidate)) pending.push(...children(candidate.id));
	}
	const revisions = orderedRevisionEntries(prompts).filter(
		prompt => prompt.id === entryId || manager.getChildren(prompt.id).length > 0,
	);
	const index = revisions.findIndex(prompt => prompt.id === entryId);
	const result =
		index < 0 || revisions.length < 2
			? undefined
			: {
					index,
					count: revisions.length,
					...(index > 0 ? { previous: revisions[index - 1]!.id } : {}),
					...(index < revisions.length - 1 ? { next: revisions[index + 1]!.id } : {}),
				};
	cache.revisions.set(entryId, result ?? null);
	return result ? { ...result } : undefined;
}

/** Credential-aware local catalog, including session-pin failures. */
export function getEmbeddedAvailableModels(session: CreateAgentSessionResult["session"]) {
	return session
		.getAvailableModels()
		.filter(
			model => !isSessionCredentialPinBlocking(session.modelRegistry, model.provider, session.credentialSessionId),
		);
}

export interface EmbeddedAgentSessionOptions
	extends Omit<CreateAgentSessionOptions, "sessionManager" | "settings" | "modelRegistry" | "agentRegistry"> {
	cwd: string;
	agentDir: string;
	storage:
		| { directory: string; file?: string; manager?: CreateAgentSessionResult["session"]["sessionManager"] }
		| { managed: true; file?: string; manager?: CreateAgentSessionResult["session"]["sessionManager"] }
		| { persist: false };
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
}

export interface EmbeddedAgentSessionResult extends CreateAgentSessionResult {
	/** Branch through the native lifecycle and bind revision authority to its settled successor. */
	branch(entryId: string): Promise<{ selectedText: string; cancelled: boolean }>;
	/** Factory-bound canonical same-session edit or exact answered-branch selection. */
	revise(input: EmbeddedRevisionInput, options?: EmbeddedRevisionOptions): Promise<SdkRevisionResult>;
	/** Initialize once per extension runner; later contexts only rebind the UI. May await an interactive session_start. */
	initializeUI(options: InitializeExtensionsOptions): Promise<void>;
	/** Refresh file-command discovery through the SDK without publishing a retired identity. */
	refreshCommands(): Promise<void>;
	/** Refresh this factory owner's credential-scoped catalog; control-only owners use the global enrollment view. */
	refreshModels(strategy: "online" | "offline"): Promise<void>;
	/** Join actual teardown and release scoped dependencies. Success does not certify transcript durability; observe dispose separately. */
	releaseResources(): Promise<void>;
	modelProfileWarning?: string;
}

/** The claim decision for a manager an embedding factory builds: its `owner` surface, else the process's. */
function embeddedOwnership(owner: { readonly surface: SessionOwnerSurface } | undefined): {
	readonly surface: SessionOwnerSurface;
} {
	return { surface: owner?.surface ?? sessionOwnerSurface() };
}

/** Public validation without exposing mutable schema definitions or granting write authority. */
export function validateEmbeddedConfigPatch(patch: Record<string, unknown>): Array<{ path: string; detail: string }> {
	return validateSettingPatch(patch);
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
		...sessionOptions
	} = options;
	const destination =
		"persist" in storage
			? undefined
			: "managed" in storage
				? SessionManager.managedDestination(options.cwd, options.agentDir)
				: storage.directory;
	// A manager this factory builds claims its session under the embedding's `owner` surface, as one
	// `createAgentSession` builds does; a held session throws `SessionHeldError` here, before any write.
	const ownership = embeddedOwnership(options.owner);
	const manager =
		"persist" in storage
			? SessionManager.inMemory(options.cwd)
			: (storage.manager ??
				(storage.file
					? await SessionManager.open(storage.file, destination, undefined, undefined, undefined, ownership)
					: SessionManager.create(options.cwd, destination, undefined, ownership)));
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
	const closeSettings = async (): Promise<void> => {
		try {
			await settings.close();
		} finally {
			releaseSettingsScope(settings);
		}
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
		const outcomes = await Promise.allSettled([registry?.dispose(), closeSettings()]);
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
			...(controlOnly
				? {
						extensions: [],
						disableExtensionDiscovery: true,
						skills: [],
						rules: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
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
			agentRegistry: new AgentRegistry(),
			sessionManager: manager,
		};
		// The factory reads the surface from the options object it is given.
		if (primaryControlSurface) setPrimaryControlSurface(factoryOptions, primaryControlSurface);
		// Mirror the factory's restore inputs before it runs: a reopened transcript with a saved
		// default model/chain keeps it (and any persisted profile) unless resume asks for the current default.
		const savedContext =
			!controlOnly &&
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
		let revisionIdentity = manager.getSessionIdentityGeneration();
		const ownsRevisionIdentity = () =>
			!controlOnly &&
			created.session.sessionManager === manager &&
			manager.getSessionIdentityGeneration() === revisionIdentity;
		// The native factory establishes the scoped discovery context before capability reads.
		if (!controlOnly && sessionOptions.slashCommands === undefined)
			created.session.setSlashCommands(await loadSlashCommands({ cwd: options.cwd }));
		let modelProfileWarning: string | undefined;
		const defaultProfile = settings.get("modelProfile.default");
		if (!controlOnly && defaultProfile && !restoresSavedDefault && !startupOwnsModel) {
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
			async branch(entryId: string): Promise<{ selectedText: string; cancelled: boolean }> {
				const session = created.session;
				if (!ownsRevisionIdentity() || session.sessionLifecycle.disposed)
					throw new SdkRevisionError("resource_gone");
				if (session.sessionLifecycle.transitioning) throw new SdkRevisionError("busy");
				const identity = revisionIdentity;
				const generation = session.sessionLifecycle.generation;
				const sessionId = session.sessionId;
				const agent = session.agent;
				const result = await session.branch(entryId);
				const lifecycle = session.sessionLifecycle;
				// Native branch commits one prepared identity and one lifecycle transition;
				// reject any intervening adoption instead of trusting its mutable current token.
				if (
					created.session !== session ||
					session.sessionManager !== manager ||
					session.agent !== agent ||
					lifecycle.disposed ||
					lifecycle.transitioning ||
					manager.getSessionIdentityGeneration() !== identity + (result.cancelled ? 0 : 1) ||
					lifecycle.generation !== generation + (result.cancelled ? 0 : 1) ||
					(result.cancelled ? session.sessionId !== sessionId : session.sessionId === sessionId)
				)
					throw new SdkRevisionError("resource_gone");
				// A failure (including post-commit failure) never reaches this renewal.
				if (!result.cancelled) revisionIdentity = identity + 1;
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
				initialization = Promise.resolve().then(() => {
					const current = created.session.sessionLifecycle;
					if (
						current.disposed ||
						current.transitioning ||
						current.generation !== generation ||
						created.session.extensionRunner !== runner
					)
						throw new Error("Session changed before extension initialization");
					return initializeExtensions(created.session, uiOptions);
				});
				return initialization;
			},
			async refreshCommands(): Promise<void> {
				if (controlOnly) throw new Error("Command discovery is unavailable for control-only sessions");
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
				if (controlOnly) await ownerRegistry.refresh(strategy);
				else await ownerRegistry.refresh(strategy, session.credentialSessionId);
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
			await manager.close();
			await releaseDependencies();
			throw error;
		}
		void result.session.dispose().catch(() => {});
		const failures: unknown[] = [error];
		try {
			await result.session.awaitDisposeCompletion();
		} catch (failure) {
			if (!result.session.canReleaseDependenciesAfterDisposeFailure(failure)) throw failure;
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
}

/** Read-only inventory; neither recovery nor writer admission is performed. */
export async function listEmbeddedProjectSessions(input: { cwd: string; agentDir: string; directory: string }) {
	const [managed, local] = await Promise.all([
		SessionManager.listManagedForResumePickerReadOnly(input.cwd, input.agentDir),
		SessionManager.listForResumePickerReadOnly(input.cwd, input.directory),
	]);
	return { managed, local };
}

/** Capture and copy through the SDK's strict immutable transcript boundary. */
export async function forkEmbeddedSession(
	input: { file: string; cwd: string; owner?: { readonly surface: SessionOwnerSurface } } & (
		| { directory: string }
		| { agentDir: string; managed: true }
	),
) {
	// The source is read in place and never claimed, so a session another process holds forks too;
	// the copy is claimed under the embedding's surface.
	const capture = SessionManager.captureTranscriptStrict(input.file);
	if (capture.kind !== "captured") throw new Error("Could not capture source transcript for fork");
	try {
		const destination =
			"managed" in input ? SessionManager.managedDestination(input.cwd, input.agentDir) : input.directory;
		const copied = await SessionManager.forkFromCaptured(
			capture.snapshot,
			input.cwd,
			destination,
			undefined,
			undefined,
			undefined,
			embeddedOwnership(input.owner),
		);
		if (copied.kind !== "forked") throw new Error("Could not create captured session fork");
		return copied.manager;
	} finally {
		capture.snapshot.close();
	}
}

/** Where a transcript stands on disk relative to one open session's copy of it. */
export interface EmbeddedTranscriptTail {
	/** Newest committed entry: where any surface that opens the transcript now lands. Null when empty. */
	committed: string | null;
	/**
	 * Newest committed entry this session holds. It equals `committed` until another process
	 * appends; after that it names this session's last known position in the file.
	 */
	held: string | null;
}

/** File identity a full tail read was taken against. */
interface TranscriptStamp {
	file: string;
	sessionId: string;
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}
/** The last full read per open session; a later check reuses it while the file's stamp is unchanged. */
const transcriptTails = new WeakMap<SessionManager, { stamp: TranscriptStamp; tail: EmbeddedTranscriptTail }>();

async function stampTranscript(file: string, sessionId: string): Promise<TranscriptStamp | undefined> {
	try {
		const stat = await fs.stat(file, { bigint: true });
		if (!stat.isFile()) return undefined;
		const { dev, ino, size, mtimeNs, ctimeNs } = stat;
		return { file, sessionId, dev, ino, size, mtimeNs, ctimeNs };
	} catch {
		return undefined;
	}
}

function sameStamp(left: TranscriptStamp, right: TranscriptStamp): boolean {
	return (
		left.file === right.file &&
		left.sessionId === right.sessionId &&
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

/**
 * A write in the same timestamp tick as a read can leave every stat field unchanged. A read
 * only vouches for later stamps once it began clearly after the file last changed: 10 ms on
 * filesystems with sub-millisecond timestamps, 2 s on coarse ones (whole-millisecond values).
 */
function readAfterSettled(stamp: TranscriptStamp, readStartedNs: bigint): boolean {
	const fine = stamp.ctimeNs % 1_000_000n !== 0n || stamp.mtimeNs % 1_000_000n !== 0n;
	const changed = stamp.ctimeNs > stamp.mtimeNs ? stamp.ctimeNs : stamp.mtimeNs;
	return readStartedNs - changed > (fine ? 10_000_000n : 2_000_000_000n);
}

/**
 * Read the committed transcript without touching the session's cursor, entries or writer state.
 * Undefined when nothing readable is published for this session: absent, unsupported, or a
 * different transcript identity at its path.
 *
 * A repeat check stats the file first and reuses the previous answer while the file's device,
 * inode, size, modification and change times are all unchanged and that answer held the tail.
 * Any write changes at least one of them, so the session's own writes and another process's
 * appends or rewrites (including a same-size rewrite that restores the modification time) are
 * read in full again.
 */
export async function readEmbeddedTranscriptTail(
	session: Pick<CreateAgentSessionResult["session"], "sessionManager">,
): Promise<EmbeddedTranscriptTail | undefined> {
	const manager = session.sessionManager;
	const file = manager.getSessionFile();
	const before = file ? await stampTranscript(file, manager.getSessionId()) : undefined;
	const cached = transcriptTails.get(manager);
	if (
		cached &&
		before &&
		sameStamp(cached.stamp, before) &&
		cached.tail.committed === cached.tail.held &&
		(cached.tail.held === null || manager.getEntry(cached.tail.held) !== undefined)
	)
		return { ...cached.tail };
	transcriptTails.delete(manager);
	const readStartedNs = BigInt(Date.now()) * 1_000_000n;
	const read = await manager.captureCommittedSnapshot();
	if (read.kind !== "snapshot" || read.snapshot.sessionId !== manager.getSessionId()) return undefined;
	const { entryIds } = read.snapshot;
	let held: string | null = null;
	for (let index = entryIds.length - 1; index >= 0 && held === null; index--)
		if (manager.getEntry(entryIds[index]!)) held = entryIds[index]!;
	const tail: EmbeddedTranscriptTail = { committed: entryIds.at(-1) ?? null, held };
	// Remember the read only when nothing changed the file while it ran.
	const after =
		before && read.snapshot.sessionFile === before.file
			? await stampTranscript(before.file, before.sessionId)
			: undefined;
	if (
		before &&
		after &&
		sameStamp(before, after) &&
		after.size === BigInt(read.snapshot.size) &&
		readAfterSettled(after, readStartedNs)
	)
		transcriptTails.set(manager, { stamp: after, tail: { ...tail } });
	return tail;
}

/** The conversation a transcript shows, read without opening a writer. */
export interface EmbeddedTranscriptHistory {
	/** Transcript identity from its header. */
	sessionId: string;
	/** Newest entry: where any surface that opens the transcript lands. Null when empty. */
	tail: string | null;
	/** The entry the messages lead to. */
	leafId: string | null;
	/** That branch's conversation, as an opened session would show it. */
	messages: AgentMessage[];
}

/**
 * Read a transcript's conversation for display without opening a session, taking a writer or
 * migrating the file. `leaf` selects a saved position: it is shown when `whenTail` is still the
 * newest entry, otherwise the newest entry is, exactly as reopening the transcript after another
 * surface appended would land. Without a recorded `whenTail` the position is shown unless it is a
 * strict ancestor of the newest entry (`isEmbeddedAncestor`), which means something was appended
 * after it. An unknown target also falls back to the newest entry. Undefined when the file is
 * absent, larger than a resumable transcript, or not a readable transcript.
 */
export async function readEmbeddedTranscriptHistory(
	file: string,
	leaf?: { entryId: string | null; whenTail?: string | null },
): Promise<EmbeddedTranscriptHistory | undefined> {
	let entries: FileEntry[];
	try {
		const stat = await fs.stat(file);
		if (!stat.isFile() || stat.size > RESUME_TRANSCRIPT_MAX_BYTES) return undefined;
		entries = parseSessionEntries(new TextDecoder("utf-8", { fatal: true }).decode(await Bun.file(file).bytes()));
	} catch {
		return undefined;
	}
	const header = entries[0];
	if (header?.type !== "session" || typeof header.id !== "string") return undefined;
	// Migration only shapes this in-memory copy; the file is never rewritten here.
	migrateSessionEntries(entries);
	const sessionEntries = entries.filter(
		(entry): entry is SessionEntry => entry.type !== "session" && typeof entry.id === "string",
	);
	const tail = sessionEntries.at(-1)?.id ?? null;
	const target = leaf?.entryId;
	const parents = new Map(sessionEntries.map(entry => [entry.id, entry.parentId]));
	const restore =
		leaf !== undefined &&
		(target === null || sessionEntries.some(entry => entry.id === target)) &&
		(leaf.whenTail === undefined
			? !isEmbeddedAncestor(entryId => parents.get(entryId), target ?? null, tail)
			: leaf.whenTail === tail);
	const leafId = restore ? (target ?? null) : tail;
	return {
		sessionId: header.id,
		tail,
		leafId,
		messages: buildSessionContext(sessionEntries, leafId, undefined, header.id).messages,
	};
}

/**
 * Whether `entryId` lies on the path from the root to `tail` without being `tail` itself; the
 * empty root (`null`) is an ancestor of every entry. `parentOf` answers an entry's parent id
 * (`undefined` for an unknown entry). A view saved before tails were recorded whose position is
 * a strict ancestor of today's tail was at what was then the end of the transcript, so what
 * follows it was appended later; a position on another branch was a deliberate choice.
 */
export function isEmbeddedAncestor(
	parentOf: (entryId: string) => string | null | undefined,
	entryId: string | null,
	tail: string | null,
): boolean {
	if (tail === null || entryId === tail) return false;
	if (entryId === null) return true;
	const seen = new Set<string>();
	for (let current = parentOf(tail); current; current = parentOf(current)) {
		if (current === entryId) return true;
		if (seen.has(current)) return false;
		seen.add(current);
	}
	return false;
}

/**
 * True once the store refused this session's write because another process changed the
 * transcript after this session read it. The refusal lasts for the session's lifetime: reopen
 * the transcript to continue.
 */
export function isEmbeddedAppendRefused(session: Pick<CreateAgentSessionResult["session"], "sessionManager">): boolean {
	return session.sessionManager.getAppendIdentityMismatch() !== undefined;
}

/**
 * True once a write of this session found the transcript changed after it wrote
 * (`ManagedCommittedMutationError`): the write may or may not have landed, and the session writes
 * nothing more. Reopen the transcript to continue; never send the write again on its own.
 */
export function isEmbeddedWriteUncertain(
	session: Pick<CreateAgentSessionResult["session"], "sessionManager">,
): boolean {
	return session.sessionManager.getLatchedPersistenceFailure() instanceof ManagedCommittedMutationError;
}

/**
 * The embedding must first release its writer and remove the durable catalog reference. The
 * transcript is claimed under `owner`'s surface for the delete, so one another process holds is
 * refused (an `Error` whose `cause` is the `SessionHeldError`) and left as it was.
 */
export async function deleteEmbeddedSession(
	file: string,
	options?: {
		managed?: true;
		owner?: { readonly surface: SessionOwnerSurface };
		/** Refuse to unlink unless the transcript header still names this SDK session id. */
		expectedSessionId?: string;
	},
): Promise<void> {
	const ownership = embeddedOwnership(options?.owner);
	if (!options?.managed) return SessionManager.deleteExplicitCandidate(file, ownership, options?.expectedSessionId);
	if (await Bun.file(file).exists()) {
		// The managed delete removes transcript, artifacts, and sidecars inside its verified
		// transaction; a post-delete pathname cleanup could unlink a newly reopened transcript.
		await SessionManager.deleteManagedCandidate(file, ownership, options?.expectedSessionId);
		return;
	}
	await new FileSessionStorage().deleteSessionArtifacts(file);
}

/** Process-entrypoint cleanup, run by the shared postmortem handler that owns signal exit status. */
export function registerEmbeddedProcessCleanup(name: string, cleanup: () => Promise<void>): () => void {
	return postmortem.register(name, cleanup);
}
