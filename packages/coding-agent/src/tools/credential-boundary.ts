import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDbPath } from "@gajae-code/utils";
import { getAuthBrokerTokenFilePath } from "../session/startup-auth-config";

function normalizeBoundaryPath(target: string): string {
	const resolved = path.resolve(target);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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
		return this.#paths.some(
			protectedPath => normalized === protectedPath || normalized.startsWith(`${protectedPath}-`),
		);
	}

	async isProtected(target: string): Promise<boolean> {
		if (this.isProtectedLexically(target)) return true;
		const realTarget = await fs.realpath(target).catch(() => undefined);
		if (!realTarget) return false;
		if (this.isProtectedLexically(realTarget)) return true;
		const protectedIdentities = await this.#resolveProtectedIdentities();
		const normalizedReal = normalizeBoundaryPath(realTarget);
		if (protectedIdentities.some(identity => identity.realpath === normalizedReal)) return true;
		const targetStat = await fs.stat(target).catch(() => undefined);
		if (!targetStat) return false;
		const targetIdentity = fileIdentity(targetStat);
		return protectedIdentities.some(identity => identity.fileIdentity === targetIdentity);
	}

	#resolveProtectedIdentities(): Promise<readonly ProtectedCredentialIdentity[]> {
		this.#protectedIdentities ??= Promise.all(
			this.#paths.map(async protectedPath => {
				const [real, stat] = await Promise.all([
					fs.realpath(protectedPath).catch(() => undefined),
					fs.stat(protectedPath, { bigint: true }).catch(() => undefined),
				]);
				return {
					realpath: normalizeBoundaryPath(real ?? protectedPath),
					...(stat ? { fileIdentity: fileIdentity(stat) } : {}),
				};
			}),
		);
		return this.#protectedIdentities;
	}
}

export function createHostedChildCredentialBoundary(agentDir: string): CredentialBoundary {
	return new CredentialBoundary([
		getAgentDbPath(agentDir),
		path.join(agentDir, "config.yml"),
		getAuthBrokerTokenFilePath(),
	]);
}
