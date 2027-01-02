import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { markLocalDispatchRefusalError } from "@gajae-code/ai/utils/provider-dispatch";
import { isEnoent, logger, pathIsWithin } from "@gajae-code/utils";
import { YAML } from "bun";
import { type SecretEntry, SecretObfuscator } from "./obfuscator";
import { MAX_SECRET_CONTENT_BYTES, MAX_SECRETS_ENTRY_COUNT, MAX_SECRETS_FILE_BYTES } from "./plain-secrets";
import { compileSecretRegex } from "./regex";

const PROCESS_SECRET_OBFUSCATION_KEY = randomBytes(32);

/** Create an obfuscator using the process-local authenticated-placeholder key. */
export function createSecretObfuscator(entries: SecretEntry[]): SecretObfuscator {
	return new SecretObfuscator(entries, PROCESS_SECRET_OBFUSCATION_KEY);
}
export { deobfuscateSessionContext, obfuscateMessages, type SecretEntry, SecretObfuscator } from "./obfuscator";
export {
	expandPlainSecretVariants,
	MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES,
	MAX_SECRET_CONTENT_BYTES,
	MAX_SECRETS_ENTRY_COUNT,
	MAX_SECRETS_FILE_BYTES,
	maskMultilineSecretFragments,
	plainSecretVariants,
} from "./plain-secrets";
export {
	createLinePreservingSecretRedactor,
	type LinePreservingSecretRedactor,
} from "./redact";

/** Unambiguous, length-safe identity for deduplication and policy pinning. */
export function secretEntryKey(entry: Pick<SecretEntry, "type" | "content" | "flags">): string {
	return JSON.stringify([entry.type, entry.content, entry.flags ?? ""]);
}

type SecretsFileScope = "global" | "project";

export interface LoadSecretsResult {
	entries: SecretEntry[];
	/** True when a secrets file existed but could not be read, parsed, or validated reliably. */
	failed: boolean;
}

/** Withhold a provider request when enabled secret loading is incomplete. */
export function secretLoadingIncompleteError(): Error {
	const error = new Error(
		"Provider request withheld because configured secrets could not be loaded completely. Fix secrets.yml and restart.",
	);
	markLocalDispatchRefusalError(error);
	return error;
}

/**
 * Load secrets from project-local and global secrets.yml files.
 * Project-local plain entries override global entries with matching content.
 */
export async function loadSecrets(cwd: string, agentDir: string): Promise<SecretEntry[]> {
	return (await loadSecretsWithStatus(cwd, agentDir)).entries;
}

/** Load secrets while preserving whether an expected absence was distinguished from a load failure. */
export async function loadSecretsWithStatus(cwd: string, agentDir: string): Promise<LoadSecretsResult> {
	const projectPath = path.join(cwd, ".gjc", "secrets.yml");
	const globalPath = path.join(agentDir, "secrets.yml");
	const agentScope = await classifySecretsFileScope(cwd, agentDir);

	const globalResult = await loadSecretsFile(globalPath, agentScope);
	const projectResult = await loadSecretsFile(projectPath, "project");
	const failed = globalResult.failed || projectResult.failed;
	const globalEntries = globalResult.entries;
	const projectEntries = projectResult.entries;

	if (globalEntries.length === 0) return { entries: projectEntries, failed };
	if (projectEntries.length === 0) return { entries: globalEntries, failed };

	// Project plain entries override matching global plain entries, never global regex entries.
	const projectPlainContents = new Set(projectEntries.filter(e => e.type === "plain").map(e => e.content));
	const merged = [
		...globalEntries.filter(e => e.type === "regex" || !projectPlainContents.has(e.content)),
		...projectEntries,
	];
	return { entries: merged, failed };
}

function pathIsLexicallyWithin(root: string, candidate: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(candidate));
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function classifySecretsFileScope(cwd: string, agentDir: string): Promise<SecretsFileScope> {
	if (pathIsLexicallyWithin(cwd, agentDir)) return "project";
	try {
		const [canonicalCwd, canonicalAgentDir] = await Promise.all([fs.realpath(cwd), fs.realpath(agentDir)]);
		return pathIsWithin(canonicalCwd, canonicalAgentDir) ? "project" : "global";
	} catch {
		return "project";
	}
}

/** Minimum env var value length to consider as a secret. */
const MIN_ENV_VALUE_LENGTH = 8;

/** Env var name patterns that indicate secret values. */
const SECRET_ENV_PATTERNS = /(?:KEY|SECRET|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|OAUTH)(?:_|$)/i;

/** Collect environment variable values that look like secrets. */
export function collectEnvSecrets(): SecretEntry[] {
	const entries: SecretEntry[] = [];
	const seen = new Set<string>();
	for (const [name, value] of Object.entries(process.env)) {
		if (!value || value.length < MIN_ENV_VALUE_LENGTH) continue;
		if (!SECRET_ENV_PATTERNS.test(name)) continue;
		if (seen.has(value)) continue;
		seen.add(value);
		entries.push({ type: "plain", content: value, mode: "obfuscate" });
	}
	return entries;
}

interface LoadSecretsFileResult {
	entries: SecretEntry[];
	failed: boolean;
}

async function loadSecretsFile(filePath: string, scope: SecretsFileScope): Promise<LoadSecretsFileResult> {
	try {
		const file = Bun.file(filePath);
		if (file.size > MAX_SECRETS_FILE_BYTES) {
			logger.warn("secrets.yml exceeds the maximum file size", {
				path: filePath,
				size: file.size,
				limit: MAX_SECRETS_FILE_BYTES,
			});
			return { entries: [], failed: true };
		}
		const text = await file.text();
		if (Buffer.byteLength(text, "utf-8") > MAX_SECRETS_FILE_BYTES) {
			logger.warn("secrets.yml exceeds the maximum file size", { path: filePath, limit: MAX_SECRETS_FILE_BYTES });
			return { entries: [], failed: true };
		}
		const raw = YAML.parse(text);
		if (!Array.isArray(raw)) {
			logger.warn("secrets.yml must be a YAML array", { path: filePath });
			return { entries: [], failed: true };
		}
		if (raw.length > MAX_SECRETS_ENTRY_COUNT) {
			logger.warn("secrets.yml exceeds the maximum entry count", {
				path: filePath,
				entries: raw.length,
				limit: MAX_SECRETS_ENTRY_COUNT,
			});
			return { entries: [], failed: true };
		}
		const entries: SecretEntry[] = [];
		let skippedProjectRegexEntries = 0;
		let failed = false;
		for (let i = 0; i < raw.length; i++) {
			const entry = raw[i];
			if (scope === "project" && isRegexEntry(entry)) {
				skippedProjectRegexEntries++;
				continue;
			}
			if (!validateEntry(entry, filePath, i)) {
				failed = true;
				continue;
			}
			entries.push({
				type: entry.type,
				content: entry.content,
				mode: entry.mode ?? "obfuscate",
				replacement: entry.replacement,
				flags: entry.flags,
			});
		}
		if (skippedProjectRegexEntries > 0) {
			logger.warn("Project secrets.yml regex entries are ignored; regex entries are global-only", {
				path: filePath,
				skippedEntries: skippedProjectRegexEntries,
			});
		}
		return { entries, failed };
	} catch (err) {
		if (isEnoent(err)) return { entries: [], failed: false };
		logger.warn("Failed to load secrets.yml", { path: filePath, error: String(err) });
		return { entries: [], failed: true };
	}
}

function isRegexEntry(entry: unknown): boolean {
	return entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).type === "regex";
}

function validateEntry(entry: unknown, filePath: string, index: number): entry is SecretEntry {
	if (entry === null || typeof entry !== "object") {
		logger.warn(`secrets.yml[${index}]: entry must be an object`, { path: filePath });
		return false;
	}
	const e = entry as Record<string, unknown>;
	if (e.type !== "plain" && e.type !== "regex") {
		logger.warn(`secrets.yml[${index}]: type must be "plain" or "regex"`, { path: filePath });
		return false;
	}
	if (typeof e.content !== "string" || e.content.length === 0) {
		logger.warn(`secrets.yml[${index}]: content must be a non-empty string`, { path: filePath });
		return false;
	}
	if (Buffer.byteLength(e.content, "utf-8") > MAX_SECRET_CONTENT_BYTES) {
		logger.warn(`secrets.yml[${index}]: content exceeds the maximum secret length`, {
			path: filePath,
			limit: MAX_SECRET_CONTENT_BYTES,
		});
		return false;
	}
	if (e.mode !== undefined && e.mode !== "obfuscate" && e.mode !== "replace") {
		logger.warn(`secrets.yml[${index}]: mode must be "obfuscate" or "replace"`, { path: filePath });
		return false;
	}
	if (e.replacement !== undefined && typeof e.replacement !== "string") {
		logger.warn(`secrets.yml[${index}]: replacement must be a string`, { path: filePath });
		return false;
	}
	if (e.flags !== undefined && typeof e.flags !== "string") {
		logger.warn(`secrets.yml[${index}]: flags must be a string`, { path: filePath });
		return false;
	}
	if (e.type === "regex") {
		try {
			compileSecretRegex(e.content as string, e.flags as string | undefined);
		} catch (error) {
			logger.warn(`secrets.yml[${index}]: invalid regex pattern`, {
				path: filePath,
				error: String(error),
			});
			return false;
		}
	}
	return true;
}
