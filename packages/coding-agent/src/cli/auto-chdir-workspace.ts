import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { normalizePathForComparison } from "@gajae-code/utils";

/** Group-write and world-write bits. Either one lets another user replace entries. */
const GROUP_OR_WORLD_WRITABLE = 0o022;
const PRIVATE_DIRECTORY_MODE = 0o700;

function isPrivateOwnedDirectory(stat: Stats): boolean {
	if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
	if (process.platform === "win32") return true;
	const uid = process.getuid?.();
	return uid !== undefined && stat.uid === uid && (stat.mode & GROUP_OR_WORLD_WRITABLE) === 0;
}

async function existingPrivateDirectory(directory: string): Promise<boolean> {
	try {
		if (!isPrivateOwnedDirectory(await fs.lstat(directory))) return false;
		// Ownership and mode do not establish that this process can enter the
		// directory (for example a 0600 `~/tmp` owned by the current uid).
		if (process.platform !== "win32") await fs.access(directory, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function ensurePrivateDirectory(directory: string): Promise<boolean> {
	try {
		await fs.mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
		return await existingPrivateDirectory(directory);
	} catch {
		return false;
	}
}

/**
 * Choose a private per-user workspace for a bare launch from `~`.
 *
 * Shared system temp roots (`/tmp`, `/var/tmp`) are deliberately not candidates:
 * another account can own `/tmp/.gjc` (or `/tmp/gjc-local`) there, which makes
 * project-config discovery and local storage collide across users. An existing
 * `~/tmp` keeps its historical precedence; otherwise create a private directory
 * under the user's home, falling back to a uid-scoped directory under the
 * configured temporary root.
 */
export async function resolveAutoChdirWorkspace(
	home: string,
	excluded: readonly string[] = [],
): Promise<string | null> {
	const excludedNormalized = new Set(excluded.map(directory => normalizePathForComparison(directory)));
	const isExcluded = (directory: string) => excludedNormalized.has(normalizePathForComparison(directory));

	const homeScratch = path.join(home, "tmp");
	if (!isExcluded(homeScratch) && (await existingPrivateDirectory(homeScratch))) return homeScratch;

	const privateWorkspace = path.join(home, ".gjc", "workspace");
	if (!isExcluded(privateWorkspace) && (await ensurePrivateDirectory(privateWorkspace))) return privateWorkspace;

	let temporaryRoot: string;
	try {
		temporaryRoot = os.tmpdir();
	} catch {
		return null;
	}
	const uid = process.getuid?.() ?? "user";
	const temporaryWorkspace = path.join(temporaryRoot, `gjc-workspace-${uid}`);
	if (!isExcluded(temporaryWorkspace) && (await ensurePrivateDirectory(temporaryWorkspace))) {
		return temporaryWorkspace;
	}

	return null;
}

async function existingDirectory(directory: string): Promise<boolean> {
	try {
		return (await fs.stat(directory)).isDirectory();
	} catch {
		return false;
	}
}

/**
 * The default workspace selected by the pre-private-workspace auto-chdir rule.
 *
 * Upgrading changes a bare launch from `~` away from this shared temp root,
 * but managed sessions remain scoped by cwd. Resume lookup consults this
 * former default so existing sessions stay discoverable after the upgrade.
 */
export async function resolveLegacyAutoChdirWorkspaces(home: string): Promise<string[]> {
	const candidates = [path.join(home, "tmp"), "/tmp", "/var/tmp"];
	try {
		const fallback = os.tmpdir();
		if (fallback && normalizePathForComparison(fallback) !== normalizePathForComparison(home)) {
			candidates.push(fallback);
		}
	} catch {
		// Ignore fallback errors.
	}
	const seen = new Set<string>();
	const workspaces: string[] = [];
	for (const candidate of candidates) {
		const normalized = normalizePathForComparison(candidate);
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		if (await existingDirectory(candidate)) workspaces.push(candidate);
	}
	return workspaces;
}

/**
 * Legacy workspace scopes to include in resume discovery when `cwd` is the
 * private auto-chdir workspace. Returns an empty list for ordinary project
 * directories and when the current workspace already matches the legacy one.
 */
export async function resolveLegacyAutoChdirResumeCwds(home: string, cwd: string): Promise<string[]> {
	const normalizedCwd = normalizePathForComparison(cwd);
	const privateWorkspaces = [path.join(home, ".gjc", "workspace")];
	try {
		const uid = process.getuid?.() ?? "user";
		privateWorkspaces.push(path.join(os.tmpdir(), `gjc-workspace-${uid}`));
	} catch {
		// No temporary root; only the home workspace can match.
	}
	if (!privateWorkspaces.some(workspace => normalizePathForComparison(workspace) === normalizedCwd)) {
		return [];
	}
	const legacy = await resolveLegacyAutoChdirWorkspaces(home);
	return legacy.filter(workspace => normalizePathForComparison(workspace) !== normalizedCwd);
}
