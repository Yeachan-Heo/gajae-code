import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDbPath } from "@gajae-code/utils";
import { SqliteAuthCredentialStore } from "../src/auth-storage";
import { getCredentialBaseUrl } from "../src/cli";

const CLI_PATH = path.join(import.meta.dir, "..", "src", "cli.ts");

test("search logins resolve fixed origins without a bundled model", () => {
	expect(getCredentialBaseUrl("kagi")).toBe("https://kagi.com");
	expect(getCredentialBaseUrl("parallel")).toBe("https://api.parallel.ai");
});

test("Codex login resolves bundled image transports before comparing origins", () => {
	expect(getCredentialBaseUrl("openai-codex")).toBe("https://chatgpt.com/backend-api");
	expect(getCredentialBaseUrl("openai-codex-device")).toBe("https://chatgpt.com/backend-api");
});

describe("pi-ai cli credential management", () => {
	let agentDir = "";
	let dbPath = "";

	beforeEach(async () => {
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-ai-cli-logout-"));
		dbPath = getAgentDbPath(agentDir);
		const store = await SqliteAuthCredentialStore.open(dbPath);
		try {
			store.saveApiKey("anthropic", "sk-ant-test");
		} finally {
			store.close();
		}
	});

	afterEach(async () => {
		await fs.rm(agentDir, { recursive: true, force: true });
	});

	async function runCli(...args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const proc = Bun.spawn({
			cmd: [process.execPath, CLI_PATH, ...args],
			env: {
				...process.env,
				GJC_CODING_AGENT_DIR: agentDir,
				ANTHROPIC_API_KEY: "",
				ANTHROPIC_OAUTH_TOKEN: "",
				TAVILY_BASE_URL: "https://other.example",
				TAVILY_API_KEY: "",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		async function readOutput() {
			let output = "";
			let answered = false;
			for await (const chunk of proc.stdout) {
				output += Buffer.from(chunk).toString();
				if (!answered && output.includes("Paste your Tavily API key")) {
					answered = true;
					proc.stdin.write("tvly-test-key\n");
					proc.stdin.end();
				}
			}
			return output;
		}
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			readOutput(),
			new Response(proc.stderr).text(),
		]);
		return { exitCode, stdout, stderr };
	}

	function activeRows(): number {
		const reader = new Database(dbPath, { readonly: true });
		try {
			const row = reader
				.prepare(
					"SELECT COUNT(*) AS n FROM auth_credentials WHERE provider = 'anthropic' AND disabled_cause IS NULL",
				)
				.get() as { n: number };
			return row.n;
		} finally {
			reader.close();
		}
	}

	test("binds Tavily login to search and manages the bound row without resolving its key", async () => {
		const login = await runCli("login", "tavily");
		expect(login.exitCode).toBe(0);
		const store = await SqliteAuthCredentialStore.open(dbPath);
		try {
			expect(store.getApiKey("tavily", "https://api.tavily.com/search")).toBe("tvly-test-key");
			expect(store.getApiKey("tavily", "https://other.example")).toBeNull();
		} finally {
			store.close();
		}
		const status = await runCli("status");
		expect(status.stdout).toMatch(/tavily\s+\(api key\)/);
		expect(status.stdout).not.toContain("tvly-test-key");
		expect((await runCli("logout", "tavily")).exitCode).toBe(0);
		expect((await runCli("status")).stdout).not.toContain("tavily");
		expect((await runCli("logout", "tavily")).exitCode).not.toBe(0);
	});

	test("shows expiry and logs out a bound OAuth account without a destination", async () => {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		try {
			store.upsertAuthCredentialForProvider("openai-codex", {
				type: "oauth",
				origin: "https://chatgpt.com",
				access: "test-access",
				refresh: "test-refresh",
				expires: 1,
			});
		} finally {
			store.close();
		}
		const status = await runCli("status");
		expect(status.stdout).toMatch(/openai-codex\s+\(expired\)/);
		expect(status.stdout).not.toContain("test-access");
		expect((await runCli("logout", "openai-codex")).exitCode).toBe(0);
		expect((await runCli("status")).stdout).not.toContain("openai-codex");
	});

	test("disables the provider's credentials and reports success", async () => {
		const result = await runCli("logout", "anthropic");

		expect(result.stdout).toContain("Logged out from anthropic");
		expect(result.exitCode).toBe(0);
		expect(activeRows()).toBe(0);
	});

	test("exits non-zero without a success line when the disable write fails", async () => {
		const admin = new Database(dbPath);
		try {
			admin.run(
				"CREATE TRIGGER fail_disable BEFORE UPDATE OF disabled_cause ON auth_credentials WHEN NEW.disabled_cause IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disable rejected by test trigger'); END",
			);
		} finally {
			admin.close();
		}

		const result = await runCli("logout", "anthropic");

		expect(result.stdout).not.toContain("Logged out");
		expect(result.stderr).toContain("disable rejected by test trigger");
		expect(result.exitCode).not.toBe(0);
		expect(activeRows()).toBe(1);
	});
});
