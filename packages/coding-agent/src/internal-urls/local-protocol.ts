import { createHash, randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { NativeDirectoryTreeSnapshot, NativeNoReplaceResult } from "@gajae-code/natives";
import { getLocalRootsDir, hasFsCode, isEacces, isEnoent } from "@gajae-code/utils";
import { isNativeLockContentionCode, withFileLock } from "../config/file-lock";
import { AgentRegistry } from "../registry/agent-registry";
import { parseInternalUrl } from "./parse";
import { validateRelativePath } from "./skill-protocol";
import type { InternalResource, InternalUrl, ProtocolHandler } from "./types";

type NativeLocalBindings = Pick<
	typeof import("@gajae-code/natives"),
	"exactRemoveDirectoryTree" | "renameNoReplacePath" | "renameNoReplacePathAsync" | "snapshotDirectoryTree"
>;

let nativeLocalBindings: NativeLocalBindings | undefined;

function nativeLocal(): NativeLocalBindings {
	if (!nativeLocalBindings) {
		nativeLocalBindings = require("@gajae-code/natives") as NativeLocalBindings;
	}
	return nativeLocalBindings;
}

export interface ManagedLegacyLocalMigrationEntry {
	readonly relativePath: string;
	readonly kind: "directory" | "file";
	readonly bytes?: Uint8Array;
	/** Stream source file by path instead of buffering the payload in memory. */
	readonly sourcePath?: string;
	readonly size?: bigint;
	readonly sha256?: string;
}

/** Opaque authority for a managed session's legacy `local` artifact tree. */
export interface ManagedLegacyLocalMigrationSource {
	/**
	 * Synchronously reports whether the legacy `local` tree may exist. Return
	 * false only when it is provably absent (ENOENT); any other probe failure must
	 * return true so the async migration gate stays in charge.
	 */
	hasLegacySourceSync(): boolean;
	capture(): Promise<{
		readonly snapshot: NativeDirectoryTreeSnapshot;
		readonly entries: readonly ManagedLegacyLocalMigrationEntry[];
	} | null>;
	retire(snapshot: NativeDirectoryTreeSnapshot): void;
}

export interface LocalProtocolOptions {
	/** Agent-state directory for this session's profile-scoped managed local root. */
	getAgentDir?: () => string | undefined;
	getArtifactsDir?: () => string | null;
	isManagedDestination?: () => boolean;
	getManagedLegacyLocalMigrationSource?: () => ManagedLegacyLocalMigrationSource | null;
	getCredentialSessionId?: () => string | null;
	getSessionId?: () => string | null;
}

function parseLocalUrl(input: string): InternalUrl {
	return parseInternalUrl(input);
}

function ensureWithinRoot(targetPath: string, rootPath: string): void {
	if (targetPath !== rootPath && !targetPath.startsWith(`${rootPath}${path.sep}`)) {
		throw new Error("local:// URL escapes local root");
	}
}

function toLocalValidationError(error: unknown): Error {
	const message = error instanceof Error ? error.message : String(error);
	return new Error(message.replace("skill://", "local://"));
}

function getContentType(filePath: string): InternalResource["contentType"] {
	const ext = path.extname(filePath).toLowerCase();
	if (ext === ".md") return "text/markdown";
	if (ext === ".json") return "application/json";
	return "text/plain";
}

async function listFilesRecursively(rootPath: string): Promise<string[]> {
	const pending = [""];
	const files: string[] = [];

	while (pending.length > 0) {
		const relativeDir = pending.pop();
		if (relativeDir === undefined) continue;
		const absoluteDir = path.join(rootPath, relativeDir);
		const entries = await fs.readdir(absoluteDir, { withFileTypes: true });

		for (const entry of entries) {
			if (entry.name === LEGACY_MIGRATION_MARKER) continue;
			const entryPath = path.join(relativeDir, entry.name);
			if (entry.isDirectory()) {
				pending.push(entryPath);
				continue;
			}
			if (entry.isFile()) {
				files.push(entryPath.replaceAll(path.sep, "/"));
			}
		}
	}

	return files.sort((a, b) => a.localeCompare(b));
}
function localListingLabel(file: string): string {
	return file.replace(/[\\[\]\r\n]/g, character => {
		switch (character) {
			case "\r":
				return "\\r";
			case "\n":
				return "\\n";
			default:
				return `\\${character}`;
		}
	});
}

function localListingHref(file: string): string {
	return file
		.split("/")
		.map(component => encodeURIComponent(component).replaceAll("(", "%28").replaceAll(")", "%29"))
		.join("/");
}

async function buildListing(url: InternalUrl, localRoot: string): Promise<InternalResource> {
	const files = await listFilesRecursively(localRoot);
	const listing =
		files.length === 0
			? "(empty)"
			: files.map(file => `- [${localListingLabel(file)}](local://${localListingHref(file)})`).join("\n");
	const content =
		`# Local\n\n` +
		`Persistent session-scoped storage for large intermediate data, subagent handoffs, and reusable planning artifacts. ` +
		`Keep files you reuse across turns here or in the project tree, not in /tmp; /tmp may be cleared on reboot.\n\n` +
		`Root: ${localRoot}\n\n` +
		`${files.length} file${files.length === 1 ? "" : "s"} available:\n\n` +
		`${listing}\n`;

	return {
		url: url.href,
		content,
		contentType: "text/markdown",
		size: Buffer.byteLength(content, "utf-8"),
		sourcePath: localRoot,
	};
}

function extractRelativePath(url: InternalUrl): string {
	const host = url.rawHost || url.hostname;
	const pathname = url.rawPathname ?? url.pathname;
	const encodedAuthority = /^local:\/\/([^/?#]*)/i.exec(url.href)?.[1] ?? "";
	const validatedHost = host;
	let decodedPathname = pathname;
	try {
		const decodedAuthority = decodeURIComponent(encodedAuthority);
		if (host && decodedAuthority !== host) throw new Error("authority_mismatch");
		decodedPathname = decodeURIComponent(pathname.replaceAll("\\", "/"));
	} catch {
		throw new Error(`Invalid URL encoding in local:// path: ${url.href}`);
	}
	const combined = validatedHost
		? decodedPathname && decodedPathname !== "/"
			? `${validatedHost}${decodedPathname}`
			: validatedHost
		: decodedPathname && decodedPathname !== "/"
			? decodedPathname.slice(1)
			: "";
	if (!combined) return "";
	try {
		validateRelativePath(combined);
	} catch (error) {
		throw toLocalValidationError(error);
	}
	return combined;
}

function safeSessionId(options: LocalProtocolOptions): string {
	const sessionId = (options.getSessionId?.() ?? "session").replace(/[^a-zA-Z0-9_.-]/g, "_");
	return sessionId === "" || sessionId === "." || sessionId === ".." ? "session" : sessionId;
}

async function assertDirectoryNotSymlink(directoryPath: string): Promise<void> {
	const stat = await fs.lstat(directoryPath);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error("Unsafe local:// root");
	}
}

/** Group-write and world-write bits. Either one lets another user rename the session directory. */
const GROUP_OR_WORLD_WRITABLE = 0o022;

interface DirectoryIdentityStat {
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
	dev: number;
	ino: number;
	uid: number;
	mode: number;
}

interface ManagedRootIdentity {
	readonly dev: number;
	readonly ino: number;
	readonly uid: number;
}

function isUnsafeDirectory(stat: DirectoryIdentityStat): boolean {
	return !stat.isDirectory() || stat.isSymbolicLink();
}

function managedRootIdentity(stat: DirectoryIdentityStat): ManagedRootIdentity {
	return { dev: stat.dev, ino: stat.ino, uid: stat.uid };
}

function sameManagedRoot(stat: DirectoryIdentityStat, recorded: ManagedRootIdentity): boolean {
	if (isUnsafeDirectory(stat) || stat.dev !== recorded.dev || stat.ino !== recorded.ino) return false;
	// A later chmod to 0755 keeps the same directory. Only a writable bit, a new
	// inode, or a different owner means the root was replaced or opened up.
	if (process.platform === "win32") return true;
	return stat.uid === recorded.uid && (stat.mode & GROUP_OR_WORLD_WRITABLE) === 0;
}

/**
 * An existing managed session directory is adopted only when this user owns it
 * and the group and world cannot write it. Windows has no POSIX owner bits.
 */
function assertAdoptedManagedRoot(stat: DirectoryIdentityStat): void {
	if (isUnsafeDirectory(stat)) throw new Error("Unsafe local:// root");
	if (process.platform === "win32") return;
	const uid = process.getuid?.();
	if (uid === undefined || stat.uid !== uid || (stat.mode & GROUP_OR_WORLD_WRITABLE) !== 0) {
		throw new Error("Unsafe local:// root");
	}
}

function assertManagedParentSync(localRoot: string): void {
	let parentStat: fsSync.Stats;
	try {
		parentStat = fsSync.lstatSync(path.dirname(localRoot));
	} catch {
		throw new Error("Unsafe local:// root");
	}
	assertAdoptedManagedRoot(parentStat);
}

/**
 * Keep a pinned root unless a changed inode is validated as a settled
 * recreation. A root created by this call may be rebound after migration.
 */
function acceptManagedRootForInit(
	localRoot: string,
	rootStat: DirectoryIdentityStat,
	recorded: ManagedRootIdentity | undefined,
	adoptedExisting: boolean,
): void {
	if (recorded && adoptedExisting) {
		if (sameManagedRoot(rootStat, recorded)) return;
		const pending = pendingCreatedRoots.get(localRoot);
		if (pending && sameManagedRoot(rootStat, pending)) return;
		if (isSettledRecreatedManagedRoot(localRoot, rootStat)) return;
		throw new Error("Unsafe local:// root");
	}
	if (recorded || adoptedExisting) {
		assertAdoptedManagedRoot(rootStat);
		return;
	}
	if (isUnsafeDirectory(rootStat)) throw new Error("Unsafe local:// root");
}

/**
 * A pinned root whose inode changed is still ours when a gjc initializer
 * completed it: the temp sweeper (or `gjc gc`) removed the directory and
 * another process for the same session recreated it, writing a settled
 * migration marker. POSIX owner and write-bit checks on the root and parent
 * protect this exception. Windows changed-inode adoption stays fail-closed
 * until this path validates the replacement's identity and ACLs.
 */
function isSettledRecreatedManagedRoot(localRoot: string, rootStat: DirectoryIdentityStat): boolean {
	if (process.platform === "win32") return false;
	try {
		assertAdoptedManagedRoot(rootStat);
		assertManagedParentSync(localRoot);
		const marker = path.join(localRoot, LEGACY_MIGRATION_MARKER);
		const markerStat = fsSync.lstatSync(marker);
		if (!markerStat.isFile() || markerStat.isSymbolicLink()) return false;
		return isSettledMigrationMarkerValue(fsSync.readFileSync(marker, "utf8"));
	} catch {
		return false;
	}
}

const LEGACY_MIGRATION_MARKER = ".gjc-local-legacy-migrated-v1";
const MAX_LEGACY_LOCAL_BYTES = 64 * 1024 * 1024;
const MAX_LEGACY_MIGRATION_MANIFEST_BYTES = 16n * 1024n * 1024n;
const LEGACY_MIGRATION_STAGING_SOURCES = ["temporary", "artifacts"] as const;
type LegacyMigrationStagingSource = (typeof LEGACY_MIGRATION_STAGING_SOURCES)[number];

type LegacyMigrationState = "complete" | "cleanup_pending" | "absent";

/**
 * Marker values that mean legacy migration has settled for this root and the
 * synchronous resolver may proceed. `cleanup_pending` counts: the entries are
 * installed and content-verified, and only retirement of the legacy source is
 * outstanding. Must stay in sync with {@link readMigrationMarker}, which the
 * async gate uses to decide the same question.
 */
function isSettledMigrationMarkerValue(value: string): boolean {
	return value === "verified\n" || value === "absent\n" || value === "cleanup_pending\n";
}

interface LegacyEntrySnapshot {
	readonly relativePath: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly digest?: string;
	readonly bytes?: Buffer;
}
interface LegacyIdentityStat {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
}

function matchesSnapshot(stat: LegacyIdentityStat, snapshot: LegacyEntrySnapshot): boolean {
	return stat.dev === snapshot.dev && stat.ino === snapshot.ino && stat.size === snapshot.size;
}

async function snapshotDirectory(directoryPath: string, relativePath: string): Promise<LegacyEntrySnapshot> {
	const stat = await fs.lstat(directoryPath, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe legacy local:// migration source");
	return { relativePath, dev: stat.dev, ino: stat.ino, size: stat.size };
}

interface CanonicalLegacyRoot {
	readonly root: string;
	readonly identity: LegacyEntrySnapshot;
}

async function canonicalLegacyRoot(artifactsDir: string): Promise<CanonicalLegacyRoot> {
	const lexicalRoot = path.resolve(artifactsDir, "local");
	const lexicalIdentity = await snapshotDirectory(lexicalRoot, "");
	const [canonicalArtifactsDir, canonicalRoot] = await Promise.all([
		fs.realpath(path.resolve(artifactsDir)),
		fs.realpath(lexicalRoot),
	]);
	if (canonicalRoot === canonicalArtifactsDir) throw new Error("Unsafe legacy local:// migration source");
	ensureWithinRoot(canonicalRoot, canonicalArtifactsDir);
	const canonicalIdentity = await snapshotDirectory(canonicalRoot, "");
	if (!matchesSnapshot(canonicalIdentity, lexicalIdentity))
		throw new Error("Legacy local:// migration source changed during capture");
	return { root: canonicalRoot, identity: lexicalIdentity };
}

async function snapshotRegularFile(
	filePath: string,
	relativePath: string,
	options: { maxBytes: bigint; sizeLimitError?: string },
): Promise<LegacyEntrySnapshot> {
	const before = await fs.lstat(filePath, { bigint: true });
	if (!before.isFile() || before.isSymbolicLink()) throw new Error("Unsafe legacy local:// migration source");
	if (before.size > options.maxBytes) {
		throw new Error(options.sizeLimitError ?? "Legacy local:// migration exceeds the safe size limit");
	}
	const flags = fsSync.constants.O_RDONLY | (process.platform === "win32" ? 0 : (fsSync.constants.O_NOFOLLOW ?? 0));
	const handle = await fs.open(filePath, flags);
	try {
		const opened = await handle.stat({ bigint: true });
		const identity = { relativePath, dev: before.dev, ino: before.ino, size: before.size };
		if (!opened.isFile() || !matchesSnapshot(opened, identity))
			throw new Error("Legacy local:// migration source changed during capture");
		const bytes = Buffer.alloc(Number(before.size));
		let offset = 0;
		while (offset < bytes.byteLength) {
			const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
			if (bytesRead === 0) throw new Error("Legacy local:// migration source changed during capture");
			offset += bytesRead;
		}
		const after = await fs.lstat(filePath, { bigint: true });
		if (!matchesSnapshot(after, identity)) throw new Error("Legacy local:// migration source changed during capture");
		return { ...identity, digest: createHash("sha256").update(bytes).digest("hex"), bytes };
	} finally {
		await handle.close();
	}
}

const STREAM_COPY_CHUNK_BYTES = 64 * 1024;

async function streamRegularFileDigest(
	filePath: string,
	relativePath: string,
	options: { maxBytes?: bigint; sizeLimitError?: string } = {},
): Promise<LegacyEntrySnapshot> {
	const before = await fs.lstat(filePath, { bigint: true });
	if (!before.isFile() || before.isSymbolicLink()) throw new Error("Unsafe legacy local:// migration source");
	if (options.maxBytes !== undefined && before.size > options.maxBytes) {
		throw new Error(options.sizeLimitError ?? "Legacy local:// migration exceeds the safe size limit");
	}
	const flags = fsSync.constants.O_RDONLY | (process.platform === "win32" ? 0 : (fsSync.constants.O_NOFOLLOW ?? 0));
	const handle = await fs.open(filePath, flags);
	try {
		const opened = await handle.stat({ bigint: true });
		const identity = { relativePath, dev: before.dev, ino: before.ino, size: before.size };
		if (!opened.isFile() || !matchesSnapshot(opened, identity))
			throw new Error("Legacy local:// migration source changed during capture");
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(STREAM_COPY_CHUNK_BYTES);
		let total = 0n;
		while (true) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) break;
			total += BigInt(bytesRead);
			if (total > before.size) throw new Error("Legacy local:// migration source changed during capture");
			hash.update(chunk.subarray(0, bytesRead));
		}
		if (total !== before.size) throw new Error("Legacy local:// migration source changed during capture");
		const after = await fs.lstat(filePath, { bigint: true });
		if (!matchesSnapshot(after, identity)) throw new Error("Legacy local:// migration source changed during capture");
		return { ...identity, digest: hash.digest("hex") };
	} finally {
		await handle.close();
	}
}

async function copySourceFileStreaming(
	sourcePath: string,
	destinationPath: string,
	expected: { relativePath: string; dev: bigint; ino: bigint; size: bigint; digest: string },
): Promise<void> {
	const before = await fs.lstat(sourcePath, { bigint: true });
	if (!before.isFile() || before.isSymbolicLink()) throw new Error("Unsafe legacy local:// migration source");
	if (before.dev !== expected.dev || before.ino !== expected.ino || before.size !== expected.size)
		throw new Error("Legacy local:// migration source changed during capture");
	const flags = fsSync.constants.O_RDONLY | (process.platform === "win32" ? 0 : (fsSync.constants.O_NOFOLLOW ?? 0));
	const source = await fs.open(sourcePath, flags);
	let destination: fs.FileHandle | undefined;
	try {
		const opened = await source.stat({ bigint: true });
		if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== expected.size) {
			throw new Error("Legacy local:// migration source changed during capture");
		}
		destination = await fs.open(destinationPath, "wx", 0o600);
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(STREAM_COPY_CHUNK_BYTES);
		let total = 0n;
		while (true) {
			const { bytesRead } = await source.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) break;
			const slice = chunk.subarray(0, bytesRead);
			total += BigInt(bytesRead);
			if (total > expected.size) throw new Error("Legacy local:// migration source changed during capture");
			hash.update(slice);
			let written = 0;
			while (written < bytesRead) {
				const result = await destination.write(slice, written, bytesRead - written);
				written += result.bytesWritten;
			}
		}
		if (total !== expected.size || hash.digest("hex") !== expected.digest)
			throw new Error("Legacy local:// migration source changed during capture");
		const after = await fs.lstat(sourcePath, { bigint: true });
		if (
			!matchesSnapshot(after, {
				relativePath: expected.relativePath,
				dev: before.dev,
				ino: before.ino,
				size: expected.size,
			})
		) {
			throw new Error("Legacy local:// migration source changed during capture");
		}
	} finally {
		await destination?.close();
		await source.close();
	}
}

function manifestsMatch(left: readonly LegacyEntrySnapshot[], right: readonly LegacyEntrySnapshot[]): boolean {
	return (
		left.length === right.length &&
		left.every(
			(entry, index) =>
				entry.relativePath === right[index]?.relativePath &&
				entry.dev === right[index]?.dev &&
				entry.ino === right[index]?.ino &&
				entry.size === right[index]?.size &&
				entry.digest === right[index]?.digest,
		)
	);
}

async function captureLegacyManifest(
	root: string,
	expectedRootIdentity: LegacyEntrySnapshot,
): Promise<readonly LegacyEntrySnapshot[]> {
	const manifest: LegacyEntrySnapshot[] = [];
	let copiedBytes = 0n;
	const captureDirectory = async (directoryPath: string, relativePath: string): Promise<void> => {
		const directory = await snapshotDirectory(directoryPath, relativePath);
		if (relativePath === "" && !matchesSnapshot(directory, expectedRootIdentity))
			throw new Error("Legacy local:// migration source changed during capture");
		manifest.push(directory);
		const entries = (await fs.readdir(directoryPath, { withFileTypes: true })).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const entry of entries) {
			const entryPath = path.join(directoryPath, entry.name);
			const entryRelativePath = relativePath ? `${relativePath}/${entry.name}` : entry.name;
			if (entry.name === LEGACY_MIGRATION_MARKER) throw new Error("Unsafe legacy local:// migration source");
			if (entry.isDirectory()) await captureDirectory(entryPath, entryRelativePath);
			else {
				const file = await snapshotRegularFile(entryPath, entryRelativePath, {
					maxBytes: BigInt(MAX_LEGACY_LOCAL_BYTES) - copiedBytes,
				});
				copiedBytes += file.size;
				if (copiedBytes > BigInt(MAX_LEGACY_LOCAL_BYTES))
					throw new Error("Legacy local:// migration exceeds the safe size limit");
				manifest.push(file);
			}
		}
		const after = await fs.lstat(directoryPath, { bigint: true });
		if (!matchesSnapshot(after, directory))
			throw new Error("Legacy local:// migration source changed during capture");
	};
	await captureDirectory(root, "");
	return manifest;
}

async function copyLegacyManifest(
	source: string,
	destination: string,
	manifest: readonly LegacyEntrySnapshot[],
): Promise<void> {
	for (const entry of manifest) {
		if (entry.relativePath === "") {
			await fs.mkdir(destination, { mode: 0o700 });
			continue;
		}
		const from = path.join(source, entry.relativePath);
		const to = path.join(destination, entry.relativePath);
		if (entry.digest === undefined) {
			await fs.mkdir(to, { mode: 0o700 });
			continue;
		}
		const captured = await snapshotRegularFile(from, entry.relativePath, {
			maxBytes: entry.size,
			sizeLimitError: "Legacy local:// migration source changed during capture",
		});
		if (captured.digest !== entry.digest || !matchesSnapshot(captured, entry))
			throw new Error("Legacy local:// migration source changed during capture");
		if (entry.bytes === undefined) throw new Error("Legacy local:// migration snapshot is incomplete");
		await fs.writeFile(to, entry.bytes, { mode: 0o600, flag: "wx" });
		const copied = await fs.readFile(to);
		if (createHash("sha256").update(copied).digest("hex") !== entry.digest)
			throw new Error("Legacy local:// migration destination verification failed");
	}
}

interface MigrationContentEntry {
	readonly relativePath: string;
	readonly kind: "directory" | "file";
	readonly size?: bigint;
	readonly sha256?: string;
}

type MigrationStagingEntry = NativeDirectoryTreeSnapshot["entries"][number];

function sameMigrationContent(
	expected: readonly MigrationContentEntry[],
	actual: readonly MigrationContentEntry[],
): boolean {
	if (expected.length !== actual.length) return false;
	const byPath = (left: MigrationContentEntry, right: MigrationContentEntry) =>
		left.relativePath.localeCompare(right.relativePath);
	const orderedExpected = [...expected].sort(byPath);
	const orderedActual = [...actual].sort(byPath);
	return orderedExpected.every((entry, index) => {
		const observed = orderedActual[index];
		if (!observed || entry.relativePath !== observed.relativePath || entry.kind !== observed.kind) return false;
		return entry.kind === "directory" || (entry.size === observed.size && entry.sha256 === observed.sha256);
	});
}

function relativeToMigrationTop(relativePath: string, top: string): string {
	return relativePath === top ? "" : relativePath.slice(top.length + 1).replaceAll(path.sep, "/");
}

function legacyContentForTop(manifest: readonly LegacyEntrySnapshot[], top: string): MigrationContentEntry[] {
	return manifest
		.filter(entry => entry.relativePath === top || entry.relativePath.startsWith(`${top}/`))
		.map(entry => ({
			relativePath: relativeToMigrationTop(entry.relativePath, top),
			kind: entry.digest === undefined ? "directory" : "file",
			...(entry.digest === undefined ? {} : { size: entry.size, sha256: entry.digest }),
		}));
}

function managedContentForTop(
	entries: readonly ManagedLegacyLocalMigrationEntry[],
	top: string,
): MigrationContentEntry[] {
	return entries
		.filter(entry => entry.relativePath === top || entry.relativePath.startsWith(`${top}/`))
		.map(entry => ({
			relativePath: relativeToMigrationTop(entry.relativePath, top),
			kind: entry.kind,
			...(entry.kind === "file"
				? { size: entry.size ?? BigInt(entry.bytes?.byteLength ?? 0), sha256: entry.sha256 }
				: {}),
		}));
}

function stagingContentForTop(entries: readonly MigrationContentEntry[], top: string): MigrationContentEntry[] {
	return entries
		.filter(entry => entry.relativePath === top || entry.relativePath.startsWith(`${top}/`))
		.map(entry => ({
			relativePath: relativeToMigrationTop(entry.relativePath, top),
			kind: entry.kind,
			...(entry.kind === "file" ? { size: entry.size, sha256: entry.sha256 } : {}),
		}));
}

function migrationContentContains(
	expected: readonly MigrationContentEntry[],
	actual: readonly MigrationContentEntry[],
): boolean {
	const actualByPath = new Map(actual.map(entry => [entry.relativePath, entry]));
	return expected.every(entry => {
		const observed = actualByPath.get(entry.relativePath);
		if (!observed || entry.kind !== observed.kind) return false;
		return entry.kind === "directory" || (entry.size === observed.size && entry.sha256 === observed.sha256);
	});
}

function destinationDirectoryContent(destination: string): MigrationContentEntry[] {
	const captured = nativeLocal().snapshotDirectoryTree(destination);
	if (!captured.ok || !captured.snapshot) throw new Error("Unsafe local:// migration destination");
	return captured.snapshot.entries.map(entry => {
		if (entry.kind !== "directory" && entry.kind !== "file") {
			throw new Error("Unsafe local:// migration destination");
		}
		return {
			relativePath: entry.relativePath,
			kind: entry.kind,
			...(entry.kind === "file" ? { size: BigInt(entry.size), sha256: entry.sha256 } : {}),
		};
	});
}

async function mergeStagedMigrationDirectory(
	stagedEntry: string,
	destination: string,
	expected: readonly MigrationContentEntry[],
): Promise<void> {
	if (expected[0]?.kind !== "directory") {
		throw new Error("Legacy local:// migration destination is ambiguous");
	}
	if (migrationContentContains(expected, destinationDirectoryContent(destination))) return;

	const entries = expected
		.filter(entry => entry.relativePath !== "")
		.toSorted((left, right) => {
			const depthDifference = left.relativePath.split("/").length - right.relativePath.split("/").length;
			return depthDifference || left.relativePath.localeCompare(right.relativePath);
		});
	for (const entry of entries) {
		const target = path.join(destination, entry.relativePath);
		if (entry.kind === "directory") {
			try {
				await fs.mkdir(target, { mode: 0o700 });
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			}
			const stat = await fs.lstat(target);
			if (!stat.isDirectory() || stat.isSymbolicLink()) {
				throw new Error("Legacy local:// migration destination is ambiguous");
			}
			continue;
		}

		if (entry.size === undefined || !entry.sha256) {
			throw new Error("Legacy local:// migration snapshot is incomplete");
		}
		try {
			const stat = await fs.lstat(target, { bigint: true });
			if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.size) {
				throw new Error("Legacy local:// migration destination is ambiguous");
			}
			const observed = await streamRegularFileDigest(target, "", {
				maxBytes: entry.size,
				sizeLimitError: "Legacy local:// migration destination changed during verification",
			});
			if (observed.digest !== entry.sha256) {
				throw new Error("Legacy local:// migration destination is ambiguous");
			}
		} catch (error) {
			if (!isEnoent(error)) throw error;
			await publishMigrationEntryNoReplace(path.join(stagedEntry, entry.relativePath), target, [
				{ relativePath: "", kind: "file", size: entry.size, sha256: entry.sha256 },
			]);
		}
	}

	if (!migrationContentContains(expected, destinationDirectoryContent(destination))) {
		throw new Error("Legacy local:// migration destination verification failed");
	}
}

async function destinationContentMatches(
	destination: string,
	expected: readonly MigrationContentEntry[],
): Promise<boolean> {
	const root = expected[0];
	if (!root) return false;
	if (root.kind === "file") {
		if (root.size === undefined) return false;
		const stat = await fs.lstat(destination, { bigint: true });
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== root.size) return false;
		const observed = await streamRegularFileDigest(destination, "", {
			maxBytes: root.size,
			sizeLimitError: "Legacy local:// migration destination changed during verification",
		});
		return sameMigrationContent(expected, [
			{ relativePath: "", kind: "file", size: observed.size, sha256: observed.digest },
		]);
	}
	return sameMigrationContent(expected, destinationDirectoryContent(destination));
}

async function destinationContentCovers(
	destination: string,
	expected: readonly MigrationContentEntry[],
): Promise<boolean> {
	const root = expected[0];
	if (!root) return false;
	if (root.kind === "file") return await destinationContentMatches(destination, expected);
	try {
		return migrationContentContains(expected, destinationDirectoryContent(destination));
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

async function publishMigrationEntryNoReplace(
	stagedEntry: string,
	destination: string,
	expected: readonly MigrationContentEntry[],
): Promise<void> {
	const root = expected[0];
	if (!root) throw new Error("Legacy local:// migration snapshot is incomplete");
	let destinationExists = true;
	try {
		await fs.lstat(destination);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		destinationExists = false;
	}
	if (destinationExists) {
		if (root.kind === "directory") {
			await mergeStagedMigrationDirectory(stagedEntry, destination, expected);
			return;
		}
		if (await destinationContentMatches(destination, expected)) return;
		throw new Error("Legacy local:// migration destination is ambiguous");
	}

	const published = await nativeLocal().renameNoReplacePathAsync(stagedEntry, destination);
	if (!published.ok) {
		if (published.code !== "destination_exists" && published.reason !== "destination_exists") {
			throw new Error(`Legacy local:// migration publication failed: ${published.code ?? published.reason}`);
		}
		if (root.kind === "directory") {
			await mergeStagedMigrationDirectory(stagedEntry, destination, expected);
			return;
		}
		let destinationMatches = false;
		try {
			destinationMatches = await destinationContentMatches(destination, expected);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		if (destinationMatches) return;
		throw new Error("Legacy local:// migration destination is ambiguous");
	}
	if (!(await destinationContentMatches(destination, expected))) {
		throw new Error("Legacy local:// migration destination verification failed");
	}
}

function topLevelMigrationNames(relativePaths: readonly string[]): string[] {
	return [
		...new Set(
			relativePaths.flatMap(relativePath => {
				if (!relativePath) return [];
				const top = path.normalize(relativePath).split(path.sep, 1)[0];
				return top ? [top] : [];
			}),
		),
	].sort((a, b) => a.localeCompare(b));
}

function isUnsupportedWindowsDirectorySyncError(error: unknown): boolean {
	if (process.platform !== "win32") return false;
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "EPERM" || code === "EACCES";
}

async function syncDirectoryBarrier(directory: string): Promise<void> {
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(directory, "r");
	} catch (error) {
		if (isUnsupportedWindowsDirectorySyncError(error)) return;
		throw error;
	}
	let syncError: unknown;
	try {
		await handle.sync();
	} catch (error) {
		if (!isUnsupportedWindowsDirectorySyncError(error)) syncError = error;
	}
	try {
		await handle.close();
	} catch (closeError) {
		if (syncError) {
			throw new AggregateError([syncError, closeError], "local:// migration directory sync and close failed");
		}
		throw closeError;
	}
	if (syncError) throw syncError;
}

async function syncFileDurably(filePath: string): Promise<void> {
	const flags = fsSync.constants.O_RDWR | (process.platform === "win32" ? 0 : (fsSync.constants.O_NOFOLLOW ?? 0));
	const handle = await fs.open(filePath, flags);
	let syncError: unknown;
	try {
		await handle.sync();
	} catch (error) {
		syncError = error;
	}
	try {
		await handle.close();
	} catch (closeError) {
		if (syncError) {
			throw new AggregateError([syncError, closeError], "local:// migration file sync and close failed");
		}
		throw closeError;
	}
	if (syncError) throw syncError;
}

async function syncDirectoryTreeDurably(directory: string): Promise<void> {
	const entries = await fs.readdir(directory, { withFileTypes: true });
	for (const entry of entries) {
		const entryPath = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			await syncDirectoryTreeDurably(entryPath);
			continue;
		}
		if (entry.isFile()) {
			await syncFileDurably(entryPath);
			continue;
		}
		throw new Error("Unsafe local:// migration destination");
	}
	await syncDirectoryBarrier(directory);
}

/**
 * Makes every published migration entry durable before the legacy source is
 * retired: file data first, then each containing directory and finally the
 * local root so the published namespace entries survive power loss.
 */
async function syncDestinationDurability(localRoot: string, relativePaths: readonly string[]): Promise<void> {
	for (const top of topLevelMigrationNames(relativePaths)) {
		const destination = path.join(localRoot, top);
		const stat = await fs.lstat(destination, { bigint: true });
		if (stat.isSymbolicLink()) throw new Error("Unsafe local:// migration destination");
		if (stat.isDirectory()) {
			await syncDirectoryTreeDurably(destination);
			continue;
		}
		if (stat.isFile()) {
			await syncFileDurably(destination);
			continue;
		}
		throw new Error("Unsafe local:// migration destination");
	}
	await syncDirectoryBarrier(localRoot);
	await syncDirectoryBarrier(path.dirname(localRoot));
	const createdAncestorContainers = pendingCreatedDestinationAncestorContainers.get(localRoot);
	if (createdAncestorContainers) {
		for (const directory of createdAncestorContainers) {
			await syncDirectoryBarrier(directory);
		}
		pendingCreatedDestinationAncestorContainers.delete(localRoot);
	}
}

/**
 * Collects directories along `directory`'s path that do not exist yet, deepest
 * first. Their containing directories need a durability barrier once recursive
 * mkdir creates them so the new directory entries survive power loss.
 */
async function missingDirectoryAncestors(directory: string): Promise<string[]> {
	const missing: string[] = [];
	let current = path.resolve(directory);
	for (;;) {
		try {
			await fs.lstat(current);
			return missing;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		missing.push(current);
		const parent = path.dirname(current);
		if (parent === current) return missing;
		current = parent;
	}
}

function missingDirectoryAncestorsSync(directory: string): string[] {
	const missing: string[] = [];
	let current = path.resolve(directory);
	for (;;) {
		try {
			fsSync.lstatSync(current);
			return missing;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		missing.push(current);
		const parent = path.dirname(current);
		if (parent === current) return missing;
		current = parent;
	}
}

function recordCreatedDestinationAncestors(localRoot: string, created: readonly string[]): void {
	if (!created.length) return;
	let containers = pendingCreatedDestinationAncestorContainers.get(localRoot);
	if (!containers) {
		containers = new Set();
		pendingCreatedDestinationAncestorContainers.set(localRoot, containers);
	}
	for (const directory of created) containers.add(path.dirname(directory));
}

function migrationStagingPath(localRoot: string, scratchParent: string, source?: LegacyMigrationStagingSource): string {
	const identity = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
	const suffix = source ? `-${source}` : "";
	return path.join(scratchParent, `.gjc-local-migration-${identity}${suffix}`);
}

function migrationManifestPath(staging: string): string {
	return `${staging}.manifest`;
}

async function clearMigrationManifest(manifestPath: string): Promise<void> {
	try {
		await fs.rm(manifestPath, { force: true });
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function migrationManifestValue(entries: readonly MigrationContentEntry[]): string {
	return `${JSON.stringify({
		version: 1,
		entries: entries.map(entry => ({
			relativePath: entry.relativePath,
			kind: entry.kind,
			...(entry.kind === "file" ? { size: entry.size?.toString(), sha256: entry.sha256 } : {}),
		})),
	})}\n`;
}

async function writeMigrationManifest(manifestPath: string, entries: readonly MigrationContentEntry[]): Promise<void> {
	const root = entries.find(entry => entry.relativePath === "");
	if (root?.kind !== "directory") throw new Error("Legacy local:// migration snapshot is incomplete");
	const value = migrationManifestValue(entries);
	if (Buffer.byteLength(value, "utf8") > Number(MAX_LEGACY_MIGRATION_MANIFEST_BYTES)) {
		throw new Error("Legacy local:// migration manifest exceeds the safe size limit");
	}
	await fs.writeFile(manifestPath, value, { mode: 0o600, flag: "wx" });
}

function readPersistedMigrationManifest(raw: string): MigrationContentEntry[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("Unsafe local:// migration manifest");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Unsafe local:// migration manifest");
	}
	const record = parsed as Record<string, unknown>;
	if (record.version !== 1 || !Array.isArray(record.entries)) {
		throw new Error("Unsafe local:// migration manifest");
	}
	const seen = new Set<string>();
	const entries: MigrationContentEntry[] = [];
	for (const rawEntry of record.entries) {
		if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
			throw new Error("Unsafe local:// migration manifest");
		}
		const entry = rawEntry as Record<string, unknown>;
		const relativePath = entry.relativePath;
		const kind = entry.kind;
		if (typeof relativePath !== "string" || (kind !== "directory" && kind !== "file")) {
			throw new Error("Unsafe local:// migration manifest");
		}
		if (relativePath) {
			const segments = relativePath.split("/");
			if (
				segments.some(
					segment => segment === "" || segment === "." || segment === ".." || segment === LEGACY_MIGRATION_MARKER,
				)
			) {
				throw new Error("Unsafe local:// migration manifest");
			}
		}
		if (seen.has(relativePath)) throw new Error("Unsafe local:// migration manifest");
		seen.add(relativePath);
		if (kind === "directory") {
			entries.push({ relativePath, kind });
			continue;
		}
		const size = entry.size;
		const sha256 = entry.sha256;
		if (
			typeof size !== "string" ||
			!/^(0|[1-9][0-9]*)$/.test(size) ||
			typeof sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(sha256)
		) {
			throw new Error("Unsafe local:// migration manifest");
		}
		entries.push({ relativePath, kind, size: BigInt(size), sha256 });
	}
	if (entries.find(entry => entry.relativePath === "")?.kind !== "directory") {
		throw new Error("Unsafe local:// migration manifest");
	}
	return entries;
}

async function readMigrationManifest(manifestPath: string): Promise<MigrationContentEntry[] | null> {
	let snapshot: LegacyEntrySnapshot;
	try {
		snapshot = await snapshotRegularFile(manifestPath, "migration manifest", {
			maxBytes: MAX_LEGACY_MIGRATION_MANIFEST_BYTES,
			sizeLimitError: "Unsafe local:// migration manifest",
		});
	} catch (error) {
		if (isEnoent(error)) return null;
		if (error instanceof Error && error.message === "Unsafe local:// migration manifest") throw error;
		throw new Error("Unsafe local:// migration manifest");
	}
	if (snapshot.bytes === undefined) throw new Error("Unsafe local:// migration manifest");
	return readPersistedMigrationManifest(snapshot.bytes.toString("utf8"));
}

function legacyManifestContent(manifest: readonly LegacyEntrySnapshot[]): MigrationContentEntry[] {
	return manifest.map(entry => ({
		relativePath: entry.relativePath.replaceAll(path.sep, "/"),
		kind: entry.digest === undefined ? "directory" : "file",
		...(entry.digest === undefined ? {} : { size: entry.size, sha256: entry.digest }),
	}));
}

function managedManifestContent(entries: readonly ManagedLegacyLocalMigrationEntry[]): MigrationContentEntry[] {
	return entries.map(entry => ({
		relativePath: entry.relativePath,
		kind: entry.kind,
		...(entry.kind === "file"
			? { size: entry.size ?? BigInt(entry.bytes?.byteLength ?? 0), sha256: entry.sha256 }
			: {}),
	}));
}

async function clearMigrationStaging(staging: string): Promise<void> {
	try {
		const stat = await fs.lstat(staging);
		assertAdoptedManagedRoot(stat);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe local:// migration staging");
		await fs.rm(staging, { recursive: true, force: true });
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function validatedMigrationStagingManifest(entries: readonly MigrationStagingEntry[]): MigrationContentEntry[] {
	const root = entries.find(entry => entry.relativePath === "");
	if (root?.kind !== "directory") throw new Error("Unsafe local:// migration staging");

	const manifest: MigrationContentEntry[] = [];
	for (const entry of entries) {
		const relativePath = entry.relativePath;
		if (relativePath) {
			const segments = relativePath.split("/");
			if (
				segments.some(
					segment => segment === "" || segment === "." || segment === ".." || segment === LEGACY_MIGRATION_MARKER,
				)
			) {
				throw new Error("Unsafe local:// migration staging");
			}
		}
		if (entry.kind === "directory") {
			manifest.push({ relativePath, kind: "directory" });
			continue;
		}
		if (entry.kind !== "file" || !entry.sha256 || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
			throw new Error("Unsafe local:// migration staging");
		}
		const size = BigInt(entry.size);
		if (size < 0n) {
			throw new Error("Unsafe local:// migration staging");
		}
		manifest.push({ relativePath, kind: "file", size, sha256: entry.sha256 });
	}
	return manifest;
}

// Rename only fully copied trees. A snapshot of interrupted writes cannot
// establish the original payload once the source disappears.
async function completeMigrationStaging(staging: string): Promise<string> {
	const ready = `${staging}.ready`;
	await fs.rename(staging, ready);
	return ready;
}

async function recoverMigrationStaging(localRoot: string, scratchParent: string): Promise<boolean> {
	const stagingPaths = [
		migrationStagingPath(localRoot, scratchParent),
		...LEGACY_MIGRATION_STAGING_SOURCES.map(source => migrationStagingPath(localRoot, scratchParent, source)),
	];
	let recovered = false;
	for (const pending of stagingPaths) {
		const manifestPath = migrationManifestPath(pending);
		let pendingStat: fsSync.Stats | undefined;
		try {
			pendingStat = await fs.lstat(pending);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		if (pendingStat) {
			const expected = await readMigrationManifest(manifestPath);
			if (!expected) throw new Error("Incomplete local:// migration staging");
			assertAdoptedManagedRoot(pendingStat);
			if (!pendingStat.isDirectory() || pendingStat.isSymbolicLink()) {
				throw new Error("Unsafe local:// migration staging");
			}
			const pendingCaptured = nativeLocal().snapshotDirectoryTree(pending);
			if (
				!pendingCaptured.ok ||
				!pendingCaptured.snapshot ||
				pendingCaptured.snapshot.rootDev !== String(pendingStat.dev) ||
				pendingCaptured.snapshot.rootIno !== String(pendingStat.ino)
			) {
				throw new Error("Unsafe local:// migration staging");
			}
			const pendingManifest = validatedMigrationStagingManifest(pendingCaptured.snapshot.entries);
			if (!sameMigrationContent(expected, pendingManifest)) {
				throw new Error("Incomplete local:// migration staging");
			}
			const readyPath = `${pending}.ready`;
			if (lstatIfPresentSync(readyPath)) {
				throw new Error("Unsafe local:// migration staging");
			}
			await fs.rename(pending, readyPath);
		}
		const staging = `${pending}.ready`;
		let stagingStat: fsSync.Stats;
		try {
			stagingStat = await fs.lstat(staging);
		} catch (error) {
			if (isEnoent(error)) {
				await clearMigrationManifest(manifestPath);
				continue;
			}
			throw error;
		}
		assertAdoptedManagedRoot(stagingStat);
		if (!stagingStat.isDirectory() || stagingStat.isSymbolicLink()) {
			throw new Error("Unsafe local:// migration staging");
		}

		const captured = nativeLocal().snapshotDirectoryTree(staging);
		if (
			!captured.ok ||
			!captured.snapshot ||
			captured.snapshot.rootDev !== String(stagingStat.dev) ||
			captured.snapshot.rootIno !== String(stagingStat.ino)
		) {
			throw new Error("Unsafe local:// migration staging");
		}
		const manifest = validatedMigrationStagingManifest(captured.snapshot.entries);
		const topLevelNames = topLevelMigrationNames(manifest.map(entry => entry.relativePath));
		for (const top of topLevelNames) {
			const expected = stagingContentForTop(manifest, top);
			const stagedTop = path.join(staging, top);
			const destination = path.join(localRoot, top);
			await publishMigrationEntryNoReplace(stagedTop, destination, expected);
			await fs.rm(stagedTop, { recursive: true, force: true });
			recovered = true;
		}
		await syncDestinationDurability(
			localRoot,
			manifest.map(entry => entry.relativePath),
		);
		await fs.rmdir(staging);
		await clearMigrationManifest(manifestPath);
	}
	return recovered;
}

async function retireLegacyTree(legacyRoot: string, manifest: readonly LegacyEntrySnapshot[]): Promise<void> {
	const root = manifest[0];
	if (root?.relativePath !== "") throw new Error("Legacy local:// migration manifest has no root");
	const before = await fs.lstat(legacyRoot, { bigint: true });
	if (!matchesSnapshot(before, root)) throw new Error("Legacy local:// migration source changed during retirement");
	const captured = nativeLocal().snapshotDirectoryTree(legacyRoot);
	if (!captured.ok || !captured.snapshot) {
		throw new Error(`Legacy local:// migration retirement snapshot failed: ${captured.code ?? "unknown"}`);
	}
	if (captured.snapshot.entries.length !== manifest.length) {
		throw new Error("Legacy local:// migration retirement manifest changed");
	}
	const expected = new Map(manifest.map(entry => [entry.relativePath.replaceAll(path.sep, "/"), entry]));
	for (const entry of captured.snapshot.entries) {
		const original = expected.get(entry.relativePath);
		if (
			!original ||
			entry.dev !== original.dev.toString() ||
			entry.ino !== original.ino.toString() ||
			entry.size !== original.size.toString() ||
			(entry.kind === "file" ? entry.sha256 !== original.digest : original.digest !== undefined)
		) {
			throw new Error("Legacy local:// migration retirement authority differs from copied manifest");
		}
	}
	const removed = nativeLocal().exactRemoveDirectoryTree(legacyRoot, captured.snapshot);
	if (!removed.ok) throw new Error(`Legacy local:// migration retirement failed: ${removed.code}`);
}

/** Exclusive marker write; a settled marker from a concurrent initializer (e.g. the sync resolver's `absent`) is accepted. */
function migrationMarkerTempPath(marker: string): string {
	// Stage beside the session root so an interrupted marker publish cannot leave
	// a temp file that local:// listings expose or GC classifies as user data.
	return path.join(
		path.dirname(path.dirname(marker)),
		`.gjc-local-migration-marker-${process.pid}-${randomUUID()}.tmp`,
	);
}

const LOCAL_MIGRATION_MARKER_RENAME_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;

/**
 * Windows refuses a no-replace rename with `sharing_violation` or `access_denied`
 * while another process briefly holds the staged marker open without delete
 * sharing. Only a pre-mutation refusal is safe to retry; every other refusal
 * propagates immediately.
 */
function isRetryableMigrationMarkerRename(result: NativeNoReplaceResult): boolean {
	return !result.ok && result.mutationState === "not_committed" && isNativeLockContentionCode(result.code);
}

async function renameMigrationMarkerWithRetryAsync(
	rename: (sourcePath: string, destinationPath: string) => Promise<NativeNoReplaceResult>,
	sourcePath: string,
	destinationPath: string,
): Promise<NativeNoReplaceResult> {
	let result = await rename(sourcePath, destinationPath);
	for (const delayMs of LOCAL_MIGRATION_MARKER_RENAME_RETRY_DELAYS_MS) {
		if (!isRetryableMigrationMarkerRename(result)) return result;
		await Bun.sleep(delayMs);
		result = await rename(sourcePath, destinationPath);
	}
	return result;
}

function renameMigrationMarkerWithRetrySync(
	rename: (sourcePath: string, destinationPath: string) => NativeNoReplaceResult,
	sourcePath: string,
	destinationPath: string,
): NativeNoReplaceResult {
	let result = rename(sourcePath, destinationPath);
	for (const delayMs of LOCAL_MIGRATION_MARKER_RENAME_RETRY_DELAYS_MS) {
		if (!isRetryableMigrationMarkerRename(result)) return result;
		Bun.sleepSync(delayMs);
		result = rename(sourcePath, destinationPath);
	}
	return result;
}

async function writeMigrationMarker(marker: string, value: string): Promise<void> {
	const temp = migrationMarkerTempPath(marker);
	try {
		await fs.writeFile(temp, value, { mode: 0o600, flag: "wx" });
		const published = await renameMigrationMarkerWithRetryAsync(
			(sourcePath, destinationPath) => nativeLocal().renameNoReplacePathAsync(sourcePath, destinationPath),
			temp,
			marker,
		);
		if (!published.ok) {
			if (published.code !== "destination_exists" && published.reason !== "destination_exists") {
				throw new Error(`Unsafe local:// migration marker: ${published.code ?? published.reason}`);
			}
			if (!(await readMigrationMarker(marker))) throw new Error("Unsafe local:// migration marker");
		}
	} finally {
		try {
			await fs.rm(temp, { force: true });
		} catch {}
	}
}

function writeMigrationMarkerSync(marker: string, value: string): void {
	const temp = migrationMarkerTempPath(marker);
	try {
		fsSync.writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
		const published = renameMigrationMarkerWithRetrySync(
			(sourcePath, destinationPath) => nativeLocal().renameNoReplacePath(sourcePath, destinationPath),
			temp,
			marker,
		);
		if (!published.ok) {
			if (published.code !== "destination_exists" && published.reason !== "destination_exists") {
				throw new Error(`Unsafe local:// migration marker: ${published.code ?? published.reason}`);
			}
			if (!isSettledMigrationMarkerValue(fsSync.readFileSync(marker, "utf8"))) {
				throw new Error("Unsafe local:// migration marker");
			}
		}
	} finally {
		try {
			fsSync.rmSync(temp, { force: true });
		} catch {}
	}
}

function previousManagedLocalRoot(options: LocalProtocolOptions): string | null {
	if (options.isManagedDestination?.() === false || !options.getSessionId?.()) return null;
	let temporaryRoot: string;
	try {
		temporaryRoot = fsSync.realpathSync(os.tmpdir());
	} catch (error) {
		if (isEnoent(error) || isEacces(error) || hasFsCode(error, "EPERM")) return null;
		throw error;
	}
	return path.join(temporaryRoot, "gjc-local", safeSessionId(options));
}

/**
 * A shared `/tmp/gjc-local` owned by another account is not our legacy
 * storage. Only probe it when the parent directory itself passes the same
 * owner and write-bit checks used when adopting a legacy root.
 */
function legacyLocalParentIsOurs(legacyRoot: string): boolean {
	if (process.platform === "win32") return true;
	const uid = process.getuid?.();
	if (uid === undefined) return false;
	try {
		const legacyParent = path.dirname(legacyRoot);
		const parent = fsSync.lstatSync(legacyParent);
		if (
			!parent.isDirectory() ||
			parent.isSymbolicLink() ||
			parent.uid !== uid ||
			(parent.mode & GROUP_OR_WORLD_WRITABLE) !== 0
		) {
			return false;
		}
		fsSync.accessSync(legacyParent, fsSync.constants.R_OK | fsSync.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The pre-persistence root is kept as an exact-removal authority until its copy is verified. */
function previousManagedLocalMigrationSource(options: LocalProtocolOptions): ManagedLegacyLocalMigrationSource | null {
	const legacyRoot = previousManagedLocalRoot(options);
	if (!legacyRoot) return null;
	const legacyParent = path.dirname(legacyRoot);
	return {
		hasLegacySourceSync: () => {
			if (!legacyLocalParentIsOurs(legacyRoot)) return false;
			try {
				return lstatIfPresentSync(legacyRoot) !== undefined;
			} catch (error) {
				if (isEacces(error) || hasFsCode(error, "EPERM")) return false;
				return true;
			}
		},
		capture: async () => {
			if (!legacyLocalParentIsOurs(legacyRoot)) return null;
			let rootStat: fsSync.Stats;
			try {
				rootStat = await fs.lstat(legacyRoot);
			} catch (error) {
				if (isEnoent(error) || isEacces(error) || hasFsCode(error, "EPERM")) return null;
				throw error;
			}
			assertAdoptedManagedRoot(await fs.lstat(legacyParent));
			assertAdoptedManagedRoot(rootStat);
			const captured = nativeLocal().snapshotDirectoryTree(legacyRoot);
			if (!captured.ok || !captured.snapshot) {
				throw new Error(`Unsafe legacy local:// migration source: ${captured.code ?? "unknown"}`);
			}
			const rootEntry = captured.snapshot.entries.find(entry => entry.relativePath === "");
			if (
				rootEntry?.kind !== "directory" ||
				rootEntry.dev !== rootStat.dev.toString() ||
				rootEntry.ino !== rootStat.ino.toString()
			) {
				throw new Error("Legacy local:// migration source changed during capture");
			}

			const entries: ManagedLegacyLocalMigrationEntry[] = [];
			for (const entry of captured.snapshot.entries) {
				if (entry.relativePath === "") {
					entries.push({ relativePath: "", kind: "directory" });
					continue;
				}
				if (entry.kind === "directory") {
					entries.push({ relativePath: entry.relativePath, kind: "directory" });
					continue;
				}
				if (entry.kind !== "file") throw new Error("Unsafe legacy local:// migration source");
				const isMarker = entry.relativePath === LEGACY_MIGRATION_MARKER;
				if (isMarker) {
					const file = await snapshotRegularFile(path.join(legacyRoot, entry.relativePath), entry.relativePath, {
						maxBytes: 32n,
						sizeLimitError: "Unsafe legacy local:// migration source",
					});
					if (
						file.dev.toString() !== entry.dev ||
						file.ino.toString() !== entry.ino ||
						file.size.toString() !== entry.size ||
						file.digest !== entry.sha256 ||
						file.bytes === undefined
					) {
						throw new Error("Legacy local:// migration source changed during capture");
					}
					if (file.bytes.byteLength > 32 || !isSettledMigrationMarkerValue(file.bytes.toString("utf8"))) {
						throw new Error("Unsafe legacy local:// migration source");
					}
					continue;
				}
				if (!entry.sha256) throw new Error("Legacy local:// migration source changed during capture");
				entries.push({
					relativePath: entry.relativePath,
					kind: "file",
					sourcePath: path.join(legacyRoot, entry.relativePath),
					size: BigInt(entry.size),
					sha256: entry.sha256,
				});
			}

			const verified = nativeLocal().snapshotDirectoryTree(legacyRoot);
			if (
				!verified.ok ||
				!verified.snapshot ||
				JSON.stringify(verified.snapshot) !== JSON.stringify(captured.snapshot)
			) {
				throw new Error("Legacy local:// migration source changed during capture");
			}
			return { snapshot: captured.snapshot, entries };
		},
		retire: snapshot => {
			assertAdoptedManagedRoot(fsSync.lstatSync(legacyParent));
			const rootStat = fsSync.lstatSync(legacyRoot);
			assertAdoptedManagedRoot(rootStat);
			const captured = nativeLocal().snapshotDirectoryTree(legacyRoot);
			if (!captured.ok || !captured.snapshot || JSON.stringify(captured.snapshot) !== JSON.stringify(snapshot)) {
				throw new Error("Legacy local:// migration source changed during retirement");
			}
			const removed = nativeLocal().exactRemoveDirectoryTree(legacyRoot, snapshot);
			if (!removed.ok)
				throw new Error(
					removed.code === "cleanup_pending"
						? "cleanup_pending"
						: `Legacy local:// migration retirement failed: ${removed.code}`,
				);
		},
	};
}

/** Publishes a retained legacy tree, merging only nonconflicting entries into an existing directory. */
async function migrateManagedLegacyLocal(
	source: ManagedLegacyLocalMigrationSource,
	localRoot: string,
	scratchParent: string,
	stagingSource: LegacyMigrationStagingSource,
): Promise<"verified" | "cleanup_pending" | null> {
	const captured = await source.capture();
	if (!captured) return null;
	let bufferedBytes = 0;
	for (const entry of captured.entries) {
		if (entry.kind !== "file") continue;
		if (!entry.sha256) throw new Error("Legacy local:// migration snapshot is incomplete");
		if (entry.sourcePath !== undefined) {
			if (entry.size === undefined) throw new Error("Legacy local:// migration snapshot is incomplete");
			continue;
		}
		if (!entry.bytes) throw new Error("Legacy local:// migration snapshot is incomplete");
		bufferedBytes += entry.bytes.byteLength;
		if (bufferedBytes > MAX_LEGACY_LOCAL_BYTES)
			throw new Error("Legacy local:// migration exceeds the safe size limit");
	}
	const snapshotEntries = new Map(captured.snapshot.entries.map(entry => [entry.relativePath, entry]));
	let staging = migrationStagingPath(localRoot, scratchParent, stagingSource);
	const manifestPath = migrationManifestPath(staging);
	await clearMigrationStaging(staging);
	await clearMigrationStaging(`${staging}.ready`);
	await clearMigrationManifest(manifestPath);
	try {
		const expectedManifest = managedManifestContent(captured.entries);
		await writeMigrationManifest(manifestPath, expectedManifest);
		await fs.mkdir(staging, { mode: 0o700 });
		for (const entry of captured.entries) {
			if (entry.relativePath === "") continue;
			if (entry.relativePath === LEGACY_MIGRATION_MARKER) {
				throw new Error("Unsafe legacy local:// migration source");
			}
			const target = path.join(staging, entry.relativePath);
			if (entry.kind === "directory") await fs.mkdir(target, { mode: 0o700 });
			else if (entry.sourcePath !== undefined) {
				if (entry.size === undefined || entry.sha256 === undefined)
					throw new Error("Legacy local:// migration snapshot is incomplete");
				const snapshot = snapshotEntries.get(entry.relativePath);
				if (snapshot?.kind !== "file" || snapshot.sha256 !== entry.sha256 || BigInt(snapshot.size) !== entry.size)
					throw new Error("Legacy local:// migration source changed during capture");
				await copySourceFileStreaming(entry.sourcePath, target, {
					relativePath: entry.relativePath,
					dev: BigInt(snapshot.dev),
					ino: BigInt(snapshot.ino),
					size: entry.size,
					digest: entry.sha256,
				});
			} else {
				if (!entry.bytes || entry.sha256 === undefined)
					throw new Error("Legacy local:// migration snapshot is incomplete");
				await fs.writeFile(target, entry.bytes, { mode: 0o600, flag: "wx" });
				const copied = await streamRegularFileDigest(target, "", { maxBytes: BigInt(entry.bytes.byteLength) });
				if (copied.digest !== entry.sha256)
					throw new Error("Legacy local:// migration destination verification failed");
			}
		}
		staging = await completeMigrationStaging(staging);
		for (const entry of topLevelMigrationNames(captured.entries.map(value => value.relativePath))) {
			await publishMigrationEntryNoReplace(
				path.join(staging, entry),
				path.join(localRoot, entry),
				managedContentForTop(captured.entries, entry),
			);
		}
		// Verify every expected source entry reached the destination while allowing unrelated,
		// nonconflicting entries installed by an earlier legacy source.
		for (const entry of topLevelMigrationNames(captured.entries.map(value => value.relativePath))) {
			const expectedContent = managedContentForTop(captured.entries, entry);
			if (!(await destinationContentCovers(path.join(localRoot, entry), expectedContent))) {
				throw new Error("Legacy local:// migration destination verification failed");
			}
		}
		await syncDestinationDurability(
			localRoot,
			captured.entries.map(entry => entry.relativePath),
		);
		try {
			source.retire(captured.snapshot);
		} catch (error) {
			if (error instanceof Error && error.message === "cleanup_pending") return "cleanup_pending";
			throw error;
		}
		return "verified";
	} finally {
		await fs.rm(staging, { recursive: true, force: true });
		await clearMigrationManifest(manifestPath);
	}
}

async function readMigrationMarker(marker: string): Promise<LegacyMigrationState | null> {
	try {
		const snapshot = await snapshotRegularFile(marker, LEGACY_MIGRATION_MARKER, {
			maxBytes: 32n,
			sizeLimitError: "Unsafe local:// migration marker",
		});
		if (snapshot.size > 32n || snapshot.bytes === undefined) throw new Error("Unsafe local:// migration marker");
		const value = snapshot.bytes.toString("utf8");
		if (value === "cleanup_pending\n") return "cleanup_pending";
		if (value === "verified\n") return "complete";
		if (value === "absent\n") return "absent";
		throw new Error("Unsafe local:// migration marker");
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

async function migrateLegacyLocal(
	options: LocalProtocolOptions,
	localRoot: string,
	scratchParent: string,
): Promise<void> {
	const marker = path.join(localRoot, LEGACY_MIGRATION_MARKER);
	const settled = await readMigrationMarker(marker);
	if (settled && settled !== "absent") return;
	const previousSource = previousManagedLocalMigrationSource(options);
	if (settled === "absent") {
		// Absence described the sources present at settlement. Reopen migration under
		// the lock if the selected temporary source or retained staging has returned.
		if (!previousSource?.hasLegacySourceSync() && !hasRetainedMigrationStagingSync(localRoot)) return;
		await fs.unlink(marker);
	}
	let foundSource = false;
	let cleanupPending = false;
	if (previousSource) {
		const state = await migrateManagedLegacyLocal(previousSource, localRoot, scratchParent, "temporary");
		if (state) foundSource = true;
		if (state === "cleanup_pending") cleanupPending = true;
	}
	const managedSource = options.getManagedLegacyLocalMigrationSource?.();
	if (managedSource) {
		const state = await migrateManagedLegacyLocal(managedSource, localRoot, scratchParent, "artifacts");
		if (state) foundSource = true;
		if (state === "cleanup_pending") cleanupPending = true;
	} else {
		const artifactsDir = options.getArtifactsDir?.();
		if (artifactsDir) {
			const state = await migrateArtifactsLegacyLocal(artifactsDir, localRoot, scratchParent);
			if (state) foundSource = true;
			if (state === "cleanup_pending") cleanupPending = true;
		}
	}
	if (await recoverMigrationStaging(localRoot, scratchParent)) foundSource = true;
	const value = cleanupPending ? "cleanup_pending\n" : foundSource ? "verified\n" : "absent\n";
	await writeMigrationMarker(marker, value);
}

async function migrateArtifactsLegacyLocal(
	artifactsDir: string,
	localRoot: string,
	scratchParent: string,
): Promise<"verified" | "cleanup_pending" | null> {
	let legacySource: CanonicalLegacyRoot;
	let manifest: readonly LegacyEntrySnapshot[];
	try {
		legacySource = await canonicalLegacyRoot(artifactsDir);
		manifest = await captureLegacyManifest(legacySource.root, legacySource.identity);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	let staging = migrationStagingPath(localRoot, scratchParent, "artifacts");
	const manifestPath = migrationManifestPath(staging);
	await clearMigrationStaging(staging);
	await clearMigrationStaging(`${staging}.ready`);
	await clearMigrationManifest(manifestPath);
	try {
		await writeMigrationManifest(manifestPath, legacyManifestContent(manifest));
		await copyLegacyManifest(legacySource.root, staging, manifest);
		const verifiedManifest = await captureLegacyManifest(legacySource.root, legacySource.identity);
		if (!manifestsMatch(verifiedManifest, manifest))
			throw new Error("Legacy local:// migration source changed during capture");
		staging = await completeMigrationStaging(staging);
		for (const entry of topLevelMigrationNames(manifest.map(value => value.relativePath))) {
			await publishMigrationEntryNoReplace(
				path.join(staging, entry),
				path.join(localRoot, entry),
				legacyContentForTop(manifest, entry),
			);
		}
		await syncDestinationDurability(
			localRoot,
			manifest.map(entry => entry.relativePath),
		);
		try {
			await retireLegacyTree(legacySource.root, manifest);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				error.message !== "Legacy local:// migration retirement failed: cleanup_pending"
			)
				throw error;
			return "cleanup_pending";
		}
		return "verified";
	} finally {
		await fs.rm(staging, { recursive: true, force: true });
		await clearMigrationManifest(manifestPath);
	}
}

const initializedLocalRoots = new Map<string, ManagedRootIdentity>();
/**
 * Containing directories of destination ancestors this process created while
 * initializing a managed root. Syncing those parents makes the new directory
 * entries durable before a legacy source is retired.
 */
const pendingCreatedDestinationAncestorContainers = new Map<string, Set<string>>();
/** A directory this process created and has not finished migrating. */
const pendingCreatedRoots = new Map<string, ManagedRootIdentity>();
/**
 * Pinned roots whose legacy migration settled with no legacy source left
 * (`absent` or `verified`). When such a root disappears (temp sweeper, `gjc gc`,
 * manual cleanup) there is nothing left to migrate, so the sync resolver may
 * re-create it instead of failing every later access closed.
 */
const legacyRetiredRoots = new Set<string>();
const initializingLocalRoots = new Map<string, Promise<string>>();

function assertRememberedManagedRoot(localRoot: string, recorded: ManagedRootIdentity): void {
	let stat: fsSync.Stats;
	try {
		stat = fsSync.lstatSync(localRoot);
	} catch {
		throw new Error("Unsafe local:// root");
	}
	if (!sameManagedRoot(stat, recorded)) throw new Error("Unsafe local:// root");
}

function rememberManagedRoot(localRoot: string, expected: ManagedRootIdentity): void {
	let stat: fsSync.Stats;
	try {
		stat = fsSync.lstatSync(localRoot);
	} catch {
		throw new Error("Unsafe local:// root");
	}
	if (!sameManagedRoot(stat, expected)) throw new Error("Unsafe local:// root");
	initializedLocalRoots.set(localRoot, managedRootIdentity(stat));
	pendingCreatedRoots.delete(localRoot);
	const marker = readMarkerValueSync(localRoot);
	if (marker === "absent\n" || marker === "verified\n") legacyRetiredRoots.add(localRoot);
	else legacyRetiredRoots.delete(localRoot);
}

function readMarkerValueSync(localRoot: string): string | null {
	try {
		return fsSync.readFileSync(path.join(localRoot, LEGACY_MIGRATION_MARKER), "utf8");
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/** Whether the pinned managed parent is gone entirely; any other lstat failure stays unsafe. */
function managedParentRemovedSync(localRoot: string): boolean {
	try {
		fsSync.lstatSync(path.dirname(localRoot));
		return false;
	} catch (error) {
		if (isEnoent(error)) return true;
		throw new Error("Unsafe local:// root");
	}
}

/**
 * Completes the mandatory legacy migration gate for a local root.
 * Call and await this before using the synchronous path resolver for reads or writes.
 */
function explicitLocalRoot(options: LocalProtocolOptions): string | null {
	if (options.isManagedDestination?.()) return null;
	const artifactsDir = options.getArtifactsDir?.();
	return artifactsDir ? path.resolve(artifactsDir, "local") : null;
}

async function initializeExplicitLocalRoot(localRoot: string): Promise<string> {
	await fs.mkdir(path.dirname(localRoot), { recursive: true });
	await assertDirectoryNotSymlink(path.dirname(localRoot));
	await fs.mkdir(localRoot, { recursive: true });
	await assertDirectoryNotSymlink(localRoot);
	return await fs.realpath(localRoot);
}

function initializeExplicitLocalRootSync(localRoot: string): string {
	fsSync.mkdirSync(path.dirname(localRoot), { recursive: true });
	const parentStat = fsSync.lstatSync(path.dirname(localRoot));
	if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error("Unsafe local:// root");
	fsSync.mkdirSync(localRoot, { recursive: true });
	const rootStat = fsSync.lstatSync(localRoot);
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Unsafe local:// root");
	return fsSync.realpathSync(localRoot);
}

export async function initializeLocalRoot(options: LocalProtocolOptions): Promise<string> {
	const explicitRoot = explicitLocalRoot(options);
	if (explicitRoot) return await initializeExplicitLocalRoot(explicitRoot);
	const localRoot = path.resolve(resolveLocalRoot(options));
	const existing = initializingLocalRoots.get(localRoot);
	if (existing) return await existing;
	const initializing = initializeManagedLocalRoot(options, localRoot);
	initializingLocalRoots.set(localRoot, initializing);
	try {
		return await initializing;
	} finally {
		if (initializingLocalRoots.get(localRoot) === initializing) initializingLocalRoots.delete(localRoot);
	}
}

/** Process-shared lock path coordinating managed-root writes with GC pruning. */
export function managedLocalRootUseLockPath(localRoot: string): string {
	const resolved = path.resolve(localRoot);
	return `${migrationStagingPath(resolved, path.dirname(resolved))}-use`;
}

/**
 * Run a managed-root write under the same lock GC prune uses, initializing the
 * root (and rebinding its identity pin) after any prior prune completed.
 */
export async function withManagedLocalRootUse<T>(
	localRoot: string,
	options: LocalProtocolOptions,
	fn: () => Promise<T>,
): Promise<T> {
	const expectedRoot = path.resolve(localRoot);
	if (path.resolve(resolveLocalRoot(options)) !== expectedRoot) return await fn();
	return await withFileLock(managedLocalRootUseLockPath(expectedRoot), async () => {
		await initializeLocalRoot(options);
		return await fn();
	});
}

async function initializeManagedLocalRoot(options: LocalProtocolOptions, localRoot: string): Promise<string> {
	const scratchParent = path.dirname(localRoot);

	const createdAncestors = await missingDirectoryAncestors(scratchParent);
	await fs.mkdir(scratchParent, { recursive: true, mode: 0o700 });
	recordCreatedDestinationAncestors(localRoot, createdAncestors);
	await assertDirectoryNotSymlink(scratchParent);
	assertAdoptedManagedRoot(await fs.lstat(scratchParent));
	let adoptedExisting = false;
	try {
		await fs.mkdir(localRoot, { mode: 0o700 });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			adoptedExisting = true;
		} else {
			throw error;
		}
	}
	const rootStat = await fs.lstat(localRoot);
	const recorded = initializedLocalRoots.get(localRoot);
	acceptManagedRootForInit(localRoot, rootStat, recorded, adoptedExisting);
	if (!adoptedExisting) pendingCreatedRoots.set(localRoot, managedRootIdentity(rootStat));
	await withFileLock(migrationStagingPath(localRoot, scratchParent), async () => {
		// Another process may have completed the migration while this one waited.
		await migrateLegacyLocal(options, localRoot, scratchParent);
	});

	const resolvedScratchParent = await fs.realpath(scratchParent);
	const resolvedLocalRoot = await fs.realpath(localRoot);
	ensureWithinRoot(resolvedLocalRoot, resolvedScratchParent);
	if (resolvedLocalRoot === resolvedScratchParent) {
		throw new Error("Unsafe local:// root");
	}
	// Key the lexical path the sync resolver checks. realpath(/var -> /private/var)
	// is a different string for the same directory, so caching only the real path
	// let a later rename-swap skip this identity check.
	rememberManagedRoot(localRoot, managedRootIdentity(rootStat));
	return resolvedLocalRoot;
}

function initializeLocalRootSyncWhenLegacyAbsent(options: LocalProtocolOptions, localRoot: string): void {
	const explicitRoot = explicitLocalRoot(options);
	if (explicitRoot) {
		initializeExplicitLocalRootSync(explicitRoot);
		return;
	}
	const recorded = initializedLocalRoots.get(localRoot);
	if (recorded && !managedParentRemovedSync(localRoot)) {
		assertManagedParentSync(localRoot);
		let present: fsSync.Stats | undefined;
		try {
			present = fsSync.lstatSync(localRoot);
		} catch (error) {
			if (!isEnoent(error)) throw new Error("Unsafe local:// root");
		}
		if (present) {
			if (sameManagedRoot(present, recorded)) {
				assertRememberedManagedRoot(localRoot, recorded);
				return;
			}
			const pending = pendingCreatedRoots.get(localRoot);
			if (!(pending && sameManagedRoot(present, pending)) && !isSettledRecreatedManagedRoot(localRoot, present)) {
				throw new Error("Unsafe local:// root");
			}
		}
	}
	const scratchParent = path.dirname(localRoot);
	const createdAncestors = missingDirectoryAncestorsSync(scratchParent);
	fsSync.mkdirSync(scratchParent, { recursive: true, mode: 0o700 });
	recordCreatedDestinationAncestors(localRoot, createdAncestors);
	const parentStat = fsSync.lstatSync(scratchParent);
	if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error("Unsafe local:// root");
	assertAdoptedManagedRoot(parentStat);
	// A missing root cannot hold a settled marker, so a pending legacy source fails
	// here before mkdir. Creating the root first left one marker-less directory per
	// refused sync resolution that local-root GC never prunes.
	if (!lstatIfPresentSync(localRoot)) assertNoPendingLegacySync(options, localRoot, recorded);
	let adoptedExisting = false;
	try {
		fsSync.mkdirSync(localRoot, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		adoptedExisting = true;
	}
	const rootStat = fsSync.lstatSync(localRoot);
	acceptManagedRootForInit(localRoot, rootStat, recorded, adoptedExisting);
	if (!adoptedExisting) pendingCreatedRoots.set(localRoot, managedRootIdentity(rootStat));
	const marker = path.join(localRoot, LEGACY_MIGRATION_MARKER);
	try {
		// Accept exactly the marker states the async gate treats as settled. A
		// `cleanup_pending` marker means the entries are fully installed and verified
		// and only retirement of the legacy source is outstanding, so resolution is
		// safe; rejecting it here made the sync resolver fail closed on a root the
		// async gate had already completed.
		const value = fsSync.readFileSync(marker, "utf8");
		if (!isSettledMigrationMarkerValue(value)) throw new Error("Unsafe local:// migration marker");
		if (value === "absent\n") {
			if (previousManagedLocalMigrationSource(options)?.hasLegacySourceSync()) {
				throw new Error("local:// legacy migration must complete before path resolution");
			}
			assertNoPendingLegacySync(options, localRoot, recorded);
		}
		rememberManagedRoot(localRoot, managedRootIdentity(rootStat));
		return;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	assertNoPendingLegacySync(options, localRoot, recorded);
	const previousRoot = previousManagedLocalRoot(options);
	if (previousRoot && legacyLocalParentIsOurs(previousRoot) && lstatIfPresentSync(previousRoot)) {
		throw new Error("local:// legacy migration must complete before path resolution");
	}
	writeMigrationMarkerSync(marker, "absent\n");
	rememberManagedRoot(localRoot, managedRootIdentity(rootStat));
}

function lstatIfPresentSync(target: string): fsSync.Stats | undefined {
	try {
		return fsSync.lstatSync(target);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function retainedMigrationStagingPaths(localRoot: string): string[] {
	const scratchParent = path.dirname(localRoot);
	return [
		migrationStagingPath(localRoot, scratchParent),
		...LEGACY_MIGRATION_STAGING_SOURCES.map(source => migrationStagingPath(localRoot, scratchParent, source)),
	];
}

function hasRetainedMigrationStagingSync(localRoot: string): boolean {
	for (const pending of retainedMigrationStagingPaths(localRoot)) {
		if (lstatIfPresentSync(pending) || lstatIfPresentSync(`${pending}.ready`)) return true;
	}
	return false;
}

function assertNoPendingLegacySync(
	options: LocalProtocolOptions,
	localRoot: string,
	recorded: ManagedRootIdentity | undefined,
): void {
	if (hasRetainedMigrationStagingSync(localRoot)) {
		throw new Error("local:// legacy migration must complete before path resolution");
	}
	// A pinned root whose migration already retired (or never had) a legacy source
	// has nothing left to copy; only a pending source needs the async gate.
	const legacyRetired = recorded !== undefined && legacyRetiredRoots.has(localRoot);
	if (!legacyRetired && options.getManagedLegacyLocalMigrationSource?.()?.hasLegacySourceSync()) {
		throw new Error("local:// legacy migration must complete before path resolution");
	}
	const artifactsDir = options.getArtifactsDir?.();
	if (artifactsDir && fsSync.existsSync(path.resolve(artifactsDir, "local"))) {
		throw new Error("local:// legacy migration must complete before path resolution");
	}
}

export function resolveLocalRoot(options: LocalProtocolOptions): string {
	return explicitLocalRoot(options) ?? path.join(getLocalRootsDir(options.getAgentDir?.()), safeSessionId(options));
}

export function resolveLocalUrlToPath(input: string | InternalUrl, options: LocalProtocolOptions): string {
	const url = typeof input === "string" ? parseLocalUrl(input) : input;
	const localRoot = path.resolve(resolveLocalRoot(options));
	initializeLocalRootSyncWhenLegacyAbsent(options, localRoot);
	const relativePath = extractRelativePath(url);

	if (!relativePath) {
		return localRoot;
	}

	const resolved = path.resolve(localRoot, relativePath);
	ensureWithinRoot(resolved, localRoot);
	return resolved;
}

/**
 * Protocol handler for local:// URLs.
 *
 * URL forms:
 * - local:// - Lists files at the session local root
 * - local://<path> - Reads a file under the session local root
 */
export class LocalProtocolHandler implements ProtocolHandler {
	readonly scheme = "local";
	readonly immutable = false;

	static #override: LocalProtocolOptions | undefined;
	static #ownedOverrides: Array<{ options: LocalProtocolOptions }> = [];

	/**
	 * Install an explicit local-protocol mapping owned by the caller.
	 *
	 * The most recently installed live mapping wins. The returned disposer removes
	 * only this registration and is safe to call more than once.
	 */
	static installOverride(value: LocalProtocolOptions): () => void {
		const registration = { options: value };
		LocalProtocolHandler.#ownedOverrides.push(registration);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			const index = LocalProtocolHandler.#ownedOverrides.indexOf(registration);
			if (index !== -1) LocalProtocolHandler.#ownedOverrides.splice(index, 1);
		};
	}

	/**
	 * Install a process-global test override that wins over owned and registry
	 * mappings. Prefer {@link installOverride} for lifecycle-bound production use.
	 */
	static setOverride(value: LocalProtocolOptions | undefined): void {
		LocalProtocolHandler.#override = value;
	}

	/** Reset all process-global local-protocol overrides. Test-only. */
	static resetOverrideForTests(): void {
		LocalProtocolHandler.#override = undefined;
		LocalProtocolHandler.#ownedOverrides = [];
		initializedLocalRoots.clear();
		pendingCreatedRoots.clear();
		legacyRetiredRoots.clear();
		initializingLocalRoots.clear();
		pendingCreatedDestinationAncestorContainers.clear();
	}

	/**
	 * Returns the active local-protocol options.
	 *
	 * Resolution order:
	 * 1. Direct test override installed via {@link setOverride}.
	 * 2. The most recently installed live owned override.
	 * 3. A live main session in `AgentRegistry.global()`.
	 */
	static resolveOptions(): LocalProtocolOptions | undefined {
		const override = LocalProtocolHandler.#override;
		if (override) return override;
		const ownedOverride = LocalProtocolHandler.#ownedOverrides.at(-1)?.options;
		if (ownedOverride) return ownedOverride;
		const main = AgentRegistry.global()
			.list()
			.find(ref => ref.kind === "main" && ref.session && (ref.status === "running" || ref.status === "idle"));
		const sessionManager = main?.session?.sessionManager;
		const session = main?.session;
		if (!sessionManager || !session) return undefined;
		return {
			getAgentDir: () => session.getSessionAgentDir(),
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			isManagedDestination: () => sessionManager.isManagedDestination(),
			getManagedLegacyLocalMigrationSource: () => sessionManager.getManagedLegacyLocalMigrationSource(),
			getSessionId: () => sessionManager.getSessionId(),
		};
	}

	async resolve(url: InternalUrl): Promise<InternalResource> {
		const opts = LocalProtocolHandler.resolveOptions();
		if (!opts) {
			throw new Error("No session - local:// unavailable");
		}

		const resolvedRoot = await initializeLocalRoot(opts);

		const relativePath = extractRelativePath(url);
		const targetPath = relativePath ? path.resolve(resolvedRoot, relativePath) : resolvedRoot;
		ensureWithinRoot(targetPath, resolvedRoot);

		if (targetPath === resolvedRoot) {
			return buildListing(url, resolvedRoot);
		}

		const parentDir = path.dirname(targetPath);
		try {
			const realParent = await fs.realpath(parentDir);
			ensureWithinRoot(realParent, resolvedRoot);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}

		let realTargetPath: string;
		try {
			realTargetPath = await fs.realpath(targetPath);
		} catch (error) {
			if (isEnoent(error)) {
				throw new Error(`Local file not found: ${url.href}`);
			}
			throw error;
		}

		ensureWithinRoot(realTargetPath, resolvedRoot);

		const stat = await fs.stat(realTargetPath);
		if (!stat.isFile()) {
			throw new Error(`local:// URL must resolve to a file: ${url.href}`);
		}

		const content = await Bun.file(realTargetPath).text();
		return {
			url: url.href,
			content,
			contentType: getContentType(realTargetPath),
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: realTargetPath,
			notes: ["Use write path local://<file> to persist large intermediate artifacts across turns."],
		};
	}
}
