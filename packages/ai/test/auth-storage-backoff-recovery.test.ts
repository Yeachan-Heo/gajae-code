import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "../src/auth-storage";
import type { UsageProvider, UsageReport } from "../src/usage";
import * as oauthUtils from "../src/utils/oauth";
import type { OAuthCredentials } from "../src/utils/oauth/types";

const PROVIDER = "anthropic";
const HOUR_MS = 60 * 60 * 1000;

function oauthCredential(accountId: string): OAuthCredentials & { type: "oauth" } {
	return {
		type: "oauth",
		access: `access-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + HOUR_MS,
		accountId,
		email: `${accountId}@example.com`,
	};
}

describe("AuthStorage clears temporary backoff after successful requests", () => {
	let tempDir = "";
	let authStorage: AuthStorage | null = null;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-auth-backoff-recovery-"));
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"), {
			rankingStrategyResolver: () => undefined,
		});
		await authStorage.set(PROVIDER, [oauthCredential("acct-first")]);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[PROVIDER] as OAuthCredentials | undefined;
			if (!credential?.accountId) return null;
			return { apiKey: `api-${credential.accountId}`, newCredentials: credential };
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		authStorage?.close();
		authStorage = null;
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	function rowIdForEmail(storage: AuthStorage, email: string): number {
		const row = storage.listCredentialInventory(PROVIDER).find(entry => entry.email === email);
		if (row === undefined) throw new Error(`Missing credential row for ${email}`);
		return row.id;
	}

	it("keeps a block scoped to another model when a different model succeeds", async () => {
		if (!authStorage) throw new Error("test setup failed");
		const storage = authStorage;
		const rowId = rowIdForEmail(storage, "acct-first@example.com");
		const marked = await storage.markUsageLimitReached(PROVIDER, "scoped-session", {
			rowId,
			retryAfterMs: 60_000,
			modelId: "claude-sonnet-4-5",
		});
		expect(marked.state).toBe("marked");
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-sonnet-4-5")).toBe(false);
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-opus-4-1")).toBe(true);

		expect(storage.recordRequestSucceeded(PROVIDER, "scoped-session", { rowId, modelId: "claude-opus-4-1" })).toBe(
			false,
		);
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-sonnet-4-5")).toBe(false);
		expect(storage.getCredentialBackoff(PROVIDER, rowId, "claude-sonnet-4-5")).toMatchObject({
			reason: "usage_limit",
			modelId: "claude-sonnet-4-5",
		});

		expect(storage.recordRequestSucceeded(PROVIDER, "scoped-session", { rowId, modelId: "claude-sonnet-4-5" })).toBe(
			true,
		);
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-sonnet-4-5")).toBe(true);
		expect(storage.getCredentialBackoff(PROVIDER, rowId, "claude-sonnet-4-5")).toBeUndefined();
	});

	it("clears a credential-wide block after a successful request on any model", async () => {
		if (!authStorage) throw new Error("test setup failed");
		const storage = authStorage;
		const rowId = rowIdForEmail(storage, "acct-first@example.com");
		const marked = await storage.markUsageLimitReached(PROVIDER, "wide-session", {
			rowId,
			retryAfterMs: 60_000,
		});
		expect(marked.state).toBe("marked");
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-opus-4-1")).toBe(false);
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-sonnet-4-5")).toBe(false);

		expect(storage.recordRequestSucceeded(PROVIDER, "wide-session", { rowId, modelId: "claude-opus-4-1" })).toBe(
			true,
		);
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-opus-4-1")).toBe(true);
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-sonnet-4-5")).toBe(true);
		expect(storage.getCredentialBackoff(PROVIDER, rowId, "claude-sonnet-4-5")).toBeUndefined();
	});

	it("resolves the successful row through the session when no row id is passed", async () => {
		if (!authStorage) throw new Error("test setup failed");
		const storage = authStorage;
		const rowId = rowIdForEmail(storage, "acct-first@example.com");
		await storage.getApiKey(PROVIDER, "session-row", {
			modelId: "claude-sonnet-4-5",
			credentialSelector: { kind: "id", value: String(rowId) },
		});
		const marked = await storage.markUsageLimitReached(PROVIDER, "session-row", {
			retryAfterMs: 60_000,
			modelId: "claude-sonnet-4-5",
		});
		expect(marked.state).toBe("marked");
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-sonnet-4-5")).toBe(false);

		expect(storage.recordRequestSucceeded(PROVIDER, "session-row", { modelId: "claude-sonnet-4-5" })).toBe(true);
		expect(storage.isCredentialAvailable(PROVIDER, rowId, "claude-sonnet-4-5")).toBe(true);
	});

	it("clears a usage-limit block when a fresh usage report shows quota", async () => {
		const report: UsageReport = {
			provider: "zai",
			fetchedAt: Date.now(),
			limits: [
				{
					id: "zai-request-quota",
					label: "ZAI Request Quota",
					scope: { provider: "zai" },
					window: { id: "month", label: "Monthly" },
					amount: { used: 60, limit: 3000, unit: "requests" },
				},
			],
		};
		const probe: UsageProvider = { id: "zai", fetchUsage: async () => report };
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-auth-backoff-report-"));
		const storage = await AuthStorage.create(path.join(root, "auth.db"), {
			rankingStrategyResolver: () => undefined,
			usageProviderResolver: provider => (provider === "zai" ? probe : undefined),
		});
		try {
			await storage.set("zai", { type: "api_key", key: "zai-key" });
			const rowId = storage.listCredentialInventory("zai")[0]?.id;
			if (rowId === undefined) throw new Error("Missing ZAI row");
			const marked = await storage.markUsageLimitReached("zai", "zai-session", {
				rowId,
				retryAfterMs: 60_000,
			});
			expect(marked.state).toBe("marked");
			expect(storage.isCredentialAvailable("zai", rowId)).toBe(false);

			const [result] = await storage.checkCredentials({ provider: "zai" });
			expect(result?.ok).toBe(true);
			expect(storage.isCredentialAvailable("zai", rowId)).toBe(true);
			expect(storage.getCredentialBackoff("zai", rowId)).toBeUndefined();
		} finally {
			storage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
