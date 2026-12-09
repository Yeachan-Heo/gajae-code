import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, type OAuthCredential } from "../src";
import { snapshotCredentialSchema, writableAuthCredentialSchema } from "../src/auth-broker/wire-schemas";

const PROVIDER = "google-ai-ultra";
const DPOP_KEY = { kty: "EC", crv: "P-256", x: "x-coord", y: "y-coord", d: "private-d" };

describe("AuthStorage keeps DPoP state of Google AI Ultra logins", () => {
	let tempDir = "";
	let dbPath = "";

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-dpop-"));
		dbPath = path.join(tempDir, "agent.db");
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	function storedCredential(storage: AuthStorage): OAuthCredential | undefined {
		return storage.getOAuthCredential(PROVIDER);
	}

	it("survives fresh resolution, a reload, and a refresh, which receives the key and stores the new nonce", async () => {
		const refreshed: OAuthCredential[] = [];
		const options = {
			refreshOAuthCredential: async (_provider: string, _id: number, credential: OAuthCredential) => {
				refreshed.push(credential);
				return { ...credential, access: "access-2", expires: Date.now() + 3_600_000, dpopNonce: "nonce-2" };
			},
		};

		const first = await AuthStorage.create(dbPath, options);
		await first.set(PROVIDER, {
			type: "oauth",
			access: "access-1",
			refresh: "refresh-1",
			expires: Date.now() + 3_600_000,
			dpopKey: DPOP_KEY,
			dpopNonce: "nonce-1",
		});
		expect(await first.getApiKey(PROVIDER, "session-a")).toBe("access-1");
		first.close();

		const second = await AuthStorage.create(dbPath, options);
		expect(storedCredential(second)).toMatchObject({ dpopKey: DPOP_KEY, dpopNonce: "nonce-1" });
		// Expire the access token so the next resolution must refresh with the stored key.
		await second.set(PROVIDER, { ...storedCredential(second)!, expires: Date.now() - 1_000 });
		expect(await second.getApiKey(PROVIDER, "session-a")).toBe("access-2");
		second.close();

		expect(refreshed).toHaveLength(1);
		expect(refreshed[0]).toMatchObject({ dpopKey: DPOP_KEY });

		const third = await AuthStorage.create(dbPath, options);
		expect(storedCredential(third)).toMatchObject({ access: "access-2", dpopKey: DPOP_KEY, dpopNonce: "nonce-2" });
		third.close();
	});

	it("accepts the DPoP key on broker writes but never publishes it in snapshots", async () => {
		const credential: OAuthCredential = {
			type: "oauth",
			access: "access-1",
			refresh: "refresh-1",
			expires: Date.now() + 3_600_000,
			dpopKey: DPOP_KEY,
			dpopNonce: "nonce-1",
		};
		expect(writableAuthCredentialSchema.safeParse(credential).success).toBe(true);

		const storage = await AuthStorage.create(dbPath);
		await storage.set(PROVIDER, credential);
		const [entry] = storage.exportSnapshot().credentials;
		storage.close();

		expect(entry?.credential).toMatchObject({ type: "oauth", access: "access-1", refresh: "__remote__" });
		expect(entry?.credential).not.toHaveProperty("dpopKey");
		expect(entry?.credential).not.toHaveProperty("dpopNonce");
		expect(snapshotCredentialSchema.safeParse(entry?.credential).success).toBe(true);
	});
});
