import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { AuthStorage, getBundledModel } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as z from "zod/v4";
import { Settings } from "../src/config/settings";
import {
	credentialStoreFingerprint,
	type InheritedContext,
	type InheritedContextBinding,
	InheritedContextGate,
	inheritedContextFrame,
} from "../src/sdk/inherited-context";
import { AgentSession } from "../src/session/agent-session";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temporary = trackTempDirs();
const key = "b".repeat(64);
const binding: InheritedContextBinding = {
	childId: "child-identity-123456",
	leaseId: "lease-identity-123456",
	grantEpoch: "grant-identity-123456",
};
const context: InheritedContext = {
	version: 1,
	agentDir: "/test/agent",
	auth: "persisted",
	authStore: credentialStoreFingerprint("persisted-store"),
	modelId: "anthropic/claude-sonnet-4-5",
	tools: ["read", "write", "bash"],
	readOnly: false,
	plan: false,
};
function gate() {
	const value = new InheritedContextGate(key, binding, context.agentDir, context.modelId);
	value.bindCredentialStore("persisted-store");
	return value;
}

describe("private inherited context", () => {
	it("denies turns and tools until an exact single-use child/lease/grant frame is installed", () => {
		const child = gate();
		expect(() => child.assertTurn()).toThrow("must be installed");
		expect(() => child.assertTool("read")).toThrow("must be installed");
		for (const field of ["childId", "leaseId", "grantEpoch"] as const) {
			const wrong = { ...binding, [field]: "foreign-identity-123456" };
			expect(child.install(inheritedContextFrame(key, wrong, context))).toBe(false);
		}
		const frame = inheritedContextFrame(key, binding, context);
		expect(child.install({ ...frame, signature: "c".repeat(64) })).toBe(false);
		expect(child.install({ ...frame, context: { ...context, apiKey: "secret-do-not-echo" } })).toBe(false);
		expect(
			child.install(
				inheritedContextFrame(key, binding, {
					...context,
					authStore: credentialStoreFingerprint("broker-ambient-store"),
				}),
			),
		).toBe(false);
		expect(child.install(frame)).toBe(true);
		expect(child.install(frame)).toBe(false);
		expect(() => child.assertTool("delete")).toThrow("prohibited");
		expect(child.installed).toBe(true);
	});

	it("a missing installation expires closed and cannot be revived by a delayed valid frame", async () => {
		const child = gate();
		expect(await child.awaitInstallation(0)).toBe(false);
		expect(child.install(inheritedContextFrame(key, binding, context))).toBe(false);
		expect(() => child.assertTurn()).toThrow("must be installed");
	});

	for (const restriction of ["readOnly", "plan"] as const) {
		it(`${restriction} blocks the first actual AgentSession tool dispatch, including nested execution`, async () => {
			const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-tools-"));
			const child = gate();
			let writes = 0;
			let reads = 0;
			const write: AgentTool = {
				name: "write",
				label: "write",
				description: "write fixture",
				parameters: z.object({}),
				execute: async () => {
					writes++;
					return { content: [{ type: "text", text: "wrote" }] };
				},
			};
			const read: AgentTool = {
				name: "read",
				label: "read",
				description: "read fixture",
				parameters: z.object({}),
				execute: async () => {
					reads++;
					return { content: [{ type: "text", text: "read" }] };
				},
			};
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [write, read], messages: [] },
				getApiKey: () => "test-key",
				convertToLlm,
				streamFn: () => new AssistantMessageEventStream(),
			});
			const session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({ "compaction.enabled": false }),
				inheritedContext: child,
				modelRegistry: {
					withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
				} as never,
				toolRegistry: new Map([
					["write", write],
					["read", read],
				]),
			});
			try {
				await expect(session.prompt("pre-install seed")).rejects.toThrow("must be installed");
				expect(child.install(inheritedContextFrame(key, binding, { ...context, [restriction]: true }))).toBe(true);
				const nested = session.getToolForExecution("write")!;
				expect(() => nested.execute("nested", {}, undefined, undefined)).toThrow("inherited parent restrictions");
				const exposed = agent.state.tools.find(tool => tool.name === "write")!;
				expect(() => exposed.execute("first", {}, undefined, undefined)).toThrow("inherited parent restrictions");
				await session.getToolForExecution("read")!.execute("read", {}, undefined, undefined);
				expect(writes).toBe(0);
				expect(reads).toBe(1);
			} finally {
				await session.dispose();
			}
		});
	}

	it("persisted-only auth refuses runtime keys and selectors without exposing or falling back to ambient credentials", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-auth-"));
		const auth = await AuthStorage.create(path.join(root, "agent.db"));
		const previous = process.env.OPENAI_API_KEY;
		try {
			process.env.OPENAI_API_KEY = "broker-ambient-secret";
			auth.requirePersistedCredentials("openai");
			await expect(auth.getApiKey("openai")).rejects.toThrow("persisted auth login");
			await expect(auth.peekApiKey("openai")).rejects.toThrow("persisted auth login");
			await auth.set("openai", { type: "api_key", key: "persisted-parent-key" });
			expect(await auth.getApiKey("openai")).toBe("persisted-parent-key");
			auth.setRuntimeApiKey("openai", "runtime-secret-do-not-echo");
			let failure: unknown;
			try {
				await auth.getApiKey("openai");
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("persisted auth login");
			expect(String(failure)).not.toContain("runtime-secret-do-not-echo");
			expect(String(failure)).not.toContain("broker-ambient-secret");
			auth.removeRuntimeApiKey("openai");
			auth.setRuntimeCredentialSelector("openai", {
				kind: "id",
				value: String(auth.listCredentialInventory("openai")[0]!.id),
			});
			await expect(auth.getApiKey("openai")).rejects.toThrow("persisted auth login");
			auth.removeRuntimeCredentialSelector("openai");
			await expect(
				auth.getApiKey("openai", undefined, { preferredCredentialSelector: { kind: "id", value: "999" } }),
			).rejects.toThrow("without runtime selectors");
		} finally {
			auth.close();
			if (previous === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = previous;
		}
	});
});
