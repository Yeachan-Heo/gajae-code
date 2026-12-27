import { describe, expect, it } from "bun:test";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentTool } from "@gajae-code/agent-core/types";
import type { Context, SimpleStreamOptions, ToolResultMessage, ToolResultProviderMetadata } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import * as z from "zod/v4";
import { createUserMessage, identityConverter } from "./helpers";

const videoReadParameters = z.object({
	action: z.enum(["metadata", "read"]),
	video_id: z.string(),
});

type VideoReadParams = z.infer<typeof videoReadParameters>;

const providerMetadata: ToolResultProviderMetadata = {
	type: "video_read",
	execution: "client",
	output: {
		frames: [{ timestamp_seconds: 0, image_url: "data:image/jpeg;base64,FRAME_BYTES" }],
		audio: { start_seconds: 0, audio_url: "data:audio/wav;base64,AUDIO_BYTES" },
	},
};

function makeVideoReadTool(
	executions: VideoReadParams[],
): AgentTool<typeof videoReadParameters, Record<string, unknown>> {
	return {
		name: "video_read",
		label: "Video Read",
		description: "Inspect attached videos",
		parameters: videoReadParameters,
		intent: "omit",
		async execute(_toolCallId, params) {
			executions.push(params);
			return {
				content: [{ type: "text", text: "1 frame + audio slice" }],
				details: { action: params.action, videoId: params.video_id, frameCount: 1, hasAudio: true },
				providerMetadata,
			};
		},
	};
}

function makeNativeToolResponse() {
	return async (_context: Context, options?: SimpleStreamOptions) => {
		await options?.onPayload?.(
			{ tools: [{ type: "video_read", execution: "client" }] },
			undefined,
			options.attemptScope,
			options.signal,
		);
		return {
			content: [
				{
					type: "toolCall" as const,
					id: "tc-video-read",
					name: "video_read",
					arguments: { action: "read", video_id: "clip-1" },
				},
			],
		};
	};
}

async function runVideoTurn(
	executions: VideoReadParams[],
	configOverrides: Partial<AgentLoopConfig> = {},
): Promise<{ toolResults: ToolResultMessage[]; messageEndResults: ToolResultMessage[] }> {
	const mock = createMockModel({
		responses: [makeNativeToolResponse(), { content: ["done"] }],
	});
	const context: AgentContext = {
		systemPrompt: [""],
		messages: [],
		tools: [makeVideoReadTool(executions)],
	};
	const messageEndResults: ToolResultMessage[] = [];
	const stream = agentLoop(
		[createUserMessage("inspect the video")],
		context,
		{
			model: mock,
			convertToLlm: identityConverter,
			intentTracing: true,
			onPayload: payload => payload,
			...configOverrides,
		},
		undefined,
		mock.stream,
	);
	let toolResults: ToolResultMessage[] = [];
	for await (const event of stream) {
		if (event.type === "message_end" && event.message.role === "toolResult") {
			messageEndResults.push(event.message);
		}
		if (event.type === "turn_end") {
			toolResults = [...toolResults, ...event.toolResults];
		}
	}
	return { toolResults, messageEndResults };
}

describe("agentLoop video_read provider metadata", () => {
	it("preserves provider metadata on the completed tool result without moving media into content or details", async () => {
		const executions: VideoReadParams[] = [];
		const { toolResults, messageEndResults } = await runVideoTurn(executions);

		expect(executions).toEqual([{ action: "read", video_id: "clip-1" }]);
		expect(toolResults).toHaveLength(1);
		expect(messageEndResults).toHaveLength(1);
		for (const result of [toolResults[0]!, messageEndResults[0]!]) {
			expect(result.isError).toBe(false);
			expect(result.providerMetadata).toEqual(providerMetadata);
			expect(result.content).toEqual([{ type: "text", text: "1 frame + audio slice" }]);
			expect(result.details).toEqual({
				action: "read",
				videoId: "clip-1",
				frameCount: 1,
				hasAudio: true,
			});
			const serializedDetails = JSON.stringify(result.details);
			expect(serializedDetails).not.toContain("data:image");
			expect(serializedDetails).not.toContain("data:audio");
			expect(serializedDetails).not.toContain("base64");
		}
	});

	it("keeps provider metadata when afterToolCall only overrides content", async () => {
		const executions: VideoReadParams[] = [];
		const { toolResults } = await runVideoTurn(executions, {
			afterToolCall: ctx => ({
				content: [{ type: "text", text: "hook note" }, ...ctx.result.content],
			}),
		});

		expect(executions).toHaveLength(1);
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]?.providerMetadata).toEqual(providerMetadata);
		expect(toolResults[0]?.content).toEqual([
			{ type: "text", text: "hook note" },
			{ type: "text", text: "1 frame + audio slice" },
		]);
	});

	it("does not leak provider metadata when the call is blocked", async () => {
		const executions: VideoReadParams[] = [];
		const { toolResults, messageEndResults } = await runVideoTurn(executions, {
			beforeToolCall: () => ({ block: true, reason: "blocked by test hook" }),
		});

		expect(executions).toEqual([]);
		expect(toolResults).toHaveLength(1);
		expect(messageEndResults).toHaveLength(1);
		for (const result of [toolResults[0]!, messageEndResults[0]!]) {
			expect(result.isError).toBe(true);
			expect(result.providerMetadata).toBeUndefined();
			expect(result.content[0]).toMatchObject({ type: "text" });
			if (result.content[0]?.type === "text") {
				expect(result.content[0].text).toContain("blocked by test hook");
			}
		}
	});
});
