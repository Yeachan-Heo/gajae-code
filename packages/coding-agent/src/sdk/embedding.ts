import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import { isRecord, pathIdentityKey } from "@gajae-code/utils";
import { releaseSettingsScope } from "../capability";
import { createRegistrySelectorIndex, ModelRegistry, registrySelectorResolvesToModel } from "../config/model-registry";
import { normalizeModelSelectorValue } from "../config/model-selector-value";
import { Settings } from "../config/settings";
import { loadSlashCommands } from "../extensibility/slash-commands";
import { initializeLocalRoot } from "../internal-urls";
import { type InitializeExtensionsOptions, initializeExtensions } from "../modes/runtime-init";
import { AgentRegistry } from "../registry/agent-registry";
import { inspectSessionSchema } from "../session/internal/bounded-transcript";
import { type PrimaryControlSurface, setPrimaryControlSurface } from "../session/primary-control-surface";
import {
	buildSessionContext,
	type FileEntry,
	type ForkPublication,
	migrateSessionEntries,
	RESUME_TRANSCRIPT_MAX_BYTES,
	type RestartSeedProjectionPolicy,
	type SessionEntry,
	SessionManager,
} from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import { FileSessionStorage } from "../session/session-storage";
import { createSdkPreferenceControls } from "./preference-controls";
import {
	type EmbeddedRevisionInput,
	type EmbeddedRevisionOptions,
	reviseSession,
	SdkRevisionError,
	type SdkRevisionResult,
} from "./revision-controls";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "./session";
import { parseStoredSessionEntriesStrict } from "./session-readonly/format";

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
		const defaultProfile = settings.get("modelProfile.default");
		let pendingProfile = !controlOnly && !!defaultProfile && !restoresSavedDefault && !startupOwnsModel;
		const applyDefaultProfile = async (): Promise<string | undefined> => {
			if (!pendingProfile || !defaultProfile) return undefined;
			pendingProfile = false;
			const controls = createSdkPreferenceControls(created.session);
			try {
				const outcome = await controls.selectProfile({ name: defaultProfile, scope: "session" });
				if (!outcome.applied)
					return `Could not apply the default model profile (${defaultProfile}). Choose a model in settings.`;
			} catch (error) {
				return `Could not apply the default model profile (${defaultProfile}): ${String(error).slice(0, 300)}`;
			} finally {
				controls.dispose();
			}
			return undefined;
		};
		const modelProfileWarning = branchPending ? undefined : await applyDefaultProfile();
		let initializedRunner: CreateAgentSessionResult["session"]["extensionRunner"];
		let initialization: Promise<void> | undefined;
		let releasing: Promise<void> | undefined;
		// Extend the actual result so lazy factory resource getters retain their exact ownership.
		return Object.assign(created, {
			...(modelProfileWarning ? { modelProfileWarning } : {}),
			...(branchPending && pendingProfile
				? {
						applyPublishedForkProfile: async () => {
							if (
								!ownsRevisionIdentity() ||
								created.session.sessionLifecycle.disposed ||
								created.session.sessionLifecycle.transitioning
							)
								throw new SdkRevisionError("resource_gone");
							return applyDefaultProfile();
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

/** Read-only previews may traverse unknown entry kinds without displaying their contents. */
export interface EmbeddedTranscriptReadOptions {
	unknownEntries?: "topology";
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
	/** An unsupported entry was observed. Matching tail IDs do not imply the writer can resume. */
	unknownEntries?: true;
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
 * This compares the filesystem's timestamps with this process's wall clock, so a lagging
 * filesystem clock makes the cache best-effort rather than a strict freshness guarantee.
 */
function readAfterSettled(stamp: TranscriptStamp, readStartedNs: bigint): boolean {
	const fine = stamp.ctimeNs % 1_000_000n !== 0n || stamp.mtimeNs % 1_000_000n !== 0n;
	const changed = stamp.ctimeNs > stamp.mtimeNs ? stamp.ctimeNs : stamp.mtimeNs;
	return readStartedNs - changed > (fine ? 10_000_000n : 2_000_000_000n);
}

interface BoundedTranscriptRead {
	bytes: Uint8Array;
	dev: bigint;
	ino: bigint;
	size: number;
	mtimeNs: bigint;
	ctimeNs: bigint;
}

function isValidTranscriptId(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function validatedSessionEntries(entries: FileEntry[]): SessionEntry[] | undefined {
	const seenIds = new Set<string>();
	const sessionEntries: SessionEntry[] = [];
	for (let index = 1; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type === "session" || !isValidTranscriptId(entry.id) || seenIds.has(entry.id)) return undefined;
		seenIds.add(entry.id);
		sessionEntries.push(entry);
	}
	return sessionEntries;
}

/**
 * Read a transcript from one nonblocking descriptor, bounded before allocation and during reads.
 * A FIFO, device, oversized file, or file that changes while it is read yields undefined.
 */
async function readBoundedTranscript(file: string): Promise<BoundedTranscriptRead | undefined> {
	let handle: fs.FileHandle | undefined;
	try {
		const flags = fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : (fsConstants.O_NONBLOCK ?? 0));
		handle = await fs.open(file, flags);
		const before = await handle.stat({ bigint: true });
		if (!before.isFile() || before.size > BigInt(RESUME_TRANSCRIPT_MAX_BYTES)) return undefined;
		const size = Number(before.size);
		const bytes = Buffer.allocUnsafe(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
			if (bytesRead === 0) return undefined;
			offset += bytesRead;
		}
		const after = await handle.stat({ bigint: true });
		if (
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeNs !== before.mtimeNs ||
			after.ctimeNs !== before.ctimeNs
		)
			return undefined;
		return { bytes, dev: before.dev, ino: before.ino, size, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs };
	} catch {
		return undefined;
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
}

/**
 * Read the committed transcript without touching the session's cursor, entries or writer state.
 * Undefined when nothing readable is published for this session: absent, unsupported, larger
 * than the eager-read cap, a v1 transcript (whose persisted entries have no stable ids), or a
 * different transcript identity at its path.
 *
 * A repeat check stats the file first and reuses the previous answer while the file's device,
 * inode, size, modification and change times are all unchanged and that answer held the tail.
 * This is a best-effort optimization: a write in the same filesystem timestamp tick as the
 * read, or a filesystem clock that lags this process, can leave every stat field equal, so a
 * repeat check may keep the previous tail until a later stat change. Normal appends and
 * rewrites, including a same-size rewrite that restores the modification time, change the
 * change time and are read again within the cap.
 */
export async function readEmbeddedTranscriptTail(
	session: Pick<CreateAgentSessionResult["session"], "sessionManager">,
	options?: EmbeddedTranscriptReadOptions,
): Promise<EmbeddedTranscriptTail | undefined> {
	const manager = session.sessionManager;
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	const generation = manager.getSessionIdentityGeneration();
	const current = () =>
		session.sessionManager === manager &&
		manager.getSessionIdentityGeneration() === generation &&
		manager.getSessionId() === sessionId &&
		manager.getSessionFile() === file;
	const before = file ? await stampTranscript(file, sessionId) : undefined;
	if (!current()) return undefined;
	if (before && before.size > BigInt(RESUME_TRANSCRIPT_MAX_BYTES)) {
		transcriptTails.delete(manager);
		return undefined;
	}
	const cached = transcriptTails.get(manager);
	if (
		cached &&
		before &&
		sameStamp(cached.stamp, before) &&
		cached.tail.committed === cached.tail.held &&
		(cached.tail.held === null || manager.lastHeldEntryId([cached.tail.held]) !== null)
	)
		return { ...cached.tail };
	transcriptTails.delete(manager);
	if (!file) return undefined;
	const readStartedNs = BigInt(Date.now()) * 1_000_000n;
	const read = await readBoundedTranscript(file);
	if (!read || !current()) return undefined;
	let entries: FileEntry[];
	try {
		entries = parseStoredSessionEntriesStrict<FileEntry>(
			new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
		);
	} catch {
		return undefined;
	}
	const header = entries[0];
	if (header?.type !== "session" || !isValidTranscriptId(header.id) || header.id !== sessionId) return undefined;
	if (header.version === undefined || header.version < 2) return undefined;
	const schema = inspectSessionSchema(entries);
	if (!schema || (schema === "unknown" && options?.unknownEntries !== "topology")) return undefined;
	const sessionEntries = validatedSessionEntries(entries);
	if (!sessionEntries) return undefined;
	const entryIds = sessionEntries.map(entry => entry.id);
	const held = manager.lastHeldEntryId(entryIds);
	const tail: EmbeddedTranscriptTail = { committed: entryIds.at(-1) ?? null, held };
	// Never serve a topology-only result to a subsequent strict reader.
	if (schema === "unknown") return { ...tail, unknownEntries: true };
	const after: TranscriptStamp = {
		file,
		sessionId,
		dev: read.dev,
		ino: read.ino,
		size: BigInt(read.size),
		mtimeNs: read.mtimeNs,
		ctimeNs: read.ctimeNs,
	};
	if (readAfterSettled(after, readStartedNs)) transcriptTails.set(manager, { stamp: after, tail: { ...tail } });
	return tail;
}

export type { RestartSeedProjectionPolicy } from "../session/session-manager";

/** The conversation a transcript shows, read without opening a writer. */
export interface EmbeddedTranscriptHistory {
	/** Transcript identity from its header. */
	sessionId: string;
	/** Newest entry: where any surface that opens the transcript lands. Null when empty. */
	tail: string | null;
	/** The entry the messages lead to. */
	leafId: string | null;
	/** The transcript contains unrecognized entry kinds whose payloads were not projected. */
	unknownEntries?: true;
	/** Present only when the selected conversation omitted a reserved restart seed, verified or not. */
	restartSeedOmitted?: true;
	/** That branch's conversation, excluding restart seeds not verified under the supplied policy. */
	messages: AgentMessage[];
}

/**
 * Read a transcript's conversation for display without opening a session, taking a writer or
 * migrating the file. `leaf` selects a saved position: it is shown when `whenTail` is still the
 * newest entry, otherwise the newest entry is, exactly as reopening the transcript after another
 * surface appended would land. Without a recorded `whenTail` the position is shown unless it is a
 * strict ancestor of the newest entry (`isEmbeddedAncestor`), which means something was appended
 * after it. An unknown target also falls back to the newest entry. Undefined when the file is
 * absent, larger than a resumable transcript, a v1 transcript (its entry ids are not stable),
 * malformed (such as a message entry without a message), or not a readable transcript.
 * The size cap is enforced on one opened descriptor rather than on a separate path stat.
 * Message bodies are returned as stored, without hydrating blob references. Fresh-audit restart
 * seeds require an explicit trusted absolute agentDir and mask (undefined when disabled).
 * Seeds failing receipt or masking checks are omitted.
 */
export async function readEmbeddedTranscriptHistory(
	file: string,
	leaf?: { entryId: string | null; whenTail?: string | null },
	restartSeedPolicy?: RestartSeedProjectionPolicy,
	options?: EmbeddedTranscriptReadOptions,
): Promise<EmbeddedTranscriptHistory | undefined> {
	try {
		const read = await readBoundedTranscript(file);
		if (!read) return undefined;
		const entries = parseStoredSessionEntriesStrict<FileEntry>(
			new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
		);
		return projectHistory(entries, leaf, restartSeedPolicy, options);
	} catch {
		return undefined;
	}
}

function isTextBlock(block: Record<string, unknown>): boolean {
	return block.type === "text" && typeof block.text === "string";
}

function isImageBlock(block: Record<string, unknown>): boolean {
	return block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
}

function isUserBlocks(value: unknown): boolean {
	return Array.isArray(value) && value.every(block => isRecord(block) && (isTextBlock(block) || isImageBlock(block)));
}

function isUserContent(value: unknown): boolean {
	return typeof value === "string" || isUserBlocks(value);
}

function isAssistantBlock(value: unknown): boolean {
	if (!isRecord(value)) return false;
	switch (value.type) {
		case "text":
			return isTextBlock(value);
		case "thinking":
			return typeof value.thinking === "string";
		case "redactedThinking":
			return typeof value.data === "string";
		case "toolCall":
			return typeof value.id === "string" && typeof value.name === "string" && isRecord(value.arguments);
		default:
			return false;
	}
}

function hasUsageBuckets(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && ["input", "output", "cacheRead", "cacheWrite"].every(key => Number.isFinite(value[key]));
}

function isValidTranscriptMessage(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (typeof value.role !== "string" || !Number.isFinite(value.timestamp)) return false;
	switch (value.role) {
		case "user":
		case "developer":
			return isUserContent(value.content);
		case "assistant":
			return (
				typeof value.api === "string" &&
				typeof value.provider === "string" &&
				typeof value.model === "string" &&
				typeof value.stopReason === "string" &&
				["stop", "length", "toolUse", "error", "aborted"].includes(value.stopReason) &&
				hasUsageBuckets(value.usage) &&
				Number.isFinite(value.usage.totalTokens) &&
				hasUsageBuckets(value.usage.cost) &&
				Number.isFinite(value.usage.cost.total) &&
				Array.isArray(value.content) &&
				value.content.every(isAssistantBlock)
			);
		case "toolResult":
			return (
				typeof value.toolCallId === "string" &&
				typeof value.toolName === "string" &&
				typeof value.isError === "boolean" &&
				isUserBlocks(value.content)
			);
		case "custom":
		case "hookMessage":
			return (
				typeof value.customType === "string" && typeof value.display === "boolean" && isUserContent(value.content)
			);
		case "bashExecution":
		case "pythonExecution":
			return (
				typeof (value.role === "bashExecution" ? value.command : value.code) === "string" &&
				typeof value.output === "string" &&
				(value.exitCode === undefined || typeof value.exitCode === "number") &&
				typeof value.cancelled === "boolean" &&
				typeof value.truncated === "boolean"
			);
		case "branchSummary":
			return typeof value.summary === "string" && typeof value.fromId === "string";
		case "compactionSummary":
			return typeof value.summary === "string" && typeof value.tokensBefore === "number";
		case "fileMention":
			return (
				Array.isArray(value.files) &&
				value.files.every(
					file => isRecord(file) && typeof file.path === "string" && typeof file.content === "string",
				)
			);
		default:
			// Apps may extend AgentMessage with custom roles through declaration merging.
			return true;
	}
}

function projectHistory(
	entries: FileEntry[],
	leaf?: { entryId: string | null; whenTail?: string | null },
	restartSeedPolicy?: RestartSeedProjectionPolicy,
	options?: EmbeddedTranscriptReadOptions,
): EmbeddedTranscriptHistory | undefined {
	const header = entries[0];
	if (header?.type !== "session" || !isValidTranscriptId(header.id)) return undefined;
	// v1 transcripts have no stable entry ids: migration would mint fresh ids on every read.
	if (header.version === undefined || header.version < 2) return undefined;
	for (const entry of entries) {
		if (entry.type === "message" && !isValidTranscriptMessage(entry.message)) return undefined;
		if (entry.type === "custom_message" && !isUserContent(entry.content)) return undefined;
	}
	const sessionEntries = validatedSessionEntries(entries);
	if (!sessionEntries) return undefined;
	// Migration only shapes this in-memory copy; the file is never rewritten here.
	migrateSessionEntries(entries);
	const schema = inspectSessionSchema(entries);
	if (!schema || (schema === "unknown" && options?.unknownEntries !== "topology")) return undefined;
	const tail = sessionEntries.at(-1)?.id ?? null;
	const target = leaf?.entryId;
	const parents = new Map(sessionEntries.map(entry => [entry.id, entry.parentId]));
	const restore =
		leaf !== undefined &&
		(target === null || (target !== undefined && parents.has(target))) &&
		(leaf.whenTail === undefined
			? !isEmbeddedAncestor(entryId => parents.get(entryId), target ?? null, tail)
			: leaf.whenTail === tail);
	const leafId = restore ? (target ?? null) : tail;
	// The shared projector tolerates truncated branches. A preview must reach a real
	// root; with unique IDs, more hops than entries proves a cycle.
	let current = leafId;
	for (let remaining = parents.size; current !== null; remaining--) {
		const parent = parents.get(current);
		if (remaining === 0 || parent === undefined) return undefined;
		current = parent;
	}
	const context = buildSessionContext(sessionEntries, leafId, undefined, header.id, undefined, restartSeedPolicy);
	return {
		sessionId: header.id,
		tail,
		leafId,
		messages: context.messages,
		...(schema === "unknown" ? { unknownEntries: true as const } : {}),
		...(context.restartSeedOmitted ? { restartSeedOmitted: true as const } : {}),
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
	const { sessionManager } = session;
	return sessionManager.getAppendIdentityMismatch() !== undefined && !sessionManager.hasUncertainTranscriptWrite();
}

/**
 * True once a write failed in a way that may still have taken effect. Reopen the transcript and
 * reconcile before retrying. A preparation failure can disable later writes without ever
 * reaching the store. Neither that nor an append identity refusal implies a possible write.
 */
export function isEmbeddedWriteUncertain(
	session: Pick<CreateAgentSessionResult["session"], "sessionManager">,
): boolean {
	return session.sessionManager.hasUncertainTranscriptWrite();
}

export type { ForkPublication };

/** Roll back an unpublished fork only after release and durable catalog rollback. */
export async function deleteEmbeddedFork(
	publication: ForkPublication,
	owner: { readonly surface: SessionOwnerSurface },
): Promise<void> {
	const { file, sessionId, identity } = publication;
	if (!sessionId || !identity) throw new Error("Missing fork publication evidence");
	const ownership = embeddedOwnership(owner);
	if (publication.managed) return SessionManager.deleteManagedCandidate(file, ownership, sessionId, { ...identity });
	return SessionManager.deleteExplicitCandidate(file, ownership, sessionId, { ...identity });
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
