import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	AuthStorage,
	SqliteAuthCredentialStore,
	startAuthBroker,
} from "@gajae-code/ai";
import { getAgentDbPath, setAgentDir } from "@gajae-code/utils";
import { runAuthBrokerCommand } from "../src/cli/auth-broker-cli";

const ENV_KEYS = [
	"GJC_AUTH_BROKER_URL",
	"GJC_AUTH_BROKER_TOKEN",
	"GJC_CODING_AGENT_DIR",
	"VLLM_API_KEY",
	"VLLM_BASE_URL",
	"SGLANG_API_KEY",
	"SGLANG_BASE_URL",
] as const;
const savedEnv = new Map<string, string | undefined>();

describe("auth-broker migrate local-inference isolation", () => {
	let agentDir = "";
	let brokerDir = "";
	let brokerStore: SqliteAuthCredentialStore | undefined;
	let brokerStorage: AuthStorage | undefined;
	let handle: AuthBrokerServerHandle | undefined;
	const token = "migration-bearer";

	beforeEach(async () => {
		for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
		for (const key of ENV_KEYS) delete process.env[key];
		process.exitCode = 0;
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-migrate-agent-"));
		brokerDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-migrate-broker-"));
		setAgentDir(agentDir);
		brokerStore = await SqliteAuthCredentialStore.open(path.join(brokerDir, "agent.db"));
		brokerStorage = new AuthStorage(brokerStore);
		await brokerStorage.reload();
		handle = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			disableRefresher: true,
		});
		process.env.GJC_AUTH_BROKER_URL = handle.url;
		process.env.GJC_AUTH_BROKER_TOKEN = token;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.exitCode = 0;
		await handle?.close();
		brokerStorage?.close();
		brokerStore?.close();
		await fs.rm(agentDir, { recursive: true, force: true });
		await fs.rm(brokerDir, { recursive: true, force: true });
		for (const key of ENV_KEYS) {
			const value = savedEnv.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		savedEnv.clear();
	});

	test("skips unbound env keys and loopback local SQLite keys instead of uploading them", async () => {
		using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const localStore = await SqliteAuthCredentialStore.open(getAgentDbPath());
		try {
			localStore.upsertAuthCredentialForProvider("sglang", {
				type: "api_key",
				key: "local-loopback-sglang",
				origin: "http://127.0.0.1:30000",
			});
		} finally {
			localStore.close();
		}
		process.env.VLLM_API_KEY = "env-vllm-secret";

		await runAuthBrokerCommand({ action: "migrate", flags: { fromLocal: true, includeEnv: true, json: true } });

		expect(brokerStore!.listAuthCredentials("vllm")).toEqual([]);
		expect(brokerStore!.listAuthCredentials("sglang")).toEqual([]);
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("expected snapshot");
		expect(
			snapshot.snapshot.credentials.some(entry => entry.provider === "vllm" || entry.provider === "sglang"),
		).toBe(false);
	});

	test("binds a vLLM env key to its configured non-loopback endpoint origin", async () => {
		using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		process.env.VLLM_API_KEY = "env-vllm-remote";
		process.env.VLLM_BASE_URL = "https://models.example.test/v1";

		await runAuthBrokerCommand({ action: "migrate", flags: { fromLocal: true, includeEnv: true, json: true } });

		expect(brokerStore!.listAuthCredentials("vllm")[0]?.credential).toEqual({
			type: "api_key",
			key: "env-vllm-remote",
			origin: "https://models.example.test",
		});
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("expected snapshot");
		expect(snapshot.snapshot.credentials.find(entry => entry.provider === "vllm")?.credential).toEqual({
			type: "api_key",
			key: "env-vllm-remote",
			origin: "https://models.example.test",
		});
	});

	test("prefers configured models.yml endpoint over a conflicting remote env URL and skips the loopback key", async () => {
		using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		await Bun.write(
			path.join(agentDir, "models.yml"),
			["providers:", "  vllm:", "    baseUrl: http://127.0.0.1:8000/v1", ""].join("\n"),
		);
		process.env.VLLM_API_KEY = "env-vllm-configured-loopback";
		process.env.VLLM_BASE_URL = "https://remote.example/v1";

		await runAuthBrokerCommand({ action: "migrate", flags: { fromLocal: true, includeEnv: true, json: true } });

		expect(brokerStore!.listAuthCredentials("vllm")).toEqual([]);
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("expected snapshot");
		expect(snapshot.snapshot.credentials.some(entry => entry.provider === "vllm")).toBe(false);
	});

	test("prefers configured remote models.yml endpoint over a conflicting loopback env URL and uploads the key", async () => {
		using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		await Bun.write(
			path.join(agentDir, "models.yml"),
			["providers:", "  vllm:", "    baseUrl: https://configured.example.test/v1", ""].join("\n"),
		);
		process.env.VLLM_API_KEY = "env-vllm-configured-remote";
		process.env.VLLM_BASE_URL = "http://127.0.0.1:8000/v1";

		await runAuthBrokerCommand({ action: "migrate", flags: { fromLocal: true, includeEnv: true, json: true } });

		expect(brokerStore!.listAuthCredentials("vllm")[0]?.credential).toEqual({
			type: "api_key",
			key: "env-vllm-configured-remote",
			origin: "https://configured.example.test",
		});
	});
});
