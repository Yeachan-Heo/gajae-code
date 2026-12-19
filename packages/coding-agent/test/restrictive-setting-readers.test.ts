import { afterEach, describe, expect, it } from "bun:test";
import { agyAcpResolvePermissionMode } from "@gajae-code/ai/providers/antigravity-acp";
import { devinAcpResolvePermissionMode } from "@gajae-code/ai/providers/devin-acp";
import { restrictiveSetting } from "@gajae-code/utils/env";
import { Settings } from "../src/config/settings";
import { loadHindsightConfig } from "../src/hindsight/config";
import { completionNotifyDisabledByEnv, isGenericNotificationHostEligible } from "../src/sdk/bus/config";
import { getTelemetryStatus } from "../src/telemetry/control";
import { BUILTIN_TOOL_DESCRIPTORS } from "../src/tools/descriptors";

/**
 * `restrictiveSetting()` decides which values of these settings are kept from a project `.env`
 * and passed to other sessions. It has to agree with the code that reads each setting: a value
 * only one of them takes as a restriction would either lose an opt-out or hide the user's.
 * `DEVIN_PERMISSION_MODE` is read by the Devin CLI, so it has no reader here.
 */
const WORDS = ["", "0", "1", "2", "true", "false", "yes", "no", "on", "off", "allow", "deny", "prompt"];
const SPELLINGS = WORDS.flatMap(word => [word, word.toUpperCase(), ` ${word} `, `${word}\t`]);

/** Whether the setting's reader takes `value` as a restriction. */
const READERS: Record<string, (value: string) => boolean> = {
	GJC_AGY_PERMISSION_MODE: value =>
		agyAcpResolvePermissionMode(undefined, { GJC_AGY_PERMISSION_MODE: value }) === "deny",
	GJC_DEVIN_PERMISSION_MODE: value =>
		devinAcpResolvePermissionMode(undefined, { GJC_DEVIN_PERMISSION_MODE: value }) === "deny",
	GJC_DISABLE_TELEMETRY: value =>
		withProcessEnv(
			"GJC_DISABLE_TELEMETRY",
			value,
			() => getTelemetryStatus({ get: () => true }).disabledByKillSwitch,
		),
	GJC_NOTIFY: value => completionNotifyDisabledByEnv({ GJC_NOTIFY: value }),
	GJC_NOTIFICATIONS: value => !isGenericNotificationHostEligible({ env: { GJC_NOTIFICATIONS: value } }),
	HINDSIGHT_AUTO_RECALL: value =>
		!loadHindsightConfig(Settings.isolated(), { HINDSIGHT_AUTO_RECALL: value }).autoRecall,
	HINDSIGHT_AUTO_RETAIN: value =>
		!loadHindsightConfig(Settings.isolated(), { HINDSIGHT_AUTO_RETAIN: value }).autoRetain,
	CLAUDE_CODE_DISABLE_CRON: value =>
		withProcessEnv(
			"CLAUDE_CODE_DISABLE_CRON",
			value,
			() => !BUILTIN_TOOL_DESCRIPTORS.cron.isAvailable({} as never, {} as never),
		),
};

const restore: (() => void)[] = [];
function withProcessEnv<T>(name: string, value: string, read: () => T): T {
	const previous = process.env[name];
	restore.push(() => {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	});
	process.env[name] = value;
	return read();
}
afterEach(() => {
	for (const undo of restore.splice(0).reverse()) undo();
});

describe("restrictiveSetting", () => {
	it.each(Object.entries(READERS))("takes the same values of %s as a restriction as its reader", (name, reads) => {
		const restricting = SPELLINGS.filter(value => reads(value));
		expect(restricting.length).toBeGreaterThan(0);
		expect(restricting.length).toBeLessThan(SPELLINGS.length);
		expect(SPELLINGS.filter(value => restrictiveSetting(name, value) !== undefined)).toEqual(restricting);
	});

	it.each(Object.entries(READERS))("passes %s on as a value that its reader takes as a restriction", (name, reads) => {
		const passedOn = new Set(SPELLINGS.map(value => restrictiveSetting(name, value)).filter(Boolean));
		expect([...passedOn].map(value => reads(value as string))).toEqual([true]);
	});
});
