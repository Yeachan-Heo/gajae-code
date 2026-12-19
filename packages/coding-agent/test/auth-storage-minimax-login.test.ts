import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { hookFetch, Snowflake } from "@gajae-code/utils";

describe("AuthStorage MiniMax login", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let currentApiKey = "sk-old";

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-auth-minimax-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true });
		}
	});

	test("replaces existing MiniMax Coding Plan API key on relogin", async () => {
		using _hook = hookFetch(
			() => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
		);

		const loginCallbacks = {
			onAuth: () => {},
			onPrompt: async () => currentApiKey,
		};

		const baseUrl = "https://api.minimax.io/v1";
		await authStorage.login("minimax-code", loginCallbacks, { baseUrl });
		currentApiKey = "sk-new";
		await authStorage.login("minimax-code", loginCallbacks, { baseUrl });

		const expected = {
			type: "api_key" as const,
			key: "sk-new",
			origin: "https://api.minimax.io",
		};
		expect(authStorage.get("minimax-code")).toEqual(expected);
		expect(authStorage.getAll()["minimax-code"]).toEqual(expected);
		expect(await authStorage.getApiKey("minimax-code", undefined, { baseUrl })).toBe("sk-new");
	});
});
