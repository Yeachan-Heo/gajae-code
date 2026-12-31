import { expect, test } from "bun:test";
import type { ToolResultMessage } from "../src/types";
import { cursorMessages, mcpCallFor, turnEnded } from "./helpers/cursor-inline";

test("Cursor receives video_read frames in the inline tool result", async () => {
	const { exec } = mcpCallFor("video_read", "call_video");
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call_video",
		toolName: "video_read",
		content: [{ type: "text", text: "Read 2 frames" }],
		isError: false,
		timestamp: 1,
		providerMetadata: {
			type: "video_read",
			execution: "client",
			codex: true,
			output: {
				frames: [
					{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,QUFB" },
					{ timestamp_seconds: 1.5, image_url: "data:image/jpeg;base64,QkJC" },
				],
			},
		},
	};
	const { stream, mcpContent } = cursorMessages([exec, turnEnded], { execHandlers: { mcp: async () => result } });
	await stream.result();
	const images = mcpContent.filter(item => (item as { case: string }).case === "image") as Array<{
		value: { data: Uint8Array; mimeType: string };
	}>;
	expect(images.map(image => Buffer.from(image.value.data).toString())).toEqual(["AAA", "BBB"]);
	expect(images[0]?.value.mimeType).toBe("image/jpeg");
});
