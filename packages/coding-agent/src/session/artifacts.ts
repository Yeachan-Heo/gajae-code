/**
 * Session-scoped artifact storage for truncated tool outputs.
 *
 * Artifacts are stored in a directory alongside the session file,
 * accessible via artifact:// URLs.
 */

import { createHash, randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { NativeDirectoryTreeEntry, NativeDirectoryTreeSnapshot } from "@gajae-code/natives";
import * as piNatives from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import {
	canonicalDeviceId,
	canonicalFileId,
	MANAGED_ARTIFACT_MAX_FILE_BYTES,
	type ManagedFileSnapshot,
} from "../sdk/session-readonly/inspection";
import type { SessionStorageStat } from "../sdk/session-readonly/storage";
import type { EvictedToolOutputHandle } from "../tools/output-meta";
import { artifactFileId, findArtifactFilename } from "./artifact-filename";
import {
	type ArtifactLookupAccess,
	captureLookupRootStamp,
	type LegacyArtifactBuildEntry,
	type LegacyArtifactEntry,
	LegacyArtifactMap,
	type LookupClaimRead,
	type LookupRootStamp,
	MAX_ARTIFACT_CLAIM_BYTES,
	MAX_ARTIFACT_FILENAME_BYTES,
	type ParsedArtifactClaim,
	parseArtifactClaimBytes,
	resolveArtifactById,
	sameLookupRootStamp,
} from "./internal/artifact-lookup";
import {
	type ArtifactNamespaceBinding,
	type ArtifactNamespaceManagerLease,
	assertNoArtifactIssuance,
	checkLegacyArtifactWriter,
	checkLegacyArtifactWriterSync,
	openArtifactNamespaceManagerLease,
} from "./internal/artifact-namespace";
import {
	bindArtifactRoot,
	type ExplicitArtifactRead,
	openVerifiedArtifact,
	openVerifiedArtifactById,
} from "./internal/artifact-reader";
import {
	assertManagedDirectoryRoot,
	ensureManagedDirectory,
	type ManagedDirectoryRoot,
	ManagedSessionDescendantStore,
	ManagedTreeMoveOutcomeError,
	managedDirectoryRoot,
	managedDirectoryRootFromStat,
	publishManagedFileNoReplace,
	publishManagedFileNoReplaceSync,
	removePublishedFileExpected,
	replaceManagedFileSync,
	UnreceiptedPublicationError,
} from "./internal/managed-session-storage";
import { classifyNativePublishOutcome, mayCleanCurrentStaging } from "./internal/native-publish-outcome";
import { writeExplicitOwnerOnlyTextSync } from "./session-storage";
import { DEFAULT_ARTIFACT_MAX_BYTES, truncateHeadBytes } from "./streaming-output";

export interface ManagedOutputGeneration {
	outputFilename: string;
	metadataFilename: string;
	outputSizeBytes: number;
	outputSha256: string;
	metadataSizeBytes: number;
	metadataSha256: string;
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

// A displaced writer can still be between creating its private file and
// checking the final publication fence. Such files are never attempt payloads.
function assertAttemptFilename(name: string): void {
	assertNoArtifactIssuance(name);
	if (/^\..+\.[0-9a-f-]{36}\.(?:replacement|staging)$/.test(name) || /^\.gjc-publish-\d+-[0-9a-f-]{36}$/.test(name))
		throw new Error("unsafe_staged_artifact");
}

function assertNoPendingAttemptWrites(tree: NativeDirectoryTreeSnapshot): void {
	for (const { relativePath } of tree.entries) assertAttemptFilename(relativePath);
}

function isSafeFilename(filename: string): boolean {
	return typeof filename === "string" && /^[a-zA-Z0-9_.-]+$/.test(filename);
}

const ARTIFACT_CLAIM_PREFIX = ".artifact-id-";
// publishManagedFileNoReplace stages a plain leaf as `.${basename}.${uuid}.staging`.
const PLAIN_PUBLICATION_STAGING_FILENAME_EXTRA_BYTES = 1 + 1 + 36 + ".staging".length;
const FILESYSTEM_PATH_MAX_BYTES = process.platform === "win32" ? 260 : process.platform === "darwin" ? 1024 : 4096;

function claimFilenameTooLong(id: string): boolean {
	return Buffer.byteLength(`${ARTIFACT_CLAIM_PREFIX}${id}`, "utf8") > MAX_ARTIFACT_FILENAME_BYTES;
}

function observedAllocationId(name: string): number | null {
	const match = artifactFileId(name) ?? /^\.artifact-id-(\d+)$/.exec(name)?.[1];
	if (!match) return -1;
	const id = Number(match);
	return Number.isSafeInteger(id) ? id : null;
}

// An ordinary directory can contain a link to an issued marker or payload.
// In-place replacement must not truncate the target of either kind of link.
async function checkExplicitReplacement(filename: string): Promise<void> {
	const entry = await fs.lstat(filename).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("unsafe_artifact_link");
}

function isNamespaceReservedFilename(filename: string): boolean {
	return /^(?:[+-]?\d+(?:\.|$)|\.artifact-id(?:-|$))/.test(filename);
}

function assertNamespaceNamedArtifactAllowed(filename: string): void {
	if (isNamespaceReservedFilename(filename)) throw new Error("artifact_namespace_reserved_name");
}

function snapshotArtifactMapping(mapping: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
	const snapshot = new Map(mapping);
	const reject = () => {
		throw new Error("Artifact ID map is immutable");
	};
	Object.defineProperties(snapshot, {
		set: { value: reject },
		delete: { value: reject },
		clear: { value: reject },
	});
	return Object.freeze(snapshot);
}

const MAX_ATTEMPT_ID_LENGTH = 128;
// Allow races with other writers, but never spin indefinitely on a busy ID namespace.
const MAX_ID_CLAIM_ATTEMPTS = 64;

function assertSafeAttemptId(attemptId: string): void {
	if (
		typeof attemptId !== "string" ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(attemptId) ||
		attemptId.length > MAX_ATTEMPT_ID_LENGTH
	)
		throw new Error("Unsafe artifact attempt id");
}

function parseManagedOutputGeneration(value: Uint8Array, outputFilenamePrefix: string): ManagedOutputGeneration | null {
	try {
		const parsed = JSON.parse(Buffer.from(value).toString("utf8")) as Partial<ManagedOutputGeneration>;
		if (
			typeof parsed.outputFilename !== "string" ||
			typeof parsed.metadataFilename !== "string" ||
			typeof parsed.outputSizeBytes !== "number" ||
			typeof parsed.outputSha256 !== "string" ||
			typeof parsed.metadataSizeBytes !== "number" ||
			typeof parsed.metadataSha256 !== "string" ||
			!isSafeFilename(parsed.outputFilename) ||
			!isSafeFilename(parsed.metadataFilename) ||
			!parsed.outputFilename.startsWith(`${outputFilenamePrefix}.`) ||
			!parsed.outputFilename.endsWith(".output") ||
			parsed.metadataFilename !== `${parsed.outputFilename}.meta.json`
		)
			return null;
		return parsed as ManagedOutputGeneration;
	} catch {
		return null;
	}
}

function sameGeneration(left: ManagedOutputGeneration, right: ManagedOutputGeneration): boolean {
	return left.outputFilename === right.outputFilename && left.metadataFilename === right.metadataFilename;
}

function normalizeByteRange(size: number, range: ArtifactByteRange): { start: number; endExclusive: number } {
	const start = Math.max(0, Math.min(size, range.start ?? 0));
	const endExclusive = Math.max(start, Math.min(size, range.endExclusive ?? size));
	const normalizedStart = Number.isNaN(start) ? 0 : Math.trunc(start);
	const normalizedEnd = Number.isNaN(endExclusive) ? 0 : Math.trunc(endExclusive);
	return {
		start: normalizedStart,
		endExclusive: Math.max(normalizedStart, normalizedEnd),
	};
}

const ARTIFACT_STREAM_CHUNK_BYTES = 64 * 1024;
const ARTIFACT_RANGE_READ_CHUNK_BYTES = 64 * 1024 * 1024;
type AttemptStagingCleanupClassification = { kind: "authorized_quarantine" } | { kind: "failure"; error: unknown };

function classifyAttemptStagingCleanupFailure(error: unknown): AttemptStagingCleanupClassification {
	return error instanceof Error && error.message === "cleanup_pending"
		? { kind: "authorized_quarantine" }
		: { kind: "failure", error };
}
export interface ArtifactSaveOptions {
	maxBytes?: number;
	/** Re-proves the publishing owner before each write boundary. */
	assertOwner?: () => void;
}

export type ArtifactPublishOutcome =
	| { outcome: "saved"; handle: EvictedToolOutputHandle; rollback: () => Promise<boolean> }
	| { outcome: "incomplete"; bytes: number; maxBytes: number }
	| { outcome: "unavailable"; diagnostic: string }
	| { outcome: "failed"; diagnostic: string };

export interface ArtifactPublishOptions {
	/** Disable persistence explicitly; this fails closed without writing. */
	persist?: boolean;
	maxBytes?: number;
	toolType?: string;
}

interface AttemptPublication {
	filename: string;
	identity: ManagedFileSnapshot["identity"];
}

interface StoreArtifactCapture {
	store: ManagedSessionDescendantStore;
	filename: string;
	size: number;
	expectedDescriptor: SessionStorageStat;
}

export interface ArtifactByteRange {
	start?: number;
	endExclusive?: number;
}

/**
 * Manages artifact storage for a session.
 *
 * Artifacts are stored with sequential IDs in the session's artifact directory.
 * The directory is created lazily on first write.
 *
 * Subagents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * subagent tree shares one ID space and one directory.
 */
export class ArtifactManager {
	#nextId = 0;
	#allocationOutOfRange = false;
	#outOfRangeNames: string[] = [];
	readonly #dir: string;
	readonly #store: ManagedSessionDescendantStore | undefined;
	#namespaceReservation: ArtifactNamespaceManagerLease | undefined;
	readonly #namespaceToolTypes = new Map<string, string>();
	readonly #namespacePublishRights = new Set<string>();
	readonly #activeStagings = new Set<ArtifactManager>();
	#stagingReleased = false;
	#dirCreated = false;
	#scan: Promise<void> | undefined;
	#legacyArtifacts: LegacyArtifactMap | undefined;
	#lookupRootStamp: LookupRootStamp | undefined;
	#ownRootStamp: LookupRootStamp | undefined;
	#lookupExternalRootChange = false;
	#lookupExternalRootChangeRevision = 0;
	#initializedComplete = false;
	readonly #attemptId: string | undefined;
	readonly #allocatedIds = new Set<string>();
	readonly #allocatedFilenames = new Map<string, string>();
	readonly #savedFiles = new Map<string, { size: number; digest: string }>();
	#activeWrites = 0;
	#issuedPathRoot?: ManagedDirectoryRoot;
	readonly #publishingAttempts = new Map<string, ArtifactManager>();
	readonly #reservations = new WeakMap<ArtifactManager, AttemptPublication[]>();
	#stagingParent: ArtifactManager | undefined;
	#retirement?: Promise<void>;
	readonly #stagingParentStore: ManagedSessionDescendantStore | undefined;
	readonly #stagingRelativePath: string | undefined;

	/**
	 * Offline only. Open the real manager over a verified namespace binding from a
	 * trusted owner. This is the only path that enables durable reserved IDs;
	 * ordinary construction never accepts a reservation handle.
	 */
	static openNamespaceManager(
		parent: ManagedSessionDescendantStore,
		binding: ArtifactNamespaceBinding,
	): ArtifactManager {
		const lease = openArtifactNamespaceManagerLease(parent, binding);
		try {
			const manager = new ArtifactManager(lease.payload);
			manager.#namespaceReservation = lease;
			manager.#dirCreated = true;
			return manager;
		} catch (error) {
			lease.close();
			throw error;
		}
	}

	/**
	 * @param dir Directory that will hold artifact files. Created lazily on first save.
	 */
	constructor(
		target: string | ManagedSessionDescendantStore,
		options?: {
			readonly attemptId?: string;
			readonly stagingParentStore?: ManagedSessionDescendantStore;
			readonly stagingRelativePath?: string;
		},
	) {
		this.#store = typeof target === "string" ? undefined : target;
		// Bind the parent to the same working directory as its attempts, including rollback.
		this.#dir = typeof target === "string" ? path.resolve(target) : target.dir;
		this.#attemptId = options?.attemptId;
		this.#stagingParentStore = options?.stagingParentStore;
		this.#stagingRelativePath = options?.stagingRelativePath;
	}

	/**
	 * Artifact directory path.
	 * Directory may not exist until first artifact is saved.
	 */
	get dir(): string {
		return this.#dir;
	}

	getManagedRootAuthority() {
		return this.#store?.rootAuthority;
	}

	getManagedSubtreeRootAuthority() {
		return this.#store?.subtreeRootAuthority;
	}

	getManagedStore(): ManagedSessionDescendantStore | undefined {
		// A namespace-bound manager (and its staging children) owns retained payload
		// authority; never hand out a writable handle that bypasses validation and
		// one-time publication rights.
		return this.#isNamespaceScoped() ? undefined : this.#store;
	}

	assertManagedBinding(): void {
		this.#assertNamespace();
		this.#store?.assertBound();
	}

	/** Release an offline manager without deleting evidence, even if the generation is lost. */
	close(): void {
		if (!this.#isNamespaceScoped()) throw new Error("artifact_manager_close_unsupported");
		if (this.#activeWrites || this.#activeStagings.size) throw new Error("artifact_namespace_staging_active");
		if (this.#namespaceReservation) {
			this.#namespaceReservation.close();
			return;
		}
		const parent = this.#stagingParent;
		if (!parent) throw new Error("artifact_manager_close_unsupported");
		if (parent.#activeStagings.has(this)) {
			if (this.#isPublishing() || this.#retirement) throw new Error("artifact_namespace_staging_active");
			this.#stagingReleased = true;
			this.#store?.close();
			parent.#activeStagings.delete(this);
		}
	}

	#assertPathRoot(directory = this.#dir): void {
		if (!this.#issuedPathRoot) return;
		const current = fsSync.lstatSync(directory, { bigint: true });
		if (
			!current.isDirectory() ||
			canonicalDeviceId(current.dev) !== this.#issuedPathRoot.dev ||
			canonicalFileId(current.ino) !== this.#issuedPathRoot.ino
		)
			throw new Error("artifact_staging_root_changed");
	}

	#isPublishing(): boolean {
		return (
			!!this.#attemptId &&
			!!this.#stagingParent &&
			this.#stagingParent.#publishingAttempts.get(this.#attemptId) === this
		);
	}

	#beginWrite(): Disposable | undefined {
		this.#assertNamespace();
		if (!this.#stagingParent && !this.#namespaceReservation) return;
		if (this.#retirement) throw new Error("artifact_attempt_retired");
		if (this.#isPublishing()) throw new Error("artifact_attempt_already_claimed");
		this.#assertPathRoot();
		this.#activeWrites++;
		return {
			[Symbol.dispose]: () => {
				this.#activeWrites--;
			},
		};
	}

	#isNamespaceScoped(): boolean {
		if (this.#namespaceReservation !== undefined) return true;
		return this.#stagingParent ? this.#stagingParent.#isNamespaceScoped() : false;
	}

	#assertNamespace(): void {
		if (this.#stagingReleased) throw new Error("artifact_attempt_retired");
		this.#namespaceReservation?.assertValid();
		if (this.#stagingParent) this.#stagingParent.#assertNamespace();
	}

	#publicationBytes(bytes: Uint8Array): Uint8Array {
		if (!this.#isNamespaceScoped()) return bytes;
		if (!(bytes instanceof Uint8Array)) throw new Error("invalid_artifact_bytes");
		// Do not pass caller-controlled getters or shared views to a retained mutation.
		return new Uint8Array(bytes);
	}

	#grantNamespacePublishRight(id: string): void {
		if (this.#isNamespaceScoped()) this.#namespacePublishRights.add(id);
	}

	#trackNamespaceToolType(id: string, toolType: string, consumeRight = false): void {
		if (!this.#isNamespaceScoped()) return;
		if (typeof toolType !== "string" || !/^[a-zA-Z0-9_-]+$/.test(toolType))
			throw new Error("Unsafe artifact tool type");
		const existing = this.#namespaceToolTypes.get(id);
		if (existing !== undefined && existing !== toolType) throw new Error("artifact_id_tool_type_conflict");
		if (consumeRight && !this.#namespacePublishRights.delete(id)) throw new Error("artifact_publish_right_consumed");
		this.#namespaceToolTypes.set(id, toolType);
	}

	async #ensureDir(names?: readonly string[]): Promise<void> {
		if (this.#retirement) throw new Error("artifact_attempt_retired");
		this.#assertNamespace();
		if (this.#namespaceReservation) {
			return;
		}
		if (!this.#isNamespaceScoped()) await checkLegacyArtifactWriter(this.#dir, !!this.#store, names);
		if (!this.#dirCreated) {
			if (this.#store) this.#store.ensureDirectory();
			else ensureManagedDirectory(this.#dir);
			this.#dirCreated = true;
		}
		// Memoized: concurrent first writers must not each rescan and restart the
		// ID counter at the same value, which would collide on publish.
		if (!this.#initializedComplete) {
			await this.#refreshExistingIds();
			this.#assertNamespace();
		}
		if (this.#allocationOutOfRange) {
			if (this.#outOfRangeStillPresent()) throw new Error("artifact_id_out_of_range");
			await this.#refreshExistingIds();
			this.#assertNamespace();
			if (this.#allocationOutOfRange) throw new Error("artifact_id_out_of_range");
		}
	}

	#outOfRangeStillPresent(): boolean {
		for (const name of this.#outOfRangeNames) {
			try {
				if (
					fsSync.lstatSync(path.join(this.#dir, name), {
						bigint: true,
						throwIfNoEntry: false,
					})
				)
					return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException | undefined)?.code === "ENAMETOOLONG")
					return this.#directoryNamesContain(this.#outOfRangeNames);
				return true;
			}
		}
		return false;
	}

	#directoryNamesContain(names: readonly string[]): boolean {
		const wanted = new Set(names);
		let directory: fsSync.Dir;
		try {
			directory = fsSync.opendirSync(this.#dir);
		} catch {
			return true;
		}
		try {
			for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
				if (wanted.has(entry.name)) return true;
			}
			return false;
		} finally {
			directory.closeSync();
		}
	}

	#refreshExistingIds(): Promise<void> {
		this.#scan ??= this.#scanExistingIds().finally(() => {
			this.#scan = undefined;
		});
		return this.#scan;
	}

	#filename(id: string, toolType: string): string {
		if (typeof toolType !== "string" || !/^[a-zA-Z0-9_-]+$/.test(toolType))
			throw new Error("Unsafe artifact tool type");
		return `${id}.${toolType}.log`;
	}

	#claimFilename(id: number): string {
		return `.artifact-id-${id}`;
	}

	#maxClaimContentBytes(): number {
		const pathLimit = FILESYSTEM_PATH_MAX_BYTES - 1;
		const directoryBytes = Buffer.byteLength(this.#dir, "utf8");
		if (this.#store?.hasRetainedAuthority())
			return Math.max(0, Math.min(MAX_ARTIFACT_FILENAME_BYTES, pathLimit - directoryBytes - 1));
		return Math.max(
			0,
			Math.min(
				MAX_ARTIFACT_FILENAME_BYTES - PLAIN_PUBLICATION_STAGING_FILENAME_EXTRA_BYTES,
				pathLimit - directoryBytes - 1 - PLAIN_PUBLICATION_STAGING_FILENAME_EXTRA_BYTES,
			),
		);
	}

	#claimContent(content: string | undefined, candidateId: number): string {
		const claimPathBytes = Buffer.byteLength(path.join(this.#dir, this.#claimFilename(candidateId)), "utf8");
		return content !== undefined &&
			claimPathBytes < FILESYSTEM_PATH_MAX_BYTES &&
			Buffer.byteLength(content, "utf8") <= this.#maxClaimContentBytes()
			? content
			: "";
	}

	#demoteClaimToEmpty(id: string, expected?: string): void {
		const claimName = `${ARTIFACT_CLAIM_PREFIX}${id}`;
		const matches = (parsed: ParsedArtifactClaim): boolean =>
			parsed.kind === "named" && (expected === undefined || parsed.filename === expected);
		let directoryFd: number | undefined;
		try {
			if (this.#store) {
				let current: { bytes: Uint8Array } | null | undefined;
				try {
					current = this.#store.readExpectedBounded(claimName, MAX_ARTIFACT_CLAIM_BYTES);
				} catch (error) {
					if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENAMETOOLONG") return;
					this.#store.assertMutationPreflight();
				}
				if (current !== undefined) {
					if (!current || current.bytes.byteLength === 0) return;
					if (!matches(parseArtifactClaimBytes(current.bytes, id))) return;
					try {
						this.#store.replaceSync(claimName, new Uint8Array());
						this.#noteClaimChange(id);
						return;
					} catch (error) {
						if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENAMETOOLONG") throw error;
					}
				}
			}
			let claimPath = path.join(this.#dir, claimName);
			let usesDirectoryFd = false;
			if (Buffer.byteLength(claimPath, "utf8") >= FILESYSTEM_PATH_MAX_BYTES) {
				if (process.platform === "win32") {
					claimPath = path.toNamespacedPath(claimPath);
				} else {
					const fdRoot = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
					const { O_RDONLY, O_DIRECTORY } = fsSync.constants;
					directoryFd = fsSync.openSync(this.#dir, O_RDONLY | (O_DIRECTORY ?? 0));
					claimPath = path.join(fdRoot, String(directoryFd), claimName);
					usesDirectoryFd = true;
				}
			}
			const stat = fsSync.lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
			if (
				!stat?.isFile() ||
				stat.isSymbolicLink() ||
				stat.size === 0n ||
				stat.size > BigInt(MAX_ARTIFACT_CLAIM_BYTES)
			)
				return;
			const { O_RDONLY, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = fsSync.constants;
			const readFlags = O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0);
			let fd: number;
			try {
				fd = fsSync.openSync(claimPath, readFlags);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "EACCES" && code !== "EPERM") throw error;
				fsSync.chmodSync(claimPath, Number(stat.mode & 0o777n) | 0o600);
				fd = fsSync.openSync(claimPath, readFlags);
			}
			let bytes: Buffer;
			let identity: { dev: bigint; ino: bigint };
			try {
				const before = fsSync.fstatSync(fd, { bigint: true });
				if (!before.isFile() || before.nlink !== 1n || before.size !== stat.size) return;
				identity = { dev: before.dev, ino: before.ino };
				bytes = Buffer.alloc(Number(before.size));
				let offset = 0;
				while (offset < bytes.byteLength) {
					const count = fsSync.readSync(fd, bytes, offset, bytes.byteLength - offset, offset);
					if (count === 0) return;
					offset += count;
				}
			} finally {
				fsSync.closeSync(fd);
			}
			if (!matches(parseArtifactClaimBytes(bytes, id))) return;
			if (usesDirectoryFd) {
				const writeFlags = O_WRONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0);
				let writableFd: number;
				try {
					writableFd = fsSync.openSync(claimPath, writeFlags);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException | undefined)?.code;
					if (code !== "EACCES" && code !== "EPERM") throw error;
					fsSync.chmodSync(claimPath, Number(stat.mode & 0o777n) | 0o600);
					writableFd = fsSync.openSync(claimPath, writeFlags);
				}
				try {
					const after = fsSync.fstatSync(writableFd, { bigint: true });
					if (!after.isFile() || after.nlink !== 1n || after.dev !== identity.dev || after.ino !== identity.ino)
						return;
					fsSync.fchmodSync(writableFd, 0o600);
					fsSync.ftruncateSync(writableFd, 0);
				} finally {
					fsSync.closeSync(writableFd);
				}
				this.#noteClaimChange(id);
				return;
			}
			const writeEmpty = () => writeExplicitOwnerOnlyTextSync(claimPath, "");
			try {
				writeEmpty();
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "EACCES" && code !== "EPERM") throw error;
				fsSync.chmodSync(claimPath, Number(stat.mode & 0o777n) | 0o600);
				writeEmpty();
			}
			this.#noteClaimChange(id);
		} catch {
			// Preserve the original publication failure.
		} finally {
			if (directoryFd !== undefined) fsSync.closeSync(directoryFd);
		}
	}

	#demoteClaimForNamedArtifact(filename: string): void {
		if (this.#isNamespaceScoped()) return;
		const id = artifactFileId(filename);
		if (id !== undefined) this.#demoteClaimToEmpty(id);
	}

	#claimFilenameForToolType(id: number, toolType: string): string | undefined {
		try {
			const filename = this.#filename(String(id), toolType);
			return Buffer.byteLength(filename, "utf8") <= this.#maxClaimContentBytes() ? filename : undefined;
		} catch {
			return undefined;
		}
	}

	#takeCandidateBlock(count: number): number {
		if (this.#allocationOutOfRange) throw new Error("artifact_id_out_of_range");
		const start = this.#nextId;
		const last = start + (count - 1);
		if (start < 0 || !Number.isSafeInteger(last)) throw new Error("artifact_id_out_of_range");
		// Advance before any claim can yield to another allocator on this manager.
		this.#nextId = last + 1;
		return start;
	}

	async #claimIdBlock(
		count: number,
		contentFor?: (candidateId: number, offset: number) => string | undefined,
		assertOwner?: () => void,
	): Promise<number> {
		if (this.#namespaceReservation) {
			// One durable reservation replaces per-ID claims, rescans, and fallback retries.
			assertOwner?.();
			const reserved = this.#namespaceReservation.reserve(count);
			assertOwner?.();
			return reserved;
		}
		let conflicts = 0;
		for (let attempt = 0; attempt < MAX_ID_CLAIM_ATTEMPTS; attempt++) {
			const start = this.#takeCandidateBlock(count);
			const publishedInAttempt: Array<{ id: string; content: string }> = [];
			try {
				// Claims are permanent, including a partial prefix on conflict or failure.
				for (let offset = 0; offset < count; offset++) {
					const candidateId = String(start + offset);
					const content = this.#claimContent(contentFor?.(start + offset, offset), start + offset);
					try {
						assertOwner?.();
						await this.#publish(content, this.#claimFilename(start + offset), assertOwner);
						assertOwner?.();
						this.#assertNamespace();
					} catch (error) {
						if (!(error instanceof Error) || error.message !== "destination_conflict")
							this.#demoteClaimToEmpty(candidateId, content);
						throw error;
					}
					publishedInAttempt.push({ id: candidateId, content });
				}
				return start;
			} catch (error) {
				for (const claim of publishedInAttempt) this.#demoteClaimToEmpty(claim.id, claim.content);
				if (!(error instanceof Error) || error.message !== "destination_conflict") throw error;
				// Move past a small peer collision without listing; refresh only after
				// sustained conflict shows the peer advanced far ahead.
				if (++conflicts >= MAX_ID_CLAIM_ATTEMPTS / 4) {
					conflicts = 0;
					await this.#refreshExistingIds();
				}
			}
		}
		throw new Error("artifact_id_claim_limit_exceeded");
	}

	#claimNextIdSync(): number {
		if (!this.#initializedComplete)
			throw new Error("ArtifactManager must be initialized before synchronous allocation");
		if (this.#allocationOutOfRange) {
			if (this.#outOfRangeStillPresent()) throw new Error("artifact_id_out_of_range");
			this.#refreshExistingIdsSync();
			if (this.#allocationOutOfRange) throw new Error("artifact_id_out_of_range");
		}
		let conflicts = 0;
		for (let attempt = 0; attempt < MAX_ID_CLAIM_ATTEMPTS; attempt++) {
			const id = this.#takeCandidateBlock(1);
			try {
				const filename = this.#claimFilename(id);
				this.#publishBytesSync(new Uint8Array(), filename);
				return id;
			} catch (error) {
				if (!(error instanceof Error) || error.message !== "destination_conflict") throw error;
				if (++conflicts >= MAX_ID_CLAIM_ATTEMPTS / 4) {
					conflicts = 0;
					this.#refreshExistingIdsSync();
				}
			}
		}
		throw new Error("artifact_id_claim_limit_exceeded");
	}

	async #publish(content: string, filename: string, assertOwner?: () => void): Promise<void> {
		await this.#publishBytes(Buffer.from(content, "utf8"), filename, undefined, assertOwner);
	}

	#publishBytesSync(bytes: Uint8Array, filename: string): void {
		this.#assertNamespace();
		if (this.#store) this.#store.publishNoReplaceSync(filename, bytes);
		else {
			publishManagedFileNoReplaceSync(path.join(this.#dir, filename), bytes, this.#issuedPathRoot);
			this.#assertPathRoot();
		}
	}

	async #publishBytes(
		bytes: Uint8Array,
		filename: string,
		onPublished?: (identity: ManagedFileSnapshot["identity"]) => void,
		assertOwner?: () => void,
	): Promise<void> {
		this.#assertNamespace();
		assertOwner?.();
		if (this.#store) {
			if (assertOwner) this.#store.publishNoReplaceSync(filename, bytes, onPublished);
			else await this.#store.publishNoReplace(filename, bytes, onPublished);
			assertOwner?.();
			this.#assertNamespace();
			return;
		}
		this.#assertPathRoot();
		const assertOwned = assertOwner
			? () => {
					assertOwner();
					if (this.#issuedPathRoot) this.#assertPathRoot();
				}
			: this.#issuedPathRoot
				? () => this.#assertPathRoot()
				: undefined;
		await publishManagedFileNoReplace(
			path.join(this.#dir, filename),
			bytes,
			assertOwned,
			this.#issuedPathRoot,
			undefined,
			onPublished,
		);
		assertOwner?.();
		this.#assertNamespace();
	}

	#replaceAttemptBytes(filename: string, bytes: Uint8Array): void {
		if (!this.#issuedPathRoot) throw new Error("artifact_staging_root_changed");
		this.#assertPathRoot();
		// Stage within the issued root; do not truncate an occupant of a reused name.
		replaceManagedFileSync(path.join(this.#dir, filename), bytes, this.#issuedPathRoot, "default", () =>
			this.#assertPathRoot(),
		);
	}

	async replaceNamed(filename: string, content: string): Promise<void> {
		if (typeof content !== "string" || !isSafeFilename(filename)) throw new Error("Unsafe named artifact");
		if (this.#stagingParent) assertAttemptFilename(filename);
		if (this.#isNamespaceScoped()) {
			this.#assertNamespace();
			assertNamespaceNamedArtifactAllowed(filename);
		}
		using _write = this.#beginWrite();
		await this.#ensureDir([filename]);
		this.#assertNamespace();
		this.#notePreOwnMutation();
		this.#demoteClaimForNamedArtifact(filename);
		if (this.#store) await this.#store.replace(filename, Buffer.from(content, "utf8"));
		else if (this.#issuedPathRoot) this.#replaceAttemptBytes(filename, Buffer.from(content, "utf8"));
		else {
			const destination = path.join(this.#dir, filename);
			if (process.platform === "linux") await checkExplicitReplacement(destination);
			writeExplicitOwnerOnlyTextSync(destination, content);
		}
		this.#reserveOwnArtifactId(filename);
		this.#noteOwnRawPayload(filename);
		this.#noteOwnMutation();
	}

	async replaceNamedBytes(filename: string, input: Uint8Array): Promise<void> {
		const bytes = this.#publicationBytes(input);
		if (!isSafeFilename(filename)) throw new Error("Unsafe named artifact");
		if (this.#stagingParent) assertAttemptFilename(filename);
		if (this.#isNamespaceScoped()) {
			this.#assertNamespace();
			assertNamespaceNamedArtifactAllowed(filename);
		}
		using _write = this.#beginWrite();
		await this.#ensureDir([filename]);
		this.#assertNamespace();
		this.#notePreOwnMutation();
		this.#demoteClaimForNamedArtifact(filename);
		if (this.#store) await this.#store.replace(filename, bytes);
		else if (this.#issuedPathRoot) this.#replaceAttemptBytes(filename, bytes);
		else {
			const destination = path.join(this.#dir, filename);
			if (process.platform !== "linux") {
				await Bun.write(destination, bytes);
				this.#reserveOwnArtifactId(filename);
				this.#noteOwnRawPayload(filename);
				this.#noteOwnMutation();
				return;
			}
			const { O_WRONLY, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fsSync.constants;
			const file = await fs.open(destination, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600).catch(error => {
				if (error.code === "ELOOP") throw new Error("unsafe_artifact_link");
				throw error;
			});
			try {
				const entry = await file.stat();
				if (!entry.isFile() || entry.nlink !== 1) throw new Error("unsafe_artifact_link");
				await file.truncate(0);
				await file.writeFile(bytes);
			} finally {
				await file.close();
			}
		}
		this.#reserveOwnArtifactId(filename);
		this.#noteOwnRawPayload(filename);
		this.#noteOwnMutation();
	}

	async publishManagedOutputGeneration(
		selectorFilename: string,
		outputFilenamePrefix: string,
		outputInput: Uint8Array,
		metadataInput: Uint8Array,
		options?: { assertPublicationOwner?: () => void },
	): Promise<void> {
		const assertPublicationOwner = options?.assertPublicationOwner;
		const outputBytes = this.#publicationBytes(outputInput);
		const metadataBytes = this.#publicationBytes(metadataInput);
		if (!isSafeFilename(selectorFilename) || !isSafeFilename(outputFilenamePrefix)) {
			throw new Error("Unsafe managed output generation");
		}
		if (this.#stagingParent) assertAttemptFilename(selectorFilename);
		if (this.#isNamespaceScoped()) {
			this.#assertNamespace();
			assertNamespaceNamedArtifactAllowed(selectorFilename);
			assertNamespaceNamedArtifactAllowed(outputFilenamePrefix);
		}
		using _write = this.#beginWrite();
		await this.#ensureDir([selectorFilename]);
		// Re-check the logical owner after every await so a replaced store receives
		// no new generation files and never publishes this selector.
		assertPublicationOwner?.();
		this.#assertNamespace();
		this.#notePreOwnMutation();
		if (!this.#store) throw new Error("Managed output generation requires retained authority");

		const priorSelector = this.#store.readExpected(selectorFilename);
		const priorGeneration = priorSelector
			? parseManagedOutputGeneration(priorSelector.bytes, outputFilenamePrefix)
			: null;
		const generationId = randomUUID();
		const outputFilename = `${outputFilenamePrefix}.${generationId}.output`;
		const metadataFilename = `${outputFilename}.meta.json`;
		if (this.#isNamespaceScoped()) {
			assertNamespaceNamedArtifactAllowed(outputFilename);
			assertNamespaceNamedArtifactAllowed(metadataFilename);
		}
		const generation: ManagedOutputGeneration = {
			outputFilename,
			metadataFilename,
			outputSizeBytes: outputBytes.byteLength,
			outputSha256: sha256(outputBytes),
			metadataSizeBytes: metadataBytes.byteLength,
			metadataSha256: sha256(metadataBytes),
		};

		// Immutable generations are not visible until the selector is replaced.
		assertPublicationOwner?.();
		this.#assertNamespace();
		this.#demoteClaimForNamedArtifact(outputFilename);
		this.#demoteClaimForNamedArtifact(selectorFilename);
		await this.#store.publishNoReplace(outputFilename, outputBytes);
		assertPublicationOwner?.();
		this.#assertNamespace();
		await this.#store.publishNoReplace(metadataFilename, metadataBytes);
		assertPublicationOwner?.();
		this.#assertNamespace();
		const stagedOutput = this.#store.readExpected(outputFilename);
		const stagedMetadata = this.#store.readExpected(metadataFilename);
		if (
			!stagedOutput ||
			!stagedMetadata ||
			stagedOutput.bytes.byteLength !== generation.outputSizeBytes ||
			stagedMetadata.bytes.byteLength !== generation.metadataSizeBytes ||
			sha256(stagedOutput.bytes) !== generation.outputSha256 ||
			sha256(stagedMetadata.bytes) !== generation.metadataSha256
		) {
			throw new Error("managed_output_generation_verification_failed");
		}

		assertPublicationOwner?.();
		this.#assertNamespace();
		await this.#store.replace(
			selectorFilename,
			Buffer.from(JSON.stringify(generation), "utf8"),
			assertPublicationOwner
				? () => {
						assertPublicationOwner();
						this.#assertNamespace();
					}
				: undefined,
		);
		assertPublicationOwner?.();
		this.#assertNamespace();
		const publishedSelector = this.#store.readExpected(selectorFilename);
		const publishedGeneration = publishedSelector
			? parseManagedOutputGeneration(publishedSelector.bytes, outputFilenamePrefix)
			: null;
		if (!publishedGeneration || !sameGeneration(publishedGeneration, generation)) {
			throw new Error("managed_output_selector_verification_failed");
		}
		this.#reserveOwnArtifactId(selectorFilename);
		this.#reserveOwnArtifactId(outputFilename);
		this.#reserveOwnArtifactId(metadataFilename);

		// Cleanup cannot affect the selected generation or publication outcome.
		if (priorGeneration && !sameGeneration(priorGeneration, generation)) {
			for (const filename of [priorGeneration.outputFilename, priorGeneration.metadataFilename]) {
				try {
					this.#assertNamespace();
					const previous = this.#store.readExpected(filename);
					if (previous) {
						this.#assertNamespace();
						this.#store.removeExpected(filename, previous);
					}
				} catch {
					// Retain unreachable generations for a later safe cleanup.
				}
			}
		}
		this.#noteOwnRawPayload(outputFilename);
		this.#noteOwnRawPayload(selectorFilename);
		this.#noteOwnMutation();
	}
	async publishNamedNoReplace(filename: string, input: Uint8Array): Promise<void> {
		const bytes = this.#publicationBytes(input);
		if (!isSafeFilename(filename)) throw new Error("Unsafe named artifact");
		if (this.#stagingParent) assertAttemptFilename(filename);
		if (this.#isNamespaceScoped()) {
			this.#assertNamespace();
			assertNamespaceNamedArtifactAllowed(filename);
		}
		using _write = this.#beginWrite();
		await this.#ensureDir([filename]);
		this.#assertNamespace();
		this.#notePreOwnMutation();
		this.#demoteClaimForNamedArtifact(filename);
		const id = /^(\d+)\.[a-zA-Z0-9_-]+\.log$/.exec(filename)?.[1];
		const proof =
			id && this.#stagingParent && this.#allocatedIds.has(id)
				? { size: bytes.byteLength, digest: sha256(bytes) }
				: undefined;
		const previous = this.#savedFiles.get(filename);
		if (proof && previous && (proof.size !== previous.size || proof.digest !== previous.digest))
			throw new Error("artifact_staging_inventory_changed");
		this.#assertNamespace();
		await this.#publishBytes(bytes, filename);
		this.#assertNamespace();
		this.#reserveOwnArtifactId(filename);
		this.#noteOwnRawPayload(filename);
		this.#noteOwnMutation();
		// A late unlink of the prior generation must not retire this publication.
		if (proof) this.#savedFiles.set(filename, proof);
	}

	/**
	 * Best-effort removal of a previously published named artifact. Used to roll
	 * back staged publications when a transactional operation (e.g. gated
	 * maintenance pruning) is rejected after publication succeeded. Returns false
	 * when the exact named artifact is absent or could not be removed; success does
	 * not claim that unrelated native cleanup residue was reclaimed.
	 */
	async removeNamedBestEffort(filename: string, expected?: ManagedFileSnapshot["identity"]): Promise<boolean> {
		if (this.#retirement) return false;
		if (!isSafeFilename(filename)) return false;
		if (this.#isNamespaceScoped() && (expected !== undefined || isNamespaceReservedFilename(filename))) return false;
		return this.#removeNamed(filename, expected);
	}

	#rollbackPublication(filename: string, expected: ManagedFileSnapshot["identity"]): Promise<boolean> {
		return this.#isNamespaceScoped()
			? this.#removeNamed(filename, expected)
			: this.removeNamedBestEffort(filename, expected);
	}

	async #removeNamed(filename: string, expected?: ManagedFileSnapshot["identity"]): Promise<boolean> {
		try {
			using _write = this.#beginWrite();
			if (!this.#isNamespaceScoped()) await checkLegacyArtifactWriter(this.#dir, !!this.#store);
			this.#assertNamespace();
			this.#notePreOwnMutation();
			const proof = this.#savedFiles.get(filename);
			if (this.#store) {
				const staged = expected
					? { identity: expected, bytes: Buffer.alloc(0) }
					: this.#store.readExpected(filename);
				if (!staged) return false;
				this.#assertNamespace();
				this.#store.removeExpected(filename, staged);
			} else if (expected) {
				this.#assertNamespace();
				removePublishedFileExpected(path.join(this.#dir, filename), expected);
			} else {
				this.#assertNamespace();
				await fs.unlink(path.join(this.#dir, filename));
			}
			// Only a confirmed explicit rollback retires the body proof. Keep the ID reserved.
			if (proof && this.#savedFiles.get(filename) === proof) this.#savedFiles.delete(filename);
			this.#noteOwnRawPayload(filename);
			this.#noteOwnMutation();
			return true;
		} catch {
			return false;
		}
	}

	#buildLegacyLookupState(names: readonly string[]): {
		maxId: number;
		map: LegacyArtifactMap;
		allocationOutOfRange: boolean;
		outOfRangeNames: string[];
	} {
		let maxId = -1;
		let allocationOutOfRange = false;
		const outOfRangeNames: string[] = [];
		const payloads = new Map<string, string[]>();
		const claims = new Set<string>();
		for (const name of names) {
			const observed = observedAllocationId(name);
			if (observed === null) {
				allocationOutOfRange = true;
				outOfRangeNames.push(name);
			} else maxId = Math.max(maxId, observed);
			const payloadId = artifactFileId(name);
			if (payloadId !== undefined) {
				let files = payloads.get(payloadId);
				if (!files) {
					files = [];
					payloads.set(payloadId, files);
				}
				files.push(name);
				continue;
			}
			const claimMatch = /^\.artifact-id-(\d+)$/.exec(name);
			if (claimMatch) claims.add(claimMatch[1]!);
		}
		const entries: LegacyArtifactBuildEntry[] = [];
		for (const [id, files] of payloads) {
			if (files.length > 1) {
				entries.push({ kind: "ambiguous", id });
				continue;
			}
			if (!claims.has(id)) {
				entries.push({ kind: "file", id, filename: files[0]!, claimed: false });
				continue;
			}
			let claimStat: fsSync.BigIntStats | undefined;
			try {
				claimStat = fsSync.lstatSync(path.join(this.#dir, `${ARTIFACT_CLAIM_PREFIX}${id}`), {
					bigint: true,
					throwIfNoEntry: false,
				});
			} catch {
				claimStat = undefined;
			}
			if (claimStat?.isFile() && !claimStat.isSymbolicLink()) {
				entries.push({
					kind: "file",
					id,
					filename: files[0]!,
					claimed: true,
					claim: { ino: claimStat.ino, ctimeNs: claimStat.ctimeNs },
				});
			} else {
				entries.push({ kind: "file", id, filename: files[0]!, claimed: false });
			}
		}
		for (const id of claims) if (!payloads.has(id)) entries.push({ kind: "claimOnly", id });
		return { maxId, map: LegacyArtifactMap.build(entries), allocationOutOfRange, outOfRangeNames };
	}

	#lookupEntry(id: string): LegacyArtifactEntry | undefined {
		return this.#legacyArtifacts?.get(id);
	}

	#reserveOwnArtifactId(filename: string): void {
		const id = artifactFileId(filename);
		if (id === undefined) return;
		const numericId = Number(id);
		if (Number.isSafeInteger(numericId)) this.#nextId = Math.max(this.#nextId, numericId + 1);
	}

	#markLookupExternalRootChange(): void {
		this.#lookupExternalRootChange = true;
		this.#lookupExternalRootChangeRevision++;
	}

	#noteOwnRawPayload(filename: string): void {
		if (!this.#legacyArtifacts || !this.#lookupRootStamp) return;
		if (artifactFileId(filename) !== undefined) this.#markLookupExternalRootChange();
	}

	#noteClaimChange(id: string): void {
		if (!this.#legacyArtifacts || !this.#lookupRootStamp) return;
		if (/^\d+$/.test(id)) this.#markLookupExternalRootChange();
	}

	async #ensureLegacyLookupState(refresh: boolean): Promise<boolean> {
		if (!refresh && this.#legacyArtifacts !== undefined) return false;
		await this.#refreshExistingIds();
		return true;
	}

	#lookupRootStampChanged(): boolean {
		if (!this.#lookupRootStamp || this.#lookupExternalRootChange) return true;
		const current = captureLookupRootStamp(this.#dir);
		if (!current) return true;
		if (sameLookupRootStamp(current, this.#lookupRootStamp)) return false;
		return !(this.#ownRootStamp && sameLookupRootStamp(current, this.#ownRootStamp));
	}

	#lookupListingStampChanged(): boolean {
		if (!this.#lookupRootStamp || this.#lookupExternalRootChange) return true;
		const current = captureLookupRootStamp(this.#dir);
		return current === null || !sameLookupRootStamp(current, this.#lookupRootStamp);
	}

	#notePreOwnMutation(): void {
		if (!this.#legacyArtifacts || !this.#lookupRootStamp) return;
		const current = captureLookupRootStamp(this.#dir);
		if (!current || sameLookupRootStamp(current, this.#lookupRootStamp)) return;
		if (this.#ownRootStamp && sameLookupRootStamp(current, this.#ownRootStamp)) return;
		this.#markLookupExternalRootChange();
	}

	#noteOwnMutation(): void {
		if (!this.#legacyArtifacts || !this.#lookupRootStamp) return;
		const current = captureLookupRootStamp(this.#dir);
		if (current) this.#ownRootStamp = current;
	}

	#installLegacyLookupState(
		built: {
			maxId: number;
			map: LegacyArtifactMap;
			allocationOutOfRange: boolean;
			outOfRangeNames: string[];
		},
		rootBefore: LookupRootStamp | null,
		externalRevision: number,
	): void {
		this.#nextId = Math.max(this.#nextId, built.maxId + 1);
		this.#allocationOutOfRange = built.allocationOutOfRange;
		this.#outOfRangeNames = built.outOfRangeNames;
		this.#legacyArtifacts = built.map;
		this.#lookupRootStamp = rootBefore ?? undefined;
		this.#initializedComplete = true;
		this.#ownRootStamp = undefined;
		if (this.#lookupExternalRootChangeRevision === externalRevision) this.#lookupExternalRootChange = false;
		const rootAfter = captureLookupRootStamp(this.#dir);
		const changedDuringListing =
			rootBefore === null ? rootAfter !== null : rootAfter === null || !sameLookupRootStamp(rootBefore, rootAfter);
		if (changedDuringListing) this.#markLookupExternalRootChange();
	}

	/**
	 * Scan existing artifact files to find the next available ID and build the
	 * shared legacy lookup map in the same single root pass.
	 */
	async #scanExistingIds(): Promise<void> {
		// Only root names are hints for the next no-replace claim. A full tree
		// snapshot is bounded for copy/deletion and may reject a large session;
		// treating that failure as an empty directory replays every prior claim.
		const rootBefore = captureLookupRootStamp(this.#dir);
		const externalRevision = this.#lookupExternalRootChangeRevision;
		this.#store?.assertBound();
		const names: string[] = [];
		for await (const { name: file } of await fs.opendir(this.#dir)) names.push(file);
		this.#store?.assertBound();
		const built = this.#buildLegacyLookupState(names);
		this.#store?.assertBound();
		this.#installLegacyLookupState(built, rootBefore, externalRevision);
	}

	#refreshExistingIdsSync(): void {
		const rootBefore = captureLookupRootStamp(this.#dir);
		const externalRevision = this.#lookupExternalRootChangeRevision;
		this.#store?.assertBound();
		const names: string[] = [];
		const directory = fsSync.opendirSync(this.#dir);
		try {
			for (let entry = directory.readSync(); entry; entry = directory.readSync()) names.push(entry.name);
		} finally {
			directory.closeSync();
		}
		this.#store?.assertBound();
		const built = this.#buildLegacyLookupState(names);
		this.#store?.assertBound();
		this.#installLegacyLookupState(built, rootBefore, externalRevision);
	}

	/**
	 * Atomically claim the next artifact ID after this manager has been initialized.
	 * Prefer `allocatePath` or `save`; this synchronous seam exists for pruning callbacks.
	 */
	allocateId(): number {
		using _write = this.#beginWrite();
		if (!this.#isNamespaceScoped()) checkLegacyArtifactWriterSync(this.#dir, !!this.#store);
		this.#notePreOwnMutation();
		const id = this.#namespaceReservation ? this.#namespaceReservation.reserve(1) : this.#claimNextIdSync();
		this.#assertNamespace();
		const allotment = String(id);
		this.#allocatedIds.add(allotment);
		this.#grantNamespacePublishRight(allotment);
		this.#noteOwnMutation();
		return id;
	}

	/**
	 * Reserve an artifact ID without exposing a writable managed pathname.
	 *
	 * Managed stores and attempts return only the ID. Publish attempt bodies via
	 * this manager, never directly through its store: only manager publication
	 * records the bytes authorized for commit. `SessionManager.allocateArtifactPath`
	 * does not hand such an ID to path-writing tools. Use `save` for terminally published artifact content.
	 */
	async allocatePath(toolType: string): Promise<{ id: string; path?: string }> {
		using _write = this.#beginWrite();
		await this.#ensureDir();
		this.#assertNamespace();
		this.#notePreOwnMutation();
		const id = String(await this.#claimIdBlock(1, candidate => this.#claimFilenameForToolType(candidate, toolType)));
		this.#assertNamespace();
		this.#noteOwnMutation();
		this.#allocatedIds.add(id);
		this.#allocatedFilenames.set(id, this.#filename(id, toolType));
		this.#trackNamespaceToolType(id, toolType);
		this.#grantNamespacePublishRight(id);
		if (this.#store || this.#stagingParent) return { id };
		return { id, path: path.join(this.#dir, this.#filename(id, toolType)) };
	}

	/** Publish without yielding after the session's final lifecycle check. */
	publishAllocatedSync(id: string, toolType: string, input: Uint8Array): void {
		const bytes = this.#publicationBytes(input);
		using _write = this.#beginWrite();
		this.#assertNamespace();
		if (!this.#isNamespaceScoped()) checkLegacyArtifactWriterSync(this.#dir, !!this.#store);
		if (!this.#allocatedIds.has(id)) throw new Error("unmapped_staged_artifact");
		const filename = this.#filename(id, toolType);
		this.#trackNamespaceToolType(id, toolType, true);
		try {
			this.#notePreOwnMutation();
			if (this.#allocatedFilenames.get(id) !== filename) this.#demoteClaimForNamedArtifact(filename);
			this.#publishBytesSync(bytes, filename);
			this.#reserveOwnArtifactId(filename);
			this.#noteOwnRawPayload(filename);
			this.#noteOwnMutation();
			if (this.#stagingParent) this.#savedFiles.set(filename, { size: bytes.byteLength, digest: sha256(bytes) });
		} catch (error) {
			if (!(error instanceof Error && error.message === "managed_replace_cleanup_receipt_invalid"))
				this.#demoteClaimToEmpty(id);
			throw error;
		}
	}

	/**
	 * Save content as an artifact and return the artifact ID.
	 * Content is written to a private temporary inode, synced, and linked into
	 * the artifact directory only after the complete terminal payload exists.
	 */
	async save(content: string, toolType: string, options: ArtifactSaveOptions = {}): Promise<string> {
		const assertOwner = options.assertOwner;
		using _write = this.#beginWrite();
		let id: string | undefined;
		try {
			assertOwner?.();
			await this.#ensureDir();
			assertOwner?.();
			this.#assertNamespace();
			this.#notePreOwnMutation();
			id = String(
				await this.#claimIdBlock(1, candidate => this.#claimFilenameForToolType(candidate, toolType), assertOwner),
			);
			assertOwner?.();
			this.#assertNamespace();
			this.#noteOwnMutation();
			this.#allocatedIds.add(id);
			const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES);
			const contentBytes = Buffer.byteLength(content, "utf-8");
			const published =
				contentBytes > maxBytes
					? (() => {
							const truncated = truncateHeadBytes(content, maxBytes);
							return `${truncated.text}\n[artifact truncated after ${truncated.bytes} bytes; omitted at least ${contentBytes - truncated.bytes} bytes]\n`;
						})()
					: content;
			const filename = this.#filename(id, toolType);
			this.#trackNamespaceToolType(id, toolType);
			// A direct save never grants an external publication right.
			const bytes = Buffer.from(published, "utf8");
			assertOwner?.();
			await this.#publishBytes(bytes, filename, undefined, assertOwner);
			assertOwner?.();
			this.#assertNamespace();
			this.#reserveOwnArtifactId(filename);
			this.#noteOwnMutation();
			if (this.#stagingParent) this.#savedFiles.set(filename, { size: bytes.byteLength, digest: sha256(bytes) });
			return id;
		} catch (error) {
			// A malformed receipt is fail-closed evidence and must keep the published claim intact.
			if (
				id !== undefined &&
				!(error instanceof Error && error.message === "managed_replace_cleanup_receipt_invalid")
			)
				this.#demoteClaimToEmpty(id);
			throw error;
		}
	}

	/**
	 * Check if an artifact exists.
	 * @param id Artifact ID (numeric string)
	 */
	async exists(id: string): Promise<boolean> {
		return (await this.getPath(id)) !== null;
	}

	/**
	 * List all artifact files in the directory.
	 * Returns empty array if directory doesn't exist.
	 */
	async listFiles(): Promise<string[]> {
		if (this.#isNamespaceScoped()) this.#assertNamespace();
		// A staged inventory authorizes publication; it must never mask a failed listing.
		if (this.#attemptId !== undefined) return this.#listAttemptFiles();
		try {
			if (this.#store) {
				return this.#store
					.captureTree("")
					.entries.filter(entry => entry.kind === "file" && entry.relativePath.length > 0)
					.map(entry => entry.relativePath);
			}
			return await fs.readdir(this.#dir);
		} catch {
			return [];
		}
	}

	async #listAttemptFiles(): Promise<string[]> {
		this.#assertNamespace();
		if (this.#store) {
			const files: string[] = [];
			for (const entry of this.#store.captureTree("").entries) {
				if (entry.relativePath === "") continue;
				if (entry.kind !== "file" || !isSafeFilename(entry.relativePath)) throw new Error("unsafe_staged_artifact");
				files.push(entry.relativePath);
			}
			return files;
		}
		const root = await fs.lstat(this.#dir);
		this.#assertNamespace();
		if (!root.isDirectory()) throw new Error("unsafe_staged_artifact");
		const entries = await fs.readdir(this.#dir, { withFileTypes: true });
		this.#assertNamespace();
		return entries.map(entry => {
			if (!entry.isFile() || !isSafeFilename(entry.name)) throw new Error("unsafe_staged_artifact");
			return entry.name;
		});
	}

	#inventory(directory = this.#dir): NativeDirectoryTreeSnapshot {
		if (this.#store) return this.#store.captureTree("");
		const result = piNatives.snapshotDirectoryTree(directory);
		if (!result.ok || !result.snapshot) throw new Error(result.code ?? "unsafe_staged_artifact");
		const tree = result.snapshot;
		if (tree.rootDev !== String(this.#issuedPathRoot?.dev) || tree.rootIno !== String(this.#issuedPathRoot?.ino))
			throw new Error("artifact_staging_root_changed");
		if (
			tree.entries.some(
				entry =>
					entry.relativePath && (entry.kind !== "file" || !isSafeFilename(entry.relativePath) || !entry.sha256),
			)
		)
			throw new Error("unsafe_staged_artifact");
		return tree;
	}

	async #readAttemptFile(source: string): Promise<Uint8Array> {
		const bytes = await this.#readAttemptBytes(source);
		this.#assertNamespace();
		const proof = this.#savedFiles.get(source);
		if (proof && (bytes.byteLength !== proof.size || sha256(bytes) !== proof.digest))
			throw new Error("artifact_staging_inventory_changed");
		return bytes;
	}

	async #readAttemptBytes(source: string): Promise<Uint8Array> {
		this.#assertNamespace();
		this.#assertPathRoot();
		if (this.#store) {
			const file = this.#store.readExpected(source);
			this.#assertNamespace();
			if (!file) throw new Error("staged_artifact_missing");
			return file.bytes;
		}
		// The remap callback and earlier publications can separate enumeration from this read.
		const filename = path.join(this.#dir, source);
		if (!(await fs.lstat(this.#dir)).isDirectory() || !(await fs.lstat(filename)).isFile())
			throw new Error("unsafe_staged_artifact");
		this.#assertNamespace();
		const bytes = await fs.readFile(filename);
		this.#assertNamespace();
		return bytes;
	}

	getAttemptId(): string | undefined {
		return this.#attemptId;
	}

	getAllocatedIds(): readonly string[] {
		return this.#snapshotAllocatedIds();
	}

	#snapshotAllocatedIds(): readonly string[] {
		return [...this.#allocatedIds].sort((a, b) => Number(a) - Number(b));
	}

	/** Create an isolated artifact manager rooted below this manager's staging area. */
	async createAttemptStaging(attemptId: string): Promise<ArtifactManager> {
		using _write = this.#beginWrite();
		this.#assertNamespace();
		assertSafeAttemptId(attemptId);
		const stagingRelativePath = path.posix.join(".staging", attemptId);
		const attemptDir = path.join(this.#dir, stagingRelativePath);
		if (!this.#isNamespaceScoped()) {
			assertNoArtifactIssuance(attemptId);
			await checkLegacyArtifactWriter(this.#dir, !!this.#store);
			await checkLegacyArtifactWriter(path.dirname(attemptDir), !!this.#store);
		}
		this.assertManagedBinding();
		const existing = fsSync.lstatSync(attemptDir, { throwIfNoEntry: false });
		if (existing) throw new Error(existing.isDirectory() ? "unmapped_staged_artifact" : "unsafe_staged_artifact");
		// Every issuer must win the same directory name. deriveSubtree alone
		// would adopt an empty directory created by a concurrent path writer.
		let issued: NativeDirectoryTreeSnapshot | undefined;
		let pathRoot: ManagedDirectoryRoot | undefined;
		if (this.#stagingParent && this.#isNamespaceScoped()) throw new Error("artifact_nested_staging_unsupported");
		if (this.#store) {
			if (fsSync.lstatSync(`${attemptDir}.removing`, { throwIfNoEntry: false }))
				throw new Error("artifact_attempt_cleanup_pending");
			const temporary = `.staging/.issuing-${randomUUID()}`;
			const root = this.#store.ensureDirectory(temporary);
			let empty: NativeDirectoryTreeSnapshot;
			try {
				empty = this.#store.captureTree(temporary);
			} catch (cause) {
				throw new Error(`Unverified staging directory retained at ${temporary}`, { cause });
			}
			if (
				empty.rootDev !== String(root.dev) ||
				empty.rootIno !== String(root.ino) ||
				empty.entries.some(entry => entry.relativePath !== "")
			)
				throw new Error("unsafe_staged_artifact");
			try {
				issued = await this.#store.moveTreeAtomicNoReplaceAsync(temporary, stagingRelativePath, empty);
			} catch (error) {
				if (error instanceof ManagedTreeMoveOutcomeError && error.stagingCleanupSafe) {
					try {
						this.#assertNamespace();
						this.#store.removeTreeExpected(temporary, empty);
					} catch (cleanup) {
						if (classifyAttemptStagingCleanupFailure(cleanup).kind === "failure")
							throw new AggregateError([error, cleanup], "Artifact issuance and cleanup failed");
					}
				}
				throw error;
			}
			this.#assertNamespace();
		} else {
			const parent = path.dirname(attemptDir);
			ensureManagedDirectory(parent);
			// Capture authority before exposing the shared name. A failed rename
			// does not authorize removing either path by name.
			const parentRoot = managedDirectoryRoot(parent);
			const temporary = fsSync.mkdtempSync(path.join(parentRoot.canonicalPath, ".issuing-"));
			const initial = fsSync.lstatSync(temporary, { bigint: true });
			if (!initial.isDirectory()) throw new Error("unsafe_staged_artifact");
			// Capture the full native identity while the private directory is still
			// at its issuing path, then bind that identity to the published name.
			pathRoot = {
				...managedDirectoryRootFromStat(temporary, initial),
				canonicalPath: path.join(parentRoot.canonicalPath, attemptId),
			};
			const outcome = classifyNativePublishOutcome(
				await piNatives.renameNoReplacePathAsync(temporary, pathRoot.canonicalPath),
			);
			if (mayCleanCurrentStaging(outcome)) {
				// Never remove a reused or populated name. A filesystem without
				// exact detach support must retain the private directory instead.
				const { snapshot, ok } = piNatives.snapshotDirectoryTree(temporary);
				if (
					ok &&
					snapshot &&
					snapshot.rootDev === String(pathRoot.dev) &&
					snapshot.rootIno === String(pathRoot.ino) &&
					snapshot.entries.every(entry => !entry.relativePath)
				) {
					const cleanup = piNatives.exactRemoveDirectoryTree(temporary, snapshot, {
						dev: parentRoot.dev,
						ino: parentRoot.ino,
					});
					if (!cleanup.ok)
						logger.warn("Private artifact issuance cleanup incomplete", { temporary, code: cleanup.code });
				}
			}
			// mkdirat + renameat can overwrite an empty successor installed after
			// mkdirat. Reject unsupported mounts before issuing any write authority.
			if (
				process.platform === "linux" &&
				outcome.primitive === "renameat2_noreplace" &&
				mayCleanCurrentStaging(outcome) &&
				outcome.code === outcome.reason &&
				(outcome.reason === "atomic_unavailable" || outcome.reason === "invalid_request")
			) {
				throw new Error("artifact_staging_requires_atomic_directory_rename", { cause: { temporary, outcome } });
			}
			if (!outcome.ok)
				throw new Error(outcome.reason === "destination_exists" ? "destination_conflict" : outcome.reason, {
					cause: { temporary, outcome },
				});
			this.#assertNamespace();
		}
		// Never re-resolve a mutable ancestor alias for issued writes.
		const target =
			this.#store && issued && this.#namespaceReservation
				? this.#store.retainExistingSubtree(stagingRelativePath, {
						canonicalPath: attemptDir,
						dev: canonicalFileId(BigInt(issued.rootDev)),
						ino: canonicalFileId(BigInt(issued.rootIno)),
					})
				: this.#store
					? this.#store.deriveSubtree(stagingRelativePath)
					: pathRoot!.canonicalPath;
		const staging = new ArtifactManager(target, {
			attemptId,
			...(this.#store ? { stagingParentStore: this.#store, stagingRelativePath } : {}),
		});
		staging.#stagingParent = this;
		try {
			if (issued && staging.#store) {
				const bound = staging.#store.subtreeRootAuthority;
				if (issued.rootDev !== String(bound.dev) || issued.rootIno !== String(bound.ino))
					throw new Error("artifact_staging_root_changed");
			} else if (pathRoot) {
				staging.#issuedPathRoot = pathRoot;
				staging.#assertPathRoot();
			} else throw new Error("artifact_staging_root_changed");
			staging.#dirCreated = true;
			staging.assertManagedBinding();
			this.#assertNamespace();
		} catch (error) {
			staging.#store?.close();
			throw error;
		}
		if (this.#isNamespaceScoped()) this.#activeStagings.add(staging);
		return staging;
	}

	ownsAttemptStaging(staging: ArtifactManager, attemptId: string): boolean {
		return staging.#stagingParent === this && staging.#attemptId === attemptId;
	}

	/** Reserve and publish a candidate's staged artifacts with a contiguous parent ID block. */
	async commitAttemptStaging(
		staging: ArtifactManager,
		attemptId: string,
		options?: { beforePublish?: (mapping: ReadonlyMap<string, string>) => Promise<void> | void },
	): Promise<ReadonlyMap<string, string>> {
		using _write = this.#beginWrite();
		this.#assertNamespace();
		if (staging.#stagingParent !== this || staging.#attemptId !== attemptId)
			throw new Error("Artifact staging ownership mismatch");
		assertSafeAttemptId(attemptId);
		if (
			staging.#stagingReleased ||
			staging.#activeWrites ||
			staging.#retirement ||
			this.#publishingAttempts.has(attemptId)
		)
			throw new Error("artifact_attempt_already_claimed");
		// Exclude duplicates before inventory yields, through publication and deferred settlement.
		this.#publishingAttempts.set(attemptId, staging);
		try {
			return await this.#publishAttempt(staging, options?.beforePublish);
		} catch (error) {
			this.#publishingAttempts.delete(attemptId);
			throw error;
		}
	}

	async #publishAttempt(
		staging: ArtifactManager,
		beforePublish?: (mapping: ReadonlyMap<string, string>) => Promise<void> | void,
	): Promise<ReadonlyMap<string, string>> {
		if (!staging.#isNamespaceScoped()) await checkLegacyArtifactWriter(staging.#dir, !!staging.#store);
		const files = this.#isNamespaceScoped() ? await staging.#listAttemptFiles() : await staging.listFiles();
		this.#assertNamespace();
		const inventory = staging.#inventory();
		assertNoPendingAttemptWrites(inventory);
		const names = new Set(inventory.entries.map(entry => entry.relativePath));
		names.delete("");
		if (files.length !== names.size || files.some(name => !names.has(name)))
			throw new Error("artifact_staging_inventory_changed");
		for (const name of staging.#savedFiles.keys()) if (!names.has(name)) throw new Error("staged_artifact_missing");
		for (const entry of inventory.entries) {
			const proof = staging.#savedFiles.get(entry.relativePath);
			if (proof && (String(proof.size) !== entry.size || proof.digest !== entry.sha256))
				throw new Error("artifact_staging_inventory_changed");
		}
		const ids = staging.#snapshotAllocatedIds();
		// Validate every source and destination before remapping references, without retaining file bodies.
		const manifest: { id: string | undefined; source: string; name: string }[] = [];
		const seen = new Set<string>();
		for (const filename of files) {
			if (/^\.artifact-id-\d+$/.test(filename)) continue;
			const id = /^(\d+)(?:\.|$)/.exec(filename)?.[1];
			if (id !== undefined) {
				if (!staging.#allocatedIds.has(id)) throw new Error("unmapped_staged_artifact");
				if (seen.has(id) || !/^\d+\.[a-zA-Z0-9_-]+\.log$/.test(filename))
					throw new Error("ambiguous_staged_artifact");
				seen.add(id);
			} else if (this.#isNamespaceScoped()) {
				assertNamespaceNamedArtifactAllowed(filename);
			}
			manifest.push({ id, source: filename, name: filename });
		}
		// An ID reservation alone is not proof this attempt published its body.
		for (const entry of manifest) {
			if (entry.id !== undefined && !staging.#savedFiles.has(entry.source))
				throw new Error("unmapped_staged_artifact");
		}
		const suffixById = new Map<string, string>();
		for (const entry of manifest) {
			if (entry.id !== undefined) suffixById.set(entry.id, entry.source.slice(entry.id.length));
		}
		const hasArtifacts = manifest.length > 0 || ids.length > 0;
		if (hasArtifacts) await this.#ensureDir(files);
		this.#assertNamespace();
		if (hasArtifacts) this.#notePreOwnMutation();
		const start =
			ids.length > 0
				? await this.#claimIdBlock(ids.length, (candidateId, offset) => {
						const suffix = suffixById.get(ids[offset]!);
						return suffix === undefined ? undefined : `${candidateId}${suffix}`;
					})
				: 0;
		this.#assertNamespace();
		if (hasArtifacts) this.#noteOwnMutation();
		const mapping = new Map<string, string>();
		for (let index = 0; index < ids.length; index++) mapping.set(ids[index]!, String(start + index));
		// Only metadata survives publication. Reopening a name at rollback would
		// instead authorize the object that replaced our publication.
		const published: AttemptPublication[] = [];
		try {
			for (const entry of manifest) {
				if (entry.id === undefined) continue;
				const mapped = mapping.get(entry.id);
				if (mapped === undefined) throw new Error("unmapped_staged_artifact");
				entry.name = mapped + entry.name.slice(entry.id.length);
			}
			// Object.freeze cannot freeze a Map's internal slots. The callback must
			// never share its map with the publication plan or the returned receipt.
			if (hasArtifacts) await beforePublish?.(snapshotArtifactMapping(mapping));
			// Even a mapping-only commit (no manifest body) must not return after a
			// beforePublish callback replaced the namespace generation.
			if (!this.#isNamespaceScoped() && beforePublish) {
				await checkLegacyArtifactWriter(this.#dir, !!this.#store, files);
				await checkLegacyArtifactWriter(staging.#dir, !!staging.#store);
			}
			this.#assertNamespace();
			if (hasArtifacts && beforePublish) {
				this.#notePreOwnMutation();
				this.#markLookupExternalRootChange();
			}
			for (const { source, name } of manifest) {
				this.#assertNamespace();
				const bytes = await staging.#readAttemptFile(source);
				this.#assertNamespace();
				const count = published.length;
				await this.#publishBytes(bytes, name, identity => {
					published.push({ filename: name, identity });
				});
				this.#reserveOwnArtifactId(name);
				if (published.length === count)
					throw new UnreceiptedPublicationError(
						name,
						"committed",
						new Error("managed_publish_identity_unavailable"),
					);
			}
			this.#assertNamespace();
			if (hasArtifacts) this.#noteOwnMutation();
			try {
				await staging.#retireAttempt(inventory);
			} catch (error) {
				const cleanup = classifyAttemptStagingCleanupFailure(error);
				if (cleanup.kind === "failure") throw cleanup.error;
			}
			this.#assertNamespace();
			this.#reservations.set(staging, published);
			return snapshotArtifactMapping(mapping);
		} catch (error) {
			// Cleanup is best-effort, but a durable removal failure must never be silent: it leaves a
			// published artifact behind under an id we are about to retire. Surface it alongside the
			// original publication error rather than dropping the boolean.
			const unremoved = await this.#rollbackPublications(published);
			if (unremoved.length > 0)
				throw new AggregateError(
					[error, new Error(`Failed to roll back published artifacts: ${unremoved.join(", ")}`)],
					error instanceof UnreceiptedPublicationError
						? `${error.message}; rollback failed for: ${unremoved.join(", ")}`
						: "Attempt-staging publication failed and rollback left artifacts behind.",
				);
			throw error;
		}
	}

	async #rollbackPublications(published: AttemptPublication[]): Promise<string[]> {
		const unremoved: string[] = [];
		for (const { filename, identity } of published.reverse()) {
			if (!(await this.#rollbackPublication(filename, identity))) unremoved.push(filename);
		}
		return unremoved;
	}

	async rollbackLastAttemptCommit(staging: ArtifactManager): Promise<void> {
		using _write = this.#beginWrite();
		const attemptId = staging.#attemptId;
		const reservation = this.#reservations.get(staging);
		if (!attemptId || !reservation) return;
		this.#reservations.delete(staging);
		let unremoved: string[];
		try {
			unremoved = await this.#rollbackPublications(reservation);
		} finally {
			// Rollback releases only the body cleanup list, never the numeric claims.
			this.#publishingAttempts.delete(attemptId);
		}
		if (unremoved.length > 0) throw new Error(`Failed to roll back published artifacts: ${unremoved.join(", ")}`);
	}

	finalizeLastAttemptCommit(staging: ArtifactManager): void {
		this.#assertNamespace();
		const attemptId = staging.#attemptId;
		if (attemptId && this.#reservations.delete(staging)) this.#publishingAttempts.delete(attemptId);
	}

	async discardAttemptStaging(): Promise<void> {
		if (!this.#stagingParent || !this.#attemptId) return;
		if (this.#retirement) return this.#retirement;
		if (this.#activeWrites || this.#isPublishing()) throw new Error("artifact_attempt_already_claimed");
		this.#assertNamespace();
		await this.#retireAttempt();
	}

	#retireAttempt(inventory?: NativeDirectoryTreeSnapshot): Promise<void> {
		// The path may be reused after detachment. Never reopen it on a second
		// discard, and never turn a failed retirement into a successful one.
		this.#retirement ??= Promise.resolve()
			.then(() => this.#removeAttempt(inventory))
			.finally(() => {
				// A failed retirement still closes the child. Preserve the rejection
				// and evidence, but do not permanently pin the parent descriptor.
				if (this.#stagingParent) this.#stagingParent.#activeStagings.delete(this);
			});
		return this.#retirement;
	}

	async #removeAttempt(inventory?: NativeDirectoryTreeSnapshot): Promise<void> {
		if (this.#store) {
			// Only an attempt manager owns a managed subtree that it may retire. A
			// normal manager's store is borrowed by this cleanup method and its root
			// must never become a deletion target.
			if (!this.#stagingParentStore || !this.#stagingRelativePath) return;
			const cleanupStore = this.#stagingParentStore;
			try {
				if (!this.#isNamespaceScoped()) await checkLegacyArtifactWriter(this.#dir, true);
				this.#assertNamespace();
				const snapshot = cleanupStore.captureTree(this.#stagingRelativePath);
				assertNoPendingAttemptWrites(snapshot);
				const issuedRoot = this.#store.subtreeRootAuthority;
				if (
					issuedRoot.canonicalPath !== path.resolve(this.#dir) ||
					snapshot.rootDev !== issuedRoot.dev.toString() ||
					snapshot.rootIno !== issuedRoot.ino.toString()
				)
					throw new Error("artifact_staging_root_changed");
				if (inventory && !isDeepStrictEqual(snapshot, inventory))
					throw new Error("artifact_staging_inventory_changed");
				// Stop using and release this attempt's retained writable root before
				// asking the parent authority to retire the tree. The exact tree snapshot
				// above is still checked by native removal; a concurrent change therefore
				// remains a refusal rather than being adopted. Never close the borrowed
				// parent store.
				this.#store.close();
				this.#assertNamespace();
				cleanupStore.removeTreeExpected(this.#stagingRelativePath, snapshot);
			} catch (error) {
				if (inventory || !(error instanceof Error && error.message === "not_found")) throw error;
			} finally {
				// Replacement, snapshot, and native cleanup failures also release only
				// the capability owned by this attempt manager.
				this.#store.close();
			}
		} else {
			await checkLegacyArtifactWriter(this.#dir, false);
			const expected = this.#inventory();
			assertNoPendingAttemptWrites(expected);
			if (inventory && !isDeepStrictEqual(expected, inventory))
				throw new Error("artifact_staging_inventory_changed");
			const root = expected.entries.find(entry => entry.relativePath === "");
			if (!root) throw new Error("unsafe_staged_artifact");
			const parent = fsSync.lstatSync(path.dirname(this.#dir), { bigint: true });
			const quarantineName = `.retiring-${randomUUID()}`;
			const result = piNatives.exactUnlink(this.#dir, {
				directory: true,
				dev: BigInt(root.dev),
				ino: BigInt(root.ino),
				size: BigInt(root.size),
				mtimeNs: BigInt(root.mtimeNs),
				parentDev: parent.dev,
				parentIno: parent.ino,
				quarantineName,
			});
			if (!result.ok || !result.detachedPath) {
				// A successor can arrive inside the native exchange. Restore that
				// directory only to a vacant name, never over a third generation.
				let recovery = result.detachedPath;
				if (
					result.code === "identity_mismatch" &&
					recovery === path.join(path.dirname(this.#dir), quarantineName)
				) {
					const current = fsSync.lstatSync(recovery, { bigint: true, throwIfNoEntry: false });
					if (
						current?.isDirectory() &&
						(String(current.dev) !== root.dev || String(current.ino) !== root.ino) &&
						piNatives.renameNoReplacePath(recovery, this.#dir).ok
					)
						recovery = undefined;
				}
				const retained = [
					recovery,
					result.retainedUnknownPath,
					result.retainedPlaceholderPath,
					result.retainedSuccessorPath,
				].filter(Boolean);
				throw new Error(
					`${result.code ?? "artifact_staging_root_changed"}${retained.length ? `; retained: ${retained.join(", ")}` : ""}`,
					{ cause: result },
				);
			}
			const detached = result.detachedPath;
			const files = expected.entries.filter(entry => entry.relativePath);
			// Directory rename changes its ctime; every child must still be the exact generation captured above.
			if (
				!isDeepStrictEqual(
					this.#inventory(detached).entries.filter(entry => entry.relativePath),
					files,
				)
			)
				throw new Error("artifact_staging_inventory_changed");
			// Once detached and validated, debris cleanup cannot revoke publication.
			// Never delete a changed child by name or recursively consume a late file.
			try {
				for (const file of files) await this.#removeDetachedFile(detached, root, file);
				await fs.rmdir(detached);
			} catch (error) {
				if (!inventory) throw new Error(`Artifact discard failed; retained: ${detached}`, { cause: error });
				logger.warn("Detached artifact attempt retained for cleanup", { detached, error: String(error) });
			}
		}
		this.#dirCreated = false;
	}

	async #removeDetachedFile(
		detached: string,
		root: NativeDirectoryTreeEntry,
		file: NativeDirectoryTreeEntry,
	): Promise<void> {
		const pathname = path.join(detached, file.relativePath);
		// The direct primitive checks its input both before and after its own
		// quarantine rename. That rename changes ctime, so check it here only.
		if (fsSync.lstatSync(pathname, { bigint: true }).ctimeNs !== BigInt(file.ctimeNs))
			throw new Error("artifact_staging_inventory_changed");
		// On Unix, an independent process can write through an already-open fd
		// even during exactUnlinkDirect's final check/unlink interval. Retain
		// a reader across unlink to recover bytes from that interval. Windows
		// denies concurrent writers while deleting via the verified handle.
		const fd =
			process.platform === "win32"
				? undefined
				: fsSync.openSync(
						pathname,
						fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK,
					);
		try {
			if (fd !== undefined) {
				const held = fsSync.fstatSync(fd, { bigint: true });
				if (!held.isFile() || held.dev !== BigInt(file.dev) || held.ino !== BigInt(file.ino))
					throw new Error("artifact_staging_inventory_changed");
			}
			const removed = piNatives.exactUnlinkDirect(pathname, {
				dev: BigInt(file.dev),
				ino: BigInt(file.ino),
				nlink: 1n,
				size: BigInt(file.size),
				parentDev: BigInt(root.dev),
				parentIno: BigInt(root.ino),
				mtimeNs: BigInt(file.mtimeNs),
				sha256: file.sha256,
				quarantineName: `.removing-${randomUUID()}`,
			});
			if (!removed.ok) throw new Error(removed.code ?? "artifact_staging_cleanup_failed");
			if (fd !== undefined) {
				// Unlink changes ctime, and a writer can restore mtime after an
				// equal-length overwrite. Trust only a stable, complete digest.
				const before = fsSync.fstatSync(fd, { bigint: true });
				let digest: string | undefined;
				if (before.size === BigInt(file.size) && before.mtimeNs === BigInt(file.mtimeNs)) {
					try {
						const hash = createHash("sha256");
						const size = Number(before.size);
						const chunk = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
						let offset = 0;
						while (offset < size) {
							const length = Math.min(chunk.length, size - offset);
							if (fsSync.readSync(fd, chunk, 0, length, offset) !== length) break;
							hash.update(chunk.subarray(0, length));
							offset += length;
						}
						if (BigInt(offset) === before.size) digest = hash.digest("hex");
					} catch (error) {
						logger.warn("Recovering unverifiable artifact", { pathname, error: String(error) });
					}
				}
				const after = fsSync.fstatSync(fd, { bigint: true });
				if (
					!digest ||
					digest !== file.sha256 ||
					after.size !== before.size ||
					after.mtimeNs !== before.mtimeNs ||
					after.ctimeNs !== before.ctimeNs
				) {
					// A new writer may already own pathname. Secure the late bytes
					// independently before trying to restore their original name.
					const retained = path.join(detached, `.recovered-${randomUUID()}`);
					const recovery = fsSync.openSync(retained, "wx", 0o600);
					try {
						const written = await Bun.write(Bun.file(recovery), Bun.file(fd).slice(0, Number(after.size)));
						if (BigInt(written) !== after.size) throw new Error("artifact_staging_recovery_short_write");
						fsSync.fsyncSync(recovery);
					} finally {
						fsSync.closeSync(recovery);
					}
					const restored = piNatives.renameNoReplacePath(retained, pathname);
					if (!restored.ok)
						throw new Error(`artifact_staging_inventory_changed; recovery: ${retained}`, { cause: restored });
					throw new Error("artifact_staging_inventory_changed");
				}
			}
		} finally {
			if (fd !== undefined) fsSync.closeSync(fd);
		}
	}

	/** Persist exact UTF-8 text for heap-eviction rehydration. */
	async publishExactText(text: string, options: ArtifactPublishOptions = {}): Promise<ArtifactPublishOutcome> {
		const bytes = Buffer.from(text, "utf8");
		const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES);
		if (options.persist === false) return { outcome: "unavailable", diagnostic: "artifact persistence disabled" };
		if (bytes.byteLength > maxBytes) return { outcome: "incomplete", bytes: bytes.byteLength, maxBytes };
		let published: AttemptPublication | undefined;
		let id: string | undefined;
		try {
			using _write = this.#beginWrite();
			const toolType = options.toolType ?? "evicted";
			if (this.#isNamespaceScoped()) {
				await this.#ensureDir();
				this.#assertNamespace();
				this.#notePreOwnMutation();
				id = String(await this.#claimIdBlock(1, candidate => this.#claimFilenameForToolType(candidate, toolType)));
				this.#assertNamespace();
				this.#noteOwnMutation();
				this.#trackNamespaceToolType(id, toolType);
				this.#allocatedIds.add(id);
			} else {
				id = (await this.allocatePath(toolType)).id;
			}
			const filename = this.#filename(id, toolType);
			this.#notePreOwnMutation();
			await this.#publishBytes(bytes, filename, identity => {
				published = { filename, identity };
			});
			this.#assertNamespace();
			this.#reserveOwnArtifactId(filename);
			this.#noteOwnRawPayload(filename);
			this.#noteOwnMutation();
			if (!published) throw new Error("managed_publish_identity_unavailable");
			const written = this.#store
				? this.#store.readExpected(filename)?.bytes
				: await fs.readFile(path.join(this.#dir, filename));
			this.#assertNamespace();
			if (!written || written.byteLength !== bytes.byteLength || sha256(written) !== sha256(bytes)) {
				throw new Error("artifact publication verification failed");
			}
			if (this.#stagingParent) this.#savedFiles.set(filename, { size: bytes.byteLength, digest: sha256(bytes) });
			return {
				outcome: "saved",
				// Keep authority out of the serializable handle and do not retain the output bytes.
				rollback: this.#rollbackPublication.bind(this, filename, published.identity),
				handle: {
					v: 1,
					artifactId: id,
					uri: `artifact://${id}`,
					encoding: "utf-8",
					bytes: bytes.byteLength,
					sha256: sha256(bytes),
					complete: true,
				},
			};
		} catch (error) {
			if (published) await this.#rollbackPublication(published.filename, published.identity);
			if (
				id !== undefined &&
				!(error instanceof Error && error.message === "managed_replace_cleanup_receipt_invalid")
			)
				this.#demoteClaimToEmpty(id);
			return { outcome: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
		}
	}

	#useOrdinaryPlainLookup(): boolean {
		return !this.#store && this.#attemptId === undefined && !this.#isNamespaceScoped();
	}

	#readLookupClaim(id: string, plainRoot?: ManagedDirectoryRoot): LookupClaimRead {
		this.#assertNamespace();
		// A claim filename over NAME_MAX cannot exist, but a shorter payload
		// filename for the same ID can; keep that legacy listing fallback.
		if (claimFilenameTooLong(id)) return { kind: "absent" };
		const claimName = `${ARTIFACT_CLAIM_PREFIX}${id}`;
		if (this.#store) {
			const claimPath = path.join(this.#dir, claimName);
			const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fsSync.constants;
			let fd: number;
			try {
				fd = fsSync.openSync(claimPath, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
				return { kind: "invalid" };
			}
			try {
				const before = fsSync.fstatSync(fd, { bigint: true });
				if (!before.isFile() || before.nlink !== 1n) return { kind: "invalid" };
				if (process.platform !== "win32") {
					const uid = process.geteuid?.();
					if ((uid !== undefined && before.uid !== BigInt(uid)) || (before.mode & 0o077n) !== 0n)
						return { kind: "invalid" };
				}
				if (before.size > BigInt(MAX_ARTIFACT_CLAIM_BYTES)) return { kind: "invalid" };
				if (!Number.isSafeInteger(Number(before.size)) || before.size < 0n) return { kind: "invalid" };
				if (before.size === 0n) return { kind: "empty", identity: { ino: before.ino, ctimeNs: before.ctimeNs } };
				const bytes = Buffer.alloc(Number(before.size));
				let offset = 0;
				while (offset < bytes.byteLength) {
					const count = fsSync.readSync(fd, bytes, offset, bytes.byteLength - offset, offset);
					if (count === 0) return { kind: "invalid" };
					offset += count;
				}
				const after = fsSync.fstatSync(fd, { bigint: true });
				const named = fsSync.lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
				if (!named) return { kind: "invalid" };
				if (
					!named.isFile() ||
					named.isSymbolicLink() ||
					after.dev !== before.dev ||
					after.ino !== before.ino ||
					after.nlink !== before.nlink ||
					named.dev !== before.dev ||
					named.ino !== before.ino
				)
					return { kind: "invalid" };
				const parsed = parseArtifactClaimBytes(bytes, id);
				return parsed.kind === "empty"
					? { kind: "empty", identity: { ino: before.ino, ctimeNs: before.ctimeNs } }
					: parsed;
			} catch {
				return { kind: "invalid" };
			} finally {
				try {
					fsSync.closeSync(fd);
				} catch {}
			}
		}
		const root = plainRoot!;
		const claimPath = path.join(root.canonicalPath, claimName);
		let stat: fsSync.BigIntStats | undefined;
		try {
			stat = fsSync.lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
		} catch {
			return { kind: "invalid" };
		}
		if (!stat) return { kind: "absent" };
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return { kind: "invalid" };
		if (stat.size > BigInt(MAX_ARTIFACT_CLAIM_BYTES)) return { kind: "invalid" };
		if (stat.size === 0n) return { kind: "empty", identity: { ino: stat.ino, ctimeNs: stat.ctimeNs } };
		let lease: ExplicitArtifactRead | null = null;
		let parsed: ParsedArtifactClaim = { kind: "invalid" };
		try {
			lease = openVerifiedArtifact(root, claimName);
			const bytes = lease.readRange(0, lease.size);
			parsed = parseArtifactClaimBytes(bytes, id);
		} catch {
			parsed = { kind: "invalid" };
		}
		try {
			lease?.close();
		} catch {
			parsed = { kind: "invalid" };
		}
		return parsed.kind === "empty" ? { kind: "empty", identity: { ino: stat.ino, ctimeNs: stat.ctimeNs } } : parsed;
	}

	async #resolveOrdinaryStore(id: string): Promise<StoreArtifactCapture | null> {
		const store = this.#store!;
		store.assertBound();
		store.verifyRootSecurity();
		const verifyLeaf = (filename: string): StoreArtifactCapture | null => {
			this.#assertNamespace();
			store.assertBound();
			const stat = store.captureArtifactDescriptor(filename);
			if (!stat) return null;
			if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error("source_changed");
			if (stat.size > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("artifact_capacity_exceeded");
			return { store, filename, size: stat.size, expectedDescriptor: stat };
		};
		const access: ArtifactLookupAccess<StoreArtifactCapture> = {
			readClaim: id => this.#readLookupClaim(id),
			verifyLeaf,
			listDirect: async id => {
				this.#assertNamespace();
				store.assertBound();
				const directory = await fs.opendir(this.#dir);
				const filename = await findArtifactFilename(directory, id);
				this.#assertNamespace();
				store.assertBound();
				return filename ? verifyLeaf(filename) : null;
			},
			ensureLegacyState: refresh => this.#ensureLegacyLookupState(refresh),
			legacyEntry: id => this.#lookupEntry(id),
			rootStampChanged: () => this.#lookupRootStampChanged(),
			listingStampChanged: () => this.#lookupListingStampChanged(),
		};
		const resolved = await resolveArtifactById(id, access);
		store.assertBound();
		store.verifyRootSecurity();
		return resolved;
	}

	async #resolveOrdinaryPlain(id: string): Promise<ExplicitArtifactRead | null> {
		if (typeof id !== "string" || !/^\d+$/.test(id)) return null;
		const root = bindArtifactRoot(this.#dir);
		if (!root) return null;
		const verifyLeaf = (filename: string): ExplicitArtifactRead | null => {
			this.#assertNamespace();
			try {
				const lease = openVerifiedArtifact(root, filename);
				assertManagedDirectoryRoot(root);
				return lease;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		};
		const access: ArtifactLookupAccess<ExplicitArtifactRead> = {
			readClaim: id => {
				const claim = this.#readLookupClaim(id, root);
				assertManagedDirectoryRoot(root);
				return claim;
			},
			verifyLeaf,
			listDirect: async id => {
				this.#assertNamespace();
				const directory = await fs.opendir(root.canonicalPath);
				const filename = await findArtifactFilename(directory, id);
				assertManagedDirectoryRoot(root);
				this.#assertNamespace();
				return filename ? verifyLeaf(filename) : null;
			},
			ensureLegacyState: async refresh => {
				const fresh = await this.#ensureLegacyLookupState(refresh);
				assertManagedDirectoryRoot(root);
				return fresh;
			},
			legacyEntry: id => this.#lookupEntry(id),
			rootStampChanged: () => this.#lookupRootStampChanged(),
			listingStampChanged: () => this.#lookupListingStampChanged(),
		};
		const resolved = await resolveArtifactById(id, access);
		assertManagedDirectoryRoot(root);
		return resolved;
	}

	async #captureManagedArtifact(id: string): Promise<{
		store: ManagedSessionDescendantStore;
		filename: string;
		size: number;
		expectedDescriptor: SessionStorageStat;
	} | null> {
		this.#assertNamespace();
		if (typeof id !== "string" || !/^\d+$/.test(id)) return null;
		if (this.#store && this.#attemptId === undefined && !this.#isNamespaceScoped()) {
			return await this.#resolveOrdinaryStore(id);
		}
		let store = this.#store;
		let filename: string | undefined;
		if (store) {
			store.assertBound();
			const directory = await fs.opendir(this.#dir);
			filename = await findArtifactFilename(directory, id);
		} else {
			// Path-backed attempts still require a strict private inventory. Never
			// reopen a selected name via Bun.file: it would follow a later symlink.
			const root = fsSync.lstatSync(this.#dir, { bigint: true, throwIfNoEntry: false });
			if (!root && !this.#dirCreated) return null;
			if (!root?.isDirectory()) throw new Error("unsafe_staged_artifact");
			this.#assertPathRoot();
			const bound = this.#issuedPathRoot ?? managedDirectoryRoot(this.#dir);
			if (bound.dev !== canonicalDeviceId(root.dev) || bound.ino !== canonicalFileId(root.ino))
				throw new Error("unsafe_staged_artifact");
			store = new ManagedSessionDescendantStore(
				bound,
				this.#dir,
				undefined,
				"default",
				this.#dir,
				bound,
				"read-only",
			);
			const listed = await this.#listAttemptFiles();
			filename = await findArtifactFilename(listed, id);
		}
		this.#assertNamespace();
		store.assertBound();
		if (!filename) return null;
		// The name is not authority. Bind this leaf through the store before
		// reading any bytes, without snapshotting unrelated session outputs.
		const stat = store.captureArtifactDescriptor(filename);
		if (!stat) return null;
		if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error("source_changed");
		// Managed stores retain their whole-file ceiling. Path-backed attempts
		// bound each actual read materialization instead, so sparse leaves stay
		// readable through short bounded ranges.
		if (this.#store && stat.size > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("artifact_capacity_exceeded");
		return { store, filename, size: stat.size, expectedDescriptor: stat };
	}

	/** Bind size and subsequent byte reads to one verified leaf, never to a reopened pathname. */
	async captureManagedRead(id: string) {
		if (!this.#store && !this.#issuedPathRoot) throw new Error("Managed artifact read requires retained authority");
		return this.#captureRead(id);
	}

	async #captureRead(id: string) {
		const artifact = await this.#captureManagedArtifact(id);
		if (!artifact) return null;
		const { store } = artifact;
		const readBytes = (range: ArtifactByteRange = {}): Uint8Array => {
			this.#assertNamespace();
			const { start, endExclusive } = normalizeByteRange(artifact.size, range);
			this.#assertNamespace();
			const length = Math.max(0, endExclusive - start);
			if (length > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("artifact_capacity_exceeded");
			let bytes: Uint8Array;
			if (length <= ARTIFACT_RANGE_READ_CHUNK_BYTES) {
				bytes = store.readRangeExpectedSync(artifact.filename, start, length, artifact.expectedDescriptor).bytes;
			} else {
				const complete = Buffer.allocUnsafe(length);
				let offset = 0;
				while (offset < length) {
					const chunkLength = Math.min(ARTIFACT_RANGE_READ_CHUNK_BYTES, length - offset);
					const chunk = store.readRangeExpectedSync(
						artifact.filename,
						start + offset,
						chunkLength,
						artifact.expectedDescriptor,
					).bytes;
					complete.set(chunk, offset);
					offset += chunk.byteLength;
				}
				bytes = complete;
			}
			return bytes;
		};
		const readRange = (range?: ArtifactByteRange) => new TextDecoder().decode(readBytes(range));
		return { filename: artifact.filename, size: artifact.size, readRange, readBytes };
	}

	async readRange(id: string, range: ArtifactByteRange = {}): Promise<string> {
		if (this.#store || this.#attemptId !== undefined) {
			const artifact = await this.#captureRead(id);
			if (!artifact) throw new Error(`artifact://${id} not found`);
			return artifact.readRange(range);
		}
		const artifact = this.#useOrdinaryPlainLookup()
			? await this.#resolveOrdinaryPlain(id)
			: await openVerifiedArtifactById(this.#dir, id);
		if (!artifact) throw new Error(`artifact://${id} not found`);
		try {
			const { start, endExclusive } = normalizeByteRange(artifact.size, range);
			return new TextDecoder().decode(artifact.readRange(start, endExclusive - start));
		} finally {
			artifact.close();
		}
	}

	async openReadStream(id: string, range: ArtifactByteRange = {}): Promise<ReadableStream<Uint8Array>> {
		const artifact =
			this.#store || this.#attemptId !== undefined
				? await this.#captureManagedArtifact(id)
				: this.#useOrdinaryPlainLookup()
					? await this.#resolveOrdinaryPlain(id)
					: await openVerifiedArtifactById(this.#dir, id);
		this.#assertNamespace();
		if (!artifact) throw new Error(`artifact://${id} not found`);
		const { start, endExclusive } = normalizeByteRange(artifact.size, range);
		this.#assertNamespace();
		const lease =
			"store" in artifact ? artifact.store.openReadLease(artifact.filename, artifact.expectedDescriptor) : artifact;
		let offset = start;
		let closed = false;
		const closeLease = (): void => {
			if (closed) return;
			closed = true;
			lease.close();
		};
		const closeAfterFailure = (): void => {
			try {
				closeLease();
			} catch {
				// Keep the read failure as the stream's observable error.
			}
		};
		return new ReadableStream<Uint8Array>(
			{
				start: controller => {
					try {
						if (offset !== endExclusive) return;
						this.#assertNamespace();
						closeLease();
						controller.close();
					} catch (error) {
						closeAfterFailure();
						controller.error(error);
					}
				},
				pull: controller => {
					if (closed) return;
					try {
						this.#assertNamespace();
						const length = Math.min(ARTIFACT_STREAM_CHUNK_BYTES, endExclusive - offset);
						const bytes = lease.readRange(offset, length);
						this.#assertNamespace();
						if (bytes.byteLength !== length) throw new Error("range_not_present");
						offset += bytes.byteLength;
						if (offset === endExclusive) closeLease();
						controller.enqueue(bytes);
						if (offset === endExclusive) controller.close();
					} catch (error) {
						closeAfterFailure();
						controller.error(error);
					}
				},
				cancel: () => {
					closeLease();
				},
			},
			{ highWaterMark: 0 },
		);
	}

	/**
	 * Get the full path to an artifact file.
	 * Returns null if artifact doesn't exist.
	 *
	 * @param id Artifact ID (numeric string)
	 */
	async getPath(id: string): Promise<string | null> {
		if (typeof id !== "string" || !/^\d+$/.test(id)) return null;
		if (this.#store || this.#attemptId !== undefined) {
			const artifact = await this.#captureManagedArtifact(id);
			this.#assertNamespace();
			return artifact ? path.join(this.#dir, artifact.filename) : null;
		}
		const artifact = this.#useOrdinaryPlainLookup()
			? await this.#resolveOrdinaryPlain(id)
			: await openVerifiedArtifactById(this.#dir, id);
		this.#assertNamespace();
		if (!artifact) return null;
		artifact.close();
		return path.join(this.#dir, artifact.filename);
	}
}
