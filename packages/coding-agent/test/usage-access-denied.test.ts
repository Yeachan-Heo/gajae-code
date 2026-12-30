import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@gajae-code/ai/core";
import { claudeUsageProvider } from "@gajae-code/ai/usage/claude";
import { renderUsageDeniedAccounts } from "../src/modes/controllers/command-controller";
import { setThemeInstance, theme } from "../src/modes/theme/theme";
import {
	buildUsageReportText,
	collectCachedUsageReports,
	collectUsageDeniedAccounts,
} from "../src/slash-commands/helpers/usage-report";
import { loadTestTheme } from "./helpers/test-theme";

describe("/usage for an account whose provider refuses usage data", () => {
	let root: string;
	let storage: AuthStorage;

	beforeEach(async () => {
		const loaded = await loadTestTheme();
		if (loaded) setThemeInstance(loaded);
		root = await fs.mkdtemp(path.join(os.tmpdir(), "usage-access-denied-"));
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(root, "agent.db")), {
			usageFetch: Object.assign(async () => new Response("", { status: 403 }), { preconnect: fetch.preconnect }),
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
		});
		await storage.set("anthropic", [
			{
				type: "oauth",
				access: "oat-lapsed",
				refresh: "ort-lapsed",
				expires: Date.now() + 3_600_000,
				origin: "https://api.anthropic.com",
				accountId: "account",
				email: "lapsed@example.test",
			},
		]);
	});

	afterEach(async () => {
		storage.close();
		await fs.rm(root, { recursive: true, force: true });
	});

	it("names it in both the text and panel views, from cache only", async () => {
		const runtime = {
			session: {
				sessionId: "session",
				modelRegistry: { authStorage: storage },
				sessionManager: {
					getUsageStatistics: () => ({
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						premiumRequests: 0,
						cost: 0,
					}),
				},
			},
		} as never;
		expect(await buildUsageReportText(runtime)).not.toContain("access denied");
		expect(collectUsageDeniedAccounts(runtime)).toEqual([]);

		await storage.fetchUsageReports({ provider: "anthropic" });

		const line = (await buildUsageReportText(runtime)).split("\n").find(text => text.includes("anthropic/oauth"));
		expect(line).toContain("lapsed@example.test");
		expect(line).toContain("usage access denied (HTTP 403)");
		expect(collectCachedUsageReports(runtime)).toEqual([]);
		const panel = Bun.stripANSI(renderUsageDeniedAccounts(collectUsageDeniedAccounts(runtime), theme).join("\n"));
		expect(panel).toContain("Usage access denied (HTTP 403)");
		expect(panel).toContain("lapsed@example.test");

		const checked = await buildUsageReportText(runtime, { check: true });
		expect(checked.match(/usage access denied/g)).toHaveLength(1);
	});
});
