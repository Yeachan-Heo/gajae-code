import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthStorage,
	closeModelCache,
	getBundledModel,
	readModelCache,
	SqliteAuthCredentialStore,
	writeModelCache,
} from "@gajae-code/ai/core";
import { checkpointModelCacheFixture } from "../../ai/test/model-cache-fixture";
import { ModelRegistry } from "../src/config/model-registry";
import { cliModelMatchEvidence, resolveCliModel } from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";

const cli = path.resolve(import.meta.dir, "../src/cli.ts");
async function snapshot(root: string): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	for (const entry of await fs.readdir(root, { withFileTypes: true })) {
		const full = path.join(root, entry.name);
		if (entry.isDirectory()) {
			result[`${entry.name}/`] = "directory";
			for (const [name, value] of Object.entries(await snapshot(full))) result[`${entry.name}/${name}`] = value;
		} else result[entry.name] = Buffer.from(await Bun.file(full).bytes()).toString("base64");
	}
	return result;
}
async function run(home: string, args: string[], env: Record<string, string> = {}) {
	const child = Bun.spawn(
		[
			process.execPath,
			cli,
			"sdk",
			"model",
			"resolve",
			...args,
			"--json",
			"--agent-dir",
			path.join(home, "agent"),
			"--cwd",
			home,
		],
		{
			cwd: home,
			env: { PATH: process.env.PATH, HOME: home, TMPDIR: "/tmp", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...env },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(stderr).toBe("");
	return { code, value: JSON.parse(stdout) };
}
async function fixture(available: boolean, action: (home: string) => Promise<void>) {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "sdk-model-resolve-"));
	try {
		await fs.mkdir(path.join(home, "agent"));
		if (available) {
			const db = path.join(home, "agent/models.db");
			readModelCache("openai", 1000, Date.now, db);
			expect(closeModelCache(db)).toBe(true);
			checkpointModelCacheFixture(db);
		}
		await action(home);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
}

function seedLegacySettings(home: string, disabled: string[] = []) {
	const db = new Database(path.join(home, "agent/agent.db"));
	try {
		db.run("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		db.run("INSERT INTO settings VALUES ('disabledProviders', ?)", [JSON.stringify(disabled)]);
	} finally {
		db.close();
	}
}

test("legacy agent database policy is not read and an active journal does not affect preflight", async () => {
	await fixture(true, async home => {
		seedLegacySettings(home, ["openai"]);
		await Bun.write(
			path.join(home, "agent/models.yml"),
			"profiles:\n  direct:\n    required_providers: []\n    model_mapping:\n      default: openai/gpt-4o\n",
		);
		const args = ["--profile", "direct"];
		const before = await snapshot(home);
		const legacy = await run(home, args);
		expect(legacy.value.status).toBe("resolved");
		expect(legacy.value.availability).toBe("auth_unknown");
		expect(await snapshot(home)).toEqual(before);
		await Bun.write(path.join(home, "agent/agent.db-wal"), "active");
		const active = await snapshot(home);
		const activeResult = await run(home, args);
		expect(activeResult.value.status).toBe("resolved");
		expect(activeResult.value.availability).toBe("auth_unknown");
		expect(await snapshot(home)).toEqual(active);
		await Bun.write(path.join(home, "agent/config.yml"), "disabledProviders: []\n");
		const overridden = await snapshot(home);
		expect((await run(home, args)).value.availability).toBe("auth_unknown");
		expect(await snapshot(home)).toEqual(overridden);
	});
});

test("unknown required providers prevent resolution even with a valid pin", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.yml"),
			"profiles:\n  broken:\n    required_providers: [unknown-build-provider]\n    model_mapping:\n      default: openai/gpt-4o\n",
		);
		const before = await snapshot(home);
		for (const pin of [[], ["openai/gpt-4o"]]) {
			const { code, value } = await run(home, [...pin, "--profile", "broken"]);
			expect(code).toBe(0);
			expect(value.status).toBe("unverified");
			expect(value.reason).toBe("unknown_profile_provider");
			expect(value.message).toContain("required_providers");
			expect(value.model).toBeUndefined();
		}
		expect(await snapshot(home)).toEqual(before);
	});
});

test("canonical, alias, qualified and fuzzy selectors resolve without writing HOME", async () => {
	await fixture(false, async home => {
		const before = await snapshot(home);
		for (const selector of ["openai/gpt-4o", "gpt-4o", "sonnet", "gpt-4o-m"]) {
			const { code, value } = await run(home, [selector]);
			expect(code).toBe(0);
			expect(value.status).toBe("resolved");
			expect(value.cache_status).toBe("unavailable");
			expect(value.model).toEqual(expect.any(String));
			expect(value.provider).toEqual(expect.any(String));
			expect(value.candidates).toContainEqual({ provider: value.provider, model: value.model });
			if (selector === "openai/gpt-4o") {
				expect(value.availability).toBe("auth_unknown");
				expect(value.provider).toBe("openai");
				expect(value.model).toBe("gpt-4o");
				expect(value.fuzzy).toBe(false);
				expect(value.multiple).toBe(false);
			}
			if (selector === "gpt-4o-m") {
				expect(value.fuzzy).toBe(true);
				expect(value.multiple).toBe(true);
			}
		}
		expect(await snapshot(home)).toEqual(before);
	});
});
for (const available of [false, true])
	test(`unknown selector with cache available=${available}`, async () => {
		await fixture(available, async home => {
			const before = await snapshot(home);
			const { code, value } = await run(home, ["missing-provider/no-such-model"]);
			expect(code).toBe(available ? 1 : 0);
			if (available) {
				expect(value.schema).toBe("gjc.command-error");
				expect(value.error.code).toBe("unknown_selector");
			} else {
				expect(value.status).toBe("unverified");
				expect(value.reason).toBe("model_cache_unavailable");
				expect(value.message).toContain("cache");
			}
			expect(value.cache_status).toBe(available ? "available" : "unavailable");
			expect(await snapshot(home)).toEqual(before);
		});
	});

test("profiles use shared bindings, explicit models win, fallback stays unverified", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.yml"),
			`profiles:\n  single:\n    required_providers: []\n    model_mapping:\n      default: openai/gpt-4o\n  chain:\n    required_providers: []\n    model_mapping:\n      default: [openai/gpt-4o, anthropic/claude-sonnet-4-5]\n`,
		);
		const before = await snapshot(home);
		const builtin = await run(home, ["--profile", "codex-eco"]);
		expect(builtin.value.status).toBe("resolved");
		expect(builtin.value.provider).toBe("openai-codex");
		expect(builtin.value.model).toBe("gpt-6-luna");
		expect(builtin.value.thinking_level).toBe("low");
		const single = await run(home, ["--profile", "single"]);
		expect(single.code).toBe(0);
		expect(single.value.status).toBe("resolved");
		expect(single.value.model).toBe("gpt-4o");
		const explicit = await run(home, ["openai/gpt-4o-mini", "--profile", "chain"]);
		expect(explicit.value.status).toBe("resolved");
		expect(explicit.value.model).toBe("gpt-4o-mini");
		const chain = await run(home, ["--profile", "chain"]);
		expect(chain.code).toBe(0);
		expect(chain.value.status).toBe("unverified");
		expect(chain.value.reason).toBe("profile_default_chain");
		expect(chain.value.message).toContain("credential");
		const unknown = await run(home, ["--profile", "absent-profile"]);
		expect(unknown.code).toBe(1);
		expect(unknown.value.error.code).toBe("unknown_profile");
		expect(await snapshot(home)).toEqual(before);
	});
});

for (const mode of ["always", "fallback"])
	test(`qualified built-in defaults defer ${mode} proxy routing, unlike explicit pins and user defaults`, async () => {
		await fixture(true, async home => {
			seedLegacySettings(home);
			await Bun.write(
				path.join(home, "agent/config.yml"),
				`modelProfile:\n  proxyProvider: gateway\n  proxyMode: ${mode}\n`,
			);
			await Bun.write(
				path.join(home, "agent/models.yml"),
				"providers:\n  gateway:\n    baseUrl: http://127.0.0.1:1/v1\n    api: openai-completions\n    credential: store\n    models:\n      - id: gpt-6-luna\n        name: Luna\nprofiles:\n  direct:\n    required_providers: []\n    model_mapping:\n      default: openai-codex/gpt-6-luna\n",
			);
			const before = await snapshot(home);
			const args = ["--profile", "codex-eco"];
			const routed = await run(home, args);
			expect(routed.code).toBe(0);
			expect(routed.value.status).toBe("unverified");
			expect(routed.value.reason).toBe("profile_depends_on_credential_eligibility");
			expect(routed.value.availability).toBe("auth_unknown");
			expect(routed.value.provider).toBeUndefined();
			for (const direct of [
				["openai-codex/gpt-6-luna", ...args],
				["--profile", "direct"],
			]) {
				const result = await run(home, direct);
				expect(result.value.status).toBe("resolved");
				expect(result.value.provider).toBe("openai-codex");
			}
			expect(await snapshot(home)).toEqual(before);
		});
	});

test("profile alias eligibility is distinct from an explicit model pin", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.yml"),
			"profiles:\n  ambiguous:\n    required_providers: []\n    model_mapping:\n      default: gpt-4o\n",
		);
		const before = await snapshot(home);
		const args = ["--profile", "ambiguous"];
		const profile = await run(home, args);
		expect(profile.code, JSON.stringify(profile.value)).toBe(0);
		expect(profile.value.status).toBe("unverified");
		expect(profile.value.reason).toBe("profile_depends_on_credential_eligibility");
		expect(profile.value.multiple).toBe(true);
		expect(profile.value.provider).toBeUndefined();
		const pin = await run(home, ["openai/gpt-4o", ...args]);
		expect(pin.value.status).toBe("resolved");
		expect(pin.value.provider).toBe("openai");
		const missing = await run(home, ["missing/no-model", ...args]);
		expect(missing.value.error.code).toBe("unknown_selector");
		expect(await snapshot(home)).toEqual(before);
	});
});

test("legacy models.json is read without publishing models.yml", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.json"),
			JSON.stringify({
				profiles: { legacy: { required_providers: [], model_mapping: { default: "openai/gpt-4o" } } },
			}),
		);
		const before = await snapshot(home);
		const result = await run(home, ["--profile", "legacy"]);
		expect(result.value.status).toBe("resolved");
		expect(result.value.model).toBe("gpt-4o");
		expect(await snapshot(home)).toEqual(before);
	});
});

test("profile alternative providers are uncertain unless explicitly pinned", async () => {
	await fixture(true, async home => {
		const args = ["--profile", "mimo-medium"];
		const profile = await run(home, args);
		expect(profile.value.status).toBe("unverified");
		expect(profile.value.reason).toBe("profile_depends_on_credential_eligibility");
		expect(profile.value.provider).toBeUndefined();
		const pin = await run(home, ["xiaomi/mimo-v2.5-pro:medium", ...args]);
		expect(pin.value.status).toBe("resolved");
		expect(pin.value.provider).toBe("xiaomi");
	});
});

test("raw route IDs cannot satisfy a session pin, even with only one candidate", async () => {
	await fixture(true, async home => {
		const id = "openai/fixture-route:extended";
		const provider = (name: string) =>
			`  ${name}:\n    baseUrl: http://127.0.0.1:1/v1\n    api: openai-completions\n    credential: store\n    models:\n      - id: ${id}\n        name: Route\n`;
		const config = path.join(home, "agent/models.yml");
		await Bun.write(config, `providers:\n${provider("gateway")}`);
		const initial = await snapshot(home);
		const single = await run(home, [id]);
		expect(single.value.status).toBe("unverified");
		expect(single.value.reason).toBe("startup_pin_mismatch");
		expect(single.value.candidates).toEqual([{ provider: "gateway", model: id }]);
		expect(single.value.model).toBeUndefined();
		expect(await snapshot(home)).toEqual(initial);

		await Bun.write(config, `providers:\n${provider("gateway")}${provider("mirror")}`);
		seedLegacySettings(home);
		const before = await snapshot(home);
		const raw = await run(home, [id]);
		expect(raw.value.status).toBe("unverified");
		expect(raw.value.reason).toBe("ranking_depends_on_usage_history");
		expect(raw.value.fuzzy).toBe(false);
		expect(raw.value.multiple).toBe(true);
		for (const name of ["gateway", "mirror"]) {
			expect(raw.value.candidates).toContainEqual({ provider: name, model: id });
		}
		expect(raw.value.model).toBeUndefined();
		const qualified = await run(home, [`gateway/${id}:high`]);
		expect(qualified.value.status).toBe("resolved");
		expect(qualified.value.provider).toBe("gateway");
		expect(qualified.value.model).toBe(id);
		expect(await snapshot(home)).toEqual(before);
	});
});

test("same-provider fuzzy ranking defers to unobserved usage history", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.yml"),
			"providers:\n  gateway:\n    baseUrl: http://127.0.0.1:1/v1\n    api: openai-completions\n    credential: store\n    models:\n      - id: history-test-alpha\n        name: Alpha\n      - id: history-test-beta\n        name: Beta\n",
		);
		seedLegacySettings(home);
		const before = await snapshot(home);
		const result = await run(home, ["history-test"]);
		expect(result.value.status).toBe("unverified");
		expect(result.value.reason).toBe("ranking_depends_on_usage_history");
		expect(result.value.candidates).toHaveLength(2);
		expect(result.value.model).toBeUndefined();
		expect(await snapshot(home)).toEqual(before);
	});
});

for (const source of ["environment", "apiKey", "apiKeyEnv"])
	test(`empty snapshot cannot exclude dynamic discovery via ${source}`, async () => {
		await fixture(true, async home => {
			const env: Record<string, string> = {};
			if (source === "environment") env.OPENAI_API_KEY = "fixture-only";
			else {
				if (source === "apiKeyEnv") env.CUSTOM_OPENAI_KEY = "fixture-only";
				await Bun.write(
					path.join(home, "agent/models.yml"),
					`providers:\n  openai:\n    ${source}: ${source === "apiKeyEnv" ? "CUSTOM_OPENAI_KEY" : "fixture-only"}\n`,
				);
			}
			const before = await snapshot(home);
			const result = await run(home, ["openai/uncached-test-model"], env);
			expect(result.code).toBe(0);
			expect(result.value.cache_status).toBe("available");
			expect(result.value.status).toBe("unverified");
			expect(result.value.reason).toBe("incomplete_model_catalog");
			expect(result.value.message).toContain("discovery");
			expect(await snapshot(home)).toEqual(before);
		});
	});

for (const source of ["discovery", "broker"])
	test(`one loaded candidate does not exclude alternatives from ${source}`, async () => {
		await fixture(true, async home => {
			const id = "isolated-preflight-fixture";
			const providers = {
				fixed: {
					baseUrl: "http://127.0.0.1:1/v1",
					api: "openai-completions",
					credential: "store",
					models: [{ id, name: id }],
				},
				ollama:
					source === "discovery"
						? {
								baseUrl: "http://127.0.0.1:1",
								api: "openai-completions",
								auth: "none",
								discovery: { type: "ollama" },
							}
						: undefined,
			};
			const profiles = { isolated: { required_providers: [], model_mapping: { default: id } } };
			await Bun.write(path.join(home, "agent/models.yml"), JSON.stringify({ providers, profiles }));
			const env: Record<string, string> = {};
			if (source === "broker") env.GJC_AUTH_BROKER_URL = "http://127.0.0.1:1";
			const before = await snapshot(home);
			for (const args of [["--profile", "isolated"], [id]]) {
				const { value } = await run(home, args, env);
				expect(value.status).toBe("unverified");
				expect(value.candidates).toEqual([{ provider: "fixed", model: id }]);
				expect(value.provider).toBeUndefined();
			}
			expect((await run(home, [`fixed/${id}`], env)).value.status).toBe("resolved");
			expect(await snapshot(home)).toEqual(before);
		});
	});

test("a symlink cannot hide the model cache target's WAL", async () => {
	await fixture(true, async home => {
		const db = path.join(home, "agent/models.db");
		const target = path.join(home, "target.db");
		await fs.rename(db, target);
		await fs.symlink(target, db);
		await Bun.write(`${target}-wal`, "active wal");
		const before = await snapshot(home);
		const { value } = await run(home, ["missing/model"]);
		expect(value.cache_status).toBe("unavailable");
		expect(value.status).toBe("unverified");
		expect(await snapshot(home)).toEqual(before);
	});
});

test("active WAL and SHM remain byte-for-byte unchanged", async () => {
	await fixture(false, async home => {
		await Bun.write(path.join(home, "agent/models.db-wal"), "active wal");
		await Bun.write(path.join(home, "agent/models.db-shm"), "active shm");
		const before = await snapshot(home);
		expect((await run(home, ["missing/model"])).value.status).toBe("unverified");
		expect(await snapshot(home)).toEqual(before);
	});
});

test("invalid profile registry is unverified, never silently replaced by bundled models", async () => {
	await fixture(true, async home => {
		await Bun.write(path.join(home, "agent/models.yml"), "profiles: [invalid]\n");
		const before = await snapshot(home);
		const result = await run(home, ["openai/gpt-4o"]);
		expect(result.code).toBe(0);
		expect(result.value.status).toBe("unverified");
		expect(result.value.reason).toBe("registry_error");
		expect(result.value.message).toContain("registry");
		expect(await snapshot(home)).toEqual(before);
	});
});

test("help and usage retain public envelopes without writing HOME", async () => {
	await fixture(false, async home => {
		const before = await snapshot(home);
		const help = await run(home, ["--help"]);
		expect(help.code).toBe(0);
		expect(help.value.schema).toBe("gjc.command-help");
		const invalidHelp = await run(home, ["--help", "--help-page", "999999"]);
		expect(invalidHelp.code).toBe(2);
		expect(invalidHelp.value.schema).toBe("gjc.command-error");
		const usage = await run(home, []);
		expect(usage.code).toBe(2);
		expect(usage.value.schema).toBe("gjc.command-error");
		expect(await snapshot(home)).toEqual(before);
	});
});

for (const [label, prefix] of [
	["strict JSON", " \n"],
	["comment", "// ignored by JSONC\n"],
	["non-JSON whitespace", "\u00a0"],
] as const) {
	test(`legacy models.json follows startup parsing without migration: ${label}`, async () => {
		await fixture(true, async home => {
			const profiles = { legacy: { required_providers: [], model_mapping: { default: "openai/gpt-4o" } } };
			await Bun.write(path.join(home, "agent/models.json"), prefix + JSON.stringify({ profiles }));
			const before = await snapshot(home);
			const { code, value } = await run(home, ["--profile", "legacy"]);
			expect(code).toBe(0);
			if (label === "strict JSON") {
				expect(value.status).toBe("resolved");
				expect(value.model).toBe("gpt-4o");
			} else {
				expect(value.status).toBe("unverified");
				expect(value.message).toContain("registry");
				expect(value.model).toBeUndefined();
			}
			expect(await snapshot(home)).toEqual(before);
		});
	});
}

test.each([
	"gpt-4o",
	"sonnet",
	"gpt-4o-m",
	"openrouter/openai/gpt-4o:extended",
	"sonnet:high",
])("fresh HOME alias choice matches the session model resolver: %s", async selector => {
	await fixture(false, async home => {
		const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const agentDir = path.join(home, "agent");
		const settings = await Settings.loadReadonly({ agentDir, cwd: home });
		const registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), settings, {
			agentDir,
			automaticRefresh: false,
			readModelCache: () => null,
		});
		try {
			const expected = resolveCliModel({ cliModel: selector, modelRegistry: registry });
			expect(expected.model).toBeDefined();
			const before = await snapshot(home);
			const result = await run(home, [selector]);
			expect(await snapshot(home)).toEqual(before);
			expect(result.value.status).toBe("resolved");
			expect(result.value.provider).toBe(expected.model!.provider);
			expect(result.value.model).toBe(expected.model!.id);
			expect(result.value.candidates).toContainEqual({
				provider: expected.model!.provider,
				model: expected.model!.id,
			});
		} finally {
			await registry.dispose();
			auth.close();
		}
	});
});

test("thinking suffix does not duplicate an isolated model candidate", () => {
	const model = getBundledModel("openai", "gpt-4o")!;
	const isolated = { getAll: () => [model] };
	const evidence = cliModelMatchEvidence("gpt-4o:high", isolated, "preset-equivalent");
	expect(evidence.candidates).toEqual([{ provider: "openai", model: "gpt-4o" }]);
	expect(evidence.multiple).toBe(false);
});

test("a disabled provider remains semantically resolvable but is not configured for use", async () => {
	await fixture(true, async home => {
		await Bun.write(path.join(home, "agent/config.yml"), "disabledProviders: [openai]\n");
		const before = await snapshot(home);
		const { code, value } = await run(home, ["openai/gpt-4o"]);
		expect(code).toBe(0);
		expect(value.status).toBe("resolved");
		expect(value.provider).toBe("openai");
		expect(value.availability).toBe("provider_not_configured");
		expect(await snapshot(home)).toEqual(before);
	});
});

for (const source of ["local", "remote"])
	test(`${source} auth source defers cache misses and multi-provider ranking without opening credentials`, async () => {
		await fixture(true, async home => {
			if (source === "local") seedLegacySettings(home);
			else
				await Bun.write(
					path.join(home, "agent/config.yml"),
					"auth:\n  broker:\n    url: http://127.0.0.1:1\n    token: must-not-be-sent\n",
				);
			const db = path.join(home, "agent/models.db");
			const id = "credential-specific-discovery-only";
			const model = { ...getBundledModel("openai", "gpt-4o"), id, name: id };
			writeModelCache("openai", Date.now(), [model], true, "", db, [id], "different-credential-provenance");
			expect(closeModelCache(db)).toBe(true);
			checkpointModelCacheFixture(db);
			const before = await snapshot(home);
			const miss = await run(home, [`openai/${id}`]);
			expect(miss.code).toBe(0);
			expect(miss.value.cache_status).toBe("available");
			expect(miss.value.status).toBe("unverified");
			expect(miss.value.message).toContain("credentials");
			const result = await run(home, ["gpt-4o"]);
			expect(result.code).toBe(0);
			expect(result.value.status).toBe("unverified");
			expect(result.value.reason).toBe("ranking_depends_on_credential_provenance");
			expect(result.value.availability).toBe("auth_unknown");
			expect(result.value.candidates.length).toBeGreaterThan(1);
			const qualified = await run(home, ["openai/gpt-4o"]);
			expect(qualified.value.status).toBe("resolved");
			expect(qualified.value.model).toBe("gpt-4o");
			expect(qualified.value.availability).toBe("auth_unknown");
			expect(JSON.stringify([result.value, qualified.value])).not.toContain("must-not-be-sent");
			expect(await snapshot(home)).toEqual(before);
		});
	});
