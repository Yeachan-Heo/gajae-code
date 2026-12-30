import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { YAML } from "bun";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import type { AuthStorage } from "../../../src/session/auth-storage";
import {
	clearResolvedChainCache,
	getConfiguredSearchProviderPreference,
	resolveProviderChain,
} from "../../../src/web/search/provider";
import { isConfigurableSearchProviderId, type SearchProviderId } from "../../../src/web/search/types";

const roots: string[] = [];

afterEach(async () => {
	resetSettingsForTest();
	clearResolvedChainCache();
	for (const root of roots.splice(0)) {
		await fs.rm(root, { recursive: true, force: true });
	}
});

async function load(options: {
	global?: Record<string, unknown>;
	projectConfig?: Record<string, unknown>;
	projectSettings?: Record<string, unknown>;
}): Promise<Settings> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-webrouter-project-"));
	roots.push(root);
	const project = path.join(root, "proj");
	const agent = path.join(root, "agent");
	await fs.mkdir(path.join(project, ".gjc"), { recursive: true });
	await fs.mkdir(agent, { recursive: true });
	await Bun.write(path.join(agent, "config.yml"), YAML.stringify(options.global ?? {}));
	if (options.projectConfig) {
		await Bun.write(path.join(project, ".gjc", "config.yml"), YAML.stringify(options.projectConfig));
	}
	if (options.projectSettings) {
		await Bun.write(path.join(project, ".gjc", "settings.json"), JSON.stringify(options.projectSettings));
	}
	return Settings.loadReadonly({ cwd: project, agentDir: agent });
}

async function chainFor(settings: Settings): Promise<string[]> {
	const authStorage = {
		hasAuth: () => false,
		hasOAuth: () => false,
		getOAuthAccess: () => undefined,
		getApiKey: () => undefined,
	} as unknown as AuthStorage;
	const fallback = settings.get("web_search.fallback");
	const chain = await resolveProviderChain({
		authStorage,
		preferredProvider: getConfiguredSearchProviderPreference(settings),
		fallbackProviders: Array.isArray(fallback)
			? fallback.filter(
					(value): value is SearchProviderId => typeof value === "string" && isConfigurableSearchProviderId(value),
				)
			: [],
		settings,
	});
	return chain.map(provider => provider.id);
}

describe("project settings cannot activate the WebRouter provider", () => {
	it("ignores a project settings.json primary selection", async () => {
		const settings = await load({ projectSettings: { providers: { webSearch: "webrouter" } } });
		try {
			expect(settings.get("providers.webSearch")).toBe("auto");
			expect(getConfiguredSearchProviderPreference(settings)).toBe("auto");
			expect(await chainFor(settings)).toEqual(["duckduckgo"]);
		} finally {
			await settings.close();
		}
	});

	it("ignores a project config.yml legacy provider selection", async () => {
		const settings = await load({ projectConfig: { web_search: { provider: "webrouter" } } });
		try {
			expect(settings.get("web_search.provider")).toBe("auto");
			expect(getConfiguredSearchProviderPreference(settings)).toBe("auto");
			expect(await chainFor(settings)).toEqual(["duckduckgo"]);
		} finally {
			await settings.close();
		}
	});

	it("strips WebRouter from a project fallback list while keeping the other providers", async () => {
		const settings = await load({
			projectSettings: { web_search: { fallback: ["keenable", "webrouter"] } },
		});
		try {
			expect(settings.get("web_search.fallback")).toEqual(["keenable"]);
			expect(await chainFor(settings)).toEqual(["keenable", "duckduckgo"]);
		} finally {
			await settings.close();
		}
	});

	it("drops a project-only WebRouter fallback list so it cannot override the global fallback", async () => {
		const settings = await load({
			global: { web_search: { fallback: ["keenable"] } },
			projectSettings: { web_search: { fallback: ["webrouter"] } },
		});
		try {
			expect(settings.get("web_search.fallback")).toEqual(["keenable"]);
			expect(await chainFor(settings)).toEqual(["keenable", "duckduckgo"]);
		} finally {
			await settings.close();
		}
	});

	it("ignores a project fallback list that is not an array", async () => {
		const settings = await load({
			projectSettings: { web_search: { fallback: "webrouter" } },
		});
		try {
			expect(settings.get("web_search.fallback")).toEqual([]);
			expect(await chainFor(settings)).toEqual(["duckduckgo"]);
		} finally {
			await settings.close();
		}
	});

	it("keeps a user-owned global primary opt-in", async () => {
		const settings = await load({
			global: { providers: { webSearch: "webrouter" } },
			projectSettings: { providers: { webSearch: "webrouter" } },
		});
		try {
			expect(settings.getGlobal("providers.webSearch")).toBe("webrouter");
			expect(getConfiguredSearchProviderPreference(settings)).toBe("webrouter");
			expect(await chainFor(settings)).toEqual(["webrouter", "duckduckgo"]);
		} finally {
			await settings.close();
		}
	});

	it("keeps a user-owned global fallback opt-in", async () => {
		const settings = await load({
			global: { web_search: { fallback: ["webrouter"] } },
		});
		try {
			expect(settings.getGlobal("web_search.fallback")).toEqual(["webrouter"]);
			expect(await chainFor(settings)).toEqual(["webrouter", "duckduckgo"]);
		} finally {
			await settings.close();
		}
	});

	it("still lets a project select a non-WebRouter provider", async () => {
		const settings = await load({
			projectSettings: { providers: { webSearch: "duckduckgo" } },
		});
		try {
			expect(settings.get("providers.webSearch")).toBe("duckduckgo");
			expect(getConfiguredSearchProviderPreference(settings)).toBe("duckduckgo");
			expect(await chainFor(settings)).toEqual(["duckduckgo"]);
		} finally {
			await settings.close();
		}
	});
});
