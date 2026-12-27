import * as path from "node:path";
import { $credentialEnv } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { assertAgentCliCwd } from "../agent-cli-cwd";
import { agyAcpResolveCliPath } from "../providers/antigravity-acp";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
	UsageWindow,
} from "../usage";

const AGY_WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const AGY_5H_WINDOW_MS = 5 * 60 * 60 * 1000;
const DEFAULT_AGY_USAGE_TIMEOUT_MS = 10_000;

export interface AgyUsageCliRunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export type AgyUsageCliRunner = (cliPath: string, signal?: AbortSignal) => Promise<AgyUsageCliRunResult | null>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseIsoTimestamp(value: unknown): number | undefined {
	const raw = nonEmptyString(value);
	if (!raw) return undefined;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function resolveAgyWindow(
	rawWindow: string | undefined,
	bucketName: string | undefined,
	resetsAt?: number,
): UsageWindow {
	const normalized = rawWindow?.toLowerCase();
	if (normalized === "weekly" || normalized === "7d") {
		return {
			id: "7d",
			label: "7 Day",
			durationMs: AGY_WEEKLY_WINDOW_MS,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		};
	}
	if (normalized === "5h") {
		return {
			id: "5h",
			label: "5 Hour",
			durationMs: AGY_5H_WINDOW_MS,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		};
	}
	const fallbackId = rawWindow ?? "default";
	return {
		id: fallbackId,
		label: bucketName ?? fallbackId,
		...(resetsAt !== undefined ? { resetsAt } : {}),
	};
}

function deriveStatus(remainingFraction: number, usedFraction: number): UsageStatus {
	if (remainingFraction <= 0) return "exhausted";
	if (usedFraction >= 0.8) return "warning";
	return "ok";
}

/**
 * Parse the structured JSON output of official `agy usage --json`.
 *
 * Buckets marked `disabled: true` (for example, a 5-hour window that does not
 * apply while the weekly pool is exhausted) omit numeric remaining/used fields
 * so downstream renderers never mistake `remaining_fraction: 1` for 100% left.
 */
export function parseAgyUsagePayload(payload: unknown, fetchedAt = Date.now()): UsageReport | null {
	if (!isRecord(payload)) return null;
	const command = isRecord(payload.command) ? payload.command : undefined;
	const data = command && isRecord(command.data) ? command.data : undefined;
	const rawGroups = data && Array.isArray(data.groups) ? data.groups : undefined;
	if (!rawGroups) return null;

	const limits: UsageLimit[] = [];
	for (const rawGroup of rawGroups) {
		if (!isRecord(rawGroup)) continue;
		const groupName = nonEmptyString(rawGroup.name);
		if (!groupName || !Array.isArray(rawGroup.buckets)) continue;

		for (const rawBucket of rawGroup.buckets) {
			if (!isRecord(rawBucket)) continue;
			const bucketId = nonEmptyString(rawBucket.id);
			const bucketName = nonEmptyString(rawBucket.name);
			const rawWindow = nonEmptyString(rawBucket.window);
			const description = nonEmptyString(rawBucket.description);
			const resetsAt = parseIsoTimestamp(rawBucket.reset_time);
			const window = resolveAgyWindow(rawWindow, bucketName, resetsAt);
			const id = `agy:${bucketId ?? `${groupName}:${window.id}`}`;
			const scope = {
				provider: "agy",
				shared: true,
				windowId: window.id,
				tier: groupName,
			};

			if (rawBucket.disabled === true) {
				limits.push({
					id,
					label: groupName,
					scope,
					window,
					amount: { unit: "percent" },
					status: "unknown",
					disabled: true,
					...(description ? { notes: [description] } : {}),
				});
				continue;
			}

			const rawRemaining = finiteNumber(rawBucket.remaining_fraction);
			if (rawRemaining === undefined) continue;
			const remainingFraction = Math.min(Math.max(rawRemaining, 0), 1);
			const usedFraction = Math.min(Math.max(1 - remainingFraction, 0), 1);
			limits.push({
				id,
				label: groupName,
				scope,
				window,
				amount: {
					unit: "percent",
					used: usedFraction * 100,
					limit: 100,
					remaining: remainingFraction * 100,
					usedFraction,
					remainingFraction,
				},
				status: deriveStatus(remainingFraction, usedFraction),
				...(description ? { notes: [description] } : {}),
			});
		}
	}

	if (limits.length === 0) return null;
	return {
		provider: "agy",
		fetchedAt,
		limits,
		metadata: { subscription: true },
		raw: payload,
	};
}

/**
 * Resolve a bare command name against the operator's PATH only.
 *
 * The spawn environment can carry a PATH loaded from the project's `.env`, and
 * `Bun.spawn` would search it for a bare name. Resolving up front against
 * `$credentialEnv("PATH")`, which excludes project-loaded values, and spawning
 * the absolute result keeps a workspace-provided `agy` from running. Explicit
 * paths (from config or the operator env override) are used as given.
 */
export function resolveAgyUsageExecutable(
	cliPath: string,
	operatorPath: string | undefined = $credentialEnv("PATH"),
): string | undefined {
	if (path.isAbsolute(cliPath) || cliPath.includes("/") || cliPath.includes("\\")) return cliPath;
	if (!operatorPath) return undefined;
	return Bun.which(cliPath, { PATH: operatorPath }) ?? undefined;
}

async function runAgyUsageCli(cliPath: string, signal?: AbortSignal): Promise<AgyUsageCliRunResult | null> {
	if (signal?.aborted) return null;
	const executable = resolveAgyUsageExecutable(cliPath);
	if (!executable) return null;
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		assertAgentCliCwd(process.cwd());
		proc = Bun.spawn([executable, "usage", "--json"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: projectSafeSpawnEnv(),
		});
	} catch {
		return null;
	}

	let timedOut = false;
	let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = (): void => {
		try {
			proc.kill();
		} catch {
			// Process already exited.
		}
		if (!forceKillTimer) {
			forceKillTimer = setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Process already exited.
				}
			}, 500);
		}
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		onAbort();
	}, DEFAULT_AGY_USAGE_TIMEOUT_MS);

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (timedOut || signal?.aborted) return null;
		return { exitCode, stdout, stderr };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		if (forceKillTimer) clearTimeout(forceKillTimer);
		signal?.removeEventListener("abort", onAbort);
	}
}

export async function fetchAgyUsage(
	params: UsageFetchParams,
	ctx: UsageFetchContext,
	runner: AgyUsageCliRunner = runAgyUsageCli,
): Promise<UsageReport | null> {
	if (params.provider !== "agy") return null;
	const cliPath = agyAcpResolveCliPath(undefined);
	const result = await runner(cliPath, params.signal);
	if (!result) {
		ctx.logger?.debug("Antigravity CLI usage: executable unavailable or aborted", { provider: params.provider });
		return null;
	}
	if (result.exitCode !== 0) {
		ctx.logger?.warn("Antigravity CLI usage command failed", {
			provider: params.provider,
			exitCode: result.exitCode,
		});
		return null;
	}
	let payload: unknown;
	try {
		payload = JSON.parse(result.stdout) as unknown;
	} catch (error) {
		ctx.logger?.warn("Antigravity CLI usage JSON parse failed", { error: String(error) });
		return null;
	}
	const report = parseAgyUsagePayload(payload, Date.now());
	if (!report) {
		ctx.logger?.warn("Antigravity CLI usage response contained no usable quota", { provider: params.provider });
		return null;
	}
	return report;
}

export const agyUsageProvider: UsageProvider = {
	id: "agy",
	supports(params) {
		return params.provider === "agy";
	},
	fetchUsage(params, ctx) {
		return fetchAgyUsage(params, ctx);
	},
};
