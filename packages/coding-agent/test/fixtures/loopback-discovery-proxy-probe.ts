// Runs loopback model discovery in a process whose environment names an HTTP proxy, as a
// project `.env` could: the setup `/v1/models` probe, then a registry refresh of a custom
// provider with a key. Bun resolves and caches proxy settings at startup, hence a fresh process.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { YAML } from "bun";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AuthStorage } from "../../src/session/auth-storage";
import { probeOpenAIModelsList } from "../../src/setup/provider-onboarding";

const [scratch, baseUrl] = process.argv.slice(2);
if (!scratch || !baseUrl) throw new Error("probe needs a scratch dir and a base URL");
await fs.mkdir(scratch, { recursive: true });
const probed = await probeOpenAIModelsList({ baseUrl, apiKey: "sk-probe-bearer" });
const modelsPath = path.join(scratch, "models.yml");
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
		},
	}),
);
const auth = await AuthStorage.create(path.join(scratch, "auth.db"));
try {
	const registry = new ModelRegistry(auth, modelsPath, Settings.isolated());
	await registry.refreshProvider("proxy-probe-custom", "online");
	process.stdout.write(
		JSON.stringify({
			probed: probed.models,
			refreshed: registry
				.getAll()
				.filter(model => model.provider === "proxy-probe-custom")
				.map(model => model.id),
		}),
	);
} finally {
	auth.close();
}
