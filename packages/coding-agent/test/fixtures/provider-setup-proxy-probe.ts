// Runs SDK provider setup in a process whose environment names an HTTP proxy, as a project
// `.env` could: provider.custom.add (pre-write probe + catalog refresh) and then
// provider.endpoint.set (catalog refresh) against loopback servers, each with a bearer.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { ModelRegistry } from "../../src/config/model-registry";
import { resolveConfigValue } from "../../src/config/resolve-config-value";
import { Settings } from "../../src/config/settings";
import { ProviderSetupControls } from "../../src/sdk/provider-setup-controls";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { widenLoopbackDiscoveryTimeouts } from "./loopback-discovery-timeout";

const [scratch, customBaseUrl, vllmBaseUrl] = process.argv.slice(2);
if (!scratch || !customBaseUrl || !vllmBaseUrl) throw new Error("probe needs a scratch dir and two base URLs");
widenLoopbackDiscoveryTimeouts();
await fs.mkdir(scratch, { recursive: true });
const auth = await AuthStorage.create(path.join(scratch, "auth.db"), { configValueResolver: resolveConfigValue });
const registry = new ModelRegistry(auth, path.join(scratch, "models.yml"), Settings.isolated());
const session = new AgentSession({
	agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
	sessionManager: SessionManager.inMemory(),
	settings: Settings.isolated(),
	modelRegistry: registry,
});
const controls = new ProviderSetupControls(session);
const ids = (provider: string) =>
	registry
		.getAll()
		.filter(model => model.provider === provider)
		.map(model => model.id);
try {
	const added = await controls.execute("provider.custom.add", {
		id: "proxy-probe-custom",
		compatibility: "openai",
		baseUrl: customBaseUrl,
		apiKey: "sk-custom-bearer",
		discover: true,
	});
	await auth.set("vllm", {
		type: "api_key",
		key: "sk-vllm-bearer",
		origin: new URL(vllmBaseUrl).origin,
	});
	const moved = await controls.execute("provider.endpoint.set", {
		provider: "vllm",
		values: { baseUrl: vllmBaseUrl },
		keepStoredKey: true,
	});
	process.stdout.write(JSON.stringify({ added, moved, custom: ids("proxy-probe-custom"), vllm: ids("vllm") }));
} finally {
	await controls.close();
	await session.dispose();
	auth.close();
}
