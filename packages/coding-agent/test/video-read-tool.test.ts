import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { UserMessage, VideoReadMediaWireOutput, VideoReferenceContent } from "@gajae-code/ai";
import { TempDir } from "@gajae-code/utils/temp";
import { Settings } from "../src/config/settings";
import type { Theme } from "../src/modes/theme/theme";
import type { FileMentionMessage } from "../src/session/messages";
import type { ToolSession } from "../src/tools";
import { VideoReadTool, videoReadSchema } from "../src/tools/video-read";
import { createVideoReference } from "../src/utils/video";
import { prepareCodexVideo } from "../src/utils/video-read";

const hasMediaBinaries = Bun.which("ffmpeg") !== null && Bun.which("ffprobe") !== null;

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	styledSymbol: (_key: string, _color: string) => "●",
	format: { bracketLeft: "[", bracketRight: "]" },
	sep: { dot: "·" },
} as unknown as Theme;

function createSession(
	messages: readonly AgentMessage[],
	options?: { codexVideoFrames?: boolean; canReadAudio?: boolean },
): ToolSession {
	return {
		cwd: "/workspace",
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getVideoMessages: () => messages,
		...(options?.codexVideoFrames !== undefined
			? { useCodexVideoFrames: () => options.codexVideoFrames === true }
			: {}),
		...(options?.canReadAudio !== undefined ? { canReadAudio: () => options.canReadAudio === true } : {}),
	};
}

function createVideoUser(videoId: string, codexPreview?: VideoReferenceContent["codexPreview"]): UserMessage {
	return {
		role: "user",
		content: "",
		videoReferences: [
			{
				type: "video",
				videoId,
				mimeType: "video/mp4",
				sourcePath: `/secret/local/${videoId}.mp4`,
				...(codexPreview !== undefined ? { codexPreview } : {}),
			},
		],
		timestamp: 1,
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

	test("Codex reads require a Codex attachment and reject path and unsupported audio requests", async () => {
		const messages = [
			createVideoUser("native"),
			createVideoUser("clip", { durationSeconds: 4.25, width: 640, height: 360, frames: [] }),
		];
		const tool = new VideoReadTool(createSession(messages, { codexVideoFrames: true }));
		const invalid = await tool.execute("path", { action: "read", video_id: "/secret/local/clip.mp4" });
		expect(invalid.details?.diagnostic).toContain("Unknown video_id");
		expect(JSON.stringify(invalid)).not.toContain("/secret");
		const meta = await tool.execute("meta", { action: "metadata", video_id: "clip" });
		expect(meta.providerMetadata).toMatchObject({
			codex: true,
			type: "video_metadata",
			output: expect.stringContaining("Attach the file again"),
		});
		const audio = await tool.execute("audio", { action: "read", video_id: "clip", modalities: ["audio"] });
		expect(audio.details?.diagnostic).toContain("Audio is not available");
		expect(audio.details?.diagnostic).toContain("the sound was not included");
		const unsupported = new VideoReadTool(createSession(messages, { codexVideoFrames: true, canReadAudio: false }));
		const mixed = await unsupported.execute("mixed", {
			action: "read",
			video_id: "clip",
			modalities: ["frames", "audio"],
		});
		expect(mixed.details?.diagnostic).toContain("Audio is not available");
		expect(mixed.details?.diagnostic).toContain("the sound was not included");
		expect(JSON.stringify(mixed)).not.toContain("/secret");
		const missing = await tool.execute("missing", { action: "metadata", video_id: "native" });
		expect(missing.details?.diagnostic).toContain("no Codex preview");
		const native = new VideoReadTool(createSession(messages));
		const other = await native.execute("other", { action: "metadata", video_id: "clip" });
		expect(other.details?.diagnostic).toContain("cannot be used by native");
	});

	test.skipIf(!hasMediaBinaries)(
		"Codex reads support frames, audio-only, and mixed audio when audio input is allowed",
		async () => {
			using tmp = TempDir.createSync("@gjc-video-read-tool-test-");
			const clip = path.join(tmp.path(), "clip.mp4");
			const generated = Bun.spawnSync(
				[
					"ffmpeg",
					"-hide_banner",
					"-loglevel",
					"error",
					"-y",
					"-f",
					"lavfi",
					"-i",
					"testsrc=size=64x48:rate=5:duration=1",
					"-f",
					"lavfi",
					"-i",
					"sine=frequency=440:sample_rate=24000:duration=1",
					"-c:v",
					"mpeg4",
					"-q:v",
					"5",
					"-c:a",
					"aac",
					"-b:a",
					"64k",
					"-shortest",
					clip,
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			if (generated.exitCode !== 0) throw new Error("Failed to generate video fixture");
			const attached = await createVideoReference(clip);
			if (!attached) throw new Error("Failed to attach video fixture");
			const reference = await prepareCodexVideo(attached);
			if (typeof reference.codexPreview === "string") throw new Error(reference.codexPreview);
			const videoId = reference.videoId;
			const messages: AgentMessage[] = [{ role: "user", content: "", videoReferences: [reference], timestamp: 1 }];
			const tool = new VideoReadTool(createSession(messages, { codexVideoFrames: true, canReadAudio: true }));

			const metadata = await tool.execute("meta", { action: "metadata", video_id: videoId });
			expect(metadata.details).toMatchObject({ action: "metadata", videoId, hasAudio: true });
			expect(metadata.content[0]?.type === "text" ? metadata.content[0].text : "").toContain("audio");

			const framesOnly = await tool.execute("frames", {
				action: "read",
				video_id: videoId,
				start_seconds: 0,
				end_seconds: 0.5,
			});
			const framesOutput = framesOnly.providerMetadata.output as VideoReadMediaWireOutput;
			expect(framesOutput.frames?.length).toBe(1);
			expect(framesOutput.audio).toBeUndefined();
			expect(framesOnly.details).toEqual({
				action: "read",
				videoId,
				startSeconds: 0,
				endSeconds: 0.5,
				frameCount: 1,
				hasAudio: false,
			});

			const audioOnly = await tool.execute("audio-only", {
				action: "read",
				video_id: videoId,
				start_seconds: 0,
				end_seconds: 0.5,
				modalities: ["audio"],
			});
			const audioOutput = audioOnly.providerMetadata.output as VideoReadMediaWireOutput;
			expect(audioOutput.frames).toBeUndefined();
			expect(audioOutput.audio?.start_seconds).toBe(0);
			expect(audioOutput.audio?.audio_url.startsWith("data:audio/")).toBe(true);
			expect(audioOnly.details).toEqual({
				action: "read",
				videoId,
				startSeconds: 0,
				endSeconds: 0.5,
				frameCount: 0,
				hasAudio: true,
			});
			expect(audioOnly.content).toEqual([{ type: "text", text: `${videoId}: audio slice` }]);

			const mixed = await tool.execute("mixed", {
				action: "read",
				video_id: videoId,
				start_seconds: 0,
				end_seconds: 0.5,
				modalities: ["frames", "audio"],
			});
			const mixedOutput = mixed.providerMetadata.output as VideoReadMediaWireOutput;
			expect(mixedOutput.frames?.length).toBe(1);
			expect(mixedOutput.audio?.audio_url.startsWith("data:audio/")).toBe(true);
			expect(mixed.details).toEqual({
				action: "read",
				videoId,
				startSeconds: 0,
				endSeconds: 0.5,
				frameCount: 1,
				hasAudio: true,
			});
			expect(mixed.content[0]?.type === "text" ? mixed.content[0].text : "").toContain("audio slice");

			for (const { content, details } of [framesOnly, audioOnly, mixed]) {
				const displayed = JSON.stringify({ content, details });
				expect(displayed).not.toContain(tmp.path());
				expect(displayed).not.toMatch(/data:(image|audio)|base64/);
			}
		},
	);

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
