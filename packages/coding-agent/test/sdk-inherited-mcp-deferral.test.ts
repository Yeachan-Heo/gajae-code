import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AuthStorage, getBundledModel } from "@gajae-code/ai";
import { getAgentDbPath, setAgentDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { computeMCPImplementationIdentity } from "../src/runtime-mcp";
import { credentialStoreFingerprint, InheritedContextGate, inheritedContextFrame } from "../src/sdk/inherited-context";
import { createLifecycleAgentSession } from "../src/sdk/lifecycle-session";
import { SessionManager } from "../src/session/session-manager";
import { resolveStartupAuthConfig } from "../src/session/startup-auth-config";

const previousAgentDir = process.env.GJC_AGENT_DIR;

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.GJC_AGENT_DIR;
	else process.env.GJC_AGENT_DIR = previousAgentDir;
});

for (const authorized of [true, false]) {
	test(`hosted child ${authorized ? "connects only authorized" : "skips unauthorized"} project MCP servers after inherited context installation`, async () => {
		const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "gjc-inherited-mcp-"));
		const projectDir = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(projectDir, ".gjc"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		setAgentDir(agentDir);
		process.env.GJC_AGENT_DIR = agentDir;
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model");
		const modelId = `${model.provider}/${model.id}`;
		const dbPath = getAgentDbPath(agentDir);
		const storage = await AuthStorage.create(dbPath);
		let rowId: number | undefined;
		try {
			await storage.set("anthropic", { type: "api_key", key: "fixture-key" });
			rowId = storage.listCredentialInventory("anthropic")[0]?.id;
		} finally {
			storage.close();
		}
		if (rowId === undefined) throw new Error("Expected persisted credential row");
		const startupAuth = await resolveStartupAuthConfig(agentDir);
		if (!startupAuth.credentialStoreIdentity) throw new Error("Expected credential store identity");

		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				requests++;
				return new Response("not found", { status: 404 });
			},
		});
		const url = `http://127.0.0.1:${server.port}/mcp`;
		const mcpConfig = { type: "http" as const, url };
		await fs.writeFile(
			path.join(projectDir, ".gjc", "mcp.json"),
			JSON.stringify({ mcpServers: { fixture: mcpConfig } }),
		);
		const key = "11".repeat(32);
		const binding = {
			childId: "child-01234567890",
			leaseId: "lease-01234567890",
			grantEpoch: "epoch-01234567890",
		};
		const gate = new InheritedContextGate(
			key,
			{ ...binding, credentialRowId: rowId, enableMcpAutoload: true },
			agentDir,
			modelId,
		);
		const sessionManager = SessionManager.inMemory(projectDir);
		// The bundled Grok extension registers an OAuth provider that asks the
		// bound persisted auth storage about another provider during model load.
		const originalRegister = ModelRegistry.prototype.registerProvider;
		const registerProvider = spyOn(ModelRegistry.prototype, "registerProvider").mockImplementation(function (
			this: ModelRegistry,
			name: string,
			...args: Parameters<ModelRegistry["registerProvider"]> extends [string, ...infer Rest] ? Rest : never
		) {
			if (name === "grok-build") return;
			return originalRegister.call(this, name, ...args);
		});
		let session: Awaited<ReturnType<typeof createLifecycleAgentSession>> | undefined;
		try {
			const created = await createLifecycleAgentSession({
				cwd: projectDir,
				agentDir,
				sessionManager,
				settings: Settings.isolated({}),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				toolNames: ["read"],
				modelId,
				inheritedContext: gate,
			});
			session = created;
			if (!("session" in created))
				throw new Error(`Session construction failed: ${JSON.stringify(created.failure)}`);
			expect(requests).toBe(0);
			expect(created.startDeferredMcpConfig).toBeDefined();
			const identity = computeMCPImplementationIdentity("fixture", mcpConfig);
			const installed = gate.install(
				inheritedContextFrame(key, binding, {
					version: 2,
					agentDir,
					auth: "persisted",
					authStore: credentialStoreFingerprint(startupAuth.credentialStoreIdentity),
					credentialRowId: rowId,
					enableMcpAutoload: true,
					modelId,
					tools: ["read"],
					mcpTools: authorized ? { mcp__fixture__hello: identity } : {},
					readOnly: false,
					plan: false,
					processExecution: true,
				}),
			);
			expect(installed).toBe(true);
			await created.startDeferredMcpConfig!();
			expect(requests > 0).toBe(authorized);
		} finally {
			if (session && "session" in session) await session.session.dispose();
			await sessionManager.close();
			server.stop(true);
			registerProvider.mockRestore();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);
}
