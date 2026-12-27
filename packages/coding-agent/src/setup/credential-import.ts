/**
 * Discover and import existing Claude Code, Codex CLI, and Kiro CLI credentials.
 *
 * This is the testable core behind `gjc setup credentials` (CLI, primary entry)
 * and the TUI provider-onboarding "import existing credentials" action. It never
 * prints or returns raw tokens: callers receive redacted summaries plus opaque
 * {@link AuthCredential} payloads that go straight into the store.
 *
 * Sources:
 *   - Claude Code: `$CLAUDE_CONFIG_DIR/.credentials.json` (defaults to
 *     `~/.claude/.credentials.json`) on Linux/WSL/Windows native, the macOS
 *     Keychain (`Claude Code-credentials`), and env vars.
 *   - Codex CLI: `$CODEX_HOME/auth.json` (defaults to `~/.codex/auth.json`;
 *     OAuth `tokens` block or stored `OPENAI_API_KEY`), and env vars.
 *   - Kiro CLI social OAuth: `data.sqlite3` in the platform's app-data directory,
 *     read-only from `auth_kv` key `kirocli:social:token`.
 */
import { Database } from "bun:sqlite";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthCredential,
	bindCredentialToOrigin,
	credentialSecrets,
	exposesCredential,
	type OAuthCredential,
} from "@gajae-code/ai/core";
import { kiroOAuthBaseUrl, kiroOAuthRegion } from "@gajae-code/ai/providers/kiro-api-key";
import { $credentialEnv, isEnoent } from "@gajae-code/utils";
import { redactSecret } from "./provider-onboarding";

/** gjc provider ids that external credentials map onto. */
export type ExternalProvider = "anthropic" | "openai-codex" | "kiro";

/** Where a discovered credential came from. */
export type CredentialOrigin = "claude-code-file" | "claude-code-keychain" | "codex-file" | "kiro-cli-social";

export const AUTO_IMPORT_OAUTH_PROVIDER_ORIGINS: Record<ExternalProvider, ReadonlySet<CredentialOrigin>> = {
	anthropic: new Set<CredentialOrigin>(["claude-code-file", "claude-code-keychain"]),
	"openai-codex": new Set<CredentialOrigin>(["codex-file"]),
	kiro: new Set<CredentialOrigin>(["kiro-cli-social"]),
};

/** Human labels for providers, used in redacted summaries. */
export const EXTERNAL_PROVIDER_LABELS: Record<ExternalProvider, string> = {
	anthropic: "Claude (Anthropic)",
	"openai-codex": "Codex (ChatGPT)",
	kiro: "Kiro",
};

/** A credential that can be safely imported into gjc's store. */
export interface ImportableCredential {
	provider: ExternalProvider;
	origin: CredentialOrigin;
	/** Redacted, human-readable description of where this came from. */
	source: string;
	kind: AuthCredential["type"];
	identity?: { email?: string; accountId?: string };
	/** Epoch-ms expiry for OAuth credentials, when known. */
	expiresAt?: number;
	/** Redacted access token / API key — safe to display. */
	redactedToken: string;
	/** Opaque credential payload. Never include this in any summary output. */
	credential: AuthCredential;
}

/** A source that was found but could not be imported. */
export interface SkippedCredential {
	origin: CredentialOrigin;
	source: string;
	reason: string;
}

/** Ambient environment-backed auth that is already usable without import. */
export interface EnvironmentCredentialHint {
	provider: ExternalProvider;
	variable: string;
	redactedValue: string;
}

export interface CredentialDiscoveryResult {
	importable: ImportableCredential[];
	skipped: SkippedCredential[];
	environment: EnvironmentCredentialHint[];
}

export interface DiscoveryOptions {
	/** Override the home directory (defaults to `os.homedir()`). */
	homeDir?: string;
	/** Override the environment (defaults to `process.env`). */
	env?: Record<string, string | undefined>;
	/** Override the platform (defaults to `process.platform`). */
	platform?: NodeJS.Platform;
	/**
	 * Claude Code config directory holding `.credentials.json`.
	 *
	 * Defaults to the trusted `CLAUDE_CONFIG_DIR` value, else `<homeDir>/.claude`.
	 */
	claudeConfigDir?: string;
	/**
	 * Codex CLI home directory holding `auth.json`.
	 *
	 * Defaults to the trusted `CODEX_HOME` value, else `<homeDir>/.codex`.
	 */
	codexHome?: string;
	/**
	 * Reader for the macOS Keychain `Claude Code-credentials` entry. Defaults to
	 * shelling out to `security`; injected in tests. Returns the raw JSON string,
	 * or `null` when no entry exists. It receives the discovery signal and must
	 * stop (the default kills `security`) when it aborts.
	 */
	readClaudeKeychain?: (signal?: AbortSignal) => Promise<string | null>;
	/** Absolute Kiro CLI data.sqlite3 override, primarily for tests and embedders. */
	kiroCliDatabasePath?: string;
	/**
	 * Effective Anthropic credential destination (for example from models.yml precedence).
	 * When supplied, Claude OAuth credentials bind to this endpoint instead of the
	 * environment-derived URL or the default Anthropic origin.
	 */
	anthropicCredentialBaseUrl?: string;
	/** Stops discovery, including a pending keychain read; discovery then rejects with the abort reason. */
	signal?: AbortSignal;
}

export type CredentialUpserter = (provider: string, credential: AuthCredential) => unknown | Promise<unknown>;

export interface ImportSummary {
	imported: ImportableCredential[];
	failed: Array<{ credential: ImportableCredential; error: string }>;
}

// ─── Source-file shapes ──────────────────────────────────────────────────────

interface ClaudeCredentialsFile {
	claudeAiOauth?: {
		accessToken?: unknown;
		refreshToken?: unknown;
		expiresAt?: unknown;
		scopes?: unknown;
	};
}

interface CodexAuthFile {
	OPENAI_API_KEY?: unknown;
	tokens?: {
		id_token?: unknown;
		access_token?: unknown;
		refresh_token?: unknown;
		account_id?: unknown;
	};
	last_refresh?: unknown;
}

const ANTHROPIC_ENV_KEYS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
const OPENAI_ENV_KEYS = ["OPENAI_API_KEY"] as const;
const KIRO_CLI_SOCIAL_TOKEN_KEY = "kirocli:social:token";

// ─── JWT helpers (best-effort identity/expiry extraction) ────────────────────

const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const OPENAI_PROFILE_CLAIM = "https://api.openai.com/profile";

function decodeJwtPayload(token: string): Record<string, unknown> | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const payload = parts[1] ?? "";
		const decoded = Buffer.from(payload, "base64url").toString("utf-8");
		const parsed = JSON.parse(decoded) as unknown;
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Build a user-safe `skipped.reason` for a failed credential source.
 *
 * NEVER include the raw exception message: JSON parse errors and filesystem
 * errors can echo back file contents (including bare token-like substrings) or
 * other sensitive material, which then surfaces through CLI text/JSON and TUI
 * discovery summaries. We expose only a generic phrase plus a non-sensitive
 * error class (e.g. `SyntaxError`) or a standard Node syscall code (e.g.
 * `EACCES`), both of which come from fixed, non-secret vocabularies.
 */
function sanitizedFailureReason(
	base: "malformed credential file" | "unreadable credential file",
	err: unknown,
): string {
	if (!(err instanceof Error)) return base;
	const code = (err as NodeJS.ErrnoException).code;
	const detail = typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : err.constructor.name;
	return detail ? `${base} (${detail})` : base;
}

/** Largest credential file read; real Claude and Codex files are a few KiB. */
const MAX_CREDENTIAL_FILE_BYTES = 1024 * 1024;

/** A credential source that exists but is not a regular file (FIFO, socket, device, directory). */
class NotRegularCredentialFileError extends Error {
	constructor() {
		super("credential source is not a regular file");
		this.name = "NotRegularCredentialFileError";
	}
}

/**
 * Read a JSON credential file without letting a special file stall discovery.
 *
 * `O_NONBLOCK` makes opening a FIFO return immediately instead of waiting for a
 * writer, and the type check runs on the opened descriptor, so a path swapped
 * after a check cannot reach the read. Symlinks are followed: users link these
 * files. The read is bounded and takes the discovery signal.
 */
async function readCredentialFile(filePath: string, signal: AbortSignal | undefined): Promise<string> {
	const handle = await fs.open(filePath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NONBLOCK ?? 0));
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new NotRegularCredentialFileError();
		if (stat.size > MAX_CREDENTIAL_FILE_BYTES) throw new RangeError("credential file is too large");
		return await handle.readFile({ encoding: "utf-8", signal });
	} finally {
		await handle.close();
	}
}

function unreadableReason(err: unknown): string {
	return err instanceof NotRegularCredentialFileError
		? "credential file is not a regular file"
		: sanitizedFailureReason("unreadable credential file", err);
}

// ─── Claude Code discovery ───────────────────────────────────────────────────

const DEFAULT_CLAUDE_CREDENTIAL_BASE_URL = "https://api.anthropic.com";
export const ANTHROPIC_CREDENTIAL_ENDPOINT_UNAVAILABLE_REASON =
	"Anthropic credential endpoint is unavailable or ambiguous";
export const ANTHROPIC_CREDENTIAL_ORIGIN_MISMATCH_REASON =
	"Claude credential origin mismatch with the configured Anthropic endpoint";

function normalizeCredentialBaseUrl(configured: string | undefined): string | undefined {
	const trimmed = configured?.trim();
	if (!trimmed) return undefined;
	try {
		const url = new URL(trimmed);
		if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.hash) {
			return undefined;
		}
		return url.toString();
	} catch {
		return undefined;
	}
}

function resolveClaudeCredentialBaseUrl(
	env: Record<string, string | undefined> | undefined,
	anthropicCredentialBaseUrl?: string,
): string | undefined {
	if (anthropicCredentialBaseUrl !== undefined) return normalizeCredentialBaseUrl(anthropicCredentialBaseUrl);
	return (
		normalizeCredentialBaseUrl(env ? env.ANTHROPIC_BASE_URL : $credentialEnv("ANTHROPIC_BASE_URL")) ??
		DEFAULT_CLAUDE_CREDENTIAL_BASE_URL
	);
}

/**
 * Align one discovered Anthropic credential with the effective configured endpoint.
 * Unbound rows are bound to that endpoint, matching rows keep their canonical origin, and
 * rows bound to another origin are refused with an explicit mismatch reason.
 */
export function alignAnthropicImportCredential(
	credential: ImportableCredential,
	destinationBaseUrl: string | undefined,
): ImportableCredential | SkippedCredential {
	if (credential.provider !== "anthropic") return credential;
	if (!destinationBaseUrl) {
		return {
			origin: credential.origin,
			source: credential.source,
			reason: ANTHROPIC_CREDENTIAL_ENDPOINT_UNAVAILABLE_REASON,
		};
	}
	let bound: AuthCredential & { origin: string };
	try {
		bound = bindCredentialToOrigin(credential.credential, destinationBaseUrl);
	} catch {
		return {
			origin: credential.origin,
			source: credential.source,
			reason: ANTHROPIC_CREDENTIAL_ENDPOINT_UNAVAILABLE_REASON,
		};
	}
	const existingOrigin = credential.credential.origin;
	if (existingOrigin !== undefined && existingOrigin !== bound.origin) {
		return {
			origin: credential.origin,
			source: credential.source,
			reason: `${ANTHROPIC_CREDENTIAL_ORIGIN_MISMATCH_REASON} (credential ${existingOrigin}, endpoint ${bound.origin})`,
		};
	}
	return { ...credential, credential: bound };
}

function parseClaudeCredentials(
	raw: string,
	origin: CredentialOrigin,
	source: string,
	credentialBaseUrl: string | undefined,
): ImportableCredential | SkippedCredential {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as ClaudeCredentialsFile;
	} catch (err) {
		return { origin, source, reason: sanitizedFailureReason("malformed credential file", err) };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { origin, source, reason: "unsupported shape (root is not an object)" };
	}
	const credentials = parsed as ClaudeCredentialsFile;
	const oauth = credentials.claudeAiOauth;
	if (typeof oauth !== "object" || oauth === null) {
		return { origin, source, reason: "missing claudeAiOauth block (unsupported shape)" };
	}
	const access = nonEmptyString(oauth.accessToken);
	const refresh = nonEmptyString(oauth.refreshToken);
	if (!access || !refresh) {
		return { origin, source, reason: "missing accessToken or refreshToken" };
	}
	const expiresAt =
		typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : undefined;
	if (!credentialBaseUrl) {
		return { origin, source, reason: ANTHROPIC_CREDENTIAL_ENDPOINT_UNAVAILABLE_REASON };
	}
	const credential = bindCredentialToOrigin<OAuthCredential>(
		{
			type: "oauth",
			access,
			refresh,
			expires: expiresAt ?? Date.now(),
		},
		credentialBaseUrl,
	);
	return {
		provider: "anthropic",
		origin,
		source,
		kind: "oauth",
		expiresAt,
		redactedToken: redactSecret(access),
		credential,
	};
}

/**
 * A discovery root plus the leak-free label used in redacted summaries.
 *
 * `display` never contains a resolved filesystem path: it is either the
 * home-relative default or the env-var spelling that redirected the lookup.
 */
interface ResolvedExternalDir {
	dir: string;
	display: string;
}

async function discoverClaudeCode(
	opts: Required<Pick<DiscoveryOptions, "platform">> &
		Pick<DiscoveryOptions, "readClaudeKeychain" | "signal"> & {
			configDir: ResolvedExternalDir;
			credentialBaseUrl: string | undefined;
		},
	result: CredentialDiscoveryResult,
): Promise<void> {
	const filePath = path.join(opts.configDir.dir, ".credentials.json");
	const displayPath = `${opts.configDir.display}/.credentials.json`;
	let fileRaw: string | null = null;
	try {
		fileRaw = await readCredentialFile(filePath, opts.signal);
	} catch (err) {
		if (opts.signal?.aborted) throw opts.signal.reason ?? err;
		if (!isEnoent(err)) {
			result.skipped.push({
				origin: "claude-code-file",
				source: `Claude Code (${displayPath})`,
				reason: unreadableReason(err),
			});
		}
	}
	if (fileRaw !== null) {
		const outcome = parseClaudeCredentials(
			fileRaw,
			"claude-code-file",
			`Claude Code (${displayPath})`,
			opts.credentialBaseUrl,
		);
		pushOutcome(result, outcome);
	} else if (opts.platform === "darwin") {
		const reader = opts.readClaudeKeychain ?? defaultClaudeKeychainReader;
		let keychainRaw: string | null = null;
		try {
			keychainRaw = await reader(opts.signal);
		} catch (err) {
			if (opts.signal?.aborted) throw opts.signal.reason ?? err;
			result.skipped.push({
				origin: "claude-code-keychain",
				source: "Claude Code (macOS Keychain)",
				reason: sanitizedFailureReason("unreadable credential file", err),
			});
		}
		if (keychainRaw !== null && keychainRaw.trim().length > 0) {
			const outcome = parseClaudeCredentials(
				keychainRaw,
				"claude-code-keychain",
				"Claude Code (macOS Keychain)",
				opts.credentialBaseUrl,
			);
			pushOutcome(result, outcome);
		}
	}
}

async function defaultClaudeKeychainReader(signal?: AbortSignal): Promise<string | null> {
	signal?.throwIfAborted();
	// Bun.spawn rather than Bun Shell: the abort signal must kill `security`, which can sit
	// behind a keychain access dialog indefinitely.
	const proc = Bun.spawn(["/usr/bin/security", "find-generic-password", "-s", "Claude Code-credentials", "-w"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		signal,
	});
	const [out, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	signal?.throwIfAborted();
	if (exitCode !== 0) return null;
	const trimmed = out.trim();
	return trimmed.length > 0 ? trimmed : null;
}

// ─── Codex discovery ─────────────────────────────────────────────────────────

function parseCodexAuth(raw: string, source: string): ImportableCredential | SkippedCredential {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as CodexAuthFile;
	} catch (err) {
		return { origin: "codex-file", source, reason: sanitizedFailureReason("malformed credential file", err) };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { origin: "codex-file", source, reason: "unsupported shape (root is not an object)" };
	}
	const auth = parsed as CodexAuthFile;
	const tokens = auth.tokens;
	const access = nonEmptyString(tokens?.access_token);
	const refresh = nonEmptyString(tokens?.refresh_token);
	if (access && refresh) {
		const accessPayload = decodeJwtPayload(access);
		const idPayload = nonEmptyString(tokens?.id_token) ? decodeJwtPayload(tokens?.id_token as string) : null;
		const accountId =
			nonEmptyString(tokens?.account_id) ??
			nonEmptyString((accessPayload?.[OPENAI_AUTH_CLAIM] as { chatgpt_account_id?: unknown })?.chatgpt_account_id) ??
			nonEmptyString((idPayload?.[OPENAI_AUTH_CLAIM] as { chatgpt_account_id?: unknown })?.chatgpt_account_id);
		const email =
			nonEmptyString((accessPayload?.[OPENAI_PROFILE_CLAIM] as { email?: unknown })?.email) ??
			nonEmptyString(idPayload?.email)?.toLowerCase();
		const expSeconds = typeof accessPayload?.exp === "number" ? accessPayload.exp : undefined;
		const expiresAt = expSeconds !== undefined ? expSeconds * 1000 : undefined;
		const credential = bindCredentialToOrigin<OAuthCredential>(
			{
				type: "oauth",
				access,
				refresh,
				expires: expiresAt ?? Date.now(),
				// The ChatGPT workspace id is also the credential's organization: one login holds a row per workspace.
				...(accountId ? { accountId, organizationId: accountId } : {}),
				...(email ? { email } : {}),
			},
			"https://chatgpt.com/backend-api",
		);
		const identity =
			accountId || email ? { ...(email ? { email } : {}), ...(accountId ? { accountId } : {}) } : undefined;
		return {
			provider: "openai-codex",
			origin: "codex-file",
			source,
			kind: "oauth",
			...(identity ? { identity } : {}),
			expiresAt,
			redactedToken: redactSecret(access),
			credential,
		};
	}
	if (tokens && (tokens.access_token !== undefined || tokens.refresh_token !== undefined)) {
		return {
			origin: "codex-file",
			source,
			reason: "incomplete OAuth tokens (missing access_token or refresh_token)",
		};
	}
	const apiKey = nonEmptyString(auth.OPENAI_API_KEY);
	if (apiKey) {
		return {
			provider: "openai-codex",
			origin: "codex-file",
			source,
			kind: "api_key",
			redactedToken: redactSecret(apiKey),
			credential: bindCredentialToOrigin({ type: "api_key", key: apiKey }, "https://chatgpt.com/backend-api"),
		};
	}
	return { origin: "codex-file", source, reason: "no OAuth tokens or OPENAI_API_KEY present (unsupported shape)" };
}

async function discoverCodex(
	home: ResolvedExternalDir,
	signal: AbortSignal | undefined,
	result: CredentialDiscoveryResult,
): Promise<void> {
	const filePath = path.join(home.dir, "auth.json");
	const displayPath = `${home.display}/auth.json`;
	let raw: string | null = null;
	try {
		raw = await readCredentialFile(filePath, signal);
	} catch (err) {
		if (signal?.aborted) throw signal.reason ?? err;
		if (!isEnoent(err)) {
			result.skipped.push({
				origin: "codex-file",
				source: `Codex CLI (${displayPath})`,
				reason: unreadableReason(err),
			});
		}
		return;
	}
	pushOutcome(result, parseCodexAuth(raw, `Codex CLI (${displayPath})`));
}

interface KiroCliSocialToken {
	access_token?: unknown;
	refresh_token?: unknown;
	expires_at?: unknown;
	profile_arn?: unknown;
	provider?: unknown;
}

function parseKiroCliExpiry(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		if (value > 1_000_000_000_000) return value;
		if (value > 1_000_000_000) return value * 1000;
		return undefined;
	}
	if (typeof value !== "string" || value.trim().length === 0) return undefined;
	const numericValue = Number(value);
	if (Number.isFinite(numericValue)) return parseKiroCliExpiry(numericValue);
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function parseKiroCliSocialToken(raw: string, source: string): ImportableCredential | SkippedCredential {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as KiroCliSocialToken;
	} catch (err) {
		return { origin: "kiro-cli-social", source, reason: sanitizedFailureReason("malformed credential file", err) };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { origin: "kiro-cli-social", source, reason: "unsupported token shape (root is not an object)" };
	}
	const token = parsed as KiroCliSocialToken;
	const access = nonEmptyString(token.access_token);
	const refresh = nonEmptyString(token.refresh_token);
	const profileArn = nonEmptyString(token.profile_arn);
	const provider = nonEmptyString(token.provider);
	if (!access || !refresh || !profileArn || !provider) {
		return { origin: "kiro-cli-social", source, reason: "incomplete Kiro social OAuth token metadata" };
	}
	const expiresAt = parseKiroCliExpiry(token.expires_at);
	const credential = bindCredentialToOrigin<OAuthCredential>(
		{
			type: "oauth",
			access,
			refresh,
			expires: expiresAt ?? Date.now(),
			profileArn,
		},
		kiroOAuthBaseUrl(kiroOAuthRegion()),
	);
	return {
		provider: "kiro",
		origin: "kiro-cli-social",
		source,
		kind: "oauth",
		...(expiresAt === undefined ? {} : { expiresAt }),
		redactedToken: redactSecret(access),
		credential,
	};
}

function resolveKiroCliDatabasePath(
	homeDir: string,
	platform: NodeJS.Platform,
	env: Record<string, string | undefined>,
): string {
	if (platform === "darwin") {
		return path.join(homeDir, "Library", "Application Support", "kiro-cli", "data.sqlite3");
	}
	if (platform === "win32") {
		const localAppData = nonEmptyString(env.LOCALAPPDATA);
		const dataDir =
			localAppData && path.isAbsolute(localAppData) ? localAppData : path.join(homeDir, "AppData", "Local");
		return path.join(dataDir, "kiro-cli", "data.sqlite3");
	}
	const xdgDataHome = nonEmptyString(env.XDG_DATA_HOME);
	const dataDir = xdgDataHome && path.isAbsolute(xdgDataHome) ? xdgDataHome : path.join(homeDir, ".local", "share");
	return path.join(dataDir, "kiro-cli", "data.sqlite3");
}

async function discoverKiroCliSocialCredential(
	homeDir: string,
	platform: NodeJS.Platform,
	pathEnv: Record<string, string | undefined>,
	databasePathOverride: string | undefined,
	result: CredentialDiscoveryResult,
): Promise<void> {
	const source = "Kiro CLI (social login)";
	if (databasePathOverride && !path.isAbsolute(databasePathOverride)) {
		result.skipped.push({ origin: "kiro-cli-social", source, reason: "Kiro CLI database path must be absolute" });
		return;
	}
	const databasePath = databasePathOverride ?? resolveKiroCliDatabasePath(homeDir, platform, pathEnv);
	let database: Database | undefined;
	try {
		const stat = await fs.stat(databasePath);
		if (!stat.isFile()) {
			result.skipped.push({ origin: "kiro-cli-social", source, reason: "Kiro CLI database is not a regular file" });
			return;
		}
	} catch (err) {
		if (!isEnoent(err)) {
			result.skipped.push({
				origin: "kiro-cli-social",
				source,
				reason: sanitizedFailureReason("unreadable credential file", err),
			});
		}
		return;
	}

	try {
		database = new Database(databasePath, { readonly: true, create: false, strict: true });
		database.run("PRAGMA busy_timeout = 1000");
		const authTable = database
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get("auth_kv");
		if (!authTable) {
			result.skipped.push({ origin: "kiro-cli-social", source, reason: "Kiro CLI database is missing auth_kv" });
			return;
		}
		const row = database.prepare("SELECT value FROM auth_kv WHERE key = ?").get(KIRO_CLI_SOCIAL_TOKEN_KEY) as {
			value?: unknown;
		} | null;
		if (!row) return;
		const value =
			typeof row.value === "string"
				? row.value
				: row.value instanceof Uint8Array
					? new TextDecoder().decode(row.value)
					: undefined;
		if (value === undefined) {
			result.skipped.push({
				origin: "kiro-cli-social",
				source,
				reason: "Kiro CLI token value has an unsupported type",
			});
			return;
		}
		pushOutcome(result, parseKiroCliSocialToken(value, source));
	} catch (err) {
		result.skipped.push({
			origin: "kiro-cli-social",
			source,
			reason: sanitizedFailureReason("unreadable credential file", err),
		});
	} finally {
		database?.close();
	}
}

// ─── Environment hints ───────────────────────────────────────────────────────

function discoverEnvironment(env: Record<string, string | undefined>, result: CredentialDiscoveryResult): void {
	for (const variable of ANTHROPIC_ENV_KEYS) {
		const value = nonEmptyString(env[variable]);
		if (value) {
			result.environment.push({ provider: "anthropic", variable, redactedValue: redactSecret(value) });
		}
	}
	for (const variable of OPENAI_ENV_KEYS) {
		const value = nonEmptyString(env[variable]);
		if (value) {
			result.environment.push({ provider: "openai-codex", variable, redactedValue: redactSecret(value) });
		}
	}
}

// ─── Public API ──────────────────────────────────────────────────────────────

function pushOutcome(result: CredentialDiscoveryResult, outcome: ImportableCredential | SkippedCredential): void {
	if ("reason" in outcome) result.skipped.push(outcome);
	else result.importable.push(withDisplaySafeIdentity(outcome));
}

/** Drops identity fields that carry the credential's own secrets; they are display-only. */
function withDisplaySafeIdentity(credential: ImportableCredential): ImportableCredential {
	if (!credential.identity) return credential;
	const secrets = credentialSecrets(credential.credential);
	const email = credential.identity.email;
	const accountId = credential.identity.accountId;
	const identity = {
		...(email && !exposesCredential(email, secrets) ? { email } : {}),
		...(accountId && !exposesCredential(accountId, secrets) ? { accountId } : {}),
	};
	const { identity: _dropped, ...rest } = credential;
	return Object.keys(identity).length > 0 ? { ...rest, identity } : rest;
}

/**
 * Resolve a discovery root that the external CLI itself relocates through the
 * environment (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`).
 *
 * Both variables are read through `$credentialEnv`, so the caller's project
 * `.env` cannot redirect discovery at a credential file a repository ships —
 * the same boundary provider authentication already uses.
 *
 * Relative values are rejected. Claude Code and Codex resolve them against the
 * process cwd, which for gjc is the user's project directory; honouring that
 * would reintroduce the project-controlled redirect the trust boundary exists
 * to prevent. An explicit `options.env` (tests, embedders) is consulted verbatim
 * instead of the ambient environment.
 */
function resolveExternalDir(
	name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME",
	envOverride: Record<string, string | undefined> | undefined,
	fallbackDir: string,
	fallbackDisplay: string,
): ResolvedExternalDir {
	const raw = envOverride ? envOverride[name] : $credentialEnv(name);
	const trimmed = raw?.trim();
	if (trimmed && path.isAbsolute(trimmed)) {
		return { dir: trimmed, display: `$${name}` };
	}
	return { dir: fallbackDir, display: fallbackDisplay };
}

/**
 * Discover Claude Code, Codex CLI, and Kiro CLI credentials across their local
 * stores and environment variables. Never throws for individual unreadable or
 * malformed sources — those land in {@link CredentialDiscoveryResult.skipped}.
 */
export async function discoverExternalCredentials(options: DiscoveryOptions = {}): Promise<CredentialDiscoveryResult> {
	const homeDir = options.homeDir ?? os.homedir();
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const claudeConfigDir: ResolvedExternalDir = options.claudeConfigDir
		? { dir: options.claudeConfigDir, display: "$CLAUDE_CONFIG_DIR" }
		: resolveExternalDir("CLAUDE_CONFIG_DIR", options.env, path.join(homeDir, ".claude"), "~/.claude");
	const codexHome: ResolvedExternalDir = options.codexHome
		? { dir: options.codexHome, display: "$CODEX_HOME" }
		: resolveExternalDir("CODEX_HOME", options.env, path.join(homeDir, ".codex"), "~/.codex");
	const result: CredentialDiscoveryResult = { importable: [], skipped: [], environment: [] };
	const kiroPathEnv = options.env ?? {
		LOCALAPPDATA: $credentialEnv("LOCALAPPDATA"),
		XDG_DATA_HOME: $credentialEnv("XDG_DATA_HOME"),
	};
	const signal = options.signal;
	signal?.throwIfAborted();
	await discoverClaudeCode(
		{
			configDir: claudeConfigDir,
			platform,
			readClaudeKeychain: options.readClaudeKeychain,
			credentialBaseUrl: resolveClaudeCredentialBaseUrl(options.env, options.anthropicCredentialBaseUrl),
			signal,
		},
		result,
	);
	signal?.throwIfAborted();
	await discoverCodex(codexHome, signal, result);
	signal?.throwIfAborted();
	await discoverKiroCliSocialCredential(homeDir, platform, kiroPathEnv, options.kiroCliDatabasePath, result);
	signal?.throwIfAborted();
	discoverEnvironment(env, result);
	return result;
}

/** Redacted one-line summary of an importable credential. Never includes secrets. */
export function formatCredentialSummary(credential: ImportableCredential): string {
	const provider = EXTERNAL_PROVIDER_LABELS[credential.provider];
	const kind = credential.kind === "oauth" ? "OAuth" : "API key";
	const identity = credential.identity?.email ?? credential.identity?.accountId;
	const identityPart = identity ? ` ${identity}` : "";
	let expiry = "";
	if (credential.kind === "oauth" && credential.expiresAt !== undefined) {
		expiry = credential.expiresAt <= Date.now() ? " [expired]" : "";
	}
	return `${provider} · ${kind}${identityPart} · token ${credential.redactedToken}${expiry} (from ${credential.source})`;
}

/** Redacted summary lines for an entire discovery result. Never includes secrets. */
export function formatDiscoverySummary(result: CredentialDiscoveryResult): string[] {
	const lines: string[] = [];
	for (const credential of result.importable) {
		lines.push(`import  ${formatCredentialSummary(credential)}`);
	}
	for (const skip of result.skipped) {
		lines.push(`skip    ${skip.source}: ${skip.reason}`);
	}
	for (const hint of result.environment) {
		lines.push(
			`env     ${EXTERNAL_PROVIDER_LABELS[hint.provider]} · ${hint.variable}=${hint.redactedValue} (already active via environment)`,
		);
	}
	return lines;
}

/** Reason shown when automatic OAuth import rejects an unusable discovery record. */
export const INVALID_AUTO_IMPORT_OAUTH_EXPIRY_REASON = "OAuth credential has no valid future expiry";

function hasAutoImportOAuthProviderOrigin(credential: ImportableCredential): boolean {
	return (
		AUTO_IMPORT_OAUTH_PROVIDER_ORIGINS[credential.provider]?.has(credential.origin) === true &&
		credential.kind === "oauth" &&
		credential.credential.type === "oauth"
	);
}

export function isAutoImportOAuthCredential(credential: ImportableCredential, now: number = Date.now()): boolean {
	const refreshableKiroSocialCredential =
		credential.provider === "kiro" &&
		credential.origin === "kiro-cli-social" &&
		credential.kind === "oauth" &&
		credential.credential.type === "oauth" &&
		credential.credential.access.length > 0 &&
		credential.credential.refresh.length > 0 &&
		typeof credential.credential.profileArn === "string" &&
		credential.credential.profileArn.length > 0;
	if (refreshableKiroSocialCredential) return true;
	return (
		hasAutoImportOAuthProviderOrigin(credential) &&
		typeof credential.expiresAt === "number" &&
		Number.isFinite(credential.expiresAt) &&
		credential.expiresAt > now
	);
}

/** Keep rejected OAuth discoveries visible to operators without offering them for automatic import. */
export function getAutoImportOAuthCredentialSkips(
	credentials: readonly ImportableCredential[],
	now: number = Date.now(),
): SkippedCredential[] {
	return credentials.flatMap(credential =>
		hasAutoImportOAuthProviderOrigin(credential) && !isAutoImportOAuthCredential(credential, now)
			? [{ origin: credential.origin, source: credential.source, reason: INVALID_AUTO_IMPORT_OAUTH_EXPIRY_REASON }]
			: [],
	);
}

export function filterAutoImportOAuthCredentials(credentials: readonly ImportableCredential[]): ImportableCredential[] {
	const now = Date.now();
	return credentials.filter(credential => isAutoImportOAuthCredential(credential, now));
}

/**
 * Persist discovered credentials via `upsert`. Each credential is imported
 * independently; a failure on one is recorded without aborting the rest.
 */
export async function importCredentials(
	credentials: readonly ImportableCredential[],
	upsert: CredentialUpserter,
): Promise<ImportSummary> {
	const summary: ImportSummary = { imported: [], failed: [] };
	for (const credential of credentials) {
		try {
			await upsert(credential.provider, credential.credential);
			summary.imported.push(credential);
		} catch (err) {
			summary.failed.push({ credential, error: err instanceof Error ? err.message : String(err) });
		}
	}
	return summary;
}
