import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage, getBundledModel } from "@gajae-code/ai/core";
import { getAgentDbPath, TempDir } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import type { ParentCapabilityGrant } from "../src/sdk/broker/parent-capability";
import * as parentCapability from "../src/sdk/broker/parent-capability";
import {
	credentialStoreFingerprint,
	InheritedContextGate,
	inheritedContextFrame,
	openRuntimeAuth,
	sealRuntimeAuth,
} from "../src/sdk/inherited-context";
import { createLifecycleAgentSession } from "../src/sdk/lifecycle-session";
import { getSecureLocalAuthority } from "../src/sdk/secure-local-authority";
import type { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { resolveStartupAuthConfig } from "../src/session/startup-auth-config";

const modelId = "anthropic/claude-sonnet-4-5";
const bundledModel = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!bundledModel) throw new Error("Expected bundled test model");

test("a runtime-auth-only hosted child keeps descendant enrollment until authenticated context install", async () => {
	using temp = TempDir.createSync("@gjc-hosted-parent-enrollment-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const settings = Settings.isolated({ "compaction.enabled": false });
	const key = await getSecureLocalAuthority(agentDir);
	const binding = {
		childId: "child-hosted-enrollment",
		leaseId: "lease-hosted-enrollment",
		grantEpoch: "grant-hosted-enrollment",
	};
	const gate = new InheritedContextGate(key, { ...binding, enableMcpAutoload: true }, agentDir, modelId);
	const grants: ParentCapabilityGrant[] = [];
	const createGrant = parentCapability.createParentCapabilityGrant;
	const grantSpy = spyOn(parentCapability, "createParentCapabilityGrant").mockImplementation(async (...args) => {
		const grant = await createGrant(...args);
		grants.push(grant);
		return grant;
	});
	let session: AgentSession | undefined;
	try {
		const created = await createLifecycleAgentSession({
			cwd,
			agentDir,
			settings,
			sessionManager: SessionManager.inMemory(cwd),
			modelId,
			model: bundledModel,
			toolNames: ["read", "write", "bash", "subsession"],
			inheritedContext: gate,
			allowPersistedChildren: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
		session = created.session;
		expect(grants).toHaveLength(1);
		const grant = grants[0]!;
		expect(() => grant.capability).not.toThrow();
		expect(session.getActiveToolNames()).toContain("subsession");

		const ownerSessionId = session.sessionManager.getSessionId();
		const challenge = (nonce: string) =>
			grant.verify({
				ownerSessionId,
				epoch: grant.epoch,
				capability: grant.capability,
				cwd,
				contextRequired: true,
				nonce: nonce.repeat(32),
			});
		expect(await challenge("a")).toMatchObject({ ok: false });

		const startup = await resolveStartupAuthConfig(agentDir);
		const sealed = sealRuntimeAuth(key, {
			kind: "api_key",
			provider: "anthropic",
			apiKey: "runtime-only-secret",
		});
		const context = {
			version: 1 as const,
			agentDir,
			auth: "runtime" as const,
			authStore: credentialStoreFingerprint(startup.credentialStoreIdentity),
			enableMcpAutoload: true,
			modelId,
			tools: ["read", "write", "bash"],
			mcpTools: {},
			readOnly: false,
			plan: false,
			rootSessionId: "root-session",
			depth: 1,
			runtimeAuth: sealed,
		};
		expect(gate.install(inheritedContextFrame(key, binding, context))).toBe(true);
		const installed = await challenge("b");
		expect(installed).toMatchObject({ ok: true });
		expect(installed.context?.auth).toBe("runtime");
		expect(installed.context?.runtimeAuth).toBeDefined();
		expect(openRuntimeAuth(key, installed.context!.runtimeAuth!)).toEqual({
			kind: "api_key",
			provider: "anthropic",
			apiKey: "runtime-only-secret",
		});
	} finally {
		grantSpy.mockRestore();
		await session?.dispose();
		await settings.close();
	}
});

test("refuses a command-backed selected credential row before exposing subsession", async () => {
	using temp = TempDir.createSync("@gjc-command-backed-parent-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const auth = await AuthStorage.create(getAgentDbPath(agentDir));
	let rowId: number;
	try {
		await auth.set("anthropic", { type: "api_key", key: "!printf command-backed-secret" });
		const row = auth.listCredentialInventory("anthropic").find(item => item.credentialKind === "api_key");
		if (!row) throw new Error("Expected stored command-backed API key row");
		rowId = row.id;
	} finally {
		auth.close();
	}
	const settings = Settings.isolated({ "compaction.enabled": false, "goal.enabled": false });
	let session: AgentSession | undefined;
	try {
		const created = await createLifecycleAgentSession({
			cwd,
			agentDir,
			settings,
			sessionManager: SessionManager.inMemory(cwd),
			modelId,
			model: bundledModel,
			credentialSelector: {
				provider: "anthropic",
				selector: { kind: "id", value: String(rowId) },
				raw: `id:${rowId}`,
			},
			toolNames: ["read", "write", "bash", "subsession"],
			allowPersistedChildren: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
		session = created.session;
		expect(session.getActiveToolNames()).not.toContain("subsession");
	} finally {
		await session?.dispose();
		await settings.close();
	}
});

test("a hosted child's descendant grant stays within its installed inherited tool allowlist", async () => {
	using temp = TempDir.createSync("@gjc-hosted-parent-allowlist-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const auth = await AuthStorage.create(getAgentDbPath(agentDir));
	await auth.set("anthropic", { type: "api_key", key: "persisted-hosted-parent" });
	const credentialRow = auth.listCredentialInventory("anthropic").find(item => item.credentialKind === "api_key");
	if (!credentialRow) throw new Error("Expected stored API key row");
	const credentialRowId = credentialRow.id;
	auth.close();
	const settings = Settings.isolated({ "compaction.enabled": false, "goal.enabled": false });
	const key = await getSecureLocalAuthority(agentDir);
	const binding = {
		childId: "child-hosted-allowlist",
		leaseId: "lease-hosted-allowlist",
		grantEpoch: "grant-hosted-allowlist",
	};
	const gate = new InheritedContextGate(
		key,
		{ ...binding, credentialRowId, enableMcpAutoload: true },
		agentDir,
		modelId,
	);
	const grants: ParentCapabilityGrant[] = [];
	const createGrant = parentCapability.createParentCapabilityGrant;
	const grantSpy = spyOn(parentCapability, "createParentCapabilityGrant").mockImplementation(async (...args) => {
		const grant = await createGrant(...args);
		grants.push(grant);
		return grant;
	});
	let session: AgentSession | undefined;
	try {
		const created = await createLifecycleAgentSession({
			cwd,
			agentDir,
			settings,
			sessionManager: SessionManager.inMemory(cwd),
			modelId,
			model: bundledModel,
			toolNames: ["read", "write", "bash", "subsession"],
			inheritedContext: gate,
			allowPersistedChildren: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
		session = created.session;
		expect(grants).toHaveLength(1);
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "write", "bash", "subsession"]));
		const startup = await resolveStartupAuthConfig(agentDir);
		const context = {
			version: 1 as const,
			agentDir,
			auth: "persisted" as const,
			authStore: credentialStoreFingerprint(startup.credentialStoreIdentity),
			credentialRowId,
			enableMcpAutoload: true,
			modelId,
			tools: ["read", "subsession"],
			mcpTools: {},
			readOnly: false,
			plan: false,
			rootSessionId: "root-session",
			depth: 1,
		};
		expect(gate.install(inheritedContextFrame(key, binding, context))).toBe(true);
		const answer = await grants[0]!.verify({
			ownerSessionId: session.sessionManager.getSessionId(),
			epoch: grants[0]!.epoch,
			capability: grants[0]!.capability,
			cwd,
			contextRequired: true,
			nonce: "d".repeat(32),
		});
		expect(answer).toMatchObject({ ok: true });
		expect(answer.context?.depth).toBe(1);
		expect(answer.context?.tools).toEqual(["read"]);
	} finally {
		grantSpy.mockRestore();
		await session?.dispose();
		await settings.close();
	}
});

test("a hosted child resolves its first model key from the sealed runtime API key over a command-backed row", async () => {
	using temp = TempDir.createSync("@gjc-hosted-runtime-auth-row-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const auth = await AuthStorage.create(getAgentDbPath(agentDir));
	await auth.set("anthropic", { type: "api_key", key: "!printf command-backed-secret" });
	auth.close();
	const settings = Settings.isolated({ "compaction.enabled": false });
	const key = await getSecureLocalAuthority(agentDir);
	const binding = {
		childId: "child-runtime-auth-row",
		leaseId: "lease-runtime-auth-row",
		grantEpoch: "grant-runtime-auth-row",
	};
	const gate = new InheritedContextGate(key, { ...binding, enableMcpAutoload: true }, agentDir, modelId);
	let session: AgentSession | undefined;
	try {
		const created = await createLifecycleAgentSession({
			cwd,
			agentDir,
			settings,
			sessionManager: SessionManager.inMemory(cwd),
			modelId,
			model: bundledModel,
			toolNames: ["read"],
			inheritedContext: gate,
			allowPersistedChildren: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
		session = created.session;
		const startup = await resolveStartupAuthConfig(agentDir);
		const sealed = sealRuntimeAuth(key, {
			kind: "api_key",
			provider: "anthropic",
			apiKey: "runtime-inherited-secret",
		});
		const context = {
			version: 1 as const,
			agentDir,
			auth: "runtime" as const,
			authStore: credentialStoreFingerprint(startup.credentialStoreIdentity),
			enableMcpAutoload: true,
			modelId,
			tools: ["read"],
			mcpTools: {},
			readOnly: false,
			plan: false,
			rootSessionId: "root-session",
			depth: 1,
			runtimeAuth: sealed,
		};
		expect(gate.install(inheritedContextFrame(key, binding, context))).toBe(true);
		const model = session.model;
		if (!model) throw new Error("Expected lifecycle session model");
		expect(await session.modelRegistry.getApiKey(model, session.credentialSessionId)).toBe(
			"runtime-inherited-secret",
		);
	} finally {
		await session?.dispose();
		await settings.close();
	}
});

test("an ACP parent grant delegates subsession in the signed allowlist for a depth-one child", async () => {
	using temp = TempDir.createSync("@gjc-acp-parent-allowlist-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const auth = await AuthStorage.create(getAgentDbPath(agentDir));
	await auth.set("anthropic", { type: "api_key", key: "persisted-acp-root" });
	auth.close();
	const settings = Settings.isolated({ "compaction.enabled": false });
	const grants: ParentCapabilityGrant[] = [];
	const createGrant = parentCapability.createParentCapabilityGrant;
	const grantSpy = spyOn(parentCapability, "createParentCapabilityGrant").mockImplementation(async (...args) => {
		const grant = await createGrant(...args);
		grants.push(grant);
		return grant;
	});
	let session: AgentSession | undefined;
	try {
		const created = await createLifecycleAgentSession({
			cwd,
			agentDir,
			settings,
			sessionManager: SessionManager.inMemory(cwd),
			model: bundledModel,
			parentSurface: "acp",
			allowPersistedChildren: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read", "write", "bash", "subsession"],
		});
		if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
		session = created.session;
		expect(grants).toHaveLength(1);
		const grant = grants[0]!;
		const answer = await grant.verify({
			ownerSessionId: session.sessionManager.getSessionId(),
			epoch: grant.epoch,
			capability: grant.capability,
			cwd,
			contextRequired: true,
			nonce: "c".repeat(32),
		});
		expect(answer).toMatchObject({ ok: true });
		expect(answer.context?.depth).toBe(0);
		expect(answer.context?.tools).toContain("subsession");
	} finally {
		grantSpy.mockRestore();
		await session?.dispose();
		await settings.close();
	}
});

test("a resumed hosted child with durable spawn provenance cannot enroll as an ACP root", async () => {
	using temp = TempDir.createSync("@gjc-acp-resumed-hosted-child-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const auth = await AuthStorage.create(getAgentDbPath(agentDir));
	await auth.set("anthropic", { type: "api_key", key: "persisted-acp-resumed-hosted" });
	auth.close();
	const settings = Settings.isolated({ "compaction.enabled": false });
	const manager = SessionManager.inMemory(cwd);
	const header = manager.getHeader();
	if (!header) throw new Error("Expected in-memory session header");
	header.spawnProvenance = {
		version: 1,
		relationId: "relation-resumed-hosted-child",
		parentSessionId: "root-session",
		rootSessionId: "root-session",
		childSessionId: manager.getSessionId(),
		createdAt: Date.now(),
		workspace: { cwd, worktreeRoot: null },
	};
	const grants: ParentCapabilityGrant[] = [];
	const createGrant = parentCapability.createParentCapabilityGrant;
	const grantSpy = spyOn(parentCapability, "createParentCapabilityGrant").mockImplementation(async (...args) => {
		const grant = await createGrant(...args);
		grants.push(grant);
		return grant;
	});
	let session: AgentSession | undefined;
	try {
		const created = await createLifecycleAgentSession({
			cwd,
			agentDir,
			settings,
			sessionManager: manager,
			model: bundledModel,
			parentSurface: "acp",
			allowPersistedChildren: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read", "write", "bash", "subsession"],
		});
		if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
		session = created.session;
		expect(grants).toHaveLength(0);
		expect(session.getActiveToolNames()).not.toContain("subsession");
	} finally {
		grantSpy.mockRestore();
		await session?.dispose();
		await settings.close();
	}
});

test("an ACP parent omits client-routed tools from the hosted child allowlist", async () => {
	using temp = TempDir.createSync("@gjc-acp-parent-client-routes-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const auth = await AuthStorage.create(getAgentDbPath(agentDir));
	await auth.set("anthropic", { type: "api_key", key: "persisted-acp-client-routes" });
	auth.close();
	const settings = Settings.isolated({ "compaction.enabled": false });
	const grants: ParentCapabilityGrant[] = [];
	const createGrant = parentCapability.createParentCapabilityGrant;
	const grantSpy = spyOn(parentCapability, "createParentCapabilityGrant").mockImplementation(async (...args) => {
		const grant = await createGrant(...args);
		grants.push(grant);
		return grant;
	});
	let session: AgentSession | undefined;
	try {
		const created = await createLifecycleAgentSession({
			cwd,
			agentDir,
			settings,
			sessionManager: SessionManager.inMemory(cwd),
			model: bundledModel,
			parentSurface: "acp",
			allowPersistedChildren: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read", "write", "bash", "subsession"],
		});
		if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
		session = created.session;
		expect(grants).toHaveLength(1);
		session.setClientBridge({
			capabilities: { readTextFile: true, writeTextFile: true, terminal: true },
			readTextFile: async () => "client-file",
			writeTextFile: async () => undefined,
		});
		const grant = grants[0]!;
		const answer = await grant.verify({
			ownerSessionId: session.sessionManager.getSessionId(),
			epoch: grant.epoch,
			capability: grant.capability,
			cwd,
			contextRequired: true,
			nonce: "e".repeat(32),
		});
		expect(answer).toMatchObject({ ok: true });
		expect(answer.context?.clientOnlyCapabilities).toEqual(
			expect.arrayContaining(["fs.readTextFile", "fs.writeTextFile", "terminal"]),
		);
		expect(answer.context?.tools).not.toContain("write");
		expect(answer.context?.tools).not.toContain("read");
		expect(answer.context?.tools).not.toContain("bash");
		expect(answer.context?.tools).toContain("subsession");
	} finally {
		grantSpy.mockRestore();
		await session?.dispose();
		await settings.close();
	}
});

test("subsession discovery guidance respects the discoverable tool allowlist", async () => {
	using temp = TempDir.createSync("@gjc-hosted-parent-discovery-allowlist-");
	const cwd = temp.path();
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	const auth = await AuthStorage.create(getAgentDbPath(agentDir));
	await auth.set("anthropic", { type: "api_key", key: "persisted-hosted-parent" });
	auth.close();

	for (const [allowlist, shouldGuide] of [
		[["read", "write"], false],
		[["read", "write", "subsession"], true],
	] as const) {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"goal.enabled": false,
			"tools.discoveryMode": "all",
		});
		let session: AgentSession | undefined;
		try {
			const created = await createLifecycleAgentSession({
				cwd,
				agentDir,
				settings,
				sessionManager: SessionManager.inMemory(cwd),
				modelId,
				model: bundledModel,
				parentSurface: "acp",
				allowPersistedChildren: true,
				discoverableToolAllowedNames: [...allowlist],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
			});
			if ("failure" in created) throw new Error(`Lifecycle construction failed: ${created.failure.message}`);
			session = created.session;
			expect(session.getActiveToolNames()).not.toContain("subsession");
			const promptText = session.systemPrompt.join("\n");
			if (shouldGuide) expect(promptText).toContain("discover `subsession`");
			else expect(promptText).not.toContain("discover `subsession`");
		} finally {
			await session?.dispose();
			await settings.close();
		}
	}
});
