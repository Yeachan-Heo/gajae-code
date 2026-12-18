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
		return isPrivateOwnedDirectory(await fs.lstat(directory));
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
export async function resolveAutoChdirWorkspace(home: string): Promise<string | null> {
	const homeScratch = path.join(home, "tmp");
	if (await existingPrivateDirectory(homeScratch)) return homeScratch;

	const privateWorkspace = path.join(home, ".gjc", "workspace");
	if (await ensurePrivateDirectory(privateWorkspace)) return privateWorkspace;

	let temporaryRoot: string;
	try {
		temporaryRoot = os.tmpdir();
	} catch {
		return null;
	}
	const uid = process.getuid?.() ?? "user";
	const temporaryWorkspace = path.join(temporaryRoot, `gjc-workspace-${uid}`);
	if (await ensurePrivateDirectory(temporaryWorkspace)) return temporaryWorkspace;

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
export async function resolveLegacyAutoChdirWorkspace(home: string): Promise<string | null> {
	for (const candidate of [path.join(home, "tmp"), "/tmp", "/var/tmp"]) {
		if (await existingDirectory(candidate)) return candidate;
	}
	try {
		const fallback = os.tmpdir();
		if (
			fallback &&
			normalizePathForComparison(fallback) !== normalizePathForComparison(home) &&
			(await existingDirectory(fallback))
		) {
			return fallback;
		}
	} catch {
		// Ignore fallback errors.
	}
	return null;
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
	const legacy = await resolveLegacyAutoChdirWorkspace(home);
	if (!legacy || normalizePathForComparison(legacy) === normalizedCwd) return [];
	return [legacy];
}
