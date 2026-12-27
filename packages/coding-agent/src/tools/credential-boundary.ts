import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDbPath } from "@gajae-code/utils";
import { getAuthBrokerTokenFilePath } from "../session/startup-auth-config";

function normalizeBoundaryPath(target: string): string {
	const resolved = path.resolve(target);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function matchesProtectedPath(normalized: string, protectedPath: string): boolean {
	if (normalized === protectedPath || normalized.startsWith(`${protectedPath}-`)) return true;
	const prefix = protectedPath.endsWith(path.sep) ? protectedPath : `${protectedPath}${path.sep}`;
	return normalized.startsWith(prefix);
}

/**
 * Filesystem boundary protecting the host's shared credential sources from a
 * hosted child's filesystem tools. A hosted child uses a row-scoped credential
 * store, so its tools must not read the shared SQLite file (or its sidecars),
 * the startup config that may carry a broker bearer, or the broker token file
 * directly.
 */
interface ProtectedCredentialIdentity {
	readonly realpath: string;
	readonly fileIdentity?: string;
}

function fileIdentity(stat: { dev: bigint | number; ino: bigint | number }): string {
	return `${String(stat.dev)}:${String(stat.ino)}`;
}

export class CredentialBoundary {
	readonly #paths: readonly string[];
	#protectedIdentities: Promise<readonly ProtectedCredentialIdentity[]> | undefined;

	constructor(protectedPaths: readonly string[]) {
		this.#paths = [...new Set(protectedPaths.map(normalizeBoundaryPath))];
	}

	isProtectedLexically(target: string): boolean {
		const normalized = normalizeBoundaryPath(target);
		return this.#paths.some(protectedPath => matchesProtectedPath(normalized, protectedPath));
	}

	async isProtected(target: string): Promise<boolean> {
		if (this.isProtectedLexically(target)) return true;
		const realTarget = await fs.realpath(target).catch(() => undefined);
		if (!realTarget) return false;
		if (this.isProtectedLexically(realTarget)) return true;
		const protectedIdentities = await this.#resolveProtectedIdentities();
		const normalizedReal = normalizeBoundaryPath(realTarget);
		if (
			protectedIdentities.some(
				identity => identity.realpath === normalizedReal || matchesProtectedPath(normalizedReal, identity.realpath),
			)
		)
			return true;
		const targetStat = await fs.stat(target).catch(() => undefined);
		if (!targetStat) return false;
		const targetIdentity = fileIdentity(targetStat);
		if (protectedIdentities.some(identity => identity.fileIdentity === targetIdentity)) return true;
		if (targetStat.nlink <= 1) return false;
		this.#protectedIdentities = undefined;
		const refreshed = await this.#resolveProtectedIdentities();
		return refreshed.some(identity => identity.fileIdentity === targetIdentity);
	}

	#resolveProtectedIdentities(): Promise<readonly ProtectedCredentialIdentity[]> {
		this.#protectedIdentities ??= (async () => {
			const identities: ProtectedCredentialIdentity[] = [];
			for (const protectedPath of this.#paths) {
				const [real, stat] = await Promise.all([
					fs.realpath(protectedPath).catch(() => undefined),
					fs.stat(protectedPath, { bigint: true }).catch(() => undefined),
				]);
				const identity: ProtectedCredentialIdentity = {
					realpath: normalizeBoundaryPath(real ?? protectedPath),
					...(stat ? { fileIdentity: fileIdentity(stat) } : {}),
				};
				identities.push(identity);
				if (!stat?.isDirectory()) continue;
				const entries = await fs.readdir(protectedPath, { withFileTypes: true }).catch(() => []);
				for (const entry of entries) {
					if (!entry.isFile()) continue;
					const childPath = path.join(protectedPath, entry.name);
					const [childReal, childStat] = await Promise.all([
						fs.realpath(childPath).catch(() => undefined),
						fs.stat(childPath, { bigint: true }).catch(() => undefined),
					]);
					if (!childStat?.isFile()) continue;
					identities.push({
						realpath: normalizeBoundaryPath(childReal ?? childPath),
						fileIdentity: fileIdentity(childStat),
					});
				}
			}
			return identities;
		})();
		return this.#protectedIdentities;
	}
}

export interface HostedChildCredentialBoundaryOptions {
	cwd?: string;
	parentSessionId?: string;
	parentStateRoot?: string;
	parentEndpointPaths?: readonly string[];
}

function safeEndpointSessionId(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\"))
		return undefined;
	return trimmed;
}

export function createHostedChildCredentialBoundary(
	agentDir: string,
	options: HostedChildCredentialBoundaryOptions = {},
): CredentialBoundary {
	const protectedPaths = [getAgentDbPath(agentDir), path.join(agentDir, "config.yml"), getAuthBrokerTokenFilePath()];
	const parentSessionId = safeEndpointSessionId(options.parentSessionId ?? process.env.GJC_SPAWNED_BY_SESSION);
	const stateRoots = new Set<string>();
	if (options.parentStateRoot) stateRoots.add(path.resolve(options.parentStateRoot));
	if (process.env.GJC_SPAWNED_BY_STATE_ROOT) stateRoots.add(path.resolve(process.env.GJC_SPAWNED_BY_STATE_ROOT));
	if (process.env.GJC_STATE_ROOT) stateRoots.add(path.resolve(process.env.GJC_STATE_ROOT));
	stateRoots.add(path.join(path.resolve(options.cwd ?? process.env.GJC_CWD ?? process.cwd()), ".gjc", "state"));
	for (const endpoint of options.parentEndpointPaths ?? []) {
		const resolved = path.resolve(endpoint);
		protectedPaths.push(resolved, path.dirname(resolved));
	}
	const envEndpoint = process.env.GJC_PARENT_SDK_ENDPOINT;
	if (envEndpoint && envEndpoint.trim().length > 0) {
		const resolved = path.resolve(envEndpoint);
		protectedPaths.push(resolved, path.dirname(resolved));
	}
	for (const stateRoot of stateRoots) {
		const sdkDir = path.join(stateRoot, "sdk");
		protectedPaths.push(sdkDir);
		if (parentSessionId) protectedPaths.push(path.join(sdkDir, `${parentSessionId}.json`));
	}
	return new CredentialBoundary(protectedPaths);
}
