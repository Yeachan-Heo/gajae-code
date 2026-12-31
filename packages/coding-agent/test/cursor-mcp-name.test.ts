import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@gajae-code/agent-core";
import type { ToolResultProviderMetadata } from "@gajae-code/ai/core";
import { CursorExecHandlers } from "../src/cursor";
import { cursorMcpDispatchName } from "../src/cursor-mcp-name";

function fakeTool(name: string, calls: string[]): AgentTool {
	return {
		name,
		execute: async () => {
			calls.push(name);
			return { content: [{ type: "text", text: `${name} ran` }], details: {} };
		},
	} as unknown as AgentTool;
}

describe("cursorMcpDispatchName", () => {
	it("allows advertised session tools and refuses dedicated-channel names", () => {
		expect(cursorMcpDispatchName({ toolName: "eval" })).toBe("eval");
		expect(cursorMcpDispatchName({ toolName: "mcp__server_read" })).toBe("mcp__server_read");
		expect(cursorMcpDispatchName({ name: "edit" })).toBe("edit");
		expect(cursorMcpDispatchName({ toolName: "bash", name: "eval" })).toBeNull();
		expect(cursorMcpDispatchName({ toolName: "write" })).toBeNull();
		expect(cursorMcpDispatchName({ name: "delete" })).toBeNull();
		expect(cursorMcpDispatchName({ toolName: "todo_write" })).toBeNull();
		expect(cursorMcpDispatchName({})).toBeNull();
	});
});

describe("CursorExecHandlers.mcp", () => {
	it("runs eval from the MCP channel and does not run bash", async () => {
		const calls: string[] = [];
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map<string, AgentTool>([
				["eval", fakeTool("eval", calls)],
				["bash", fakeTool("bash", calls)],
			]),
		});
		const ran = await handlers.mcp({
			name: "eval",
			providerIdentifier: "pi-agent",
			toolName: "eval",
			toolCallId: "call-eval",
			args: {},
			rawArgs: {},
		});
		expect(ran.isError).toBe(false);
		expect(ran.toolName).toBe("eval");
		expect(calls).toEqual(["eval"]);

		const refused = await handlers.mcp({
			name: "bash",
			providerIdentifier: "pi-agent",
			toolName: "bash",
			toolCallId: "call-bash",
			args: {},
			rawArgs: {},
		});
		expect(refused.isError).toBe(true);
		expect(calls).toEqual(["eval"]);
	});

	it("suppresses in-flight frames when images.blockImages is enabled mid-tool", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let blocked = false;
		const providerMetadata: ToolResultProviderMetadata = {
			type: "video_read",
			execution: "client",
			codex: true,
			output: { frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,YQ==" }] },
		};
		const videoTool = {
			name: "video_read",
			execute: async () => {
				started.resolve();
				await release.promise;
				return {
					content: [
						{ type: "text", text: "1 sampled frame at 1.0s" },
						{ type: "image", data: "YQ==", mimeType: "image/jpeg" },
					],
					details: {},
					providerMetadata,
				};
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map<string, AgentTool>([["video_read", videoTool]]),
			imagesBlocked: () => blocked,
		});
		const pending = handlers.mcp({
			name: "video_read",
			providerIdentifier: "pi-agent",
			toolName: "video_read",
			toolCallId: "call-video",
			args: {},
			rawArgs: {},
		});
		await started.promise;
		blocked = true;
		release.resolve();
		const result = await pending;
		expect(result.isError).toBe(false);
		expect(result.providerMetadata).toBeUndefined();
		expect(result.content.some(item => item.type === "image")).toBe(false);
		expect(result.content).toEqual([
			{ type: "text", text: "1 sampled frame at 1.0s" },
			{ type: "text", text: "Image reading is disabled." },
		]);
	});

	it("keeps provider video metadata for sampled-frame projection when images remain enabled", async () => {
		const providerMetadata: ToolResultProviderMetadata = {
			type: "video_read",
			execution: "client",
			codex: true,
			output: { frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,YQ==" }] },
		};
		const videoTool = {
			name: "video_read",
			execute: async () => ({
				content: [{ type: "text", text: "1 sampled frame at 1.0s" }],
				details: {},
				providerMetadata,
			}),
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map<string, AgentTool>([["video_read", videoTool]]),
			imagesBlocked: () => false,
		});
		const result = await handlers.mcp({
			name: "video_read",
			providerIdentifier: "pi-agent",
			toolName: "video_read",
			toolCallId: "call-video",
			args: {},
			rawArgs: {},
		});
		expect(result.providerMetadata).toEqual(providerMetadata);
	});
});
