import { getAgentDir, safeErrorDescription } from "@gajae-code/utils";
import {
	getModelPresetRegistryStatus,
	type ModelPresetRegistryStatus,
	refreshModelPresetRegistry,
	rollbackModelPresetRegistry,
	setModelPresetRegistryDisabled,
	setModelPresetRegistryPin,
} from "../config/model-preset-registry";

export const MODEL_PRESETS_ACTIONS = ["status", "refresh", "rollback", "pin", "unpin", "disable", "enable"] as const;
export type ModelPresetsAction = (typeof MODEL_PRESETS_ACTIONS)[number];

export interface ModelPresetsCommandArgs {
	action: ModelPresetsAction;
	revision?: string;
	json?: boolean;
	agentDir?: string;
}

/** Usage error: the operator passed an argument the command cannot act on (exit 2). */
export class ModelPresetsArgsError extends Error {}

function parseRevision(value: string | undefined, action: "rollback" | "pin"): number {
	if (!value || !/^\d+$/.test(value))
		throw new ModelPresetsArgsError(`${action} requires a positive accepted revision.`);
	const revision = Number(value);
	if (!Number.isSafeInteger(revision) || revision <= 0)
		throw new ModelPresetsArgsError(`${action} requires a positive accepted revision.`);
	return revision;
}

function humanStatus(status: ModelPresetRegistryStatus): string {
	const lines = [
		`source: ${status.source}`,
		`cache: ${status.cacheHealth}`,
		`contract: ${status.contractVersion}`,
		`active revision: ${status.activeRevisionId ?? status.activeRevision ?? "none"}`,
		`highest seen revision: ${status.highestSeenRevision ?? "none"}`,
		`pinned revision: ${status.pinnedRevision ?? "none"}`,
		`disabled: ${status.disabled ? "yes" : "no"}`,
		`profiles: ${status.profileCount}`,
		`model presets: ${status.presetCount}`,
		`history: ${status.historyRevisions.length > 0 ? status.historyRevisions.join(", ") : "none"}`,
	];
	if (status.manifestSha256) lines.push(`manifest sha256: ${status.manifestSha256}`);
	if (status.snapshotSha256) lines.push(`snapshot sha256: ${status.snapshotSha256}`);
	if (status.profilesSha256) lines.push(`profiles sha256: ${status.profilesSha256}`);
	if (status.presetsSha256) lines.push(`presets sha256: ${status.presetsSha256}`);
	if (status.keyId) lines.push(`signature key: ${status.keyId}`);
	if (status.sourceRevision) lines.push(`source revision: ${status.sourceRevision}`);
	if (status.acceptedAt) lines.push(`accepted: ${status.acceptedAt}`);
	if (status.lastCheckedAt) lines.push(`last checked: ${status.lastCheckedAt}`);
	if (status.retainedProfiles.length > 0)
		lines.push(`retained removed profiles: ${status.retainedProfiles.join(", ")}`);
	if (status.retainedPresets.length > 0) lines.push(`retained removed presets: ${status.retainedPresets.join(", ")}`);
	if (status.lastError) lines.push(`last error: ${status.lastError}`);
	return `${lines.join("\n")}\n`;
}

function writeStatus(status: ModelPresetRegistryStatus, json: boolean): void {
	process.stdout.write(json ? `${JSON.stringify(status)}\n` : humanStatus(status));
}

/**
 * The registry actions are the recovery surface: `refresh` is the documented way to
 * rebuild `~/.gjc/agent/model-presets/`, so it runs exactly when the cache is already
 * broken. Without this boundary an expected failure (corrupt cache, unaccepted
 * revision, offline refresh) reaches the process-level uncaught handler, which prints
 * a stack trace and writes a crash record for a state `status` already names.
 *
 * Matches the sibling CLI families: one line on stderr (the error's own message),
 * `{ ok: false, error }` on stdout under `--json`, exit 2 for usage and 1 otherwise.
 */
export async function runModelPresetsCommand(args: ModelPresetsCommandArgs): Promise<void> {
	const agentDir = args.agentDir ?? getAgentDir();
	const dependencies = { agentDir };
	const json = args.json === true;
	if (args.action === "status") {
		writeStatus(getModelPresetRegistryStatus(dependencies), json);
		return;
	}
	try {
		switch (args.action) {
			case "refresh": {
				const result = await refreshModelPresetRegistry(dependencies);
				if (json) {
					process.stdout.write(
						`${JSON.stringify({ result, status: getModelPresetRegistryStatus(dependencies) })}\n`,
					);
				} else {
					process.stdout.write(
						result.status === "updated"
							? `Accepted preset registry revision ${result.revision}.\n`
							: result.status === "not_modified"
								? "Preset registry is already current.\n"
								: "Preset registry refresh is disabled.\n",
					);
				}
				return;
			}
			case "rollback":
				await rollbackModelPresetRegistry({ ...dependencies, revision: parseRevision(args.revision, "rollback") });
				break;
			case "pin":
				await setModelPresetRegistryPin({ ...dependencies, revision: parseRevision(args.revision, "pin") });
				break;
			case "unpin":
				await setModelPresetRegistryPin(dependencies);
				break;
			case "disable":
				await setModelPresetRegistryDisabled({ ...dependencies, disabled: true });
				break;
			case "enable":
				await setModelPresetRegistryDisabled({ ...dependencies, disabled: false });
				break;
		}
	} catch (error) {
		const message = safeErrorDescription(error);
		if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
		else process.stderr.write(`${message}\n`);
		process.exitCode = error instanceof ModelPresetsArgsError ? 2 : 1;
		return;
	}
	writeStatus(getModelPresetRegistryStatus(dependencies), json);
}
