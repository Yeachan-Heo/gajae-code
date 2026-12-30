import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as natives from "@gajae-code/natives";
import type { NativeDirectoryTreeSnapshot } from "@gajae-code/natives";
import { hasFsCode } from "@gajae-code/utils";
import { type FilesystemScope, parseFilesystemScope } from "../../session/session-confinement";
import { isSessionTranscriptFileName } from "./format";
import type { ManagedFileSnapshot } from "./inspection";
import {
	canonicalDeviceId,
	canonicalFileId,
	canonicalPersistedDeviceId,
	captureManagedDirectoryIdentity,
	captureManagedFileNoFollow,
	captureManagedFileNoFollowBounded,
	captureManagedFilePrefixNoFollow,
	identity as fileIdentity,
	inspectManagedFileNoFollow,
	isRefsFileSystem,
	MANAGED_ARTIFACT_MAX_FILE_BYTES,
	MANAGED_ARTIFACT_MAX_FILES,
	MANAGED_ARTIFACT_MAX_TOTAL_BYTES,
	MANAGED_SESSION_READ_RANGE_MAX_BYTES,
	normalizeWindowsFileId,
	sameIdentity,
	U64_MAX,
	validateManagedArtifactTree,
	validateNativeSecurityResult,
	windowsVolumeGuidForDirectory,
	windowsVolumeGuidFromCanonicalPath,
} from "./inspection";
import type { ResumeSessionIdentity } from "./storage";

type NativeReadonlyScope = Pick<
	typeof natives,
	| "canonicalExistingDirectoryIdentity"
	| "verifyOwnerOnlyPathSecurity"
	| "verifyOwnerOnlyPathSecurityExpected"
	| "snapshotEmptyDirectory"
>;

function nativeScope(): NativeReadonlyScope {
	return require("@gajae-code/natives") as NativeReadonlyScope;
}

export const MANAGED_SESSION_LAYOUT_VERSION = 2 as const;

export const MANAGED_SESSION_IDENTITY_VERSION = 1 as const;

export const MANAGED_SESSION_BINDING_FILE = ".gjc-managed-session-scope.v2.json";

export interface ManagedScope {
	apiVersion: 1;
	layoutVersion: 2;
	identityVersion: 1;
	agentDir: string;
	sessionsRoot: string;
	canonicalCwd: string;
	legacyLexicalCwd: string;
	directoryName: string;
	directoryPath: string;
	platform: "posix" | "win32";
}

export interface VerifiedWindowsSerialRenumbering {
	readonly volumeGuid: string;
	readonly previousDev: bigint;
	readonly currentDev: bigint;
}

const verifiedWindowsSerialRenumberings = new WeakMap<ManagedScope, VerifiedWindowsSerialRenumbering[]>();

/** Record one verified same-volume Windows serial transition observed for a retained scope. */
export function recordVerifiedWindowsSerialRenumbering(
	scope: ManagedScope,
	transition: VerifiedWindowsSerialRenumbering,
): void {
	const recorded = verifiedWindowsSerialRenumberings.get(scope) ?? [];
	if (
		!recorded.some(
			item =>
				item.volumeGuid === transition.volumeGuid &&
				item.previousDev === transition.previousDev &&
				item.currentDev === transition.currentDev,
		)
	) {
		recorded.push(transition);
		verifiedWindowsSerialRenumberings.set(scope, recorded);
	}
}

export function verifiedWindowsSerialRenumberingsForScope(
	scope: ManagedScope,
): readonly VerifiedWindowsSerialRenumbering[] {
	return verifiedWindowsSerialRenumberings.get(scope) ?? [];
}

const managedScopeConfigurations = new WeakMap<
	ManagedScope,
	Readonly<
		Pick<ManagedScope, "agentDir" | "sessionsRoot" | "canonicalCwd" | "directoryName" | "directoryPath" | "platform">
	>
>();

export type ManagedScopeErrorCode =
	| "cwd_missing"
	| "cwd_not_directory"
	| "identity_unavailable"
	| "network_unsupported"
	| "sessions_root_unavailable"
	| "binding_conflict"
	| "binding_invalid"
	| "migration_busy"
	| "managed_gc_journal_capacity_exceeded"
	| "atomic_unavailable"
	| "invalid_request"
	| "permission_denied"
	| "durability_failed"
	| "durability_not_provable"
	| "capacity_exceeded";

export type ManagedScopeResolution =
	| { kind: "resolved"; scope: ManagedScope }
	| {
			kind: "error";
			code: ManagedScopeErrorCode;
			message: string;
			cause?: { readonly classification: string; readonly diagnostic?: string };
	  };

/**
 * A candidate as a listing sees it: its header and no-follow stat identity,
 * without a content digest. Bind a digest with {@link bindManagedCandidateDigest}
 * before trusting the candidate's bytes.
 */
export interface ListedManagedCandidate {
	sessionId: string;
	path: string;
	cwd: string;
	/** Filesystem scope recorded in the transcript header; absent for an ordinary session. */
	filesystemScope?: FilesystemScope;
	provenance: "v2" | "legacy";
	identity: Omit<ResumeSessionIdentity, "sha256">;
	migrationState: "native_v2" | "legacy_unmigrated" | "migrated_v2";
}

/** A candidate whose content digest was taken from the same file object as its stat identity. */
export interface ManagedCandidate extends ListedManagedCandidate {
	identity: ResumeSessionIdentity;
}

export type ManagedCandidateListing =
	| {
			kind: "complete";
			scope: ManagedScope;
			owned: readonly ListedManagedCandidate[];
			foreignCount: number;
			invalid: readonly { code: string; sessionId?: string }[];
	  }
	| { kind: "error"; code: "scan_failed" | "unsafe_root" | "invalid_candidate"; message: string };

export interface ManagedVerifiedDeleteTestEvent {
	readonly flow: "direct" | "reconcile";
	readonly stage: "initial" | "artifact-finalization" | "transcript-after-artifacts-removed";
}

export interface ManagedLockReleaseTestEvent {
	readonly path: string;
	readonly attemptId: string;
}

/** Test-only ordering seams for verified deletion and managed-lock release. */
export const ManagedSessionScopeTestHooks: {
	beforeVerifiedDelete?: (event: ManagedVerifiedDeleteTestEvent) => void | Promise<void>;
	beforeManagedLockRelease?: (event: ManagedLockReleaseTestEvent) => void | Promise<void>;
	afterCandidatePreflight?: (event: { readonly sessionId?: string }) => void;
	platform?: NodeJS.Platform;
	resolveDirectoryIdentity?: (pathname: string) => NativeIdentity;
	afterMigrationDestinationPublished?: (event: {
		readonly sourcePath: string;
		readonly destinationPath: string;
	}) => void | Promise<void>;
	afterMigrationCommitted?: (event: {
		readonly sourcePath: string;
		readonly destinationPath: string;
	}) => void | Promise<void>;
} = {};

export type NativeIdentity =
	| { ok: true; platform: "posix" | "win32"; canonicalPath: string; dev: string; ino: string }
	| { ok: false; code: NativeIdentityFailureCode };

type CanonicalNativeIdentity = Extract<NativeIdentity, { ok: true }>;

export type NativeIdentityFailureCode =
	| "access_denied"
	| "not_found"
	| "not_directory"
	| "not_utf8"
	| "network_unsupported"
	| "identity_unavailable"
	| "io_error";

interface Binding {
	schemaVersion: 1;
	layoutVersion: 2;
	identityVersion: 1;
	platform: "posix" | "win32";
	canonicalPath: string;
	identityDigest: string;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

const HEADER_MAX_BYTES = 64 * 1024;

export function scopeDigest(platform: "posix" | "win32", canonicalPath: string): string {
	const bytes = createHash("sha256")
		.update("gjc-managed-session-scope\0identity-v1\0", "utf8")
		.update(platform, "utf8")
		.update("\0", "utf8")
		.update(canonicalPath, "utf8")
		.digest();
	let result = "";
	let accumulator = 0;
	let bits = 0;
	for (const byte of bytes) {
		accumulator = (accumulator << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			result += BASE32[(accumulator >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) result += BASE32[(accumulator << (5 - bits)) & 31];
	return result;
}

export const computeManagedScopeDigest = scopeDigest;

export function identityFor(cwd: string): NativeIdentity {
	return nativeScope().canonicalExistingDirectoryIdentity(cwd) as NativeIdentity;
}

export function verifyExistingManagedScopeDirectory(pathname: string) {
	if (process.platform !== "win32") return nativeScope().verifyOwnerOnlyPathSecurity(pathname, "directory");
	const expected = fs.lstatSync(pathname, { bigint: true });
	if (!expected.isDirectory() || expected.isSymbolicLink()) throw new Error("reparse_point");
	const verified = nativeScope().verifyOwnerOnlyPathSecurityExpected(
		pathname,
		"directory",
		canonicalDeviceId(expected.dev),
		expected.ino,
	);
	const current = fs.lstatSync(pathname, { bigint: true });
	if (
		!current.isDirectory() ||
		current.isSymbolicLink() ||
		current.dev !== expected.dev ||
		current.ino !== expected.ino
	)
		throw new Error("identity_mismatch");
	return verified;
}

function canonicalExistingPathForIo(base: string, identity: CanonicalNativeIdentity): string {
	if (identity.platform !== "win32") return identity.canonicalPath;
	try {
		// Native identity uses a stable Volume GUID path on Windows. Bun 1.3.14
		// cannot reliably create/read files through that path, so retain the
		// symlink-resolved DOS path for JavaScript filesystem I/O.
		return fs.realpathSync.native(base);
	} catch {
		return path.resolve(base);
	}
}

/**
 * Resolve benign symlinks in the deepest existing ancestor of a trusted storage
 * root (e.g. macOS `/var -> /private/var`, or a symlinked `$HOME`) while keeping
 * any not-yet-created tail verbatim. The native owner-only primitive and the
 * session-storage reparse guard traverse with `O_NOFOLLOW` and reject every
 * symlink component, so the trusted root must be canonical before it reaches
 * them; canonicalizing only the existing prefix never follows an
 * attacker-plantable component below the root.
 */
export function canonicalizeTrustedPath(target: string): string {
	let base = path.resolve(target);
	const suffix: string[] = [];
	for (;;) {
		const identity = nativeScope().canonicalExistingDirectoryIdentity(base) as NativeIdentity;
		if (identity.ok) {
			const canonicalBase = canonicalExistingPathForIo(base, identity);
			return suffix.length === 0 ? canonicalBase : path.join(canonicalBase, ...suffix);
		}
		if (identity.code !== "not_found" && identity.code !== "not_directory") return path.resolve(target);
		const parent = path.dirname(base);
		if (parent === base) return path.resolve(target);
		suffix.unshift(path.basename(base));
		base = parent;
	}
}

function nativeFailure(code: NativeIdentityFailureCode): ManagedScopeResolution {
	if (code === "not_found")
		return { kind: "error", code: "cwd_missing", message: "The workspace directory does not exist." };
	if (code === "not_directory")
		return { kind: "error", code: "cwd_not_directory", message: "The workspace path is not a directory." };
	if (code === "access_denied")
		return {
			kind: "error",
			code: "permission_denied",
			message: "Permission was denied while identifying the workspace directory.",
		};
	if (code === "network_unsupported") {
		return {
			kind: "error",
			code: "network_unsupported",
			message: "Network workspace directories are not supported.",
		};
	}
	return { kind: "error", code: "identity_unavailable", message: "Workspace directory identity is unavailable." };
}

function nativeIdentityDiagnosticCode(code: NativeIdentityFailureCode): string {
	return code === "access_denied" ? "permission_denied" : `cwd_${code}`;
}

export function bindingFor(scope: ManagedScope): Binding {
	return {
		schemaVersion: 1,
		layoutVersion: 2,
		identityVersion: 1,
		platform: scope.platform,
		canonicalPath: scope.canonicalCwd,
		identityDigest: scope.directoryName.slice(3),
	};
}

export function isBinding(value: unknown): value is Binding {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const binding = value as Record<string, unknown>;
	return (
		binding.schemaVersion === 1 &&
		binding.layoutVersion === 2 &&
		binding.identityVersion === 1 &&
		(binding.platform === "posix" || binding.platform === "win32") &&
		typeof binding.canonicalPath === "string" &&
		typeof binding.identityDigest === "string" &&
		/^[a-z2-7]{52}$/.test(binding.identityDigest)
	);
}

export function validateBindingRaw(scope: ManagedScope, raw: string): ManagedScopeResolution | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { kind: "error", code: "binding_invalid", message: "The managed scope binding is invalid JSON." };
	}
	if (!isBinding(parsed))
		return { kind: "error", code: "binding_invalid", message: "The managed scope binding is invalid." };
	const expected = bindingFor(scope);
	if (
		parsed.platform !== expected.platform ||
		parsed.canonicalPath !== expected.canonicalPath ||
		parsed.identityDigest !== expected.identityDigest
	) {
		return {
			kind: "error",
			code: "binding_conflict",
			message: "The managed scope binding belongs to another workspace.",
		};
	}
	if (raw !== `${JSON.stringify(expected)}\n`) {
		return {
			kind: "error",
			code: "binding_invalid",
			message: "The managed scope binding is not canonically encoded.",
		};
	}
	return undefined;
}

export function validateExistingBinding(scope: ManagedScope): ManagedScopeResolution | undefined {
	const bindingPath = path.join(scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
	let raw: string;
	try {
		raw = captureManagedFileNoFollow(bindingPath).bytes.toString("utf8");
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return undefined;
		const classification = hasFsCode(error, "EACCES")
			? "EACCES"
			: hasFsCode(error, "EPERM")
				? "EPERM"
				: "binding_invalid";
		return {
			kind: "error",
			code: "binding_invalid",
			message: "The managed scope binding is invalid JSON.",
			cause: { classification },
		};
	}
	return validateBindingRaw(scope, raw);
}

export interface ManagedScopeInput {
	cwd: string;
	agentDir: string;
	sessionsRoot: string;
}

export function resolveManagedScopeInternal(
	input: ManagedScopeInput,
	allowRepairableAclFailure: boolean,
): ManagedScopeResolution {
	const identity = identityFor(input.cwd);
	if (!identity.ok) return nativeFailure(identity.code);
	try {
		if (fs.lstatSync(input.sessionsRoot).isSymbolicLink()) {
			return {
				kind: "error",
				code: "sessions_root_unavailable",
				message: "The sessions root is not a safe directory.",
				cause: { classification: "reparse_point" },
			};
		}
	} catch (error) {
		if (!hasFsCode(error, "ENOENT")) {
			return {
				kind: "error",
				code: "sessions_root_unavailable",
				message: "The sessions root could not be inspected.",
			};
		}
	}
	const sessionsRoot = canonicalizeTrustedPath(input.sessionsRoot);
	const agentDir = canonicalizeTrustedPath(input.agentDir);
	const digest = scopeDigest(identity.platform, identity.canonicalPath);
	const scope: ManagedScope = {
		apiVersion: 1,
		layoutVersion: MANAGED_SESSION_LAYOUT_VERSION,
		identityVersion: MANAGED_SESSION_IDENTITY_VERSION,
		agentDir,
		sessionsRoot,
		canonicalCwd: identity.canonicalPath,
		legacyLexicalCwd: path.resolve(input.cwd),
		directoryName: `v2-${digest}`,
		directoryPath: path.join(sessionsRoot, `v2-${digest}`),
		platform: identity.platform,
	};
	managedScopeConfigurations.set(
		scope,
		Object.freeze({
			agentDir: scope.agentDir,
			sessionsRoot: scope.sessionsRoot,
			canonicalCwd: scope.canonicalCwd,
			directoryName: scope.directoryName,
			directoryPath: scope.directoryPath,
			platform: scope.platform,
		}),
	);
	try {
		const root = fs.lstatSync(sessionsRoot);
		if (!root.isDirectory() || root.isSymbolicLink()) {
			return {
				kind: "error",
				code: "sessions_root_unavailable",
				message: "The sessions root is not a safe directory.",
				cause: { classification: "reparse_point" },
			};
		}
	} catch (error) {
		if (!hasFsCode(error, "ENOENT")) {
			return {
				kind: "error",
				code: "sessions_root_unavailable",
				message: "The sessions root could not be inspected.",
			};
		}
	}
	try {
		const directory = fs.lstatSync(scope.directoryPath);
		if (!directory.isDirectory() || directory.isSymbolicLink()) {
			return {
				kind: "error",
				code: "binding_invalid",
				message: "The managed scope path is not a safe directory.",
				cause: { classification: "reparse_point" },
			};
		}
		const security = validateNativeSecurityResult(
			verifyExistingManagedScopeDirectory(scope.directoryPath),
			"verify",
			"directory",
		);
		if (
			!security.ok &&
			(!allowRepairableAclFailure || (security.code !== "acl_verify_failed" && security.code !== "owner_mismatch"))
		) {
			return {
				kind: "error",
				code: "binding_invalid",
				message: "The managed scope security could not be verified.",
			};
		}
	} catch (error) {
		if (!hasFsCode(error, "ENOENT")) {
			return {
				kind: "error",
				code: "binding_invalid",
				message: "The managed scope path could not be inspected.",
			};
		}
	}
	return validateExistingBinding(scope) ?? { kind: "resolved", scope };
}

export function resolveManagedScope(input: ManagedScopeInput): ManagedScopeResolution {
	return resolveManagedScopeInternal(input, false);
}

function legacyDirectoryNames(
	platform: ManagedScope["platform"],
	canonicalCwd: string,
	lexicalCwd: string,
): readonly string[] {
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const encodeAbsolute = (value: string): string => `--${value.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const encodeRelative = (value: string): string => value.replace(/[/\\:]/g, "-");
	const relativeTo = (root: string, target: string): string | undefined => {
		const relative = pathApi.relative(root, target);
		return relative === ".." || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)
			? undefined
			: relative;
	};
	const names = new Set<string>([encodeAbsolute(canonicalCwd), encodeAbsolute(lexicalCwd)]);
	const canonicalRoot = (root: string): string => {
		const identity = nativeScope().canonicalExistingDirectoryIdentity(root);
		return identity.ok ? identity.canonicalPath : pathApi.resolve(root);
	};
	const home = os.homedir();
	// Volume-GUID canonical identities cannot be relativized against normal drive paths.
	// Legacy directories were named from lexical drive/POSIX aliases in that case.
	const legacyRelativeCwd = (root: string): string | undefined =>
		relativeTo(canonicalRoot(root), canonicalCwd) ?? relativeTo(pathApi.resolve(root), lexicalCwd);
	const homeRelative = legacyRelativeCwd(home);
	if (homeRelative !== undefined) {
		const encodedHome = encodeRelative(home);
		const encodedRelative = encodeRelative(homeRelative);
		names.add(`-${encodedRelative}`);
		names.add(homeRelative === "" ? "----" : `---${encodedRelative}--`);
		if (homeRelative === "") names.add(`--${encodedHome}--`);
		else names.add(`--${encodedHome}-${encodedRelative}--`);
	}
	const tempRelative = legacyRelativeCwd(os.tmpdir());
	if (tempRelative !== undefined) {
		const encodedTempRelative = encodeRelative(tempRelative);
		names.add(`-tmp${tempRelative ? `-${encodedTempRelative}` : ""}`);
		names.add(`---tmp${tempRelative ? `-${encodedTempRelative}` : ""}--`);
	}
	return [...names];
}

type CandidatePreflight =
	| {
			kind: "capture";
			sessionId: string;
			cwd: string;
			filesystemScope?: FilesystemScope;
			diagnosticSessionId?: string;
			identity: Pick<ManagedFileSnapshot["identity"], "dev" | "ino" | "nlink" | "size" | "mtimeNs" | "ctimeNs">;
	  }
	| {
			kind: "foreign";
	  }
	| {
			kind: "invalid";
			code: string;
			diagnosticSessionId?: string;
	  };

export function safeManagedCandidateSessionId(value: unknown): string | undefined {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ? value : undefined;
}

function invalidCandidatePreflight(filePath: string, code: string): CandidatePreflight {
	const diagnosticSessionId = safeManagedCandidateSessionId(path.basename(filePath, ".jsonl"));
	return {
		kind: "invalid",
		code,
		...(diagnosticSessionId === undefined ? {} : { diagnosticSessionId }),
	};
}

function preflightCandidate(filePath: string, scope: ManagedScope): CandidatePreflight {
	try {
		const snapshot = captureManagedFilePrefixNoFollow(filePath, HEADER_MAX_BYTES);
		const lineEnd = snapshot.bytes.indexOf(0x0a);
		if (lineEnd < 0) return invalidCandidatePreflight(filePath, "invalid_header");
		const value: unknown = JSON.parse(snapshot.bytes.subarray(0, lineEnd).toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value))
			return invalidCandidatePreflight(filePath, "invalid_header");
		const header = value as Record<string, unknown>;
		if (header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string")
			return invalidCandidatePreflight(filePath, "invalid_header");
		const diagnosticSessionId = safeManagedCandidateSessionId(header.id);
		const filesystemScope = parseFilesystemScope(header.filesystemScope);
		const candidateIdentity = identityFor(header.cwd);
		if (
			candidateIdentity.ok &&
			(candidateIdentity.platform !== scope.platform || candidateIdentity.canonicalPath !== scope.canonicalCwd)
		)
			return { kind: "foreign" };
		return {
			kind: "capture",
			sessionId: header.id,
			cwd: header.cwd,
			...(filesystemScope === undefined ? {} : { filesystemScope }),
			...(diagnosticSessionId === undefined ? {} : { diagnosticSessionId }),
			identity: snapshot.identity,
		};
	} catch (error) {
		return invalidCandidatePreflight(
			filePath,
			error instanceof Error && error.message === "source_changed" ? "source_changed" : "unreadable_candidate",
		);
	}
}

/**
 * Lists a preflighted candidate by its no-follow stat identity. The pathname must
 * still name the file object the header was read from; the transcript is not
 * read past the header and no content digest is taken.
 */
function listedCandidate(
	filePath: string,
	provenance: "v2" | "legacy",
	preflight: Extract<CandidatePreflight, { kind: "capture" }>,
): ListedManagedCandidate | { code: string } {
	const cwdIdentity = identityFor(preflight.cwd);
	if (!cwdIdentity.ok) return { code: nativeIdentityDiagnosticCode(cwdIdentity.code) };
	try {
		const named = fs.lstatSync(filePath, { bigint: true });
		const statIdentity = {
			dev: preflight.identity.dev,
			ino: preflight.identity.ino,
			nlink: preflight.identity.nlink,
			size: preflight.identity.size,
			mtimeNs: preflight.identity.mtimeNs,
			ctimeNs: preflight.identity.ctimeNs,
		};
		// Normalize the raw stat identity as `inspectCandidate` does, so a file that
		// binding would refuse is not listed as openable.
		if (
			!named.isFile() ||
			named.isSymbolicLink() ||
			canonicalDeviceId(named.dev) !== statIdentity.dev ||
			named.ino !== statIdentity.ino ||
			!sameIdentity(fileIdentity(named), { ...statIdentity, sha256: "" })
		)
			return { code: "source_changed" };
		return {
			sessionId: preflight.sessionId,
			path: filePath,
			cwd: preflight.cwd,
			...(preflight.filesystemScope === undefined ? {} : { filesystemScope: preflight.filesystemScope }),
			provenance,
			migrationState: provenance === "v2" ? "native_v2" : "legacy_unmigrated",
			identity: {
				canonicalPath: path.resolve(filePath),
				sessionId: preflight.sessionId,
				...statIdentity,
				mtimeMs: Number(named.mtimeMs),
			},
		};
	} catch (error) {
		return { code: (error as Error).message === "source_changed" ? "source_changed" : "unreadable_candidate" };
	}
}

/**
 * Hashes a listed candidate and returns it with that digest only when the hashed
 * file object still has the listed header and stat identity. Returns `undefined`
 * when the file changed or can no longer be read, so a caller fails closed.
 *
 * A listing has no digest, so ctime is the only field that catches a same-inode,
 * same-size rewrite with mtime restored. A metadata-only change (chmod, xattr,
 * link count) is therefore refused too: list again right before binding rather
 * than holding a listed candidate.
 */
export function bindManagedCandidateDigest(
	candidate: ListedManagedCandidate,
	expectedScope?: Pick<ManagedScope, "platform" | "canonicalCwd">,
): ManagedCandidate | undefined {
	const inspected = inspectCandidate(candidate.path, candidate.provenance);
	if ("code" in inspected) return undefined;
	if (expectedScope) {
		const cwdIdentity = identityFor(inspected.cwd);
		if (
			!cwdIdentity.ok ||
			cwdIdentity.platform !== expectedScope.platform ||
			cwdIdentity.canonicalPath !== expectedScope.canonicalCwd
		)
			return undefined;
	}
	const listed = candidate.identity;
	const current = inspected.identity;
	if (
		inspected.sessionId !== candidate.sessionId ||
		inspected.cwd !== candidate.cwd ||
		current.canonicalPath !== listed.canonicalPath ||
		current.dev !== listed.dev ||
		current.ino !== listed.ino ||
		current.nlink !== listed.nlink ||
		current.size !== listed.size ||
		current.mtimeMs !== listed.mtimeMs ||
		current.mtimeNs !== listed.mtimeNs ||
		current.ctimeNs !== listed.ctimeNs
	)
		return undefined;
	return { ...candidate, identity: { ...listed, sha256: current.sha256 } };
}

/**
 * Returns a candidate that already carries a digest as is, and binds one to a
 * listed candidate. A carried digest is checked against the file by the
 * operation that consumes the candidate, as it was before listings stopped
 * hashing.
 */
export function withContentDigest(candidate: ListedManagedCandidate): ManagedCandidate | undefined {
	return typeof (candidate.identity as Partial<ResumeSessionIdentity>).sha256 === "string"
		? (candidate as ManagedCandidate)
		: bindManagedCandidateDigest(candidate);
}

export function inspectCandidate(
	filePath: string,
	provenance: "v2" | "legacy",
): ManagedCandidate | { code: string; sessionId?: string } {
	try {
		const snapshot = inspectManagedFileNoFollow(filePath, HEADER_MAX_BYTES);
		const lineEnd = snapshot.bytes.subarray(0, HEADER_MAX_BYTES).indexOf(0x0a);
		if (lineEnd < 0) return { code: "invalid_header" };
		const value: unknown = JSON.parse(snapshot.bytes.subarray(0, lineEnd).toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) return { code: "invalid_header" };
		const header = value as Record<string, unknown>;
		if (header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string")
			return { code: "invalid_header" };
		const filesystemScope = parseFilesystemScope(header.filesystemScope);
		const cwdIdentity = identityFor(header.cwd);
		if (!cwdIdentity.ok) return { code: nativeIdentityDiagnosticCode(cwdIdentity.code) };
		const named = fs.lstatSync(filePath, { bigint: true });
		if (
			!named.isFile() ||
			named.isSymbolicLink() ||
			canonicalDeviceId(named.dev) !== snapshot.identity.dev ||
			named.ino !== snapshot.identity.ino ||
			Number(named.size) !== snapshot.identity.size ||
			named.mtimeNs !== snapshot.identity.mtimeNs
		)
			return { code: "source_changed" };
		return {
			sessionId: header.id,
			path: filePath,
			cwd: header.cwd,
			...(filesystemScope === undefined ? {} : { filesystemScope }),
			provenance,
			migrationState: provenance === "v2" ? "native_v2" : "legacy_unmigrated",
			identity: {
				canonicalPath: path.resolve(filePath),
				sessionId: header.id,
				...snapshot.identity,
				nlink: snapshot.identity.nlink,
				mtimeMs: Number(named.mtimeMs),
				sha256: snapshot.identity.sha256,
			},
		};
	} catch (error) {
		return { code: (error as Error).message === "source_changed" ? "source_changed" : "unreadable_candidate" };
	}
}

const MAX_DISCOVERED_LEGACY_DIRECTORIES = 256;

function discoveredLegacyDirectoryNames(scope: ManagedScope, requireComplete = false): readonly string[] {
	const known = new Set(legacyDirectoryNames(scope.platform, scope.canonicalCwd, scope.legacyLexicalCwd));
	const discovered = fs
		.readdirSync(scope.sessionsRoot, { withFileTypes: true })
		.filter(
			entry =>
				entry.isDirectory() &&
				entry.name.startsWith("-") &&
				!entry.name.startsWith("v2-") &&
				entry.name !== MANAGED_INTERNAL_DIRECTORY,
		)
		.map(entry => {
			// A lossy decode could alias even a known, well-formed legacy path.
			if (requireComplete && (!entry.name.isWellFormed() || entry.name.includes("�")))
				throw new Error("incomplete_listing");
			return entry.name;
		})
		.sort()
		.filter(name => !known.has(name));
	if (requireComplete && discovered.length > MAX_DISCOVERED_LEGACY_DIRECTORIES) throw new Error("incomplete_listing");
	return [...known, ...discovered.slice(0, MAX_DISCOVERED_LEGACY_DIRECTORIES)];
}

type CandidateInspection = ListedManagedCandidate | { code: string; sessionId?: string } | { foreign: true };

function listDirectoryCandidates(
	directory: string,
	provenance: "v2" | "legacy",
	scope: ManagedScope,
	requireComplete = false,
): readonly CandidateInspection[] {
	let directoryStat: fs.Stats;
	try {
		directoryStat = fs.lstatSync(directory);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A discovered child can exceed PATH_MAX even when its component is
		// legal. Only the best-effort picker may treat that as an empty listing.
		if (code === "ENOENT" || (!requireComplete && provenance === "legacy" && code === "ENAMETOOLONG")) return [];
		throw error;
	}
	if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error("unsafe directory");
	return fs
		.readdirSync(directory, { withFileTypes: true })
		.filter(entry => isSessionTranscriptFileName(entry.name))
		.map(entry => {
			if (requireComplete && (!entry.name.isWellFormed() || entry.name.includes("�")))
				throw new Error("incomplete_listing");
			const filePath = path.join(directory, entry.name);
			const preflight = preflightCandidate(filePath, scope);
			if (preflight.kind === "invalid")
				return {
					code: preflight.code,
					...(preflight.diagnosticSessionId === undefined ? {} : { sessionId: preflight.diagnosticSessionId }),
				};
			if (preflight.kind === "foreign") return { foreign: true };
			ManagedSessionScopeTestHooks.afterCandidatePreflight?.({
				...(preflight.diagnosticSessionId === undefined ? {} : { sessionId: preflight.diagnosticSessionId }),
			});
			const candidate = listedCandidate(filePath, provenance, preflight);
			if ("code" in candidate)
				return {
					code: candidate.code,
					...(preflight.diagnosticSessionId === undefined ? {} : { sessionId: preflight.diagnosticSessionId }),
				};
			return candidate;
		});
}

/**
 * Offline evidence only. Do not interpret copy-retain receipts or buffer their
 * source trees. Refuse unresolved duplicates and scopes with retirement history
 * rather than treating an incomplete listing as proof of uniqueness.
 */
export function bindArtifactInventoryCandidate(scope: ManagedScope, sessionId: string): ManagedCandidate {
	const internal = managedInternalDirectory(scope);
	const parent = fs.lstatSync(internal, { throwIfNoEntry: false });
	if (parent && (!parent.isDirectory() || parent.isSymbolicLink())) throw new Error("unsafe_internal_directory");
	const tombstones = path.join(internal, MANAGED_TOMBSTONES_DIRECTORY);
	const directory = fs.lstatSync(tombstones, { throwIfNoEntry: false });
	if (directory && (!directory.isDirectory() || directory.isSymbolicLink() || fs.readdirSync(tombstones).length))
		throw new Error("retirement_history_unverified");
	const legacy = discoveredLegacyDirectoryNames(scope, true);
	let match: ListedManagedCandidate | undefined;
	for (const name of [scope.directoryName, ...legacy]) {
		const provenance = name === scope.directoryName ? "v2" : "legacy";
		for (const candidate of listDirectoryCandidates(path.join(scope.sessionsRoot, name), provenance, scope, true)) {
			if ("code" in candidate) throw new Error("incomplete_listing");
			if ("foreign" in candidate || candidate.sessionId !== sessionId) continue;
			if (match || provenance !== "v2") throw new Error("ambiguous_or_legacy_session");
			match = candidate;
		}
	}
	const bound = match && bindManagedCandidateDigest(match, scope);
	if (!bound) throw new Error("missing_or_changed_session");
	return bound;
}

export function listManagedCandidates(scope: ManagedScope): ManagedCandidateListing {
	try {
		let root: fs.Stats;
		try {
			root = fs.lstatSync(scope.sessionsRoot);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return { kind: "complete", scope, owned: [], foreignCount: 0, invalid: [] };
			throw error;
		}
		if (!root.isDirectory() || root.isSymbolicLink())
			return { kind: "error", code: "unsafe_root", message: "The sessions root is unsafe." };
		const owned: ListedManagedCandidate[] = [];
		const invalid: { code: string; sessionId?: string }[] = [];
		let foreignCount = 0;
		const directories: Array<{ path: string; provenance: "v2" | "legacy" }> = [
			{ path: scope.directoryPath, provenance: "v2" },
			...discoveredLegacyDirectoryNames(scope).map(directoryName => ({
				path: path.join(scope.sessionsRoot, directoryName),
				provenance: "legacy" as const,
			})),
		];
		const seen = new Set<string>();
		for (const directory of directories) {
			for (const candidate of listDirectoryCandidates(directory.path, directory.provenance, scope)) {
				if ("code" in candidate) {
					invalid.push({
						code: candidate.code,
						...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }),
					});
					continue;
				}
				if ("foreign" in candidate) {
					foreignCount++;
					continue;
				}
				const candidateIdentity = identityFor(candidate.cwd);
				if (!candidateIdentity.ok) {
					invalid.push({
						code: nativeIdentityDiagnosticCode(candidateIdentity.code),
						...(safeManagedCandidateSessionId(candidate.sessionId) === undefined
							? {}
							: { sessionId: candidate.sessionId }),
					});
					continue;
				}
				if (
					candidateIdentity.platform !== scope.platform ||
					candidateIdentity.canonicalPath !== scope.canonicalCwd
				) {
					foreignCount++;
					continue;
				}
				if (!seen.has(candidate.identity.canonicalPath)) {
					seen.add(candidate.identity.canonicalPath);
					owned.push(candidate);
				}
			}
		}
		// Only a tombstone or a committed receipt makes a listing decision depend on a
		// content digest, so only candidates whose stat identity one of them names are
		// hashed. Whoever opens any other candidate binds its digest at open time.
		const digests = new Map<ListedManagedCandidate, ManagedCandidate | undefined>();
		const digested = (candidate: ListedManagedCandidate): ManagedCandidate | undefined => {
			if (!digests.has(candidate)) digests.set(candidate, bindManagedCandidateDigest(candidate));
			return digests.get(candidate);
		};
		const retired: RetiredTargets = owned.length > 0 ? retiredTargetKeys(scope) : new Map();
		const visible = owned.filter(candidate => {
			if (!mayBeRetiredIn(retired, candidate)) return true;
			const bound = digested(candidate);
			return bound !== undefined && !isRetiredIn(retired, bound);
		});
		// A committed receipt is keyed by its legacy source alone and names exactly one
		// destination path, and `receiptMatches` rejects every other destination. Read
		// each source's receipt once instead of once per (source, v2 destination) pair.
		const receipts = new Map<
			ListedManagedCandidate,
			{ source: ManagedCandidate; destinationPath: string; receiptPath: string }
		>();
		const pairable =
			visible.some(candidate => candidate.provenance === "v2") &&
			visible.some(candidate => candidate.provenance === "legacy");
		const receiptSources = pairable ? committedReceiptSources(scope) : new Map<string, string | null>();
		const pendingHistoricalReceipts: Array<{ listed: ListedManagedCandidate; source: ManagedCandidate }> = [];
		for (const source of pairable ? visible : []) {
			if (source.provenance !== "legacy") continue;
			const sourceKey = receiptSourceKey(source);
			if (receiptSources !== undefined) {
				if (receiptSources.has(sourceKey)) {
					const indexedReceiptPath = receiptSources.get(sourceKey);
					if (indexedReceiptPath !== undefined && indexedReceiptPath !== null) {
						const bound = digested(source);
						if (bound) {
							const destinationPath = receiptDestinationPath(indexedReceiptPath);
							if (destinationPath !== undefined) {
								receipts.set(source, { source: bound, destinationPath, receiptPath: indexedReceiptPath });
							}
						}
					}
					continue;
				}
			} else {
				const bound = digested(source);
				if (!bound) continue;
				const directReceiptPath = committedReceiptPath(scope, bound);
				if (directReceiptPath !== undefined) {
					const destinationPath = receiptDestinationPath(directReceiptPath);
					if (destinationPath !== undefined) {
						receipts.set(source, { source: bound, destinationPath, receiptPath: directReceiptPath });
					}
					continue;
				}
			}
			// Historical serial names are only needed when a matching v2 destination is visible.
			if (
				receiptDevicePlatform(scope) === "win32" &&
				visible.some(
					candidate =>
						candidate.provenance === "v2" &&
						candidate.sessionId === source.sessionId &&
						path.resolve(candidate.path) ===
							path.resolve(path.join(scope.directoryPath, path.basename(source.path))),
				)
			) {
				const bound = digested(source);
				if (bound) pendingHistoricalReceipts.push({ listed: source, source: bound });
			}
		}
		if (pendingHistoricalReceipts.length > 0) {
			const discovered = discoverCommittedReceiptPaths(
				scope,
				pendingHistoricalReceipts.map(item => item.source),
			);
			for (const item of pendingHistoricalReceipts) {
				const receiptPath = discovered.get(receiptSourceKey(item.source));
				if (receiptPath === undefined || receiptPath === null) continue;
				const destinationPath = receiptDestinationPath(receiptPath);
				if (destinationPath !== undefined) {
					receipts.set(item.listed, { source: item.source, destinationPath, receiptPath });
				}
			}
		}
		const migratedSources = new Set<ListedManagedCandidate>();
		const migratedDestinationPaths = new Set<string>();
		for (const [source, receipt] of receipts) {
			const destination = visible.find(
				candidate => candidate.provenance === "v2" && candidate.path === receipt.destinationPath,
			);
			if (!destination) continue;
			const status = receiptMatchStatus(receipt.receiptPath, receipt.source, destination, scope);
			if (status === "matched") {
				migratedSources.add(source);
				migratedDestinationPaths.add(receipt.destinationPath);
			} else if (status === "unresolved_windows_serial_rebind") {
				invalid.push({
					code: "unverified_windows_serial_rebind",
					...(safeManagedCandidateSessionId(source.sessionId) === undefined
						? {}
						: { sessionId: source.sessionId }),
				});
			}
		}
		// A candidate that changed before its digest could be bound proves neither
		// retirement nor migration; report it the way listing reports any other change.
		const changed = new Set<ListedManagedCandidate>();
		for (const [candidate, bound] of digests) {
			if (bound !== undefined) continue;
			changed.add(candidate);
			invalid.push({
				code: "source_changed",
				...(safeManagedCandidateSessionId(candidate.sessionId) === undefined
					? {}
					: { sessionId: candidate.sessionId }),
			});
		}
		const active = visible.filter(
			candidate => !changed.has(candidate) && (candidate.provenance === "v2" || !migratedSources.has(candidate)),
		);
		return {
			kind: "complete",
			scope,
			owned: active.map(candidate => {
				if (candidate.provenance !== "v2") return candidate;
				return migratedDestinationPaths.has(candidate.path)
					? { ...candidate, migrationState: "migrated_v2" as const }
					: candidate;
			}),
			foreignCount,
			invalid,
		};
	} catch (error) {
		return {
			kind: "error",
			code: "scan_failed",
			message: error instanceof Error ? error.message : "Session scan failed.",
		};
	}
}

export const MANAGED_INTERNAL_DIRECTORY = ".gjc-managed-session-internal";

export const MANAGED_RECEIPTS_DIRECTORY = "receipts";

export const MANAGED_TOMBSTONES_DIRECTORY = "tombstones";

export function managedInternalDirectory(scope: ManagedScope): string {
	return path.join(scope.directoryPath, MANAGED_INTERNAL_DIRECTORY);
}

export function stableOperationName(candidate: ManagedCandidate): string {
	return operationNameFor(candidate, candidate.identity.dev);
}

function operationNameFor(candidate: ManagedCandidate, dev: bigint): string {
	return createHash("sha256")
		.update(candidate.identity.canonicalPath)
		.update("\0")
		.update(dev.toString())
		.update("\0")
		.update(candidate.identity.ino.toString())
		.update("\0")
		.update(candidate.identity.size.toString())
		.update("\0")
		.update(candidate.identity.mtimeNs.toString())
		.update("\0")
		.update(candidate.identity.sha256)
		.digest("hex");
}

/**
 * Operation name a base-version record wrote for the same Windows file identity.
 * Base persisted a sign-extended i32 volume serial as a canonical u64, while a
 * head identity carries the equivalent u32 value; both name one volume.
 */
export function legacyStableOperationName(candidate: ManagedCandidate): string | undefined {
	if (candidate.identity.dev >= 1n << 32n || candidate.identity.dev < 1n << 31n) return undefined;
	return operationNameFor(candidate, BigInt.asUintN(64, BigInt.asIntN(32, candidate.identity.dev)));
}

export function receiptPathFor(
	scope: ManagedScope,
	source: ManagedCandidate,
	state: "prepared" | "detached" | "published" | "committed" = "committed",
	operationName: string = stableOperationName(source),
): string {
	const suffix = state === "committed" ? "" : `.${state}`;
	return path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY, `${operationName}${suffix}.json`);
}

function receiptDevicePlatform(scope: ManagedScope): NodeJS.Platform {
	if (ManagedSessionScopeTestHooks.platform !== undefined) return ManagedSessionScopeTestHooks.platform;
	return scope.platform === "win32" ? "win32" : "linux";
}

/** Normalize a persisted device string so base sign-extended Windows values match the live u32 id. */
function canonicalPersistedReceiptDevice(value: unknown, platform: NodeJS.Platform): string | undefined {
	if (typeof value !== "string" || !/^-?(0|[1-9][0-9]*)$/u.test(value)) return undefined;
	try {
		return canonicalPersistedDeviceId(BigInt(value), platform).toString();
	} catch {
		return undefined;
	}
}

interface CommittedReceiptRecordShape {
	readonly schemaVersion?: unknown;
	readonly state?: unknown;
	readonly policy?: unknown;
	readonly scope?: unknown;
	readonly sourceVolumeGuid?: unknown;
	readonly source?: {
		readonly path?: unknown;
		readonly sha256?: unknown;
		readonly sessionId?: unknown;
		readonly identity?: {
			readonly dev?: unknown;
			readonly ino?: unknown;
			readonly size?: unknown;
			readonly mtimeNs?: unknown;
		};
	};
	readonly destination?: {
		readonly path?: unknown;
		readonly identity?: {
			readonly dev?: unknown;
			readonly ino?: unknown;
			readonly size?: unknown;
			readonly mtimeNs?: unknown;
		};
	};
}

type ReceiptSourceVolumeGuid = { readonly present: false } | { readonly present: true; readonly guid: string };

/** Decode the optional Windows source volume provenance of a committed migration receipt. */
function parseReceiptSourceVolumeGuid(
	record: CommittedReceiptRecordShape,
	platform: NodeJS.Platform,
): ReceiptSourceVolumeGuid | undefined {
	if (!Object.hasOwn(record, "sourceVolumeGuid")) return { present: false };
	if (platform !== "win32") return undefined;
	const raw = record.sourceVolumeGuid;
	if (typeof raw !== "string") return undefined;
	const normalized = windowsVolumeGuidFromCanonicalPath(raw);
	if (normalized === undefined || normalized.length !== raw.length) return undefined;
	return { present: true, guid: normalized };
}

function isWindowsVolumeSerialDevice(dev: string): boolean {
	try {
		const value = BigInt(dev);
		return value >= 0n && value < 1n << 32n;
	} catch {
		return false;
	}
}

function liveCommittedReceiptFileDev(
	filePath: string,
	recorded: { readonly ino?: unknown; readonly size?: unknown; readonly mtimeNs?: unknown },
	platform: NodeJS.Platform,
	lineage: "exact" | "appendable",
): string | undefined {
	try {
		const stat = fs.lstatSync(filePath, { bigint: true });
		if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
		if (recorded.ino !== String(canonicalFileId(stat.ino))) return undefined;
		if (lineage === "exact") {
			if (typeof recorded.size !== "number" || recorded.size !== Number(stat.size)) return undefined;
			if (recorded.mtimeNs !== String(stat.mtimeNs)) return undefined;
		}
		return canonicalDeviceId(stat.dev, platform).toString();
	} catch {
		return undefined;
	}
}

interface CommittedReceiptWindowsRebinding {
	readonly sourceDev: string;
	readonly destinationDev: string;
	readonly volumeGuid: string;
}

export function verifiedWindowsSerialTransition(
	scope: ManagedScope,
	platform: NodeJS.Platform,
	volumeGuid: string,
	recordedDev: string,
	liveDev: string,
): boolean {
	if (recordedDev === liveDev) return false;
	const transitions = verifiedWindowsSerialRenumberingsForScope(scope);
	const outgoing = new Map<string, string[]>();
	for (const transition of transitions) {
		if (transition.volumeGuid !== volumeGuid) continue;
		const previous = canonicalPersistedDeviceId(transition.previousDev, platform).toString();
		const current = canonicalPersistedDeviceId(transition.currentDev, platform).toString();
		if (!isWindowsVolumeSerialDevice(previous) || !isWindowsVolumeSerialDevice(current)) continue;
		const next = outgoing.get(previous);
		if (next === undefined) outgoing.set(previous, [current]);
		else if (!next.includes(current)) next.push(current);
	}
	const queue = [recordedDev];
	const visited = new Set(queue);
	while (queue.length > 0) {
		const current = queue.shift()!;
		for (const next of outgoing.get(current) ?? []) {
			if (next === liveDev) return true;
			if (visited.has(next)) continue;
			visited.add(next);
			queue.push(next);
		}
	}
	return false;
}

/**
 * Reconcile a base-version committed receipt that persisted no volume GUID only
 * against a same-volume serial transition already verified for this retained
 * scope, and only while both live endpoints still match the recorded lineage.
 */
function validatedLegacyCommittedReceiptWindowsRebinding(
	record: CommittedReceiptRecordShape,
	platform: NodeJS.Platform,
	scope: ManagedScope,
): CommittedReceiptWindowsRebinding | undefined {
	if (platform !== "win32") return undefined;
	const provenance = parseReceiptSourceVolumeGuid(record, platform);
	if (provenance === undefined || provenance.present) return undefined;
	const sourcePath = record.source?.path;
	const destinationPath = record.destination?.path;
	if (typeof sourcePath !== "string" || typeof destinationPath !== "string") return undefined;
	const recordedSourceDev = canonicalPersistedReceiptDevice(record.source?.identity?.dev, platform);
	const recordedDestinationDev = canonicalPersistedReceiptDevice(record.destination?.identity?.dev, platform);
	if (
		recordedSourceDev === undefined ||
		recordedDestinationDev === undefined ||
		!isWindowsVolumeSerialDevice(recordedSourceDev) ||
		recordedSourceDev !== recordedDestinationDev
	)
		return undefined;
	const scopeVolumeGuid = windowsVolumeGuidForDirectory(
		scope.directoryPath,
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (scopeVolumeGuid === undefined) return undefined;
	const sourceDirectoryGuid = windowsVolumeGuidForDirectory(
		path.dirname(sourcePath),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	const destinationDirectoryGuid = windowsVolumeGuidForDirectory(
		path.dirname(destinationPath),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (sourceDirectoryGuid !== scopeVolumeGuid || destinationDirectoryGuid !== scopeVolumeGuid) return undefined;
	const sourceDev = liveCommittedReceiptFileDev(sourcePath, record.source?.identity ?? {}, platform, "exact");
	const destinationDev = liveCommittedReceiptFileDev(
		destinationPath,
		record.destination?.identity ?? {},
		platform,
		"appendable",
	);
	if (
		sourceDev === undefined ||
		destinationDev === undefined ||
		!isWindowsVolumeSerialDevice(sourceDev) ||
		sourceDev !== destinationDev ||
		!verifiedWindowsSerialTransition(scope, platform, scopeVolumeGuid, recordedSourceDev, sourceDev)
	)
		return undefined;
	return { sourceDev, destinationDev, volumeGuid: scopeVolumeGuid };
}

/**
 * Verify a committed receipt's persisted Windows volume GUID against live source
 * and destination directories, and reconcile the recorded serial to the live
 * file devices only when both endpoints still match the recorded file lineage.
 */
function validatedCommittedReceiptWindowsRebinding(
	record: CommittedReceiptRecordShape,
	platform: NodeJS.Platform,
): CommittedReceiptWindowsRebinding | undefined {
	if (platform !== "win32") return undefined;
	const provenance = parseReceiptSourceVolumeGuid(record, platform);
	if (!provenance?.present) return undefined;
	const sourcePath = record.source?.path;
	const destinationPath = record.destination?.path;
	if (typeof sourcePath !== "string" || typeof destinationPath !== "string") return undefined;
	const recordedSourceDev = canonicalPersistedReceiptDevice(record.source?.identity?.dev, platform);
	const recordedDestinationDev = canonicalPersistedReceiptDevice(record.destination?.identity?.dev, platform);
	if (
		recordedSourceDev === undefined ||
		recordedDestinationDev === undefined ||
		!isWindowsVolumeSerialDevice(recordedSourceDev) ||
		recordedSourceDev !== recordedDestinationDev
	)
		return undefined;
	const sourceDirectoryGuid = windowsVolumeGuidForDirectory(
		path.dirname(sourcePath),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (sourceDirectoryGuid !== provenance.guid) return undefined;
	const destinationDirectoryGuid = windowsVolumeGuidForDirectory(
		path.dirname(destinationPath),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (destinationDirectoryGuid !== provenance.guid) return undefined;
	const sourceDev = liveCommittedReceiptFileDev(sourcePath, record.source?.identity ?? {}, platform, "exact");
	// A migrated destination may append after commit; `receiptMatches` verifies
	// the source-byte prefix while this layer only reconciles inode and volume.
	const destinationDev = liveCommittedReceiptFileDev(
		destinationPath,
		record.destination?.identity ?? {},
		platform,
		"appendable",
	);
	if (sourceDev === undefined || destinationDev === undefined) return undefined;
	return { sourceDev, destinationDev, volumeGuid: provenance.guid };
}

/** Resolve a committed receipt by its current name, falling back to the base sign-extended Windows name. */
function committedReceiptPath(scope: ManagedScope, candidate: ManagedCandidate): string | undefined {
	const current = receiptPathFor(scope, candidate);
	if (fs.existsSync(current)) return current;
	const legacyOperation = legacyStableOperationName(candidate);
	if (legacyOperation !== undefined) {
		const legacy = receiptPathFor(scope, candidate, "committed", legacyOperation);
		if (fs.existsSync(legacy)) return legacy;
	}
	return undefined;
}

/** Destination path a readable receipt names, or `undefined` when the receipt cannot match any destination. */
function receiptDestinationPath(receiptPath: string): string | undefined {
	try {
		const value: unknown = JSON.parse(captureManagedFileNoFollow(receiptPath).bytes.toString("utf8"));
		if (!value || typeof value !== "object") return undefined;
		const destinationPath = (value as { destination?: { path?: unknown } }).destination?.path;
		return typeof destinationPath === "string" ? destinationPath : undefined;
	} catch {
		return undefined;
	}
}

const RECEIPT_INDEX_MAX_ENTRIES = 4096;
const RECEIPT_INDEX_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Source path and stat identity named by each validated committed receipt for
 * the current schema, policy, and scope, keyed as {@link receiptSourceKey} keys
 * a candidate. `receiptMatches` requires those fields plus path and stat
 * identity to match, so a legacy candidate whose key is absent has no matching
 * receipt and needs no digest to find its receipt path. Every regular file is
 * stat-budgeted before any entry is opened, and every entry is read whatever
 * its name because the filesystem may resolve a computed receipt name to an
 * entry spelled differently. Returns `undefined` when the receipts directory
 * exists but cannot be enumerated, or when it holds more than
 * {@link RECEIPT_INDEX_MAX_ENTRIES} entries or {@link RECEIPT_INDEX_MAX_BYTES}
 * of regular files; every legacy candidate then looks up its receipt by name,
 * and a Windows serial-rebound receipt that misses that name is discovered when
 * a matching v2 destination is visible. The names are listed in full first:
 * Bun's `opendirSync` reads the whole directory on its first `readSync`, so a
 * partial listing would cost the same.
 */
type CommittedReceiptSourceIndex = ReadonlyMap<string, string | null>;

function committedReceiptSourceIndexKey(
	record: CommittedReceiptRecordShape,
	platform: NodeJS.Platform,
	expectedScope: string,
	scope?: ManagedScope,
): string | undefined {
	if (
		record.schemaVersion !== 2 ||
		record.state !== "committed" ||
		record.policy !== "copy-retain" ||
		record.scope !== expectedScope
	)
		return undefined;
	const provenance = parseReceiptSourceVolumeGuid(record, platform);
	if (provenance === undefined) return undefined;
	const source = record.source;
	const recorded = source?.identity;
	let dev = canonicalPersistedReceiptDevice(recorded?.dev, platform);
	if (dev === undefined) return undefined;
	if (provenance.present) {
		const rebound = validatedCommittedReceiptWindowsRebinding(record, platform);
		if (!rebound) return undefined;
		dev = rebound.sourceDev;
	} else if (scope !== undefined && platform === "win32") {
		const rebound = validatedLegacyCommittedReceiptWindowsRebinding(record, platform, scope);
		if (rebound) dev = rebound.sourceDev;
	}
	return JSON.stringify([source?.path, dev, recorded?.ino, recorded?.size, recorded?.mtimeNs]);
}

/**
 * Discover committed receipts under a historical Windows device serial for
 * legacy candidates whose current-device receipt name does not exist.
 */
function discoverCommittedReceiptPaths(
	scope: ManagedScope,
	sources: readonly ManagedCandidate[],
): ReadonlyMap<string, string | null> {
	const discovered = new Map<string, string | null>();
	if (sources.length === 0) return discovered;
	const platform = receiptDevicePlatform(scope);
	if (platform !== "win32") return discovered;
	const expectedScope = scopeDigest(scope.platform, scope.canonicalCwd);
	const targetsByPath = new Map<
		string,
		Array<{
			readonly sourceKey: string;
			readonly liveDev: string | undefined;
			readonly ino: string;
			readonly size: number;
			readonly mtimeNs: string;
		}>
	>();
	for (const source of sources) {
		const target = {
			sourceKey: receiptSourceKey(source),
			liveDev: canonicalPersistedReceiptDevice(String(source.identity.dev), platform),
			ino: String(source.identity.ino),
			size: source.identity.size,
			mtimeNs: String(source.identity.mtimeNs),
		};
		const list = targetsByPath.get(source.path);
		if (list !== undefined) list.push(target);
		else targetsByPath.set(source.path, [target]);
	}
	const directory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch {
		return discovered;
	}
	for (const name of names) {
		if (!/^[a-f0-9]{64}\.json$/iu.test(name)) continue;
		const entry = path.join(directory, name);
		let size: number;
		try {
			const stat = fs.lstatSync(entry);
			if (!stat.isFile()) continue;
			size = stat.size;
		} catch {
			continue;
		}
		if (size > RECEIPT_INDEX_MAX_BYTES) continue;
		let record: CommittedReceiptRecordShape;
		try {
			const value: unknown = JSON.parse(captureManagedFileNoFollowBounded(entry, size).bytes.toString("utf8"));
			if (!value || typeof value !== "object") continue;
			record = value as CommittedReceiptRecordShape;
		} catch {
			continue;
		}
		const sourcePath = record.source?.path;
		if (typeof sourcePath !== "string") continue;
		const targetList = targetsByPath.get(sourcePath);
		if (targetList === undefined) continue;
		const recorded = record.source?.identity;
		const target = targetList.find(
			item => recorded?.ino === item.ino && recorded?.size === item.size && recorded?.mtimeNs === item.mtimeNs,
		);
		if (target === undefined) continue;
		const key = committedReceiptSourceIndexKey(record, platform, expectedScope, scope);
		const exactMatch = key !== undefined && key === target.sourceKey;
		if (!exactMatch) {
			const recordedDev = canonicalPersistedReceiptDevice(recorded?.dev, platform);
			const recordedDestinationDev = canonicalPersistedReceiptDevice(record.destination?.identity?.dev, platform);
			if (
				key === undefined ||
				Object.hasOwn(record, "sourceVolumeGuid") ||
				recordedDev === undefined ||
				recordedDestinationDev === undefined ||
				!isWindowsVolumeSerialDevice(recordedDev) ||
				recordedDev !== recordedDestinationDev ||
				target.liveDev === undefined ||
				!isWindowsVolumeSerialDevice(target.liveDev) ||
				recordedDev === target.liveDev
			)
				continue;
		}
		const existing = discovered.get(target.sourceKey);
		if (existing === undefined) discovered.set(target.sourceKey, entry);
		else if (existing !== entry) discovered.set(target.sourceKey, null);
	}
	return discovered;
}

function committedReceiptSources(scope: ManagedScope): CommittedReceiptSourceIndex | undefined {
	const keys = new Map<string, string | null>();
	const directory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? keys : undefined;
	}
	if (names.length > RECEIPT_INDEX_MAX_ENTRIES) return undefined;
	const files: Array<{ entry: string; size: number }> = [];
	let totalBytes = 0;
	for (const name of names) {
		const entry = path.join(directory, name);
		let size: number;
		try {
			const stat = fs.lstatSync(entry);
			if (!stat.isFile()) continue;
			size = stat.size;
		} catch {
			continue;
		}
		totalBytes += size;
		if (totalBytes > RECEIPT_INDEX_MAX_BYTES) return undefined;
		files.push({ entry, size });
	}
	const expectedScope = scopeDigest(scope.platform, scope.canonicalCwd);
	const platform = receiptDevicePlatform(scope);
	for (const { entry, size } of files) {
		try {
			const value: unknown = JSON.parse(captureManagedFileNoFollowBounded(entry, size).bytes.toString("utf8"));
			if (!value || typeof value !== "object") continue;
			const key = committedReceiptSourceIndexKey(
				value as CommittedReceiptRecordShape,
				platform,
				expectedScope,
				scope,
			);
			if (key === undefined) continue;
			if (!keys.has(key)) keys.set(key, entry);
			else if (keys.get(key) !== entry) keys.set(key, null);
		} catch (error) {
			// A receipt that grew past its listed size may still match; look it up by name.
			if ((error as Error).message === "artifact_capacity_exceeded") return undefined;
			/* an unreadable receipt matches no source */
		}
	}
	return keys;
}

/** Encodes the fields `receiptMatches` compares by strict equality; distinct values encode distinctly. */
function receiptSourceKey(candidate: ListedManagedCandidate): string {
	return JSON.stringify([
		candidate.path,
		String(candidate.identity.dev),
		String(candidate.identity.ino),
		candidate.identity.size,
		String(candidate.identity.mtimeNs),
	]);
}

export type ManagedCommittedReceiptMatch = "matched" | "unresolved_windows_serial_rebind" | "mismatch";

export function receiptMatches(
	receiptPath: string,
	source: ManagedCandidate,
	destination: ListedManagedCandidate,
	scope: ManagedScope,
): boolean {
	return receiptMatchStatus(receiptPath, source, destination, scope) === "matched";
}

export function receiptMatchStatus(
	receiptPath: string,
	source: ManagedCandidate,
	destination: ListedManagedCandidate,
	scope: ManagedScope,
): ManagedCommittedReceiptMatch {
	try {
		const value: unknown = JSON.parse(captureManagedFileNoFollow(receiptPath).bytes.toString("utf8"));
		if (!value || typeof value !== "object") return "mismatch";
		const record = value as CommittedReceiptRecordShape & {
			schemaVersion?: unknown;
			state?: unknown;
			policy?: unknown;
			scope?: unknown;
			source?: {
				path?: unknown;
				sha256?: unknown;
				sessionId?: unknown;
				header?: { id?: unknown; cwd?: unknown };
				identity?: { dev?: unknown; ino?: unknown; size?: unknown; mtimeNs?: unknown };
			};
			destination?: {
				path?: unknown;
				sha256?: unknown;
				sessionId?: unknown;
				header?: { id?: unknown; cwd?: unknown };
				identity?: { dev?: unknown; ino?: unknown; size?: unknown; mtimeNs?: unknown };
			};
			artifactManifest?: unknown;
			sourceArtifactQuarantine?: { role?: unknown };
			sourceArtifactCleanup?: {
				state?: unknown;
				role?: unknown;
				retainedPath?: unknown;
				identity?: {
					dev?: unknown;
					ino?: unknown;
					size?: unknown;
					mtimeNs?: unknown;
					parentDev?: unknown;
					parentIno?: unknown;
				};
				tree?: unknown;
			};
		};
		// A receipt is keyed by its source and names exactly one destination. Reject
		// a pair the receipt does not describe on these cheap receipt fields before
		// hashing both transcripts and walking the artifact manifest; the full
		// conjunction below would be false anyway.
		if (
			record.destination?.path !== destination.path ||
			record.source?.path !== source.path ||
			record.source?.sha256 !== source.identity.sha256
		)
			return "mismatch";
		const platform = receiptDevicePlatform(scope);
		const provenance = parseReceiptSourceVolumeGuid(record, platform);
		if (provenance === undefined) return "mismatch";
		let serialRebound = false;
		let unresolvedWindowsSerialRebind = false;
		if (provenance.present) {
			const volumeRebinding = validatedCommittedReceiptWindowsRebinding(record, platform);
			if (
				!volumeRebinding ||
				volumeRebinding.sourceDev !== String(source.identity.dev) ||
				volumeRebinding.destinationDev !== String(destination.identity.dev)
			)
				return "mismatch";
			serialRebound = true;
		} else if (platform === "win32") {
			const recordedSourceDev = canonicalPersistedReceiptDevice(record.source?.identity?.dev, platform);
			const recordedDestinationDev = canonicalPersistedReceiptDevice(record.destination?.identity?.dev, platform);
			const liveSourceDev = String(source.identity.dev);
			const liveDestinationDev = String(destination.identity.dev);
			if (
				recordedSourceDev !== undefined &&
				recordedDestinationDev !== undefined &&
				isWindowsVolumeSerialDevice(recordedSourceDev) &&
				recordedSourceDev === recordedDestinationDev &&
				(recordedSourceDev !== liveSourceDev || recordedDestinationDev !== liveDestinationDev)
			) {
				const legacyRebinding = validatedLegacyCommittedReceiptWindowsRebinding(record, platform, scope);
				serialRebound = true;
				if (
					legacyRebinding === undefined ||
					legacyRebinding.sourceDev !== liveSourceDev ||
					legacyRebinding.destinationDev !== liveDestinationDev
				)
					unresolvedWindowsSerialRebind = true;
			}
		}
		const exact = (
			recorded: { dev?: unknown; ino?: unknown; size?: unknown; mtimeNs?: unknown } | undefined,
			candidate: ListedManagedCandidate,
		): boolean =>
			recorded !== undefined &&
			(serialRebound ||
				canonicalPersistedReceiptDevice(recorded.dev, platform) === String(candidate.identity.dev)) &&
			recorded.ino === String(candidate.identity.ino) &&
			recorded.size === candidate.identity.size &&
			recorded.mtimeNs === String(candidate.identity.mtimeNs);
		const lineage = (
			recorded: { dev?: unknown; ino?: unknown } | undefined,
			candidate: ListedManagedCandidate,
		): boolean =>
			recorded !== undefined &&
			(serialRebound ||
				canonicalPersistedReceiptDevice(recorded.dev, platform) === String(candidate.identity.dev)) &&
			recorded.ino === String(candidate.identity.ino);
		const sourceSnapshot = captureManagedFileNoFollow(source.path);
		const destinationSnapshot = captureManagedFileNoFollow(destination.path);
		const appendLineage =
			sourceSnapshot.identity.dev === source.identity.dev &&
			sourceSnapshot.identity.ino === source.identity.ino &&
			sourceSnapshot.identity.size === source.identity.size &&
			sourceSnapshot.identity.mtimeNs === source.identity.mtimeNs &&
			destinationSnapshot.identity.dev === destination.identity.dev &&
			destinationSnapshot.identity.ino === destination.identity.ino &&
			destinationSnapshot.bytes.length >= sourceSnapshot.bytes.length &&
			destinationSnapshot.bytes.subarray(0, sourceSnapshot.bytes.length).equals(sourceSnapshot.bytes);
		const manifest = record.artifactManifest;
		const validManifest =
			Array.isArray(manifest) &&
			manifest.every(entry => {
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
				const item = entry as { kind?: unknown; path?: unknown; sha256?: unknown; size?: unknown };
				const safePath =
					typeof item.path === "string" && !path.isAbsolute(item.path) && !item.path.split(/[\\/]/).includes("..");
				if (!safePath) return false;
				if (item.kind === "directory") return true;
				return (
					item.kind === "file" &&
					/^[a-f0-9]{64}$/.test(String(item.sha256)) &&
					typeof item.size === "number" &&
					Number.isSafeInteger(item.size) &&
					item.size >= 0
				);
			});
		const quarantine = record.sourceArtifactQuarantine;
		const cleanup = record.sourceArtifactCleanup;
		const cleanupIdentity = cleanup?.identity;
		const cleanupTree = artifactTreeSnapshot(cleanup?.tree);
		const validCleanup =
			cleanup === undefined ||
			(quarantine?.role === "detached_artifact_root" &&
				cleanup.state === "cleanup_pending" &&
				cleanup.role === "exchange_placeholder" &&
				typeof cleanup.retainedPath === "string" &&
				cleanupIdentity?.dev !== undefined &&
				cleanupIdentity.ino !== undefined &&
				cleanupIdentity.size !== undefined &&
				cleanupIdentity.mtimeNs !== undefined &&
				cleanupIdentity.parentDev !== undefined &&
				cleanupIdentity.parentIno !== undefined &&
				!!cleanupTree &&
				cleanupAuthorityMatches(
					{
						state: "cleanup_pending",
						role: "exchange_placeholder",
						retainedPath: cleanup.retainedPath,
						identity: {
							dev: BigInt(String(cleanupIdentity.dev)),
							ino: BigInt(String(cleanupIdentity.ino)),
							size: BigInt(String(cleanupIdentity.size)),
							mtimeNs: BigInt(String(cleanupIdentity.mtimeNs)),
							parentDev: BigInt(String(cleanupIdentity.parentDev)),
							parentIno: BigInt(String(cleanupIdentity.parentIno)),
						},
						tree: cleanupTree,
					},
					path.dirname(source.path),
					platform,
				));
		const matched =
			record.schemaVersion === 2 &&
			record.state === "committed" &&
			record.policy === "copy-retain" &&
			record.scope === scopeDigest(scope.platform, scope.canonicalCwd) &&
			validManifest &&
			validCleanup &&
			manifestContains(destination.path, manifest as readonly ArtifactManifestEntry[]) &&
			record.source?.path === source.path &&
			record.source?.sessionId === source.sessionId &&
			record.source?.header?.id === source.sessionId &&
			record.source?.header?.cwd === source.cwd &&
			record.source?.sha256 === source.identity.sha256 &&
			exact(record.source?.identity, source) &&
			record.destination?.path === destination.path &&
			record.destination?.sessionId === destination.sessionId &&
			record.destination?.header?.id === destination.sessionId &&
			record.destination?.header?.cwd === destination.cwd &&
			lineage(record.destination?.identity, destination) &&
			appendLineage;
		if (!matched) return "mismatch";
		return unresolvedWindowsSerialRebind ? "unresolved_windows_serial_rebind" : "matched";
	} catch {
		return "mismatch";
	}
}

export function artifactTreeSnapshot(value: unknown): NativeDirectoryTreeSnapshot | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const snapshot = value as Record<string, unknown>;
	if (typeof snapshot.rootDev !== "string" || typeof snapshot.rootIno !== "string" || !Array.isArray(snapshot.entries))
		return undefined;
	if (
		snapshot.entries.length === 0 ||
		!snapshot.entries.every(entry => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
			const item = entry as Record<string, unknown>;
			return (
				typeof item.relativePath === "string" &&
				!path.isAbsolute(item.relativePath) &&
				!item.relativePath.split(/[\\/]/).includes("..") &&
				(item.kind === "file" || item.kind === "directory") &&
				typeof item.dev === "string" &&
				(item.quarantineDev === undefined ||
					(typeof item.quarantineDev === "string" &&
						/^(0|[1-9][0-9]*)$/u.test(item.quarantineDev) &&
						item.quarantineDev.length <= 20 &&
						BigInt(item.quarantineDev) <= U64_MAX)) &&
				typeof item.ino === "string" &&
				typeof item.size === "string" &&
				typeof item.mtimeNs === "string" &&
				typeof item.ctimeNs === "string" &&
				(item.sha256 === undefined || typeof item.sha256 === "string")
			);
		})
	)
		return undefined;
	const roots = snapshot.entries.filter(entry => {
		const item = entry as Record<string, unknown>;
		return (
			item.relativePath === "" &&
			item.kind === "directory" &&
			item.dev === snapshot.rootDev &&
			item.ino === snapshot.rootIno
		);
	});
	if (roots.length !== 1) return undefined;
	return snapshot as unknown as NativeDirectoryTreeSnapshot;
}

export const CLEANUP_RECEIPT_REPLAY_MAX_BYTES = Math.min(
	MANAGED_ARTIFACT_MAX_FILE_BYTES,
	MANAGED_SESSION_READ_RANGE_MAX_BYTES,
);

const CLEANUP_RECEIPT_REPLAY_MAX_WORK = MANAGED_ARTIFACT_MAX_FILES * 2;

const CLEANUP_RECEIPT_REPLAY_CHUNK_BYTES = 64 * 1024;

export interface CleanupReceiptReplayBudget {
	workUnits: number;
	directoryEntries: number;
	receiptReads: number;
	readBytes: number;
}

export function cleanupReceiptReplayCapacity(): never {
	throw new Error("managed_gc_journal_capacity_exceeded");
}

export function chargeCleanupReceiptReplayWork(budget: CleanupReceiptReplayBudget, amount = 1): void {
	if (!Number.isSafeInteger(amount) || amount < 0 || budget.workUnits > CLEANUP_RECEIPT_REPLAY_MAX_WORK - amount)
		cleanupReceiptReplayCapacity();
	budget.workUnits += amount;
}

export function admitCleanupReceiptReplayRead(budget: CleanupReceiptReplayBudget, size: number): void {
	if (
		!Number.isSafeInteger(size) ||
		size < 0 ||
		size > CLEANUP_RECEIPT_REPLAY_MAX_BYTES ||
		budget.receiptReads >= MANAGED_ARTIFACT_MAX_FILES ||
		budget.readBytes > MANAGED_ARTIFACT_MAX_TOTAL_BYTES - size
	)
		cleanupReceiptReplayCapacity();
	chargeCleanupReceiptReplayWork(budget, Math.max(1, Math.ceil(size / CLEANUP_RECEIPT_REPLAY_CHUNK_BYTES)));
	budget.receiptReads++;
	budget.readBytes += size;
}

/**
 * Identity fields other than the digest that a retired tombstone target must
 * match exactly for a candidate to be hidden. `dev`, `ino`, and `mtimeNs` are
 * persisted as decimal strings.
 */
type RetiredTargetStatIdentity = readonly [
	path: string,
	sessionId: string,
	cwd: string,
	canonicalPath: string,
	dev: string,
	ino: string,
	size: number,
	mtimeNs: string,
];

function candidateRetiredStatIdentity(candidate: ListedManagedCandidate): RetiredTargetStatIdentity {
	return [
		candidate.path,
		candidate.sessionId,
		candidate.cwd,
		candidate.identity.canonicalPath,
		String(candidate.identity.dev),
		String(candidate.identity.ino),
		candidate.identity.size,
		String(candidate.identity.mtimeNs),
	];
}

/** Returns the target's identity only when every field has the type a candidate can carry. */
function parseRetiredTargetIdentity(
	target: unknown,
	platform: NodeJS.Platform,
):
	| {
			stat: RetiredTargetStatIdentity;
			sha256: string;
			path: string;
			volumeGuid?: string;
			directoryFileId?: string;
	  }
	| undefined {
	if (!target || typeof target !== "object") return undefined;
	const value = target as { path?: unknown; sessionId?: unknown; cwd?: unknown; identity?: unknown };
	if (!value.identity || typeof value.identity !== "object") return undefined;
	const identity = value.identity as {
		canonicalPath?: unknown;
		dev?: unknown;
		ino?: unknown;
		size?: unknown;
		mtimeNs?: unknown;
		sha256?: unknown;
	};
	let volumeGuid: string | undefined;
	if (Object.hasOwn(value, "volumeGuid")) {
		const raw = (value as { volumeGuid?: unknown }).volumeGuid;
		if (typeof raw !== "string") return undefined;
		const normalized = windowsVolumeGuidFromCanonicalPath(raw);
		if (normalized === undefined || normalized.length !== raw.length) return undefined;
		volumeGuid = normalized;
	}
	let directoryFileId: string | undefined;
	if (Object.hasOwn(value, "directoryFileId")) {
		const raw = (value as { directoryFileId?: unknown }).directoryFileId;
		if (typeof raw !== "string") return undefined;
		const normalized = normalizeWindowsFileId(raw);
		if (normalized === undefined || normalized.length !== raw.length) return undefined;
		directoryFileId = normalized;
	}
	if (directoryFileId !== undefined && volumeGuid === undefined) return undefined;
	if (
		typeof value.path !== "string" ||
		typeof value.sessionId !== "string" ||
		typeof value.cwd !== "string" ||
		typeof identity.canonicalPath !== "string" ||
		typeof identity.dev !== "string" ||
		typeof identity.ino !== "string" ||
		typeof identity.size !== "number" ||
		typeof identity.mtimeNs !== "string" ||
		typeof identity.sha256 !== "string"
	)
		return undefined;
	let dev: string;
	try {
		// Base-version tombstones stored a sign-extended Windows serial as a canonical u64.
		dev = canonicalPersistedDeviceId(BigInt(identity.dev), platform).toString();
	} catch {
		return undefined;
	}
	return {
		stat: [
			value.path,
			value.sessionId,
			value.cwd,
			identity.canonicalPath,
			dev,
			identity.ino,
			identity.size,
			identity.mtimeNs,
		],
		sha256: identity.sha256,
		path: value.path,
		...(volumeGuid === undefined ? {} : { volumeGuid }),
		...(directoryFileId === undefined ? {} : { directoryFileId }),
	};
}

/** Rebind a tombstone target key after verifying same-volume provenance and the unchanged file. */
function rebindRetiredListIdentity(
	scope: ManagedScope,
	platform: NodeJS.Platform,
	identity: {
		stat: RetiredTargetStatIdentity;
		path: string;
		volumeGuid?: string;
		directoryFileId?: string;
	},
): RetiredTargetStatIdentity | undefined {
	if (platform !== "win32") return identity.stat;
	const directoryPath = path.dirname(identity.path);
	let directoryStat: fs.BigIntStats;
	try {
		directoryStat = fs.lstatSync(directoryPath, { bigint: true });
	} catch {
		return identity.volumeGuid === undefined ? identity.stat : undefined;
	}
	try {
		const observedDirectory = captureManagedDirectoryIdentity(
			directoryPath,
			directoryStat,
			platform,
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
		);
		if (identity.volumeGuid === undefined) {
			// Legacy persisted identities cannot be established on ReFS without a full file identifier.
			return isRefsFileSystem(observedDirectory.fileSystem) && identity.directoryFileId === undefined
				? undefined
				: identity.stat;
		}
		const observedScope = captureManagedDirectoryIdentity(
			scope.directoryPath,
			fs.lstatSync(scope.directoryPath, { bigint: true }),
			platform,
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
		);
		if (observedScope.volumeGuid !== identity.volumeGuid) return undefined;
		if (observedDirectory.volumeGuid !== identity.volumeGuid) return undefined;
		if (identity.directoryFileId !== undefined) {
			if (observedDirectory.fileId !== identity.directoryFileId) return undefined;
		} else if (isRefsFileSystem(observedDirectory.fileSystem)) return undefined;
		const observed = fs.lstatSync(identity.path, { bigint: true });
		if (
			!observed.isFile() ||
			observed.isSymbolicLink() ||
			String(canonicalFileId(observed.ino)) !== identity.stat[5] ||
			Number(observed.size) !== identity.stat[6] ||
			String(observed.mtimeNs) !== identity.stat[7]
		)
			return identity.stat;
		const liveDev = canonicalDeviceId(observed.dev, platform).toString();
		if (liveDev === identity.stat[4]) return identity.stat;
		return [
			identity.stat[0],
			identity.stat[1],
			identity.stat[2],
			identity.stat[3],
			liveDev,
			identity.stat[5],
			identity.stat[6],
			identity.stat[7],
		];
	} catch {
		return undefined;
	}
}

/**
 * Key equality matches strict equality of every member: strings and finite
 * numbers encode distinctly. A non-finite tombstone `size` encodes as `null`,
 * which no candidate produces.
 */
function retiredIdentityKey(identity: RetiredTargetStatIdentity): string {
	return JSON.stringify(identity);
}

/** Digests of the retired targets, keyed by the rest of their identity. */
export type RetiredTargets = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Snapshot of the identities retired by a scope's tombstones.
 *
 * Tombstones are visited in directory order and the walk stops at the first
 * unreadable or malformed one: it grants no retirement authority, and neither do
 * the tombstones after it. Listing builds this once and checks every candidate
 * against it, so its cost is linear in tombstones rather than in
 * candidates x tombstones.
 */
export function retiredTargetKeys(scope: ManagedScope): RetiredTargets {
	const keys = new Map<string, Set<string>>();
	const directory = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
	const digest = scopeDigest(scope.platform, scope.canonicalCwd);
	const platform: NodeJS.Platform = scope.platform === "win32" ? "win32" : "linux";
	try {
		for (const name of fs.readdirSync(directory)) {
			const pathname = path.join(directory, name);
			const value: unknown = JSON.parse(captureManagedFileNoFollow(pathname).bytes.toString("utf8"));
			if (!value || typeof value !== "object") continue;
			const record = value as { schemaVersion?: unknown; state?: unknown; scope?: unknown; targets?: unknown };
			if (
				(record.schemaVersion !== 2 && record.schemaVersion !== 3) ||
				record.state !== "retired" ||
				record.scope !== digest ||
				!Array.isArray(record.targets)
			)
				continue;
			for (const target of record.targets) {
				const identity = parseRetiredTargetIdentity(target, platform);
				if (!identity) continue;
				const rebound = rebindRetiredListIdentity(scope, platform, identity);
				if (rebound === undefined) continue;
				const key = retiredIdentityKey(rebound);
				const digests = keys.get(key) ?? new Set<string>();
				digests.add(identity.sha256);
				keys.set(key, digests);
				if (platform === "win32" && identity.volumeGuid === undefined) {
					const unresolvedKey = unresolvedWindowsRetiredIdentityKey(identity.stat);
					const unresolved = keys.get(unresolvedKey) ?? new Set<string>();
					unresolved.add(identity.sha256);
					keys.set(unresolvedKey, unresolved);
				}
			}
		}
	} catch {
		/* a missing/malformed tombstone grants no retirement authority */
	}
	return keys;
}

/**
 * A base-version Windows tombstone persisted no volume GUID, so a device mismatch
 * cannot be proven to be the same volume's serial renumbering. Keep that candidate
 * unresolved: listing hides it from the resume inventory, while this key grants no
 * cleanup or rebind authority outside tombstone-key comparisons.
 */
function unresolvedWindowsRetiredIdentityKey(identity: RetiredTargetStatIdentity): string {
	return JSON.stringify([
		identity[0],
		identity[1],
		identity[2],
		identity[3],
		"*",
		identity[5],
		identity[6],
		identity[7],
	]);
}

/** Whether a tombstone names this candidate's identity apart from its digest, so retirement depends on the digest. */
export function mayBeRetiredIn(retired: RetiredTargets, candidate: ListedManagedCandidate): boolean {
	const identity = candidateRetiredStatIdentity(candidate);
	return retired.has(retiredIdentityKey(identity)) || retired.has(unresolvedWindowsRetiredIdentityKey(identity));
}

export function isRetiredIn(retired: RetiredTargets, candidate: ManagedCandidate): boolean {
	const identity = candidateRetiredStatIdentity(candidate);
	return (
		(retired.get(retiredIdentityKey(identity))?.has(candidate.identity.sha256) ?? false) ||
		(retired.get(unresolvedWindowsRetiredIdentityKey(identity))?.has(candidate.identity.sha256) ?? false)
	);
}

export type ArtifactManifestEntry =
	| { kind: "directory"; path: string }
	| { kind: "file"; path: string; sha256: string; size: number };

export function artifactManifest(transcriptPath: string, rootOverride?: string): readonly ArtifactManifestEntry[] {
	const root = rootOverride ?? transcriptPath.slice(0, -6);
	try {
		validateManagedArtifactTree(root);
		const entries: ArtifactManifestEntry[] = [{ kind: "directory", path: "" }];
		const walk = (directory: string): void => {
			for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
				const pathname = path.join(directory, entry.name);
				const relative = path.relative(root, pathname).split(path.sep).join("/");
				if (entry.isDirectory()) {
					entries.push({ kind: "directory", path: relative });
					walk(pathname);
				} else {
					const snapshot = captureManagedFileNoFollow(pathname);
					entries.push({
						kind: "file",
						path: relative,
						size: snapshot.bytes.byteLength,
						sha256: createHash("sha256").update(snapshot.bytes).digest("hex"),
					});
				}
			}
		};
		walk(root);
		return entries.sort((left, right) => left.path.localeCompare(right.path) || left.kind.localeCompare(right.kind));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function manifestContains(transcriptPath: string, manifest: readonly ArtifactManifestEntry[]): boolean {
	try {
		const actual = artifactManifest(transcriptPath);
		return manifest.every(expected =>
			actual.some(entry =>
				entry.kind === "directory"
					? expected.kind === "directory" && entry.path === expected.path
					: expected.kind === "file" &&
						entry.path === expected.path &&
						entry.sha256 === expected.sha256 &&
						entry.size === expected.size,
			),
		);
	} catch {
		return false;
	}
}

export type DetachedArtifactRoot = {
	originalPath: string;
	detachedPath: string;
	identity: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; parentDev: bigint; parentIno: bigint };
	tree: NativeDirectoryTreeSnapshot;
};

type ArtifactTreeComparisonPolicy = {
	platform?: NodeJS.Platform;
	phase?: "migration" | "strict";
};

export function sameArtifactTree(
	left: NativeDirectoryTreeSnapshot,
	right: NativeDirectoryTreeSnapshot,
	policy: ArtifactTreeComparisonPolicy = {},
): boolean {
	const { platform = process.platform, phase = "strict" } = policy;
	const entryKey = (entry: NativeDirectoryTreeSnapshot["entries"][number]): string => {
		// Detaching the root directory changes its ctime without changing the preserved artifact tree;
		// root identity and mtime are checked above. pi-iso also accepts Windows plain directories by
		// stable file id and kind only because NTFS can lazily update their metadata while enumeration
		// trails an open handle. All other platforms and nested directories compare every captured field.
		if (phase === "migration" && entry.kind === "directory" && (entry.relativePath === "" || platform === "win32"))
			return JSON.stringify([entry.relativePath, entry.kind, entry.dev, entry.ino]);
		return JSON.stringify([
			entry.relativePath,
			entry.kind,
			entry.dev,
			entry.ino,
			entry.size,
			entry.mtimeNs,
			entry.ctimeNs,
			entry.sha256,
		]);
	};
	const leftEntries = left.entries.map(entryKey).sort();
	const rightEntries = right.entries.map(entryKey).sort();
	return (
		left.rootDev === right.rootDev &&
		left.rootIno === right.rootIno &&
		leftEntries.length === rightEntries.length &&
		leftEntries.every((entry, index) => entry === rightEntries[index])
	);
}

export type SourceArtifactCleanup = {
	state: "cleanup_pending";
	role: "exchange_placeholder";
	retainedPath: string;
	identity: DetachedArtifactRoot["identity"];
	tree: NativeDirectoryTreeSnapshot;
};

export function cleanupAuthorityMatches(
	cleanup: SourceArtifactCleanup,
	parent: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	try {
		const stat = fs.lstatSync(cleanup.retainedPath, { bigint: true });
		const parentStat = fs.lstatSync(parent, { bigint: true });
		if (
			path.dirname(cleanup.retainedPath) !== parent ||
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			canonicalPersistedDeviceId(stat.dev, platform) !==
				canonicalPersistedDeviceId(cleanup.identity.dev, platform) ||
			stat.ino !== cleanup.identity.ino ||
			canonicalPersistedDeviceId(parentStat.dev, platform) !==
				canonicalPersistedDeviceId(cleanup.identity.parentDev, platform) ||
			parentStat.ino !== cleanup.identity.parentIno
		)
			return false;
		const snapshot = nativeScope().snapshotEmptyDirectory(cleanup.retainedPath);
		const observedRoot = snapshot.snapshot?.entries.find(
			entry => entry.relativePath === "" && entry.kind === "directory",
		);
		if (
			!snapshot.ok ||
			!snapshot.snapshot ||
			!observedRoot ||
			(platform === "win32"
				? canonicalPersistedReceiptDevice(observedRoot.dev, platform) !==
						canonicalPersistedDeviceId(cleanup.identity.dev, platform).toString() ||
					observedRoot.ino !== cleanup.identity.ino.toString() ||
					BigInt(observedRoot.size) !== cleanup.identity.size ||
					BigInt(observedRoot.mtimeNs) !== cleanup.identity.mtimeNs
				: stat.size !== cleanup.identity.size || stat.mtimeNs !== cleanup.identity.mtimeNs)
		)
			return false;
		return (
			sameArtifactTree(snapshot.snapshot, cleanup.tree) &&
			cleanup.tree.entries.length === 1 &&
			cleanup.tree.entries[0]?.relativePath === "" &&
			cleanup.tree.entries[0]?.kind === "directory"
		);
	} catch {
		return false;
	}
}

export function managedScopeConfiguration(
	scope: ManagedScope,
):
	| Readonly<
			Pick<
				ManagedScope,
				"agentDir" | "sessionsRoot" | "canonicalCwd" | "directoryName" | "directoryPath" | "platform"
			>
	  >
	| undefined {
	return managedScopeConfigurations.get(scope);
}
