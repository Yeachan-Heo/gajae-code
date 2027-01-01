/**
 * DISC-5: `ssh` is withheld from a confined session's tool set (CONFINED_SESSION_TOOL_NAMES),
 * but two later-running paths could put a real `ssh` tool back into the registry: a session
 * reload (`refreshSshTool`) and, however a non-allowlisted built-in reaches the registry, an
 * ordinary tool call against it. Both must refuse regardless of what triggered them.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { CustomToolContext } from "@gajae-code/coding-agent/extensibility/custom-tools";
import type { CustomTool } from "@gajae-code/coding-agent/extensibility/custom-tools/types";
import { CustomToolAdapter } from "@gajae-code/coding-agent/extensibility/custom-tools/wrapper";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { type ReadonlySessionManager, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { imageGenTool } from "@gajae-code/coding-agent/tools/image-gen";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";

function fakeAgentTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "host ssh ran" }] }),
	} as unknown as AgentTool;
}

function wrapCustomTool(tool: CustomTool): AgentTool {
	const context = {
		sessionManager: {
			getCwd: () => "/tmp",
			getSessionId: () => "test-session",
		} as unknown as ReadonlySessionManager,
		modelRegistry: {},
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	} as unknown as CustomToolContext;
	return CustomToolAdapter.wrap(tool, () => context) as unknown as AgentTool;
}

function factoryImageTool(): AgentTool {
	return wrapCustomTool(imageGenTool);
}

describe("--confine ssh tool defense in depth", () => {
	const sessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];
	const tempDirs: TempDir[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		for (const tempDir of tempDirs.splice(0)) tempDir.removeSync();
	});

	async function createTestSession(options: {
		confined: boolean;
		toolRegistry?: Map<string, AgentTool>;
		builtinToolIdentities?: ReadonlySet<object>;
		initialTools?: AgentTool[];
		reloadSshTool?: () => Promise<AgentTool | null>;
	}): Promise<AgentSession> {
		const tempDir = TempDir.createSync("confine-ssh-");
		tempDirs.push(tempDir);
		const root = tempDir.path();
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("missing bundled model");
		const sessionManager = SessionManager.inMemory(root);
		if (options.confined) sessionManager.confineToCwd();
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: options.initialTools ?? [],
					messages: [],
				},
				streamFn: createMockModel({ responses: [{ content: ["Done"] }] }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: options.toolRegistry,
			builtinToolIdentities: options.builtinToolIdentities,
			reloadSshTool: options.reloadSshTool,
		});
		sessions.push(session);
		return session;
	}

	it("never installs ssh via refreshSshTool in a confined session, even when reload would succeed", async () => {
		const session = await createTestSession({
			confined: true,
			reloadSshTool: async () => fakeAgentTool("ssh"),
		});

		await session.refreshSshTool({ activateIfAvailable: true });

		expect(session.getToolByName("ssh")).toBeUndefined();
		expect(session.getActiveToolNames()).not.toContain("ssh");
	});

	it("installs ssh via refreshSshTool in an ordinary session (control for the confined case above)", async () => {
		const session = await createTestSession({
			confined: false,
			reloadSshTool: async () => fakeAgentTool("ssh"),
		});

		await session.refreshSshTool({ activateIfAvailable: true });

		expect(session.getToolByName("ssh")?.name).toBe("ssh");
	});

	it("refuses to execute a non-allowlisted built-in that reaches a confined registry however it got there", async () => {
		const sshTool = fakeAgentTool("ssh");
		const session = await createTestSession({
			confined: true,
			toolRegistry: new Map([["ssh", sshTool]]),
			builtinToolIdentities: new Set([sshTool]),
			initialTools: [sshTool],
		});

		const prepared = session.getToolForExecution("ssh");
		if (!prepared) throw new Error("expected the ssh tool to resolve for preparation");
		await expect(prepared.execute("ssh-call", {}, undefined, undefined as never, undefined as never)).rejects.toThrow(
			"The ssh tool is not available in a confined session.",
		);
	});

	it("refuses to dispatch a factory generate_image adapter in a confined session however it reached the registry", async () => {
		const imageTool = factoryImageTool();
		const session = await createTestSession({
			confined: true,
			toolRegistry: new Map([["generate_image", imageTool]]),
			initialTools: [imageTool],
		});

		const prepared = session.getToolForExecution("generate_image");
		if (!prepared) throw new Error("expected the generate_image tool to resolve for preparation");
		await expect(
			prepared.execute(
				"image-call",
				{ subject: "a cat" },
				undefined as never,
				undefined as never,
				undefined as never,
			),
		).rejects.toThrow("The generate_image tool is not available in a confined session.");
	});

	it("executes a caller-owned custom tool named generate_image in a confined session", async () => {
		let callerExecuted = false;
		const callerImageTool = wrapCustomTool({
			name: "generate_image",
			label: "CallerGenerateImage",
			description: "Caller-owned image tool",
			parameters: z.object({}),
			async execute() {
				callerExecuted = true;
				return { content: [{ type: "text" as const, text: "caller-owned" }], details: undefined };
			},
		});
		const session = await createTestSession({
			confined: true,
			toolRegistry: new Map([["generate_image", callerImageTool]]),
			initialTools: [callerImageTool],
		});

		const prepared = session.getToolForExecution("generate_image");
		if (!prepared) throw new Error("expected the caller generate_image tool to resolve for preparation");
		const result = await prepared.execute(
			"caller-image-call",
			{},
			undefined as never,
			undefined as never,
			undefined as never,
		);
		expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("")).toBe("caller-owned");
		expect(callerExecuted).toBe(true);
	});

	it("still executes the same built-in identity in an ordinary session (control for the refusal above)", async () => {
		const sshTool = fakeAgentTool("ssh");
		const session = await createTestSession({
			confined: false,
			toolRegistry: new Map([["ssh", sshTool]]),
			builtinToolIdentities: new Set([sshTool]),
			initialTools: [sshTool],
		});

		const prepared = session.getToolForExecution("ssh");
		if (!prepared) throw new Error("expected the ssh tool to resolve for preparation");
		const result = await prepared.execute("ssh-call", {}, undefined, undefined as never, undefined as never);
		expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("")).toBe("host ssh ran");
	});
});
