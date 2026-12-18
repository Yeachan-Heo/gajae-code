import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import { usageLimitSchema, usageReportSchema } from "../src/usage";
import {
	type AgyUsageCliRunner,
	agyUsageProvider,
	fetchAgyUsage,
	parseAgyUsagePayload,
	resolveAgyUsageExecutable,
} from "../src/usage/agy";

const NOW = 1_797_200_000_000;

const SAMPLE_AGY_USAGE = {
	conversation_id: "",
	status: "SUCCESS",
	response: "Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-19T22:49:10Z",
	command: {
		name: "usage",
		data: {
			description: "Within each group, models share a weekly limit and a 5-hour limit.",
			groups: [
				{
					name: "Gemini Models",
					description: "Gemini 4 Neon, Carbon, Hydrogen",
					buckets: [
						{
							id: "gemini-weekly",
							name: "Weekly Limit Remaining",
							window: "weekly",
							remaining_fraction: 0.98,
							reset_time: "2026-12-19T22:49:10Z",
						},
						{
							id: "gemini-5h",
							name: "Five Hour Limit Remaining",
							window: "5h",
							remaining_fraction: 0.99,
							reset_time: "2026-12-13T18:49:13Z",
						},
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{
							id: "3p-weekly",
							name: "Weekly Limit Remaining",
							window: "weekly",
							remaining_fraction: 0,
							reset_time: "2026-12-15T02:33:19Z",
						},
						{
							id: "3p-5h",
							name: "Five Hour Limit Remaining",
							description: "You have hit your weekly limit, the 5-hour limit does not currently apply.",
							window: "5h",
							disabled: true,
							remaining_fraction: 1,
						},
					],
				},
			],
		},
	},
};

describe("agy CLI usage provider", () => {
	it("parses active, exhausted, and disabled buckets without treating disabled as 100% remaining", () => {
		const report = parseAgyUsagePayload(SAMPLE_AGY_USAGE, NOW);
		expect(report).not.toBeNull();
		expect(report?.provider).toBe("agy");
		expect(report?.limits).toHaveLength(4);

		// Wire schema accepts disabled limits cleanly.
		expect(() => usageReportSchema.parse(report)).not.toThrow();

		const geminiWeekly = report?.limits.find(l => l.id === "agy:gemini-weekly");
		expect(geminiWeekly?.window?.id).toBe("7d");
		expect(geminiWeekly?.window?.label).toBe("7 Day");
		expect(geminiWeekly?.amount.remainingFraction).toBeCloseTo(0.98, 5);
		expect(geminiWeekly?.amount.usedFraction).toBeCloseTo(0.02, 5);
		expect(geminiWeekly?.status).toBe("ok");
		expect(geminiWeekly?.disabled).toBeUndefined();

		const claudeWeekly = report?.limits.find(l => l.id === "agy:3p-weekly");
		expect(claudeWeekly?.status).toBe("exhausted");
		expect(claudeWeekly?.amount.remainingFraction).toBe(0);
		expect(claudeWeekly?.amount.usedFraction).toBe(1);

		const claude5h = report?.limits.find(l => l.id === "agy:3p-5h");
		expect(claude5h?.disabled).toBe(true);
		expect(claude5h?.status).toBe("unknown");
		expect(claude5h?.window?.id).toBe("5h");
		expect(claude5h?.amount.used).toBeUndefined();
		expect(claude5h?.amount.limit).toBeUndefined();
		expect(claude5h?.amount.remaining).toBeUndefined();
		expect(claude5h?.amount.usedFraction).toBeUndefined();
		expect(claude5h?.amount.remainingFraction).toBeUndefined();
		expect(claude5h?.notes?.[0]).toContain("does not currently apply");

		// Backward compatibility: omitting disabled remains valid.
		expect(() =>
			usageLimitSchema.parse({
				id: "agy:legacy",
				label: "Gemini Models",
				scope: { provider: "agy", windowId: "5h" },
				amount: { unit: "percent", usedFraction: 0.1, remainingFraction: 0.9 },
				status: "ok",
			}),
		).not.toThrow();
	});

	it("returns null for malformed or empty payloads", () => {
		expect(parseAgyUsagePayload(null)).toBeNull();
		expect(parseAgyUsagePayload({})).toBeNull();
		expect(parseAgyUsagePayload({ command: { data: { groups: [] } } })).toBeNull();
		expect(parseAgyUsagePayload({ command: { data: { groups: [{ name: "Empty", buckets: [] }] } } })).toBeNull();
	});

	it("returns parsed report from injected CLI runner and handles errors gracefully", async () => {
		const ctx = { fetch: globalThis.fetch };
		const params = { provider: "agy", credential: { type: "api_key" as const, apiKey: "" } };

		const okRunner: AgyUsageCliRunner = async () => ({
			exitCode: 0,
			stdout: JSON.stringify(SAMPLE_AGY_USAGE),
			stderr: "",
		});
		const report = await fetchAgyUsage(params, ctx, okRunner);
		expect(report?.provider).toBe("agy");
		expect(report?.limits).toHaveLength(4);

		const failRunner: AgyUsageCliRunner = async () => ({ exitCode: 1, stdout: "", stderr: "not logged in" });
		expect(await fetchAgyUsage(params, ctx, failRunner)).toBeNull();

		const invalidJsonRunner: AgyUsageCliRunner = async () => ({ exitCode: 0, stdout: "{bad", stderr: "" });
		expect(await fetchAgyUsage(params, ctx, invalidJsonRunner)).toBeNull();

		const missingBinRunner: AgyUsageCliRunner = async () => null;
		expect(await fetchAgyUsage(params, ctx, missingBinRunner)).toBeNull();

		expect(agyUsageProvider.supports?.(params)).toBe(true);
		expect(agyUsageProvider.supports?.({ ...params, provider: "openai" })).toBe(false);
	});

	it("resolves a bare agy command only on the operator PATH", () => {
		const operatorDir = TempDir.createSync("@agy-usage-operator-");
		const projectDir = TempDir.createSync("@agy-usage-project-");
		try {
			const operatorAgy = path.join(operatorDir.path(), "agy");
			fs.writeFileSync(operatorAgy, "#!/bin/sh\n", { mode: 0o755 });
			fs.writeFileSync(path.join(projectDir.path(), "agy"), "#!/bin/sh\n", { mode: 0o755 });

			expect(resolveAgyUsageExecutable("agy", operatorDir.path())).toBe(operatorAgy);
			// A binary that exists only on a project-loaded PATH is never selected.
			expect(resolveAgyUsageExecutable("agy", path.join(operatorDir.path(), "missing"))).toBeUndefined();
			expect(resolveAgyUsageExecutable("agy", "")).toBeUndefined();
			// Explicit paths from config or the operator override pass through unchanged.
			const explicit = path.join(projectDir.path(), "agy");
			expect(resolveAgyUsageExecutable(explicit, operatorDir.path())).toBe(explicit);
		} finally {
			operatorDir.removeSync();
			projectDir.removeSync();
		}
	});
});
