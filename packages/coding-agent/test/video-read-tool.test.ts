import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { UserMessage } from "@gajae-code/ai";
import { Settings } from "../src/config/settings";
import type { Theme } from "../src/modes/theme/theme";
import type { FileMentionMessage } from "../src/session/messages";
import type { ToolSession } from "../src/tools";
import { VideoReadTool, videoReadSchema } from "../src/tools/video-read";

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	styledSymbol: (_key: string, _color: string) => "●",
	format: { bracketLeft: "[", bracketRight: "]" },
	sep: { dot: "·" },
} as unknown as Theme;

function createSession(messages: readonly AgentMessage[]): ToolSession {
	return {
		cwd: "/workspace",
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getVideoMessages: () => messages,
	};
}

function createVideoMessages(): AgentMessage[] {
	const user: UserMessage = {
		role: "user",
		content: "",
		videoReferences: [
			{
				type: "video",
				videoId: "vid-user",
				mimeType: "video/mp4",
				sourcePath: "/secret/local/clip.mp4",
			},
		],
		timestamp: 1,
	};
	const mention: FileMentionMessage = {
		role: "fileMention",
		files: [
			{
				path: "/workspace/clip.mov",
				content: "",
				video: {
					type: "video",
					videoId: "vid-file",
					mimeType: "video/quicktime",
					sourcePath: "/secret/local/clip.mov",
				},
			},
		],
		timestamp: 2,
	};
	return [user, mention];
}

describe("VideoReadTool", () => {
	test("rejects unknown and path-like video ids without exposing them", async () => {
		const tool = new VideoReadTool(createSession(createVideoMessages()));
		const diagnostic = "Unknown video_id. Only videos attached to this conversation can be read.";

		const metadata = await tool.execute("call-1", { action: "metadata", video_id: "/secret/local/clip.mp4" });
		expect(metadata.content).toEqual([{ type: "text", text: diagnostic }]);
		expect(metadata.details).toEqual({ action: "metadata", diagnostic });
		expect(metadata.providerMetadata).toEqual({
			type: "video_metadata",
			execution: "client",
			output: diagnostic,
		});
		const serializedMetadata = JSON.stringify(metadata);
		expect(serializedMetadata).not.toContain("/secret/local/clip.mp4");
		expect(serializedMetadata).not.toContain("vid-user");
		expect(serializedMetadata).not.toContain("vid-file");

		const read = await tool.execute("call-2", { action: "read", video_id: "missing-video-id" });
		expect(read.details).toEqual({ action: "read", diagnostic });
		expect(read.providerMetadata).toEqual({
			type: "video_read",
			execution: "client",
			output: diagnostic,
		});
		expect(JSON.stringify(read)).not.toContain("missing-video-id");

		const noMessagesTool = new VideoReadTool({ ...createSession([]), getVideoMessages: undefined });
		const missingCallback = await noMessagesTool.execute("call-3", {
			action: "metadata",
			video_id: "vid-user",
		});
		expect(missingCallback.details).toEqual({ action: "metadata", diagnostic });
		expect(JSON.stringify(missingCallback)).not.toContain("vid-user");
	});

	test("schema accepts nullable frame options and sizes", () => {
		expect(
			videoReadSchema.safeParse({
				action: "read",
				video_id: "vid-user",
				modalities: ["frames"],
				frames: null,
			}).success,
		).toBe(true);
		expect(
			videoReadSchema.safeParse({
				action: "read",
				video_id: "vid-user",
				start_seconds: 0,
				end_seconds: 1,
				modalities: ["frames"],
				frames: { fps: 2, crop: null, size: null },
			}).success,
		).toBe(true);
	});

	test("renderer shows only sanitized summaries", () => {
		const tool = new VideoReadTool(createSession([]));
		const options = { expanded: false, isPartial: false };

		const call = tool
			.renderCall(
				{
					action: "read",
					video_id: "/secret/local/clip.mp4\n\u001b[31m",
					start_seconds: 1,
					end_seconds: 2,
					modalities: ["frames"],
				},
				options,
				fakeTheme,
			)
			.render(120)
			.join("\n");
		expect(call).toContain("read");
		expect(call).toContain("1s");
		expect(call).not.toContain("/secret/local/clip.mp4");
		expect(call).not.toContain("\u001b");

		const rawResult = {
			content: [{ type: "text" as const, text: "data:image/jpeg;base64,RAWRAWRAW" }],
			details: { action: "read" as const, videoId: "vid-secret", frameCount: 1, hasAudio: true },
			providerMetadata: {
				type: "video_read" as const,
				execution: "client" as const,
				output: { frames: [{ timestamp_seconds: 0, image_url: "data:image/jpeg;base64,RAWRAWRAW" }] },
			},
		};
		const rendered = tool.renderResult(rawResult, options, fakeTheme).render(120).join("\n");
		expect(rendered).toContain("1 frame + audio slice");
		expect(rendered).not.toContain("data:");
		expect(rendered).not.toContain("vid-secret");
		expect(rendered).not.toContain("/secret");

		const diagnosticResult = {
			content: [
				{ type: "text" as const, text: "Unknown video_id. Only videos attached to this conversation can be read." },
			],
			details: {
				action: "metadata" as const,
				diagnostic: "Unknown video_id. Only videos attached to this conversation can be read.",
			},
		};
		const diagnosticRendered = tool.renderResult(diagnosticResult, options, fakeTheme).render(120).join("\n");
		expect(diagnosticRendered).toContain("Unknown video_id");
		expect(diagnosticRendered).not.toContain("/secret");
	});
});
