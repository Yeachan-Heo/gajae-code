import { Database } from "bun:sqlite";
import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { closeModelCache, getBundledModel, readModelCache, writeModelCache } from "@gajae-code/ai/core";
import { logger } from "@gajae-code/utils";
import { checkpointModelCacheFixture } from "../../ai/test/model-cache-fixture";
import { Settings } from "../src/config/settings";
import {
	MODEL_SELECTOR_PREFLIGHT_API_VERSION,
	type ModelSelectorPreflightInput,
	resolveModelSelectorPreflight,
} from "../src/sdk";
import { AgentStorage } from "../src/session/agent-storage";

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

async function fixture(available: boolean, action: (home: string) => Promise<void>) {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "sdk-model-selector-preflight-"));
	try {
		const agentDir = path.join(home, "agent");
		await fs.mkdir(agentDir);
		if (available) {
			const db = path.join(agentDir, "models.db");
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

function input(home: string, options: Omit<ModelSelectorPreflightInput, "agentDir" | "cwd"> = {}) {
	return {
		agentDir: path.join(home, "agent"),
		cwd: home,
		...options,
	};
}

async function expectNoSessionState(home: string) {
	for (const root of [home, path.join(home, "agent")]) {
		const entries = await fs.readdir(root);
		expect(entries).not.toContain("sessions");
		expect(entries).not.toContain("sdk");
	}
}

test("public SDK preflight resolves qualified, bare, canonical, and alias selectors without mutation", async () => {
	expect(MODEL_SELECTOR_PREFLIGHT_API_VERSION).toBe(1);
	await fixture(true, async home => {
		const before = await snapshot(home);
		for (const [selector, expected] of [
			["openai/gpt-4o", { provider: "openai", model: "gpt-4o", fuzzy: false, multiple: false }],
			["gpt-4o", {}],
			["sonnet", {}],
			["gpt-4o-m", { fuzzy: true, multiple: true }],
		] as const) {
			const result = await resolveModelSelectorPreflight(input(home, { selector }));
			expect(result.apiVersion).toBe(1);
			expect(result.cacheStatus).toBe("available");
			expect(result.status).toBe("resolved");
			if (result.status !== "resolved") continue;
			if ("provider" in expected) expect(result.provider).toBe(expected.provider);
			if ("model" in expected) expect(result.model).toBe(expected.model);
			expect(result.availability).toBe("auth_unknown");
			if ("fuzzy" in expected) expect(result.fuzzy).toBe(expected.fuzzy);
			if ("multiple" in expected) expect(result.multiple).toBe(expected.multiple);
			expect(result.candidates.length).toBeGreaterThan(0);
			expect(result.candidates).toContainEqual({ provider: result.provider, model: result.model });
		}
		expect(await snapshot(home)).toEqual(before);
		await expectNoSessionState(home);
	});
});

test("profiles share session startup semantics and explicit selectors override profile defaults", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.yml"),
			`profiles:\n  single:\n    required_providers: []\n    model_mapping:\n      default: openai/gpt-4o\n  chain:\n    required_providers: []\n    model_mapping:\n      default: [openai/gpt-4o, anthropic/claude-sonnet-4-5]\n`,
		);
		const before = await snapshot(home);
		const builtin = await resolveModelSelectorPreflight(input(home, { profile: "codex-eco" }));
		expect(builtin.status).toBe("resolved");
		if (builtin.status === "resolved") {
			expect(builtin.profile).toBe("codex-eco");
			expect(builtin.provider).toBe("openai-codex");
			expect(builtin.model).toBe("gpt-6-luna");
			expect(builtin.thinkingLevel).toBe(ThinkingLevel.Low);
		}
		const single = await resolveModelSelectorPreflight(input(home, { profile: "single" }));
		expect(single.status).toBe("resolved");
		if (single.status === "resolved") expect(single.model).toBe("gpt-4o");
		const explicit = await resolveModelSelectorPreflight(
			input(home, { selector: "openai/gpt-4o-mini", profile: "chain" }),
		);
		expect(explicit.status).toBe("resolved");
		if (explicit.status === "resolved") expect(explicit.model).toBe("gpt-4o-mini");
		const chain = await resolveModelSelectorPreflight(input(home, { profile: "chain" }));
		expect(chain.status).toBe("unverified");
		if (chain.status === "unverified") {
			expect(chain.reason).toBe("profile_default_chain");
			expect(chain.message).toContain("credential");
		}
		const unknown = await resolveModelSelectorPreflight(input(home, { profile: "absent-profile" }));
		expect(unknown.status).toBe("rejected");
		if (unknown.status === "rejected") expect(unknown.error.code).toBe("unknown_profile");
		expect(await snapshot(home)).toEqual(before);
		await expectNoSessionState(home);
	});
});

test("unknown selectors distinguish an incomplete cache, complete rejection, and unobserved auth sources", async () => {
	await fixture(false, async home => {
		const before = await snapshot(home);
		const uncached = await resolveModelSelectorPreflight(input(home, { selector: "missing-provider/no-such-model" }));
		expect(uncached.status).toBe("unverified");
		if (uncached.status === "unverified") expect(uncached.reason).toBe("model_cache_unavailable");
		expect(await snapshot(home)).toEqual(before);
	});
	await fixture(true, async home => {
		const before = await snapshot(home);
		const missing = await resolveModelSelectorPreflight(input(home, { selector: "missing-provider/no-such-model" }));
		expect(missing.status).toBe("rejected");
		if (missing.status === "rejected") expect(missing.error.code).toBe("unknown_selector");
		expect(missing.cacheStatus).toBe("available");
		expect(await snapshot(home)).toEqual(before);

		seedLegacySettings(home);
		const beforeAuth = await snapshot(home);
		const unobserved = await resolveModelSelectorPreflight(
			input(home, { selector: "missing-provider/no-such-model" }),
		);
		expect(unobserved.status).toBe("unverified");
		if (unobserved.status === "unverified") expect(unobserved.reason).toBe("incomplete_model_catalog");
		expect(await snapshot(home)).toEqual(beforeAuth);
	});
});

test("unavailable credentials and disabled providers stay explicit without credential access", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/config.yml"),
			"auth:\n  broker:\n    url: http://127.0.0.1:1\n    token: must-not-be-sent\n",
		);
		const before = await snapshot(home);
		const bare = await resolveModelSelectorPreflight(input(home, { selector: "gpt-4o" }));
		expect(bare.status).toBe("unverified");
		if (bare.status === "unverified") {
			expect(bare.reason).toBe("ranking_depends_on_credential_provenance");
			expect(bare.availability).toBe("auth_unknown");
			expect(bare.candidates?.length).toBeGreaterThan(1);
		}
		const qualified = await resolveModelSelectorPreflight(input(home, { selector: "openai/gpt-4o" }));
		expect(qualified.status).toBe("resolved");
		if (qualified.status === "resolved") expect(qualified.availability).toBe("auth_unknown");
		expect(JSON.stringify([bare, qualified])).not.toContain("must-not-be-sent");
		expect(await snapshot(home)).toEqual(before);
	});
	await fixture(true, async home => {
		await Bun.write(path.join(home, "agent/config.yml"), "disabledProviders: [openai]\n");
		const before = await snapshot(home);
		const disabled = await resolveModelSelectorPreflight(input(home, { selector: "openai/gpt-4o" }));
		expect(disabled.status).toBe("resolved");
		if (disabled.status === "resolved") expect(disabled.availability).toBe("provider_not_configured");
		expect(await snapshot(home)).toEqual(before);
	});
});

test("invalid registries and credential-dependent profiles are unverified rather than silent fallbacks", async () => {
	await fixture(true, async home => {
		const originalLogDir = process.env.GJC_LOG_DIR;
		const logDir = path.join(home, "logs");
		process.env.GJC_LOG_DIR = logDir;
		await logger.close();
		try {
			await Bun.write(path.join(home, "agent/models.yml"), "profiles: [invalid]\n");
			const before = await snapshot(home);
			const broken = await resolveModelSelectorPreflight(input(home, { selector: "openai/gpt-4o" }));
			await logger.close();
			expect(broken.status).toBe("unverified");
			if (broken.status === "unverified") expect(broken.reason).toBe("registry_error");
			expect(await snapshot(home)).toEqual(before);
			await expect(fs.stat(logDir)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await logger.close();
			if (originalLogDir === undefined) delete process.env.GJC_LOG_DIR;
			else process.env.GJC_LOG_DIR = originalLogDir;
		}
	});
	await fixture(true, async home => {
		const before = await snapshot(home);
		const profile = await resolveModelSelectorPreflight(input(home, { profile: "mimo-medium" }));
		expect(profile.status).toBe("unverified");
		if (profile.status === "unverified") {
			expect(profile.reason).toBe("profile_depends_on_credential_eligibility");
			expect(profile.availability).toBe("auth_unknown");
			expect(profile.provider).toBeUndefined();
		}
		const pin = await resolveModelSelectorPreflight(
			input(home, { selector: "xiaomi/mimo-v2.5-pro:medium", profile: "mimo-medium" }),
		);
		expect(pin.status).toBe("resolved");
		if (pin.status === "resolved") expect(pin.provider).toBe("xiaomi");
		expect(await snapshot(home)).toEqual(before);
	});
});

test("aborting during an in-flight settings read returns cancelled", async () => {
	await fixture(true, async home => {
		const pending = Promise.withResolvers<Settings>();
		const started = Promise.withResolvers<void>();
		const spy = vi.spyOn(Settings, "loadReadonly").mockImplementation(() => {
			started.resolve();
			return pending.promise;
		});
		try {
			const controller = new AbortController();
			const resolution = resolveModelSelectorPreflight(
				input(home, { selector: "openai/gpt-4o", signal: controller.signal }),
			);
			await started.promise;
			controller.abort();
			const result = await Promise.race([resolution, Bun.sleep(2_000).then(() => "timeout" as const)]);
			expect(result).not.toBe("timeout");
			if (result !== "timeout" && result.status === "unverified") expect(result.reason).toBe("cancelled");
			if (result !== "timeout") expect(result.status).toBe("unverified");
		} finally {
			pending.resolve(Settings.isolated());
			spy.mockRestore();
		}
	});
});

test("legacy agent database disabled providers are ignored without opening agent.db", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.yml"),
			"profiles:\n  direct:\n    required_providers: []\n    model_mapping:\n      default: openai/gpt-4o\n",
		);
		seedLegacySettings(home, ["openai"]);
		const before = await snapshot(home);
		const openSpy = vi.spyOn(AgentStorage, "open");
		try {
			const result = await resolveModelSelectorPreflight(input(home, { profile: "direct" }));
			expect(result.status).toBe("resolved");
			if (result.status === "resolved") expect(result.availability).toBe("auth_unknown");
			expect(openSpy).not.toHaveBeenCalled();
		} finally {
			openSpy.mockRestore();
		}
		expect(await snapshot(home)).toEqual(before);
	});
});

test("pre-aborted cancellation and invalid input return stable results without writes", async () => {
	await fixture(true, async home => {
		await Bun.write(
			path.join(home, "agent/models.yml"),
			`providers:\n  gateway:\n    baseUrl: http://127.0.0.1:1/v1\n    api: openai-completions\n    credential: store\n    models:\n      - id: credential-only\n        name: Credential Only\n`,
		);
		const db = path.join(home, "agent/models.db");
		const model = { ...getBundledModel("openai", "gpt-4o")!, id: "credential-only", name: "Credential Only" };
		writeModelCache("gateway", Date.now(), [model], true, "", db, ["credential-only"], "other-provenance");
		expect(closeModelCache(db)).toBe(true);
		checkpointModelCacheFixture(db);
		seedLegacySettings(home);

		const before = await snapshot(home);
		const controller = new AbortController();
		controller.abort();
		const cancelled = await resolveModelSelectorPreflight(
			input(home, { selector: "openai/gpt-4o", signal: controller.signal }),
		);
		expect(cancelled.status).toBe("unverified");
		if (cancelled.status === "unverified") expect(cancelled.reason).toBe("cancelled");
		const missing = await resolveModelSelectorPreflight(input(home));
		expect(missing.status).toBe("rejected");
		if (missing.status === "rejected") expect(missing.error.code).toBe("invalid_request");
		const whitespace = await resolveModelSelectorPreflight(input(home, { selector: "   " }));
		expect(whitespace.status).toBe("rejected");
		const unverified = await resolveModelSelectorPreflight(input(home, { selector: "gateway/absent" }));
		expect(unverified.status).toBe("unverified");
		if (unverified.status === "unverified") {
			expect(unverified.reason).toBe("incomplete_model_catalog");
			expect(unverified.message).toContain("credentials");
		}
		expect(await snapshot(home)).toEqual(before);
		await expectNoSessionState(home);
	});
});
