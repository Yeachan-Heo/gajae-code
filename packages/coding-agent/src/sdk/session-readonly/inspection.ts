import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { NativeCanonicalDirectoryIdentity, NativeOwnerOnlySecurityResult } from "@gajae-code/natives";

export const MANAGED_ARTIFACT_MAX_DEPTH = 32;
export const MANAGED_ARTIFACT_MAX_FILES = 50_000;
export const MANAGED_ARTIFACT_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const MANAGED_ARTIFACT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const MANAGED_SESSION_READ_RANGE_MAX_BYTES = 64 * 1024 * 1024;

export interface ManagedFileSnapshot {
	bytes: Buffer;
	identity: {
		dev: bigint;
		ino: bigint;
		nlink: bigint;
		size: number;
		mtimeNs: bigint;
		ctimeNs: bigint;
		sha256: string;
	};
}

/**
 * Descriptor identity of one managed file object. Append receipts include a
 * content digest when the append implementation has already computed it.
 */
export interface ManagedFileIdentity {
	dev: bigint;
	ino: bigint;
	nlink: bigint;
	size: number;
	mtimeNs: bigint;
	ctimeNs: bigint;
	sha256?: string;
}

export const U64_MAX = 18_446_744_073_709_551_615n;
export const I64_ABS_MIN = 9_223_372_036_854_775_808n;

export function canonicalFileId(value: bigint): bigint {
	if (value < -I64_ABS_MIN || value > U64_MAX) throw new Error("file_identity_out_of_range");
	return BigInt.asUintN(64, value);
}

/**
 * Normalize a device identifier. Windows volume serials are u32 even when Bun
 * exposes a sign-extended i32 `stat.dev`; other platforms keep the full u64.
 */
export function canonicalDeviceId(value: bigint, platform: NodeJS.Platform = process.platform): bigint {
	if (platform !== "win32") return canonicalFileId(value);
	if (value >= -(1n << 31n) && value < 1n << 32n) return BigInt.asUintN(32, value);
	return canonicalFileId(value);
}

/**
 * Decode a persisted device identifier, including legacy base-version values
 * that stored a sign-extended Windows i32 as a canonical u64.
 */
export function canonicalPersistedDeviceId(value: bigint, platform: NodeJS.Platform = process.platform): bigint {
	if (platform !== "win32") return canonicalFileId(value);
	if (value > U64_MAX || value < -I64_ABS_MIN) throw new Error("file_identity_out_of_range");
	if (value >= 0n && value < 1n << 32n) return value;
	if (value >= (1n << 64n) - (1n << 31n)) return BigInt.asUintN(32, value);
	return canonicalDeviceId(value, platform);
}

export interface ManagedDirectoryIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	/** Full Windows file identifier (`FILE_ID_INFO.FileId`) as lowercase hex, when available. */
	readonly fileId?: string;
	/** Windows filesystem name observed with the identity (for example `ReFS`). */
	readonly fileSystem?: string;
	/** Stable Windows volume identity (`\\?\Volume{GUID}`), when available. */
	readonly volumeGuid?: string;
}

export type DirectoryIdentityResolver = (pathname: string) => NativeCanonicalDirectoryIdentity;

const WINDOWS_FILE_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Normalize a full Windows file identifier to lowercase hex, or undefined when malformed. */
export function normalizeWindowsFileId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.toLowerCase();
	return WINDOWS_FILE_ID_PATTERN.test(normalized) ? normalized : undefined;
}

/** Whether a Windows filesystem name identifies ReFS, where the legacy 64-bit file index is not unique. */
export function isRefsFileSystem(value: string | undefined): boolean {
	return value !== undefined && value.toLowerCase() === "refs";
}

const WINDOWS_VOLUME_GUID_PREFIX = /^(\\\\\?\\Volume\{[^}]+\})/i;

/** Extract the stable volume GUID prefix from a Windows canonical identity path. */
export function windowsVolumeGuidFromCanonicalPath(canonicalPath: string): string | undefined {
	const match = WINDOWS_VOLUME_GUID_PREFIX.exec(canonicalPath);
	return match?.[1]?.toLowerCase();
}

function nativeDirectoryIdentity(pathname: string): NativeCanonicalDirectoryIdentity {
	const bindings = require("@gajae-code/natives") as {
		canonicalExistingDirectoryIdentity(pathname: string): NativeCanonicalDirectoryIdentity;
	};
	return bindings.canonicalExistingDirectoryIdentity(pathname);
}

export interface ObservedManagedDirectoryIdentity {
	readonly canonicalPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly fileId?: string;
	readonly fileSystem?: string;
	readonly volumeGuid?: string;
}

/**
 * Capture the canonical path, device, file ID, and Windows volume GUID from one
 * native handle observation so a pathname remap cannot mix values from two volumes.
 */
export function observeManagedDirectoryIdentity(
	pathname: string,
	platform: NodeJS.Platform = process.platform,
	resolve: DirectoryIdentityResolver = nativeDirectoryIdentity,
): ObservedManagedDirectoryIdentity | undefined {
	try {
		const identity = resolve(pathname);
		if (!identity.ok || identity.platform === undefined) return undefined;
		if (typeof identity.dev !== "string" || typeof identity.ino !== "string") return undefined;
		const dev = canonicalDeviceId(BigInt(identity.dev), platform);
		const ino = canonicalFileId(BigInt(identity.ino));
		const windows = platform === "win32" || identity.platform === "win32";
		const volumeGuid = windows ? windowsVolumeGuidFromCanonicalPath(identity.canonicalPath) : undefined;
		const fileId = windows ? normalizeWindowsFileId(identity.fileId) : undefined;
		const fileSystem = windows && typeof identity.fileSystem === "string" ? identity.fileSystem : undefined;
		return {
			canonicalPath: identity.canonicalPath,
			dev,
			ino,
			...(fileId === undefined ? {} : { fileId }),
			...(fileSystem === undefined ? {} : { fileSystem }),
			...(volumeGuid === undefined ? {} : { volumeGuid }),
		};
	} catch {
		return undefined;
	}
}

/** Resolve the stable Windows volume GUID for a directory, or undefined outside Windows. */
export function windowsVolumeGuidForDirectory(
	pathname: string,
	resolve: DirectoryIdentityResolver = nativeDirectoryIdentity,
): string | undefined {
	return observeManagedDirectoryIdentity(pathname, "win32", resolve)?.volumeGuid;
}

/** Capture the identity used to fence a managed directory, including its stable Windows volume identity. */
export function captureManagedDirectoryIdentity(
	pathname: string,
	stat: fs.BigIntStats,
	platform: NodeJS.Platform = process.platform,
	resolve?: DirectoryIdentityResolver,
): ManagedDirectoryIdentity {
	if (platform === "win32") {
		const observed = observeManagedDirectoryIdentity(pathname, platform, resolve);
		if (observed) {
			const statDev = canonicalDeviceId(stat.dev, platform);
			const statIno = canonicalFileId(stat.ino);
			// Bind the native handle observation to the prechecked object before
			// adopting it: a path replaced between the stat and the open must not
			// replace the captured identity.
			if (observed.dev !== statDev || observed.ino !== statIno)
				throw new Error("Managed directory identity changed during capture");
			// ReFS guarantees the full FILE_ID_INFO file identifier, not the legacy
			// 64-bit file index. Refuse to capture a ReFS directory without it.
			if (isRefsFileSystem(observed.fileSystem) && observed.fileId === undefined)
				throw new Error("Managed directory identity unavailable on ReFS");
			return {
				dev: observed.dev,
				ino: observed.ino,
				...(observed.fileId === undefined ? {} : { fileId: observed.fileId }),
				...(observed.fileSystem === undefined ? {} : { fileSystem: observed.fileSystem }),
				...(observed.volumeGuid === undefined ? {} : { volumeGuid: observed.volumeGuid }),
			};
		}
	}
	return { dev: canonicalDeviceId(stat.dev, platform), ino: canonicalFileId(stat.ino) };
}

export type ManagedDirectoryIdentityMatch = "same" | "volume_renumbered" | "volume_changed" | "changed";

export interface ManagedDirectoryIdentityValidation {
	readonly match: ManagedDirectoryIdentityMatch;
	readonly identity: ManagedDirectoryIdentity;
}

function windowsFileIdentityFailure(
	expected: ManagedDirectoryIdentity,
	observed: ObservedManagedDirectoryIdentity | undefined,
): "unavailable" | "mismatch" | undefined {
	if (expected.fileId !== undefined) {
		if (observed?.fileId === undefined) return "unavailable";
		if (observed.fileId !== expected.fileId) return "mismatch";
		return undefined;
	}
	// Legacy identities without a full file identifier remain usable off ReFS;
	// on ReFS the legacy index cannot establish identity and must fail closed.
	if (observed && isRefsFileSystem(observed.fileSystem)) return "unavailable";
	return undefined;
}

/**
 * Compare a directory's current stat identity with a previously captured one.
 *
 * A same-inode identity on a different device is only accepted on Windows when
 * one native handle observation binds the stable volume GUID, serial, full
 * `FILE_ID_INFO.FileId`, and file index together and that binding still matches
 * the supplied stat identity. ReFS refuses an identity without a full file ID.
 */
export function validateManagedDirectoryIdentity(
	pathname: string,
	current: fs.BigIntStats,
	expected: ManagedDirectoryIdentity,
	platform: NodeJS.Platform = process.platform,
	resolve?: DirectoryIdentityResolver,
): ManagedDirectoryIdentityValidation {
	if (!current.isDirectory() || current.isSymbolicLink()) return { match: "changed", identity: expected };
	const dev = canonicalDeviceId(current.dev, platform);
	const ino = canonicalFileId(current.ino);
	const requiresWindowsObservation =
		platform === "win32" && (expected.volumeGuid !== undefined || expected.fileId !== undefined);
	if (dev === expected.dev && ino === expected.ino) {
		if (platform === "win32") {
			const observed = observeManagedDirectoryIdentity(pathname, platform, resolve);
			if (requiresWindowsObservation) {
				if (!observed) return { match: "volume_changed", identity: expected };
				if (expected.volumeGuid !== undefined && observed.volumeGuid !== expected.volumeGuid)
					return { match: "volume_changed", identity: expected };
				if (observed.dev !== dev || observed.ino !== ino) return { match: "changed", identity: expected };
				const fileIdentityFailure = windowsFileIdentityFailure(expected, observed);
				if (fileIdentityFailure === "unavailable")
					return { match: "volume_changed", identity: expected };
				if (fileIdentityFailure === "mismatch") return { match: "changed", identity: expected };
			} else if (observed && isRefsFileSystem(observed.fileSystem)) {
				return { match: "volume_changed", identity: expected };
			}
		}
		return { match: "same", identity: expected };
	}
	if (ino !== expected.ino) return { match: "changed", identity: expected };
	if (platform === "win32" && expected.volumeGuid !== undefined) {
		const observed = observeManagedDirectoryIdentity(pathname, platform, resolve);
		if (!observed || observed.volumeGuid !== expected.volumeGuid)
			return { match: "volume_changed", identity: expected };
		if (observed.dev !== dev || observed.ino !== ino) return { match: "changed", identity: expected };
		const fileIdentityFailure = windowsFileIdentityFailure(expected, observed);
		if (fileIdentityFailure === "unavailable") return { match: "volume_changed", identity: expected };
		if (fileIdentityFailure === "mismatch") return { match: "changed", identity: expected };
		return {
			match: "volume_renumbered",
			identity: {
				dev: observed.dev,
				ino: observed.ino,
				...(observed.fileId === undefined ? {} : { fileId: observed.fileId }),
				...(observed.fileSystem === undefined ? {} : { fileSystem: observed.fileSystem }),
				...(observed.volumeGuid === undefined ? {} : { volumeGuid: observed.volumeGuid }),
			},
		};
	}
	return { match: "volume_changed", identity: expected };
}

export function matchManagedDirectoryIdentity(
	pathname: string,
	current: fs.BigIntStats,
	expected: ManagedDirectoryIdentity,
	platform: NodeJS.Platform = process.platform,
	resolve?: DirectoryIdentityResolver,
): ManagedDirectoryIdentityMatch {
	return validateManagedDirectoryIdentity(pathname, current, expected, platform, resolve).match;
}

const ACL_FAILURE_CODES = new Set(["acl_denied", "acl_io_error", "acl_present", "acl_malformed", "acl_unknown"]);
const ACL_CLEAR_EVIDENCE = new Set(["cleared", "already_absent", "unsupported", "not_run"]);
const GENERAL_FAILURE_CODES = new Set([
	"acl_unavailable",
	"acl_apply_failed",
	"acl_verify_failed",
	"not_found",
	"not_directory",
	"network_unsupported",
	"reparse_point",
	"identity_unavailable",
	"identity_mismatch",
	"owner_mismatch",
	"access_denied",
	"mode_mismatch",
	"io_error",
]);
const ACL_QUERY_EVIDENCE = new Set(["absent", "unsupported"]);

export function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
	return Object.keys(value).every(key => allowed.includes(key));
}

export function validateNativeSecurityResult(
	value: unknown,
	operation: "apply" | "verify",
	kind: "directory" | "file",
): NativeOwnerOnlySecurityResult {
	if (!value || typeof value !== "object" || typeof (value as { ok?: unknown }).ok !== "boolean") {
		throw new Error("Malformed owner-only security result");
	}
	const result = value as Record<string, unknown>;
	if (result.ok === false) {
		if (typeof result.code !== "string") throw new Error("Malformed owner-only security failure");
		if (!ACL_FAILURE_CODES.has(result.code) && !GENERAL_FAILURE_CODES.has(result.code)) {
			throw new Error("Unknown owner-only security failure code");
		}
		if (ACL_FAILURE_CODES.has(result.code)) {
			if (
				(result.operation !== "clear" && result.operation !== "query") ||
				(result.attribute !== "access" && result.attribute !== "default")
			) {
				throw new Error("Malformed ACL security failure evidence");
			}
			if (operation === "verify" && result.operation !== "query")
				throw new Error("Verify failure unexpectedly reports ACL mutation");
		} else if (result.operation !== undefined || result.attribute !== undefined) {
			throw new Error("Unexpected ACL fields on owner-only security failure");
		}
		if (!hasOnlyKeys(result, ["ok", "code", "operation", "attribute"]))
			throw new Error("Unexpected owner-only security failure fields");
		return value as NativeOwnerOnlySecurityResult;
	}
	if (process.platform !== "linux") {
		if (!hasOnlyKeys(result, ["ok"])) throw new Error("Malformed non-Linux security success");
		return value as NativeOwnerOnlySecurityResult;
	}
	if (result.platform !== "linux" || result.kind !== kind || result.protocol !== operation)
		throw new Error("Malformed Linux security success envelope");
	if (result.code !== undefined || result.operation !== undefined || result.attribute !== undefined)
		throw new Error("Unexpected failure fields on Linux security success");
	if (!hasOnlyKeys(result, ["ok", "platform", "kind", "protocol", "aclEvidence"]))
		throw new Error("Unexpected Linux security success fields");
	const evidence = result.aclEvidence;
	if (!evidence || typeof evidence !== "object") throw new Error("Missing Linux ACL evidence");
	const record = evidence as Record<string, unknown>;
	const validateAttribute = (candidate: unknown): void => {
		if (!candidate || typeof candidate !== "object") throw new Error("Malformed Linux ACL attribute evidence");
		const attribute = candidate as Record<string, unknown>;
		if (!hasOnlyKeys(attribute, ["clear", "query"])) throw new Error("Unexpected Linux ACL evidence fields");
		if (!ACL_CLEAR_EVIDENCE.has(String(attribute.clear)) || !ACL_QUERY_EVIDENCE.has(String(attribute.query)))
			throw new Error("Unknown Linux ACL attribute evidence");
		if (operation === "verify" && attribute.clear !== "not_run")
			throw new Error("Verify result unexpectedly reports ACL mutation");
		if (operation === "apply" && attribute.clear === "not_run")
			throw new Error("Apply result omitted ACL mutation evidence");
	};
	validateAttribute(record.access);
	if (kind === "directory") validateAttribute(record.default);
	else if (record.default !== undefined) throw new Error("File result unexpectedly carries default ACL evidence");
	if (!hasOnlyKeys(record, kind === "directory" ? ["access", "default"] : ["access"]))
		throw new Error("Unexpected Linux ACL evidence attributes");
	return value as NativeOwnerOnlySecurityResult;
}

export function identity(stat: fs.BigIntStats, sha256 = ""): ManagedFileSnapshot["identity"] {
	return {
		dev: canonicalDeviceId(stat.dev),
		ino: canonicalFileId(stat.ino),
		nlink: stat.nlink,
		size: Number(stat.size),
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		sha256,
	};
}

export function sameIdentity(left: ManagedFileSnapshot["identity"], right: ManagedFileSnapshot["identity"]): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

export function captureManagedFilePrefixNoFollow(pathname: string, maxBytes: number): ManagedFileSnapshot {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("invalid_capture_limit");
	return captureManagedFileNoFollowLimit(pathname, maxBytes);
}

/** Captures a complete no-follow file only after descriptor-size admission and before allocating its bytes. */
export function captureManagedFileNoFollowBounded(
	pathname: string,
	maxBytes: number,
	admitSize?: (size: number, descriptor: ManagedFileIdentity) => void,
): ManagedFileSnapshot {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("invalid_capture_limit");
	return captureManagedFileNoFollowLimit(pathname, maxBytes, true, admitSize);
}

/** Captures header/hash/copy input from one no-follow descriptor and rechecks the pathname before use. */
export function captureManagedFileNoFollow(pathname: string): ManagedFileSnapshot {
	return captureManagedFileNoFollowLimit(pathname);
}

export function captureManagedFileNoFollowLimit(
	pathname: string,
	maxBytes?: number,
	rejectOversized = false,
	admitSize?: (size: number, descriptor: ManagedFileIdentity) => void,
	// Evidence only. A failed read is never returned as an authoritative snapshot.
	onChanged?: (read: ManagedFileSnapshot, restat: () => ManagedFileSnapshot["identity"]) => void,
): ManagedFileSnapshot {
	const fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	let failed = false;
	let failure: unknown;
	let snapshot: ManagedFileSnapshot | undefined;
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (!before.isFile() || (rejectOversized ? before.nlink !== 1n : before.nlink > 1n))
			throw new Error("source_changed");
		const fileSize = Number(before.size);
		if (!Number.isSafeInteger(fileSize) || fileSize < 0) throw new Error("source_changed");
		if (rejectOversized && maxBytes !== undefined && fileSize > maxBytes)
			throw new Error("artifact_capacity_exceeded");
		admitSize?.(fileSize, identity(before));
		const captureSize = maxBytes === undefined ? fileSize : Math.min(fileSize, maxBytes);
		const bytes = Buffer.alloc(captureSize);
		let offset = 0;
		while (offset < bytes.byteLength) {
			const count = fs.readSync(fd, bytes, offset, bytes.byteLength - offset, offset);
			if (count === 0) throw new Error("source_changed");
			offset += count;
		}
		const after = identity(fs.fstatSync(fd, { bigint: true }));
		const prior = identity(before);
		// A rename after fstat is a changed capture, not a missing initial open.
		// Receipt reconciliation needs the descriptor evidence even when ctime did not advance.
		let named: fs.BigIntStats | undefined;
		if (sameIdentity(prior, after)) {
			named = onChanged
				? fs.lstatSync(pathname, { bigint: true, throwIfNoEntry: false })
				: fs.lstatSync(pathname, { bigint: true });
		}
		const changed = !named?.isFile() || named.isSymbolicLink() || !sameIdentity(prior, identity(named));
		if (changed && !onChanged) throw new Error("source_changed");
		snapshot = { bytes, identity: identity(before, createHash("sha256").update(bytes).digest("hex")) };
		if (changed) {
			onChanged?.(snapshot, () => identity(fs.fstatSync(fd, { bigint: true })));
			throw new Error("source_changed");
		}
	} catch (error) {
		failed = true;
		failure = error;
	}
	try {
		fs.closeSync(fd);
	} catch (error) {
		if (!failed) {
			failed = true;
			failure = error;
		}
	}
	if (failed) throw failure;
	if (!snapshot) throw new Error("Managed file capture is unavailable");
	return snapshot;
}

/** Streams a managed file once while retaining only a bounded header prefix and the full descriptor-bound digest. */
export function inspectManagedFileNoFollow(pathname: string, prefixLimit: number): ManagedFileSnapshot {
	if (!Number.isSafeInteger(prefixLimit) || prefixLimit < 0) throw new Error("invalid_capture_limit");
	const fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.nlink > 1) throw new Error("source_changed");
		const prefix = Buffer.alloc(Math.min(Number(before.size), prefixLimit));
		const hash = createHash("sha256");
		const chunk = Buffer.alloc(64 * 1024);
		let offset = 0;
		for (;;) {
			const count = fs.readSync(fd, chunk, 0, chunk.byteLength, null);
			if (count === 0) break;
			hash.update(chunk.subarray(0, count));
			if (offset < prefix.byteLength) {
				const copied = Math.min(count, prefix.byteLength - offset);
				chunk.copy(prefix, offset, 0, copied);
			}
			offset += count;
		}
		if (offset !== Number(before.size)) throw new Error("source_changed");
		const after = fs.fstatSync(fd, { bigint: true });
		if (!sameIdentity(identity(before), identity(after))) throw new Error("source_changed");
		const named = fs.lstatSync(pathname, { bigint: true });
		if (!named.isFile() || named.isSymbolicLink() || !sameIdentity(identity(before), identity(named)))
			throw new Error("source_changed");
		return { bytes: prefix, identity: identity(before, hash.digest("hex")) };
	} finally {
		fs.closeSync(fd);
	}
}

export interface ManagedArtifactTreeLimits {
	maxFiles?: number;
	maxTotalBytes?: number;
}

/** Bounds a no-follow artifact tree before it can be copied or deleted. */
export function validateManagedArtifactTree(root: string, limits: ManagedArtifactTreeLimits = {}): void {
	const clampLimit = (limit: number | undefined, maximum: number): number => {
		if (limit === undefined) return maximum;
		if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0) throw new Error("unsafe_artifacts");
		return Math.min(limit, maximum);
	};
	const maxFiles = clampLimit(limits.maxFiles, MANAGED_ARTIFACT_MAX_FILES);
	const maxTotalBytes = clampLimit(limits.maxTotalBytes, MANAGED_ARTIFACT_MAX_TOTAL_BYTES);
	let entries = 0;
	let files = 0;
	let bytes = 0;
	const visit = (directory: string, depth: number): void => {
		if (depth > MANAGED_ARTIFACT_MAX_DEPTH) throw new Error("unsafe_artifacts");
		const handle = fs.opendirSync(directory);
		try {
			for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
				entries++;
				if (entries > maxFiles) throw new Error("artifact_capacity_exceeded");
				const entryPath = path.join(directory, entry.name);
				const stat = fs.lstatSync(entryPath);
				if (stat.isSymbolicLink()) throw new Error("unsafe_artifacts");
				if (stat.isDirectory()) {
					visit(entryPath, depth + 1);
					continue;
				}
				if (stat.nlink > 1) throw new Error("unsafe_artifacts");
				if (!stat.isFile() || stat.size > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("unsafe_artifacts");
				files++;
				bytes += stat.size;
				if (files > maxFiles || bytes > maxTotalBytes) throw new Error("artifact_capacity_exceeded");
			}
		} finally {
			handle.closeSync();
		}
	};
	const rootStat = fs.lstatSync(root);
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("unsafe_artifacts");
	visit(root, 0);
}
