/**
 * Crash-recovery helpers for agent replacement transactions.
 *
 * The native identity-checked replacement can leave the previous destination at
 * a deterministic hidden predecessor name if Windows terminates between the
 * predecessor retirement and the successor publication. A transaction marker
 * records the exact identities involved so planning and execution can restore
 * that predecessor instead of mistaking the vacant canonical path for a fresh
 * import.
 */
import * as nodeCrypto from "node:crypto";
import type { BigIntStats, Dirent } from "node:fs";
import * as fsSync from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { directoryCaseSensitive, flushDirectoryEntryPath, renameNoReplacePathAsync } from "@gajae-code/natives";
import { isFsError } from "@gajae-code/utils";
import { withFileLock } from "../config/file-lock";
import { copyExtendedAttributes, posixAccessAclGrantsAreSubset, posixFileMetadataSha256 } from "./fs-metadata";

export interface AgentTransactionMarker {
	version: 1;
	destination: string;
	destinationDev: string;
	destinationIno: string;
	destinationSha256: string;
	sourceDev: string;
	sourceIno: string;
	sourceSha256: string;
	sourceMetadataSha256?: string;
	stagedName: string;
}

export interface RetainedAgentRecovery {
	predecessorPath: string;
	markerPath?: string;
}

export interface LegacyRetainedPredecessor {
	path: string;
	content: string;
	dev: bigint;
	ino: bigint;
}

export class MalformedAgentTransactionMarkerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MalformedAgentTransactionMarkerError";
	}
}

export const AgentTransactionTestHooks: {
	flushWindowsDirectory?: (directory: string) => void | Promise<void>;
	directoryCaseSensitive?: (directory: string) => boolean | null | undefined;
} = {};

export async function flushAgentTransactionDirectory(directory: string, handle?: FileHandle): Promise<void> {
	if (process.platform === "win32") {
		const hook = AgentTransactionTestHooks.flushWindowsDirectory;
		if (hook) {
			await hook(directory);
			return;
		}
		const result = flushDirectoryEntryPath(directory);
		if (!result.ok) {
			throw new Error(`agent transaction directory durability barrier failed: ${result.code ?? "io_error"}`);
		}
		return;
	}
	const directoryHandle =
		handle ?? (await fs.open(directory, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW));
	try {
		await directoryHandle.sync();
	} finally {
		if (!handle) await directoryHandle.close();
	}
}

// Volumes without hard links fail `link`. Windows maps FAT ERROR_INVALID_FUNCTION to EISDIR.
const HARD_LINK_UNAVAILABLE = new Set(["EACCES", "EISDIR", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"]);

const MARKER_PREFIX = ".gjc-migrate-agent-transaction-";
const LEGACY_PREDECESSOR_PATTERN = /^\.gjc-exact-replace-destination-([0-9a-f]+)-([0-9a-f]+)$/;
const UINT64_MASK = (1n << 64n) - 1n;
const MAX_U64_DECIMAL = UINT64_MASK.toString();
const MAX_AGENT_TRANSACTION_MARKER_BYTES = 4096;
const AGENT_STAGED_PREFIX = ".gjc-migrate-agent-stage-";
const STAGED_NAME_PATTERN = /^\.gjc-migrate-agent-stage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGENT_TRANSACTION_LOCK_OPTIONS = { staleMs: 60_000, retries: 600, retryDelayMs: 50 } as const;
const AGENT_STAGING_LOCK_NAME = ".gjc-migrate-agent-staging";

function isEnoent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sha256(content: string): string {
	return nodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");
}

const EMPTY_CONTENT_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function toHexU64(value: bigint): string {
	return (value & UINT64_MASK).toString(16);
}

export async function withAgentTransactionLock<T>(destination: string, fn: () => Promise<T>): Promise<T> {
	return withFileLock(path.resolve(destination), fn, AGENT_TRANSACTION_LOCK_OPTIONS);
}

async function assertSafeAgentTransactionDirectoryPath(directory: string): Promise<void> {
	const stat = await fs.lstat(directory, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error("agent transaction directory is not a real directory");
	}
	if (process.platform !== "win32" && typeof process.getuid === "function") {
		if (stat.uid !== BigInt(process.getuid())) {
			throw new Error("agent transaction directory is not owned by the current user");
		}
		if ((stat.mode & 0o1022n) !== 0n) {
			throw new Error("agent transaction directory is shared writable; refusing marker-driven cleanup");
		}
	}
}

export async function assertSafeAgentTransactionDirectory(destination: string): Promise<void> {
	await assertSafeAgentTransactionDirectoryPath(path.dirname(destination));
}

function isAgentStagedName(stagedName: string): boolean {
	return STAGED_NAME_PATTERN.test(stagedName);
}

export function agentStagedFilePath(destination: string): string {
	return path.join(path.dirname(destination), `${AGENT_STAGED_PREFIX}${nodeCrypto.randomUUID()}`);
}

export async function withAgentStagingDirectoryLock<T>(directory: string, fn: () => Promise<T>): Promise<T> {
	return withFileLock(path.join(path.resolve(directory), AGENT_STAGING_LOCK_NAME), fn, AGENT_TRANSACTION_LOCK_OPTIONS);
}

async function stagedRegularFile(filePath: string): Promise<boolean> {
	try {
		const stat = await fs.lstat(filePath);
		return stat.isFile() && !stat.isSymbolicLink();
	} catch {
		return false;
	}
}

function destinationExistsError(destinationPath: string): NodeJS.ErrnoException {
	const error = new Error(`staged destination already exists: ${destinationPath}`) as NodeJS.ErrnoException;
	error.code = "EEXIST";
	return error;
}

/**
 * Publish a completed private staged file without replacing an existing destination.
 * Uses a hard link when supported and falls back to a no-replace rename on volumes
 * that cannot hard-link.
 */
export async function publishStagedFileNoReplace(sourcePath: string, destinationPath: string): Promise<void> {
	try {
		await fs.link(sourcePath, destinationPath);
		return;
	} catch (error) {
		if (isFsError(error) && (error.code === "EEXIST" || error.code === "ELOOP")) throw error;
		if (!isFsError(error) || !HARD_LINK_UNAVAILABLE.has(error.code) || !(await stagedRegularFile(sourcePath))) {
			throw error;
		}
		const published = await renameNoReplacePathAsync(sourcePath, destinationPath);
		if (published.ok) return;
		if (published.code === "destination_exists" || published.reason === "destination_exists") {
			throw destinationExistsError(destinationPath);
		}
		throw new Error(`staged file publication failed without a hard link (${published.code ?? published.reason})`);
	}
}

function destinationDirectoryCaseSensitive(destination: string): boolean {
	if (process.platform !== "win32") return true;
	const directory = path.dirname(destination);
	try {
		const hook = AgentTransactionTestHooks.directoryCaseSensitive;
		const sensitive = hook ? hook(directory) : directoryCaseSensitive(directory);
		// Unknown case semantics stay case-sensitive so alias destinations cannot share cleanup authority.
		return sensitive !== false;
	} catch {
		return true;
	}
}

function destinationKey(destination: string): string {
	const basename = destinationDirectoryCaseSensitive(destination)
		? path.basename(destination)
		: path.basename(destination).toLowerCase();
	return nodeCrypto.createHash("sha256").update(basename).digest("hex").slice(0, 24);
}

export function agentTransactionMarkerPath(destination: string): string {
	return path.join(path.dirname(destination), `${MARKER_PREFIX}${destinationKey(destination)}`);
}

function nativeRetainedPredecessorPath(destination: string, destinationDev: string, destinationIno: string): string {
	return path.join(
		path.dirname(destination),
		`.gjc-exact-replace-destination-${toHexU64(BigInt(destinationDev))}-${toHexU64(BigInt(destinationIno))}`,
	);
}

function nativeRetainedSourcePath(destination: string, sourceDev: string, sourceIno: string): string {
	return path.join(
		path.dirname(destination),
		`.gjc-exact-replace-source-${toHexU64(BigInt(sourceDev))}-${toHexU64(BigInt(sourceIno))}`,
	);
}

function requireStringField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string" || value.length === 0) {
		throw new MalformedAgentTransactionMarkerError(`retained agent transaction marker has an invalid ${key}`);
	}
	return value;
}

function requireDecimalField(record: Record<string, unknown>, key: string): string {
	const value = requireStringField(record, key);
	if (
		!/^(0|[1-9][0-9]*)$/.test(value) ||
		value.length > MAX_U64_DECIMAL.length ||
		(value.length === MAX_U64_DECIMAL.length && value > MAX_U64_DECIMAL)
	) {
		throw new MalformedAgentTransactionMarkerError(`retained agent transaction marker has an invalid ${key}`);
	}
	return value;
}

function requireSha256Field(record: Record<string, unknown>, key: string): string {
	const value = requireStringField(record, key);
	if (!/^[0-9a-f]{64}$/.test(value)) {
		throw new MalformedAgentTransactionMarkerError(`retained agent transaction marker has an invalid ${key}`);
	}
	return value;
}

function requireComponentField(record: Record<string, unknown>, key: string): string {
	const value = requireStringField(record, key);
	if (value !== path.basename(value) || value === "." || value === ".." || value.includes("\\")) {
		throw new MalformedAgentTransactionMarkerError(`retained agent transaction marker has an invalid ${key}`);
	}
	return value;
}

export async function readAgentTransactionMarker(markerPath: string): Promise<AgentTransactionMarker | undefined> {
	let handle: FileHandle;
	try {
		handle = await fs.open(
			markerPath,
			fsSync.constants.O_RDONLY |
				fsSync.constants.O_NOFOLLOW |
				(process.platform === "win32" ? 0 : (fsSync.constants.O_NONBLOCK ?? 0)),
		);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		if ((error as NodeJS.ErrnoException).code === "ELOOP") {
			throw new Error("retained agent transaction marker is not a regular file");
		}
		throw error;
	}
	let content: string;
	try {
		const markerStat = await handle.stat({ bigint: true });
		if (!markerStat.isFile()) {
			throw new Error("retained agent transaction marker is not a regular file");
		}
		if (
			process.platform !== "win32" &&
			typeof process.getuid === "function" &&
			markerStat.uid !== BigInt(process.getuid())
		) {
			throw new Error("retained agent transaction marker is not owned by the current user");
		}
		if (markerStat.size > BigInt(MAX_AGENT_TRANSACTION_MARKER_BYTES)) {
			throw new MalformedAgentTransactionMarkerError("retained agent transaction marker exceeds the maximum size");
		}
		const buffer = Buffer.alloc(MAX_AGENT_TRANSACTION_MARKER_BYTES + 1);
		let total = 0;
		while (total < buffer.length) {
			const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
			if (bytesRead === 0) break;
			total += bytesRead;
		}
		if (total > MAX_AGENT_TRANSACTION_MARKER_BYTES) {
			throw new MalformedAgentTransactionMarkerError("retained agent transaction marker exceeds the maximum size");
		}
		content = buffer.subarray(0, total).toString("utf-8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	} finally {
		await handle.close();
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		throw new MalformedAgentTransactionMarkerError("retained agent transaction marker is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new MalformedAgentTransactionMarkerError("retained agent transaction marker must be an object");
	}
	const record = parsed as Record<string, unknown>;
	if (record.version !== 1) {
		throw new MalformedAgentTransactionMarkerError("retained agent transaction marker has an unsupported version");
	}
	const destination = requireComponentField(record, "destination");
	const stagedName = requireComponentField(record, "stagedName");
	if (!isAgentStagedName(stagedName)) {
		throw new MalformedAgentTransactionMarkerError(
			"retained agent transaction marker has a stagedName outside the agent staging namespace",
		);
	}
	const sourceMetadataSha256 =
		record.sourceMetadataSha256 === undefined ? undefined : requireSha256Field(record, "sourceMetadataSha256");
	return {
		version: 1,
		destination,
		destinationDev: requireDecimalField(record, "destinationDev"),
		destinationIno: requireDecimalField(record, "destinationIno"),
		destinationSha256: requireSha256Field(record, "destinationSha256"),
		sourceDev: requireDecimalField(record, "sourceDev"),
		sourceIno: requireDecimalField(record, "sourceIno"),
		sourceSha256: requireSha256Field(record, "sourceSha256"),
		...(sourceMetadataSha256 === undefined ? {} : { sourceMetadataSha256 }),
		stagedName,
	};
}

export async function writeAgentTransactionMarker(
	destination: string,
	marker: AgentTransactionMarker,
): Promise<string> {
	const markerPath = agentTransactionMarkerPath(destination);
	const tempPath = `${markerPath}.tmp-${nodeCrypto.randomUUID()}`;
	try {
		const handle = await fs.open(
			tempPath,
			fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_NOFOLLOW,
			0o600,
		);
		try {
			await handle.writeFile(JSON.stringify(marker), "utf-8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		// Publish the complete marker atomically with no-replace semantics.
		await publishStagedFileNoReplace(tempPath, markerPath);
	} catch (error) {
		await fs.rm(tempPath, { force: true }).catch(() => {});
		throw error;
	}
	await fs.rm(tempPath, { force: true }).catch(() => {});
	return markerPath;
}

export async function removeAgentTransactionMarker(markerPath: string): Promise<void> {
	await fs.rm(markerPath, { force: true });
}

async function readRegularFileWithIdentity(
	file: string,
	label: string,
): Promise<{ content: string; sha256: string; dev: bigint; ino: bigint }> {
	const stat = await fs.lstat(file, { bigint: true });
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} is not a regular file`);
	const content = await fs.readFile(file, "utf-8");
	return { content, sha256: sha256(content), dev: stat.dev, ino: stat.ino };
}

async function removeVerifiedRetainedFile(
	file: string,
	expectedDev: bigint,
	expectedIno: bigint,
	expectedSha256: string,
): Promise<void> {
	let stat: BigIntStats;
	try {
		stat = await fs.lstat(file, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error("retained agent transaction residue is not a regular file");
	}
	if (stat.dev !== expectedDev || stat.ino !== expectedIno) {
		throw new Error("refusing to remove a retained transaction file with an unexpected identity");
	}
	const content = await fs.readFile(file, "utf-8");
	if (sha256(content) !== expectedSha256) {
		throw new Error("refusing to remove a retained transaction file with unexpected contents");
	}
	await fs.rm(file, { force: true });
}

interface ExpectedRetainedIdentity {
	dev: bigint;
	ino: bigint;
	sha256: string;
	size?: bigint;
}

async function removeVerifiedRetainedFileMatching(
	file: string,
	expected: readonly ExpectedRetainedIdentity[],
): Promise<void> {
	let stat: BigIntStats;
	try {
		stat = await fs.lstat(file, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error("retained agent transaction residue is not a regular file");
	}
	const content = await fs.readFile(file, "utf-8");
	const actualSha = sha256(content);
	if (
		!expected.some(
			match =>
				stat.dev === match.dev &&
				stat.ino === match.ino &&
				(match.size === undefined || stat.size === match.size) &&
				actualSha === match.sha256,
		)
	) {
		throw new Error("refusing to remove a retained transaction file with an unexpected identity");
	}
	await fs.rm(file, { force: true });
}

function markerDestinationNameMatches(marker: AgentTransactionMarker, destination: string): boolean {
	const actual = path.basename(destination);
	if (actual === marker.destination) return true;
	if (process.platform !== "win32" || destinationDirectoryCaseSensitive(destination)) return false;
	return actual.toLowerCase() === marker.destination.toLowerCase();
}

type RetainedResidueKind = "source-alias" | "source-cleanup" | "destination-quarantine";

interface RetainedResidueCandidate {
	path: string;
	stat: BigIntStats;
	kind: RetainedResidueKind;
	pid: string;
	identity?: ExpectedRetainedIdentity;
}

async function lstatOptional(file: string): Promise<BigIntStats | undefined> {
	try {
		return await fs.lstat(file, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

async function retainedFileMatchesIdentity(
	file: string,
	stat: BigIntStats,
	identity: ExpectedRetainedIdentity,
): Promise<boolean> {
	if (stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
	if (identity.size !== undefined && stat.size !== identity.size) return false;
	return sha256(await fs.readFile(file, "utf-8")) === identity.sha256;
}

/** Native cleanup placeholders are private empty single-link files created by exact replacement. */
function isOwnedEmptyRetainedPlaceholder(stat: BigIntStats): boolean {
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 0n || stat.nlink !== 1n) return false;
	if (process.platform !== "win32") {
		if (typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())) return false;
		if ((stat.mode & 0o077n) !== 0n) return false;
	}
	return true;
}

function isDistinctRetainedPlaceholder(stat: BigIntStats, identities: readonly ExpectedRetainedIdentity[]): boolean {
	return isOwnedEmptyRetainedPlaceholder(stat) && identities.every(id => stat.dev !== id.dev || stat.ino !== id.ino);
}

async function classifyRetainedResidueCandidate(
	filePath: string,
	stat: BigIntStats,
	kind: RetainedResidueKind,
	pid: string,
	identities: readonly ExpectedRetainedIdentity[],
): Promise<RetainedResidueCandidate> {
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error("retained agent transaction residue is not a regular file");
	}
	for (const identity of identities) {
		if (await retainedFileMatchesIdentity(filePath, stat, identity)) {
			return { path: filePath, stat, kind, pid, identity };
		}
	}
	if (!isDistinctRetainedPlaceholder(stat, identities)) {
		throw new Error("refusing to remove a retained transaction file with an unexpected identity");
	}
	return { path: filePath, stat, kind, pid };
}

async function removeVerifiedRetainedPlaceholder(file: string, expectedStat: BigIntStats): Promise<void> {
	const stat = await lstatOptional(file);
	if (!stat) return;
	if (stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino || !isOwnedEmptyRetainedPlaceholder(stat)) {
		throw new Error("refusing to remove a retained transaction placeholder with an unexpected identity");
	}
	await fs.rm(file, { force: true });
}

/**
 * Reconcile native retained residue that includes a process id in its name.
 * POSIX exact replacement keeps the exchanged predecessor at
 * `.gjc-exact-replace-source-<sourceDev>-<sourceIno>-<pid>` and its
 * exact-unlink cleanup uses process-scoped quarantine names. A crash before an
 * exact-unlink exchange can leave the exchange placeholder there instead of the
 * expected inode; that intermediate state is only accepted when its same-pid
 * peer still holds the marker-bound identity that proves the crash state.
 */
async function cleanupNativePidRetainedResidue(
	destination: string,
	dir: string,
	marker: AgentTransactionMarker,
): Promise<void> {
	const entries = await fs.readdir(dir, { withFileTypes: true });
	const sourceDev = BigInt(marker.sourceDev);
	const sourceIno = BigInt(marker.sourceIno);
	const destinationDev = BigInt(marker.destinationDev);
	const destinationIno = BigInt(marker.destinationIno);
	const sourceIdentity: ExpectedRetainedIdentity = {
		dev: sourceDev,
		ino: sourceIno,
		sha256: marker.sourceSha256,
	};
	const destinationIdentity: ExpectedRetainedIdentity = {
		dev: destinationDev,
		ino: destinationIno,
		sha256: marker.destinationSha256,
	};
	// POSIX exact replacement descriptor-scrubs the superseded destination before
	// retiring it, leaving the same inode truncated to zero bytes under the
	// process-scoped quarantine name. Authenticate either the pre-scrub bytes or
	// that terminal zero-length state.
	const scrubbedDestinationIdentity: ExpectedRetainedIdentity = {
		dev: destinationDev,
		ino: destinationIno,
		sha256: EMPTY_CONTENT_SHA256,
		size: 0n,
	};
	const sourcePrefix = `.gjc-exact-replace-source-${toHexU64(sourceDev)}-${toHexU64(sourceIno)}-`;
	const sourceCleanupPrefix = `.gjc-exact-replace-source-cleanup-${toHexU64(sourceIno)}-`;
	const destinationQuarantinePrefix = `.gjc-exact-replace-destination-${toHexU64(destinationIno)}-`;
	const candidates: RetainedResidueCandidate[] = [];
	for (const entry of entries) {
		const name = entry.name;
		let prefix: string | undefined;
		let kind: RetainedResidueKind | undefined;
		let identities: readonly ExpectedRetainedIdentity[] | undefined;
		if (name.startsWith(sourcePrefix)) {
			prefix = sourcePrefix;
			kind = "source-alias";
			// Before exchange this alias holds the source; after exchange it holds the
			// superseded destination that was swapped into the private name.
			identities = [sourceIdentity, destinationIdentity];
		} else if (name.startsWith(sourceCleanupPrefix)) {
			prefix = sourceCleanupPrefix;
			kind = "source-cleanup";
			identities = [sourceIdentity];
		} else if (name.startsWith(destinationQuarantinePrefix)) {
			prefix = destinationQuarantinePrefix;
			kind = "destination-quarantine";
			identities = [destinationIdentity, scrubbedDestinationIdentity];
		}
		if (!prefix || !kind || !identities) continue;
		const suffix = name.slice(prefix.length);
		// Native names use a lowercase hexadecimal process id (`{:x}`).
		if (!/^[1-9a-f][0-9a-f]*$/.test(suffix)) continue;
		const filePath = path.join(dir, name);
		const stat = await lstatOptional(filePath);
		if (!stat) continue;
		candidates.push(await classifyRetainedResidueCandidate(filePath, stat, kind, suffix, identities));
	}

	const stagedPath = path.join(dir, marker.stagedName);
	const stagedStat = await lstatOptional(stagedPath);
	let stagedIdentity: ExpectedRetainedIdentity | undefined;
	let stagedPlaceholder = false;
	if (stagedStat) {
		if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) {
			throw new Error("retained agent transaction residue is not a regular file");
		}
		if (await retainedFileMatchesIdentity(stagedPath, stagedStat, sourceIdentity)) {
			stagedIdentity = sourceIdentity;
		} else if (isDistinctRetainedPlaceholder(stagedStat, [sourceIdentity, destinationIdentity])) {
			stagedPlaceholder = true;
		} else {
			throw new Error("refusing to remove a retained transaction file with an unexpected identity");
		}
	}

	const aliasesByPid = new Map<string, RetainedResidueCandidate[]>();
	const destinationQuarantinesByPid = new Map<string, RetainedResidueCandidate[]>();
	for (const candidate of candidates) {
		const bucket =
			candidate.kind === "source-alias"
				? aliasesByPid
				: candidate.kind === "destination-quarantine"
					? destinationQuarantinesByPid
					: undefined;
		if (!bucket) continue;
		const list = bucket.get(candidate.pid);
		if (list) list.push(candidate);
		else bucket.set(candidate.pid, [candidate]);
	}

	for (const candidate of candidates) {
		if (candidate.identity) continue;
		let provenance = false;
		if (candidate.kind === "source-cleanup") {
			provenance =
				stagedIdentity === sourceIdentity &&
				Boolean(aliasesByPid.get(candidate.pid)?.some(alias => alias.identity === destinationIdentity));
		} else if (candidate.kind === "source-alias") {
			provenance = Boolean(
				destinationQuarantinesByPid
					.get(candidate.pid)
					?.some(
						entry => entry.identity === destinationIdentity || entry.identity === scrubbedDestinationIdentity,
					),
			);
		} else {
			provenance = Boolean(aliasesByPid.get(candidate.pid)?.some(alias => alias.identity === destinationIdentity));
		}
		if (!provenance) {
			throw new Error("refusing to remove a retained transaction placeholder without transaction provenance");
		}
	}
	if (stagedPlaceholder) {
		const hasSourceCleanupIdentity = candidates.some(
			candidate => candidate.kind === "source-cleanup" && candidate.identity === sourceIdentity,
		);
		let destinationHasSourceIdentity = false;
		if (!hasSourceCleanupIdentity) {
			const destinationStat = await lstatOptional(destination);
			if (destinationStat?.isFile() && !destinationStat.isSymbolicLink()) {
				destinationHasSourceIdentity = await retainedFileMatchesIdentity(
					destination,
					destinationStat,
					sourceIdentity,
				);
			}
		}
		if (!hasSourceCleanupIdentity && !destinationHasSourceIdentity) {
			throw new Error("refusing to remove a retained transaction placeholder without transaction provenance");
		}
	}

	// POSIX exact replacement can leave the exchanged predecessor at its
	// PID-bearing source alias instead of the deterministic predecessor path.
	// That alias is then the only copy of a post-exchange metadata change, so
	// reconcile it before any removal below; a failure keeps the marker and the
	// residue so a later retry can reconcile again.
	const publishedDestination = await lstatOptional(destination);
	if (publishedDestination?.isFile() && !publishedDestination.isSymbolicLink()) {
		for (const candidate of candidates) {
			if (candidate.kind !== "source-alias" || !candidate.identity) continue;
			if (candidate.identity.dev !== destinationDev || candidate.identity.ino !== destinationIno) continue;
			await reconcileRetainedPredecessorMetadata(destination, candidate.path, marker);
		}
	}

	// Remove placeholders before the identity-bearing peers that authenticate
	// them, so an interrupted retry cannot strand a placeholder without evidence.
	for (const candidate of candidates) {
		if (!candidate.identity) await removeVerifiedRetainedPlaceholder(candidate.path, candidate.stat);
	}
	if (stagedPlaceholder && stagedStat) await removeVerifiedRetainedPlaceholder(stagedPath, stagedStat);
	if (stagedIdentity) await removeVerifiedRetainedFileMatching(stagedPath, [stagedIdentity]);
	for (const candidate of candidates) {
		if (candidate.identity) await removeVerifiedRetainedFileMatching(candidate.path, [candidate.identity]);
	}
}

function isAgentTransactionMarkerName(name: string): boolean {
	return (
		name.startsWith(MARKER_PREFIX) &&
		name.length === MARKER_PREFIX.length + 24 &&
		/^[0-9a-f]{24}$/.test(name.slice(MARKER_PREFIX.length))
	);
}

async function cleanupUnmarkedAgentStagesLocked(directory: string): Promise<boolean> {
	const entries = await fs.readdir(directory, { withFileTypes: true });
	const referencedStages = new Set<string>();
	for (const entry of entries) {
		if (!isAgentTransactionMarkerName(entry.name)) continue;
		let marker: AgentTransactionMarker | undefined;
		try {
			marker = await readAgentTransactionMarker(path.join(directory, entry.name));
		} catch {
			// Leave unmarked stages untouched while any transaction marker in this
			// directory cannot be interpreted safely.
			return false;
		}
		if (marker) referencedStages.add(marker.stagedName);
	}
	let removed = false;
	for (const entry of entries) {
		if (!isAgentStagedName(entry.name) || referencedStages.has(entry.name)) continue;
		if (!entry.isFile() || entry.isSymbolicLink()) continue;
		const filePath = path.join(directory, entry.name);
		const stat = await lstatOptional(filePath);
		if (!stat?.isFile() || stat.isSymbolicLink()) continue;
		await fs.rm(filePath, { force: true });
		removed = true;
	}
	if (removed) await flushAgentTransactionDirectory(directory);
	return removed;
}

/**
 * Remove agent stage files left behind by an interrupted process. Callers must
 * hold the staging directory lock across stage creation and cleanup so a live
 * stage is never mistaken for residue.
 */
export async function cleanupUnmarkedAgentStages(directory: string): Promise<boolean> {
	const resolvedDirectory = path.resolve(directory);
	try {
		await assertSafeAgentTransactionDirectoryPath(resolvedDirectory);
	} catch {
		return false;
	}
	return withAgentStagingDirectoryLock(resolvedDirectory, () => cleanupUnmarkedAgentStagesLocked(resolvedDirectory));
}

async function reconcileRetainedPredecessorMetadata(
	destination: string,
	predecessorPath: string,
	marker: AgentTransactionMarker,
): Promise<void> {
	const stat = await lstatOptional(predecessorPath);
	if (!stat) return;
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error("retained agent transaction residue is not a regular file");
	}
	if (stat.dev !== BigInt(marker.destinationDev) || stat.ino !== BigInt(marker.destinationIno)) {
		throw new Error("refusing to reconcile a retained transaction file with an unexpected identity");
	}
	const content = await fs.readFile(predecessorPath, "utf-8");
	if (sha256(content) !== marker.destinationSha256) {
		throw new Error("refusing to reconcile a retained transaction file with unexpected contents");
	}
	if (process.platform !== "linux" && process.platform !== "darwin") return;
	if (!marker.sourceMetadataSha256) {
		throw new Error(
			"retained agent transaction marker has no recorded publication metadata; preserving live destination metadata and retaining recovery residue",
		);
	}
	const destinationStat = await fs.lstat(destination, { bigint: true });
	if (!destinationStat.isFile() || destinationStat.isSymbolicLink()) {
		throw new Error("agent destination is not a regular file");
	}
	// Only reconcile predecessor metadata when the published successor still has
	// the metadata state recorded at publication. A later xattr/ACL/mode edit on
	// the successor must never be overwritten by stale predecessor metadata; keep
	// the marker and residue for explicit resolution instead.
	const destinationMetadataSha256 = posixFileMetadataSha256(destination);
	if (destinationMetadataSha256 !== marker.sourceMetadataSha256) {
		throw new Error(
			"agent destination metadata changed after transaction publication; preserving live metadata and retaining recovery residue",
		);
	}
	if (destinationStat.uid !== stat.uid || destinationStat.gid !== stat.gid) {
		await fs.chown(destination, Number(stat.uid), Number(stat.gid));
	}
	const predecessorMode = Number(stat.mode & 0o7777n);
	const destinationMode = Number(destinationStat.mode & 0o7777n);
	// Never restore permissions broader than the live destination already has.
	// Intersect so a concurrent restriction on the successor is preserved while
	// a narrowing change on the predecessor is still reconciled.
	const mode = predecessorMode & destinationMode;
	if (destinationMode !== mode) await fs.chmod(destination, mode);
	// A concurrent pre-exchange metadata change can survive only on the retained
	// predecessor while the published successor still holds the earlier copy.
	// Reapply the predecessor's metadata before retiring residue so retry cleanup
	// never deletes the sole copy of the newer ACL/xattrs, but skip the copy when
	// the predecessor is broader than the destination so ACLs cannot widen either.
	// Mode bits cannot authorize ACL replay: named-ACL entries grant access
	// without changing them, and an ACL mask can re-enable grants the mode
	// intersection just narrowed. Authorize only the ACL copy from effective
	// grants while non-ACL attributes are still reconciled independently.
	if ((predecessorMode & ~destinationMode) === 0) {
		copyExtendedAttributes(predecessorPath, destination, undefined, {
			skipPosixAccessAcl: !posixAccessAclGrantsAreSubset(predecessorPath, destination),
		});
	}
}

async function cleanupMarkerResidue(destination: string, marker: AgentTransactionMarker): Promise<void> {
	if (!markerDestinationNameMatches(marker, destination)) {
		throw new Error("retained agent transaction marker belongs to a different destination");
	}
	await assertSafeAgentTransactionDirectory(destination);
	const dir = path.dirname(destination);
	const predecessorPath = nativeRetainedPredecessorPath(destination, marker.destinationDev, marker.destinationIno);
	await reconcileRetainedPredecessorMetadata(destination, predecessorPath, marker);
	await removeVerifiedRetainedFile(
		predecessorPath,
		BigInt(marker.destinationDev),
		BigInt(marker.destinationIno),
		marker.destinationSha256,
	);
	await removeVerifiedRetainedFile(
		nativeRetainedSourcePath(destination, marker.sourceDev, marker.sourceIno),
		BigInt(marker.sourceDev),
		BigInt(marker.sourceIno),
		marker.sourceSha256,
	);
	await cleanupNativePidRetainedResidue(destination, dir, marker);
}

/**
 * Inspect a transaction marker for a destination whose canonical path is
 * absent. Returns the verified predecessor contents and recovery paths.
 */
export async function findRetainedTransactionPredecessor(
	destination: string,
): Promise<
	| { kind: "none" }
	| { kind: "found"; content: string; recovery: RetainedAgentRecovery }
	| { kind: "malformed-marker"; reason: string }
	| { kind: "invalid"; reason: string }
> {
	const markerPath = agentTransactionMarkerPath(destination);
	let marker: AgentTransactionMarker | undefined;
	try {
		marker = await readAgentTransactionMarker(markerPath);
	} catch (error) {
		if (error instanceof MalformedAgentTransactionMarkerError) {
			return { kind: "malformed-marker", reason: error.message };
		}
		return { kind: "invalid", reason: (error as Error).message };
	}
	if (!marker) return { kind: "none" };
	if (!markerDestinationNameMatches(marker, destination)) {
		return { kind: "invalid", reason: "retained agent transaction marker belongs to a different destination" };
	}
	const predecessorPath = nativeRetainedPredecessorPath(destination, marker.destinationDev, marker.destinationIno);
	let retained: { content: string; sha256: string; dev: bigint; ino: bigint };
	try {
		retained = await readRegularFileWithIdentity(predecessorPath, "retained agent predecessor");
	} catch (error) {
		if (isEnoent(error)) {
			return { kind: "invalid", reason: "retained agent transaction marker has no retained predecessor" };
		}
		return { kind: "invalid", reason: (error as Error).message };
	}
	if (
		retained.dev !== BigInt(marker.destinationDev) ||
		retained.ino !== BigInt(marker.destinationIno) ||
		retained.sha256 !== marker.destinationSha256
	) {
		return { kind: "invalid", reason: "retained agent predecessor does not match the transaction marker" };
	}
	return { kind: "found", content: retained.content, recovery: { predecessorPath, markerPath } };
}

/**
 * Find identity-verified native predecessors that predate transaction markers.
 */
export async function findLegacyRetainedPredecessors(agentsDir: string): Promise<LegacyRetainedPredecessor[]> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(agentsDir, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const found: LegacyRetainedPredecessor[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || entry.isSymbolicLink()) continue;
		const match = LEGACY_PREDECESSOR_PATTERN.exec(entry.name);
		if (!match) continue;
		const filePath = path.join(agentsDir, entry.name);
		let stat: BigIntStats;
		try {
			stat = await fs.lstat(filePath, { bigint: true });
		} catch {
			continue;
		}
		if (!stat.isFile() || stat.isSymbolicLink()) continue;
		if (toHexU64(stat.dev) !== match[1] || toHexU64(stat.ino) !== match[2]) continue;
		try {
			found.push({
				path: filePath,
				content: await fs.readFile(filePath, "utf-8"),
				dev: stat.dev,
				ino: stat.ino,
			});
		} catch {
			// Concurrently removed or unreadable retained file: ignore it.
		}
	}
	return found;
}

/**
 * Restore a verified retained predecessor to the canonical destination without
 * overwriting a destination that appeared concurrently.
 */
export async function restoreRetainedAgentPredecessor(
	destination: string,
	expectedContent: string,
	recovery: RetainedAgentRecovery,
): Promise<void> {
	await assertSafeAgentTransactionDirectory(destination);
	const expectedSha = sha256(expectedContent);
	let marker: AgentTransactionMarker | undefined;
	if (recovery.markerPath) {
		marker = await readAgentTransactionMarker(recovery.markerPath);
		if (!marker) throw new Error("retained agent transaction marker disappeared before recovery");
		if (!markerDestinationNameMatches(marker, destination)) {
			throw new Error("retained agent transaction marker belongs to a different destination");
		}
		if (marker.destinationSha256 !== expectedSha) {
			throw new Error("retained agent predecessor no longer matches the planned content");
		}
	}
	const predecessor = await readRegularFileWithIdentity(recovery.predecessorPath, "retained agent predecessor");
	if (predecessor.content !== expectedContent) {
		throw new Error("retained agent predecessor changed after planning; rerun migration");
	}
	if (marker) {
		const expectedName = `.gjc-exact-replace-destination-${toHexU64(BigInt(marker.destinationDev))}-${toHexU64(BigInt(marker.destinationIno))}`;
		if (path.basename(recovery.predecessorPath) !== expectedName) {
			throw new Error("retained agent predecessor name does not match the transaction marker");
		}
		if (
			predecessor.dev !== BigInt(marker.destinationDev) ||
			predecessor.ino !== BigInt(marker.destinationIno) ||
			predecessor.sha256 !== marker.destinationSha256
		) {
			throw new Error("retained agent predecessor does not match the transaction marker");
		}
	}
	try {
		const stat = await fs.lstat(destination, { bigint: true });
		if (!stat.isFile() || stat.isSymbolicLink()) {
			throw new Error("destination appeared before the retained predecessor could be restored");
		}
		const current = await readRegularFileWithIdentity(destination, "agent destination");
		if (current.dev !== predecessor.dev || current.ino !== predecessor.ino || current.content !== expectedContent) {
			throw new Error("destination appeared before the retained predecessor could be restored");
		}
		// Flush the restored destination link before retiring any recovery state so a
		// crash cannot persist the removal without the canonical destination.
		await flushAgentTransactionDirectory(path.dirname(destination));
		// An earlier restore linked the retained predecessor to the canonical path and
		// was interrupted before unlinking the alias. Finish by removing the retained name.
		await removeVerifiedRetainedFile(recovery.predecessorPath, predecessor.dev, predecessor.ino, predecessor.sha256);
		if (marker && recovery.markerPath) {
			await cleanupMarkerResidue(destination, marker);
			await flushAgentTransactionDirectory(path.dirname(destination));
			await removeAgentTransactionMarker(recovery.markerPath);
		}
		await flushAgentTransactionDirectory(path.dirname(destination));
		return;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	await publishStagedFileNoReplace(recovery.predecessorPath, destination);
	// Make the restored directory entry durable before deleting the retained copy or
	// marker; a failed barrier must retain recovery state for the next retry.
	await flushAgentTransactionDirectory(path.dirname(destination));
	await fs.rm(recovery.predecessorPath, { force: true });
	if (marker && recovery.markerPath) {
		await cleanupMarkerResidue(destination, marker);
		await flushAgentTransactionDirectory(path.dirname(destination));
		await removeAgentTransactionMarker(recovery.markerPath);
	}
	await flushAgentTransactionDirectory(path.dirname(destination));
}

async function removeMalformedAgentTransactionMarker(markerPath: string): Promise<void> {
	let stat: BigIntStats;
	try {
		stat = await fs.lstat(markerPath, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error("malformed retained agent transaction marker is not a regular file");
	}
	await fs.rm(markerPath, { force: true });
}

/**
 * Finish or clean up a retained transaction whose canonical destination is
 * already present. Fails closed if the destination does not match either the
 * recorded old or new identity.
 */
export async function cleanupRetainedAgentTransaction(destination: string): Promise<boolean> {
	const markerPath = agentTransactionMarkerPath(destination);
	let marker: AgentTransactionMarker | undefined;
	try {
		marker = await readAgentTransactionMarker(markerPath);
	} catch (error) {
		if (error instanceof MalformedAgentTransactionMarkerError) {
			await assertSafeAgentTransactionDirectory(destination);
			await removeMalformedAgentTransactionMarker(markerPath);
			return true;
		}
		throw error;
	}
	if (!marker) return false;
	await assertSafeAgentTransactionDirectory(destination);
	if (!markerDestinationNameMatches(marker, destination)) {
		throw new Error("retained agent transaction marker belongs to a different destination");
	}
	const current = await readRegularFileWithIdentity(destination, "agent destination");
	if (current.sha256 === marker.sourceSha256 || current.sha256 === marker.destinationSha256) {
		await cleanupMarkerResidue(destination, marker);
		// Flush the residue cleanup before retiring the recovery marker; a crash that
		// persisted the marker removal must not resurrect unreconciled residue.
		await flushAgentTransactionDirectory(path.dirname(destination));
		await removeAgentTransactionMarker(markerPath);
		await flushAgentTransactionDirectory(path.dirname(destination));
		return true;
	}
	throw new Error(
		"retained agent transaction does not match the current destination; restore the existing document or resolve the retained files before migrating",
	);
}
