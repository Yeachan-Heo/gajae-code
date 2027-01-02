import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, getAgentProfileAuthority, getConfigRootDir, getTrustedHomeDir } from "@gajae-code/utils";

export interface MachineIdentityDeps {
	platform?: NodeJS.Platform;
	readFile?: (file: string) => Promise<string>;
	runCommand?: (command: string, args: readonly string[]) => { exitCode: number; stdout: Uint8Array };
	installationSecret?: string;
	configRootDir?: string;
	agentDir?: string;
	link?: (existingPath: string, newPath: string) => Promise<void>;
}

function normalizedMachineIdentity(value: string, pattern: RegExp): string | undefined {
	const normalized = value.trim().toLowerCase();
	if (!pattern.test(normalized) || /^0+$/.test(normalized.replace(/-/g, ""))) return undefined;
	return normalized;
}

/** @internal */
export function parseWindowsMachineGuid(output: string): string | undefined {
	const match = /^\s*MachineGuid\s+REG_\w+\s+(\S+)\s*$/im.exec(output);
	return match
		? normalizedMachineIdentity(match[1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
		: undefined;
}

/** @internal */
export function parseMacPlatformUuid(output: string): string | undefined {
	const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(output);
	return match
		? normalizedMachineIdentity(match[1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
		: undefined;
}

/**
 * Configuration directory creation failed. Thrown when the config root directory
 * (usually ~/.gjc) cannot be created due to filesystem permissions or other issues.
 * The error includes an operator message explaining the failure and suggesting fixes.
 */
export class ConfigDirectoryError extends Error {
	readonly code = "config_directory_io";
	readonly errno: string | undefined;
	readonly operatorMessage: string;

	constructor(directory: string, errno: string | undefined, originalError: unknown) {
		super(`Failed to create config directory: ${directory}`);
		this.name = "ConfigDirectoryError";
		this.errno = errno;
		// Path-free operator message. GJC_CONFIG_DIR is only a directory *name* joined
		// with the home directory, so it cannot route around a read-only home (#8074).
		this.operatorMessage =
			`Check write access to the agent database and its directory under GJC_CODING_AGENT_DIR, ` +
			`XDG_DATA_HOME or your home directory, as applicable. ` +
			`GJC_CONFIG_DIR only renames the directory inside your home directory. ` +
			`Error: ${errno === "EPERM" || errno === "EACCES" ? "Permission denied" : errno?.startsWith("SQLITE_READONLY") ? "Read-only database" : String(errno ?? originalError)}`;
		this.cause = originalError;
	}
}

const CONFIG_DIRECTORY_PERMISSION_ERRNOS = new Set(["EPERM", "EACCES", "EROFS"]);

/**
 * Wrap a filesystem permission failure (EPERM, EACCES, EROFS) raised while creating
 * a config directory in a {@link ConfigDirectoryError}. Any other error is returned
 * as `undefined` so the caller rethrows it unchanged.
 */
export function asConfigDirectoryError(error: unknown, directory: string): ConfigDirectoryError | undefined {
	if (error instanceof ConfigDirectoryError) return error;
	const errno = (error as { code?: unknown } | undefined)?.code;
	if (typeof errno !== "string" || !CONFIG_DIRECTORY_PERMISSION_ERRNOS.has(errno)) return undefined;
	return new ConfigDirectoryError(directory, errno, error);
}

// SQLite result codes that a write denial on an existing database surfaces as (#8201).
const SQLITE_READONLY_CODES = new Set([
	"SQLITE_READONLY",
	"SQLITE_READONLY_DIRECTORY",
	"SQLITE_READONLY_RECOVERY",
	"SQLITE_READONLY_ROLLBACK",
]);

async function probeWriteDenial(probe: () => Promise<void>): Promise<NodeJS.ErrnoException | undefined> {
	try {
		await probe();
		return undefined;
	} catch (error) {
		const errno = (error as NodeJS.ErrnoException | undefined)?.code;
		return typeof errno === "string" && CONFIG_DIRECTORY_PERMISSION_ERRNOS.has(errno)
			? (error as NodeJS.ErrnoException)
			: undefined;
	}
}

/**
 * Like {@link asConfigDirectoryError}, for failures opening the SQLite database at
 * `dbPath`. When the directory and database already exist, SQLite reports a denied
 * write as a result code rather than an errno:
 * - Read-only failures on the database, its directory or WAL/rollback recovery are wrapped directly.
 * - `SQLITE_CANTOPEN` has other causes too, so it is wrapped only when a write probe on
 *   the directory or the database file is itself denied with EPERM, EACCES or EROFS.
 * Any other error is returned as `undefined`.
 */
export async function asConfigDatabaseError(error: unknown, dbPath: string): Promise<ConfigDirectoryError | undefined> {
	const directory = path.dirname(dbPath);
	const wrapped = asConfigDirectoryError(error, directory);
	if (wrapped) return wrapped;
	const code = (error as { code?: unknown } | undefined)?.code;
	if (typeof code !== "string") return undefined;
	if (SQLITE_READONLY_CODES.has(code)) return new ConfigDirectoryError(directory, code, error);
	if (code !== "SQLITE_CANTOPEN") return undefined;

	const denial =
		(await probeWriteDenial(async () => {
			const probe = path.join(directory, `.gjc-write-probe-${crypto.randomBytes(8).toString("hex")}`);
			const handle = await fs.open(probe, "wx", 0o600);
			await handle.close();
			await fs.rm(probe, { force: true });
		})) ??
		(await probeWriteDenial(async () => {
			const stat = await fs.stat(dbPath).catch(() => undefined);
			if (!stat?.isFile()) return;
			const handle = await fs.open(dbPath, "r+");
			await handle.close();
		}));
	return denial ? new ConfigDirectoryError(directory, denial.code, error) : undefined;
}

function installationSecretPath(deps: MachineIdentityDeps): { directory: string; file: string } {
	const directory = deps.configRootDir ?? getConfigRootDir();
	return { directory, file: path.join(directory, "machine-identity.secret") };
}

const HOST_EVIDENCE_CONTINUITY_DIRECTORY = "host-evidence-keys";
const HOST_EVIDENCE_CONTINUITY_HOME_DIRECTORY = ".gjc-host-evidence-keys";

/**
 * Trusted host-profile continuity for installation keys that signed evidence
 * before a supported config-root change. The agent directory copy serves an
 * explicit agent-directory override; the home-level copy stays fixed when the
 * default config root moves, so stop-verification keys never strand with it.
 * Both live outside workspace markers so arbitrary project files cannot add
 * trusted keys.
 */
function hostEvidenceContinuityDirectories(deps: MachineIdentityDeps): string[] {
	const directories = [path.join(deps.agentDir ?? getAgentDir(), HOST_EVIDENCE_CONTINUITY_DIRECTORY)];
	if (
		deps.agentDir === undefined &&
		deps.configRootDir === undefined &&
		// The fixed home-level copy exists to survive a default config-root move.
		// A custom agent-directory profile keeps its own agent-directory copy.
		getAgentProfileAuthority() === "default"
	) {
		try {
			directories.push(path.join(getTrustedHomeDir(), HOST_EVIDENCE_CONTINUITY_HOME_DIRECTORY));
		} catch {
			// A missing trustworthy home leaves only the agent-directory continuity location.
		}
	}
	return [...new Set(directories)];
}

async function readHostEvidenceContinuitySecretFile(file: string, keyId: string): Promise<string | undefined> {
	try {
		const before = await fs.lstat(file);
		if (!before.isFile() || before.isSymbolicLink()) return undefined;
		const handle = await fs.open(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
		let secret: string;
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) return undefined;
			secret = (await Bun.file(handle.fd).text()).trim();
		} finally {
			await handle.close();
		}
		if (!/^[0-9a-f]{64}$/.test(secret) || hostEvidenceKeyId(secret) !== keyId) return undefined;
		return secret;
	} catch {
		return undefined;
	}
}

async function readExistingHostEvidenceContinuitySecret(
	keyId: string,
	deps: MachineIdentityDeps,
): Promise<string | undefined> {
	if (!/^[0-9a-f]{32}$/.test(keyId)) return undefined;
	for (const directory of hostEvidenceContinuityDirectories(deps)) {
		const secret = await readHostEvidenceContinuitySecretFile(path.join(directory, `${keyId}.secret`), keyId);
		if (secret !== undefined) return secret;
	}
	return undefined;
}

async function readHostEvidenceContinuitySecrets(deps: MachineIdentityDeps): Promise<string[]> {
	const secrets = new Set<string>();
	for (const directory of hostEvidenceContinuityDirectories(deps)) {
		let names: string[];
		try {
			names = await fs.readdir(directory);
		} catch {
			continue;
		}
		for (const name of names) {
			const match = /^([0-9a-f]{32})\.secret$/.exec(name);
			if (!match) continue;
			const secret = await readHostEvidenceContinuitySecretFile(path.join(directory, name), match[1]);
			if (secret) secrets.add(secret);
		}
	}
	return [...secrets];
}

async function writeHostEvidenceContinuitySecret(
	directory: string,
	file: string,
	keyId: string,
	secret: string,
	deps: MachineIdentityDeps,
): Promise<void> {
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	if ((deps.platform ?? process.platform) !== "win32") await fs.chmod(directory, 0o700);
	const temporary = path.join(directory, `.${keyId}.secret-${crypto.randomBytes(8).toString("hex")}`);
	try {
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			await Bun.write(Bun.file(handle.fd), `${secret}\n`);
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(temporary, file);
		if ((deps.platform ?? process.platform) !== "win32") {
			const directoryHandle = await fs.open(directory, "r");
			try {
				await directoryHandle.sync();
			} finally {
				await directoryHandle.close();
			}
		}
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function persistHostEvidenceContinuitySecret(
	keyId: string,
	secret: string,
	deps: MachineIdentityDeps,
): Promise<void> {
	const directories = hostEvidenceContinuityDirectories(deps);
	for (const [index, directory] of directories.entries()) {
		const file = path.join(directory, `${keyId}.secret`);
		if ((await readHostEvidenceContinuitySecretFile(file, keyId)) === secret) continue;
		try {
			await writeHostEvidenceContinuitySecret(directory, file, keyId, secret, deps);
		} catch (error) {
			// The active profile copy is mandatory; the fixed home-level copy is
			// best-effort so an unwritable home cannot block signing a stop fence.
			if (index === 0) throw error;
		}
	}
}

function hostEvidenceHmac(installationSecret: string, domain: string, payload: string): string {
	return crypto
		.createHmac("sha256", Buffer.from(installationSecret, "hex"))
		.update(`gajae-code:host-evidence:v1:${domain}\0`)
		.update(payload)
		.digest("hex");
}

/** Public, non-secret identifier for the installation key that signed host evidence. */
function hostEvidenceKeyId(installationSecret: string): string {
	return crypto
		.createHash("sha256")
		.update("gajae-code:host-evidence-key-id:v1\0")
		.update(Buffer.from(installationSecret, "hex"))
		.digest("hex")
		.slice(0, 32);
}

/**
 * Read an existing installation secret without creating one. Verification must
 * not mint a fresh key in another config root: a missing or unreadable secret
 * leaves marker evidence unverifiable rather than silently re-keying it.
 */
async function readExistingInstallationSecret(deps: MachineIdentityDeps): Promise<string | undefined> {
	if (deps.installationSecret !== undefined) return deps.installationSecret;
	const { file } = installationSecretPath(deps);
	let unsettledReads = 0;
	for (;;) {
		try {
			const before = await fs.lstat(file);
			if (!before.isFile() || before.isSymbolicLink())
				throw new Error(`installation identity secret is not a regular file at ${file}`);
			const handle = await fs.open(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
			let secret: string;
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino)
					throw new Error(`installation identity secret changed while opening at ${file}`);
				secret = (await Bun.file(handle.fd).text()).trim();
			} finally {
				await handle.close();
			}
			if (/^[0-9a-f]{64}$/.test(secret)) return secret;
			if (unsettledReads++ < 4) {
				await Bun.sleep(10);
				continue;
			}
			throw new Error(`installation identity secret is malformed at ${file}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}
}

async function loadInstallationSecret(deps: MachineIdentityDeps): Promise<string> {
	const { directory, file } = installationSecretPath(deps);
	const link = deps.link ?? fs.link;
	const syncDirectory = async (): Promise<void> => {
		if ((deps.platform ?? process.platform) === "win32") return;
		const handle = await fs.open(directory, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	};
	const writeSecretExclusive = async (target: string, secret: string): Promise<void> => {
		const handle = await fs.open(target, "wx", 0o600);
		try {
			await handle.writeFile(`${secret}\n`, "utf8");
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
	};
	try {
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		await fs.chmod(directory, 0o700);
	} catch (error: unknown) {
		const errno = (error as { code?: unknown } | undefined)?.code;
		throw new ConfigDirectoryError(directory, typeof errno === "string" ? errno : undefined, error);
	}
	let unsettledReads = 0;
	for (;;) {
		try {
			const before = await fs.lstat(file);
			if (!before.isFile() || before.isSymbolicLink())
				throw new Error(`installation identity secret is not a regular file at ${file}`);
			const handle = await fs.open(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
			let secret: string;
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino)
					throw new Error(`installation identity secret changed while opening at ${file}`);
				await handle.chmod(0o600);
				secret = (await Bun.file(handle.fd).text()).trim();
			} finally {
				await handle.close();
			}
			if (/^[0-9a-f]{64}$/.test(secret)) return secret;
			if (unsettledReads++ < 4) {
				await Bun.sleep(10);
				continue;
			}
			throw new Error(`installation identity secret is malformed at ${file}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}

		const secret = crypto.randomBytes(32).toString("hex");
		const temporary = path.join(directory, `.machine-identity.secret-${crypto.randomBytes(16).toString("hex")}`);
		try {
			await writeSecretExclusive(temporary, secret);
			try {
				await link(temporary, file);
				await syncDirectory();
				return secret;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "EEXIST") continue;
				if (!["EPERM", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(code ?? "")) throw error;
				try {
					await writeSecretExclusive(file, secret);
					await syncDirectory();
					return secret;
				} catch (writeError) {
					if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;
				}
			}
		} finally {
			await fs.rm(temporary, { force: true });
		}
	}
}

function hashMachineIdentity(rawId: string, installationSecret: string): string {
	return crypto
		.createHmac("sha256", Buffer.from(installationSecret, "hex"))
		.update("gajae-code:machine-identity:v2\0")
		.update(rawId)
		.digest("hex");
}

function legacyMachineIdentity(rawId: string): string {
	return crypto
		.createHash("sha256")
		.update("gajae-code:telegram-daemon:machine-identity:v1\0")
		.update(rawId)
		.digest("hex");
}

let cachedDarwinHostUuid: string | undefined;
let lazyHostMachineUuid: (() => string | null) | null | undefined;

function readNativeDarwinHostUuid(): string | undefined {
	if (cachedDarwinHostUuid !== undefined) return cachedDarwinHostUuid;
	if (lazyHostMachineUuid === undefined) {
		try {
			const natives = require("@gajae-code/natives") as { hostMachineUuid?: () => string | null };
			lazyHostMachineUuid = typeof natives.hostMachineUuid === "function" ? natives.hostMachineUuid : null;
		} catch {
			lazyHostMachineUuid = null;
		}
	}
	if (!lazyHostMachineUuid) return undefined;
	try {
		const raw = lazyHostMachineUuid();
		if (!raw) return undefined;
		const validated = normalizedMachineIdentity(
			raw,
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
		if (validated) cachedDarwinHostUuid = validated;
		return validated;
	} catch {
		return undefined;
	}
}

async function loadRawMachineIdentity(deps: MachineIdentityDeps): Promise<string> {
	const platform = deps.platform ?? process.platform;
	const readFile = deps.readFile ?? (async (file: string) => await fs.readFile(file, "utf8"));
	const runCommand =
		deps.runCommand ??
		((command: string, args: readonly string[]) =>
			Bun.spawnSync([command, ...args], { stdout: "pipe", stderr: "ignore", windowsHide: true }));

	let rawId: string | undefined;
	if (platform === "linux") {
		for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
			try {
				const value = normalizedMachineIdentity(await readFile(file), /^[0-9a-f]{32}$/);
				if (!value) continue;
				rawId = value;
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	} else if (platform === "win32") {
		const result = runCommand("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]);
		if (result.exitCode === 0) rawId = parseWindowsMachineGuid(new TextDecoder().decode(result.stdout));
	} else if (platform === "darwin") {
		if (!deps.runCommand) {
			rawId = readNativeDarwinHostUuid();
		}
		if (!rawId) {
			try {
				const result = runCommand("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
				if (result.exitCode === 0) rawId = parseMacPlatformUuid(new TextDecoder().decode(result.stdout));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	} else {
		throw new Error(`machine-local identity is unsupported on ${platform}`);
	}

	if (!rawId) throw new Error("machine-local identity is unavailable or malformed");
	return rawId;
}

/** Loads a verified machine-local identity without persisting the underlying machine ID. */
export async function loadInstallationHostId(deps: MachineIdentityDeps = {}): Promise<string> {
	const rawId = await loadRawMachineIdentity(deps);
	const installationSecret = deps.installationSecret ?? (await loadInstallationSecret(deps));
	if (!/^[0-9a-f]{64}$/.test(installationSecret)) throw new Error("installation identity secret is malformed");
	return hashMachineIdentity(rawId, installationSecret);
}

/** @internal Recognizes owner records written before installation-keyed identities. */
export async function loadLegacyInstallationHostId(deps: MachineIdentityDeps = {}): Promise<string> {
	return legacyMachineIdentity(await loadRawMachineIdentity(deps));
}

/**
 * Sign host-owned evidence with the installation secret. This authenticates
 * runtime state written by the owning host process without persisting the raw
 * secret in the evidence itself.
 */
export interface HostEvidenceEnvelope {
	hostAuth: string;
	hostAuthKeyId: string;
}

export type HostEvidenceVerification = "valid" | "invalid" | "unverifiable";

/** Sign host-owned evidence and identify the installation key without exposing it. */
export async function signHostEvidenceEnvelope(
	domain: string,
	payload: string,
	deps: MachineIdentityDeps = {},
): Promise<HostEvidenceEnvelope> {
	const installationSecret = deps.installationSecret ?? (await loadInstallationSecret(deps));
	if (!/^[0-9a-f]{64}$/.test(installationSecret)) throw new Error("installation identity secret is malformed");
	const hostAuthKeyId = hostEvidenceKeyId(installationSecret);
	await persistHostEvidenceContinuitySecret(hostAuthKeyId, installationSecret, deps);
	return {
		hostAuth: hostEvidenceHmac(installationSecret, domain, payload),
		hostAuthKeyId,
	};
}

export async function signHostEvidence(
	domain: string,
	payload: string,
	deps: MachineIdentityDeps = {},
): Promise<string> {
	return (await signHostEvidenceEnvelope(domain, payload, deps)).hostAuth;
}

export function hostEvidenceEnvelopeForExistingSecret(
	installationSecret: string,
	domain: string,
	payload: string,
): HostEvidenceEnvelope | undefined {
	if (!/^[0-9a-f]{64}$/.test(installationSecret)) return undefined;
	return {
		hostAuth: hostEvidenceHmac(installationSecret, domain, payload),
		hostAuthKeyId: hostEvidenceKeyId(installationSecret),
	};
}

/**
 * Compute the envelope an existing installation key would have signed for a
 * payload without minting or persisting key material. Used by recovery to
 * recognize unindexed legacy receipts for one workspace/session identity.
 */
export async function readExistingHostEvidenceSecrets(deps: MachineIdentityDeps = {}): Promise<string[]> {
	const secrets = new Set<string>();
	try {
		const installationSecret = await readExistingInstallationSecret(deps);
		if (installationSecret !== undefined && /^[0-9a-f]{64}$/.test(installationSecret)) {
			secrets.add(installationSecret);
		}
	} catch {
		// A missing or unreadable current secret leaves only existing continuity secrets.
	}
	for (const secret of await readHostEvidenceContinuitySecrets(deps)) secrets.add(secret);
	return [...secrets];
}

/**
 * Verify host-owned evidence. A signature or key id that does not match the
 * current installation key is invalid. Only a key that cannot be established
 * at all (missing/unreadable installation secret) is unverifiable.
 */
export async function verifyHostEvidenceStatus(
	domain: string,
	payload: string,
	signature: unknown,
	keyId?: unknown,
	deps: MachineIdentityDeps = {},
): Promise<HostEvidenceVerification> {
	if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(signature)) return "invalid";
	let installationSecret: string | undefined;
	try {
		installationSecret = await readExistingInstallationSecret(deps);
	} catch {
		installationSecret = undefined;
	}
	if (installationSecret !== undefined && !/^[0-9a-f]{64}$/.test(installationSecret)) installationSecret = undefined;
	const signatureBuffer = Buffer.from(signature, "hex");
	const matches = (secret: string): boolean =>
		crypto.timingSafeEqual(signatureBuffer, Buffer.from(hostEvidenceHmac(secret, domain, payload), "hex"));
	if (keyId !== undefined) {
		if (typeof keyId !== "string" || !/^[0-9a-f]{32}$/.test(keyId)) return "invalid";
		if (installationSecret !== undefined && keyId === hostEvidenceKeyId(installationSecret)) {
			return matches(installationSecret) ? "valid" : "invalid";
		}
		const continuitySecret = await readExistingHostEvidenceContinuitySecret(keyId, deps);
		if (continuitySecret !== undefined) return matches(continuitySecret) ? "valid" : "invalid";
		return installationSecret === undefined ? "unverifiable" : "invalid";
	}
	if (installationSecret !== undefined && matches(installationSecret)) return "valid";
	const continuitySecrets = await readHostEvidenceContinuitySecrets(deps);
	if (continuitySecrets.some(matches)) return "valid";
	return installationSecret === undefined && continuitySecrets.length === 0 ? "unverifiable" : "invalid";
}

/** Verify host-owned evidence; unreadable or invalid evidence is never trusted. */
export async function verifyHostEvidence(
	domain: string,
	payload: string,
	signature: unknown,
	deps: MachineIdentityDeps = {},
): Promise<boolean> {
	return (await verifyHostEvidenceStatus(domain, payload, signature, undefined, deps)) === "valid";
}
