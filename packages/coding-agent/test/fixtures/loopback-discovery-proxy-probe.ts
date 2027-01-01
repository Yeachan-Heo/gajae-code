// Runs loopback model discovery in a process whose environment names an HTTP proxy, as a
// project `.env` could: the setup `/v1/models` probe, then registry refreshes of keyed loopback
// providers (a custom OpenAI-compatible one, llama.cpp, and a custom one addressed by a
// `*.localhost` name). Bun resolves and caches proxy settings at startup, hence a fresh process.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { YAML } from "bun";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AuthStorage } from "../../src/session/auth-storage";
import { probeOpenAIModelsList } from "../../src/setup/provider-onboarding";
import { widenLoopbackDiscoveryTimeouts } from "./loopback-discovery-timeout";

const [scratch, baseUrl, localhostBaseUrl] = process.argv.slice(2);
if (!scratch || !baseUrl || !localhostBaseUrl) throw new Error("probe needs a scratch dir and two base URLs");
widenLoopbackDiscoveryTimeouts();
await fs.mkdir(scratch, { recursive: true });
const probed = await probeOpenAIModelsList({ baseUrl, apiKey: "sk-probe-bearer" });
const modelsPath = path.join(scratch, "models.yml");
const PROVIDERS = ["proxy-probe-custom", "llama.cpp", "proxy-probe-localhost"] as const;
await Bun.write(
	modelsPath,
	YAML.stringify({
		providers: {
			"proxy-probe-custom": {
				baseUrl,
				api: "openai-completions",
				apiKey: "sk-refresh-bearer",
				discovery: { type: "openai-models-list" },
			},
			"llama.cpp": {
				baseUrl,
				api: "openai-responses",
				apiKey: "sk-llamacpp-bearer",
				discovery: { type: "llama.cpp" },
			},
			"proxy-probe-localhost": {
				baseUrl: localhostBaseUrl,
				api: "openai-completions",
				apiKey: "sk-localhost-bearer",
				discovery: { type: "openai-models-list" },
			},
		},
	}),
);
const auth = await AuthStorage.create(path.join(scratch, "auth.db"));
try {
	const registry = new ModelRegistry(auth, modelsPath, Settings.isolated());
	const refreshed: Record<string, string[]> = {};
	for (const provider of PROVIDERS) {
		await registry.refreshProvider(provider, "online");
		refreshed[provider] = registry
			.getAll()
			.filter(model => model.provider === provider)
			.map(model => model.id);
	}
	process.stdout.write(JSON.stringify({ probed: probed.models, refreshed }));
} finally {
	auth.close();
}
