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
