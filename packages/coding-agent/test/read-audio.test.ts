import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AudioAttachment } from "@gajae-code/ai/core";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/tools";
import { ReadTool } from "../src/tools/read";
import type { AudioFileReference } from "../src/utils/audio";
import * as audioUtils from "../src/utils/audio";

const RAW_AUDIO_SENTINEL = "RAW_AUDIO_SENTINEL";

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-audio-")));
});

afterEach(async () => {
	await fs.rm(tempDir, { recursive: true, force: true });
});

function createSession(
	cwd: string,
	options: { canReadAudio?: boolean; settings?: Record<string, unknown>; filesystemRoot?: string } = {},
): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async (toolType: string) => ({
			id: `audio-${toolType}`,
			path: path.join(cwd, `audio-${toolType}.log`),
		}),
		settings: Settings.isolated({ "read.summarize.enabled": false, ...options.settings }),
		...(options.canReadAudio !== undefined ? { canReadAudio: () => options.canReadAudio === true } : {}),
		...(options.filesystemRoot !== undefined ? { filesystemRoot: options.filesystemRoot } : {}),
	} as unknown as ToolSession;
}

function textOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

async function writeAudioFile(name: string, bytes: string | Uint8Array = RAW_AUDIO_SENTINEL): Promise<string> {
	const filePath = path.join(tempDir, name);
	await Bun.write(filePath, bytes);
	return filePath;
}

describe("read tool audio files", () => {
	test("attaches an eligible local clip in providerMetadata only", async () => {
		const filePath = await writeAudioFile("voice.mp3");
		const canonicalPath = await fs.realpath(filePath);
		const reference: AudioFileReference = {
			sourcePath: canonicalPath,
			sourceIdentity: "identity-1",
			mimeType: "audio/mpeg",
		};
		const attachment: AudioAttachment = {
			audio_url: "data:audio/mpeg;base64,U0VDUkVU",
			durationSeconds: 2.5,
		};
		const createReference = spyOn(audioUtils, "createAudioReference").mockResolvedValue(reference);
		const prepare = spyOn(audioUtils, "prepareAudio").mockResolvedValue(attachment);
		try {
			const tool = new ReadTool(createSession(tempDir, { canReadAudio: true }));
			const signal = new AbortController().signal;

			const result = await tool.execute("read-audio-clip", { path: "voice.mp3:0.5-2.5" }, signal);

			expect(createReference).toHaveBeenCalledWith(filePath);
			expect(prepare).toHaveBeenCalledWith(reference, { signal, startSeconds: 0.5, endSeconds: 2.5 });
			expect(result.providerMetadata).toEqual({
				type: "audio_read",
				execution: "client",
				output: attachment,
			});
			const text = textOutput(result);
			expect(text).toContain("Audio attached: voice.mp3");
			expect(text).toContain("audio/mpeg");
			expect(text).toContain("clip 0.5s-2.5s");
			expect(text).not.toContain(RAW_AUDIO_SENTINEL);
			expect(text).not.toContain("U0VDUkVU");
			expect(JSON.stringify(result.content)).not.toContain("U0VDUkVU");
			expect(JSON.stringify(result.details)).not.toContain("U0VDUkVU");
		} finally {
			createReference.mockRestore();
			prepare.mockRestore();
		}
	});

	test("treats an audio-only webm as audio and accepts unit timestamp clips", async () => {
		const filePath = await writeAudioFile("voice.webm", Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]));
		const canonicalPath = await fs.realpath(filePath);
		const attachment: AudioAttachment = {
			audio_url: "data:audio/webm;base64,V0VCTQ==",
			durationSeconds: 45,
		};
		const probe = spyOn(audioUtils, "isAudioOnlyWebm").mockResolvedValue(true);
		const createReference = spyOn(audioUtils, "createAudioReference").mockImplementation(
			async (_file: string, options?: { mimeType?: string }) => ({
				sourcePath: canonicalPath,
				sourceIdentity: "identity-webm",
				mimeType: options?.mimeType ?? "audio/webm",
			}),
		);
		const prepare = spyOn(audioUtils, "prepareAudio").mockResolvedValue(attachment);
		try {
			const tool = new ReadTool(createSession(tempDir, { canReadAudio: true }));
			const signal = new AbortController().signal;

			const result = await tool.execute("read-audio-webm", { path: "voice.webm:1:30-2:15" }, signal);

			expect(probe).toHaveBeenCalledWith(filePath, signal);
			expect(createReference).toHaveBeenCalledWith(filePath, { mimeType: "audio/webm" });
			expect(prepare).toHaveBeenCalledWith(
				{ sourcePath: canonicalPath, sourceIdentity: "identity-webm", mimeType: "audio/webm" },
				{ signal, startSeconds: 90, endSeconds: 135 },
			);
			expect(result.providerMetadata).toEqual({
				type: "audio_read",
				execution: "client",
				output: attachment,
			});
			const text = textOutput(result);
			expect(text).toContain("Audio attached: voice.webm");
			expect(text).toContain("audio/webm");
			expect(text).toContain("clip 90s-135s");
			expect(text).not.toContain("V0VCTQ==");
			expect(JSON.stringify(result.details)).not.toContain("V0VCTQ==");
		} finally {
			probe.mockRestore();
			createReference.mockRestore();
			prepare.mockRestore();
		}
	});

	test("returns a safe summary without attaching audio when native audio is unavailable", async () => {
		await writeAudioFile("voice.mp3");
		const createReference = spyOn(audioUtils, "createAudioReference");
		const prepare = spyOn(audioUtils, "prepareAudio");
		try {
			const tool = new ReadTool(createSession(tempDir, { canReadAudio: false }));

			const result = await tool.execute("read-audio-unsupported", { path: "voice.mp3:0-2" });

			expect(createReference).not.toHaveBeenCalled();
			expect(prepare).not.toHaveBeenCalled();
			expect(result.providerMetadata).toBeUndefined();
			const text = textOutput(result);
			expect(text).toContain("audio not attached");
			expect(text).toContain("voice.mp3");
			expect(text).toContain("audio/mpeg");
			expect(text).toContain("clip 0s-2s");
			expect(text).not.toContain(RAW_AUDIO_SENTINEL);
			expect(JSON.stringify(result.content)).not.toContain(RAW_AUDIO_SENTINEL);
			expect(JSON.stringify(result.details)).not.toContain(RAW_AUDIO_SENTINEL);
		} finally {
			createReference.mockRestore();
			prepare.mockRestore();
		}
	});

	test("honors images.blockImages even if canReadAudio reports true", async () => {
		await writeAudioFile("voice.mp3");
		const createReference = spyOn(audioUtils, "createAudioReference");
		const prepare = spyOn(audioUtils, "prepareAudio");
		try {
			const tool = new ReadTool(
				createSession(tempDir, { canReadAudio: true, settings: { "images.blockImages": true } }),
			);

			const result = await tool.execute("read-audio-blocked", { path: "voice.mp3" });

			expect(createReference).not.toHaveBeenCalled();
			expect(prepare).not.toHaveBeenCalled();
			expect(result.providerMetadata).toBeUndefined();
			expect(textOutput(result)).toContain("audio not attached");
		} finally {
			createReference.mockRestore();
			prepare.mockRestore();
		}
	});

	test("returns the sanitized preparation diagnostic without providerMetadata", async () => {
		const filePath = await writeAudioFile("voice.mp3");
		const canonicalPath = await fs.realpath(filePath);
		const createReference = spyOn(audioUtils, "createAudioReference").mockResolvedValue({
			sourcePath: canonicalPath,
			sourceIdentity: "identity-1",
			mimeType: "audio/mpeg",
		});
		const prepare = spyOn(audioUtils, "prepareAudio").mockResolvedValue("Audio could not be decoded.");
		try {
			const tool = new ReadTool(createSession(tempDir, { canReadAudio: true }));

			const result = await tool.execute("read-audio-diagnostic", { path: "voice.mp3" });

			expect(prepare).toHaveBeenCalled();
			expect(result.providerMetadata).toBeUndefined();
			const text = textOutput(result);
			expect(text).toContain("audio not attached: Audio could not be decoded.");
			expect(text).toContain("voice.mp3");
			expect(text).not.toContain(RAW_AUDIO_SENTINEL);
		} finally {
			createReference.mockRestore();
			prepare.mockRestore();
		}
	});

	test("summarizes confined audio without reopening it by path", async () => {
		await writeAudioFile("voice.webm", "RAW_AUDIO_SENTINEL");
		const probe = spyOn(audioUtils, "isAudioOnlyWebm");
		const createReference = spyOn(audioUtils, "createAudioReference");
		const prepare = spyOn(audioUtils, "prepareAudio");
		try {
			const tool = new ReadTool(createSession(tempDir, { canReadAudio: true, filesystemRoot: tempDir }));

			const result = await tool.execute("read-audio-confined", { path: "voice.webm:0-2" });

			expect(probe).not.toHaveBeenCalled();
			expect(createReference).not.toHaveBeenCalled();
			expect(prepare).not.toHaveBeenCalled();
			expect(result.providerMetadata).toBeUndefined();
			const text = textOutput(result);
			expect(text).toContain("audio not attached");
			expect(text).toContain("voice.webm");
			expect(text).not.toContain(RAW_AUDIO_SENTINEL);
		} finally {
			probe.mockRestore();
			createReference.mockRestore();
			prepare.mockRestore();
		}
	});

	test("rejects malformed audio selectors without preparing the file", async () => {
		await writeAudioFile("voice.mp3");
		const createReference = spyOn(audioUtils, "createAudioReference");
		const prepare = spyOn(audioUtils, "prepareAudio");
		try {
			const tool = new ReadTool(createSession(tempDir, { canReadAudio: true }));

			await expect(tool.execute("read-audio-invalid", { path: "voice.mp3:2" })).rejects.toThrow(
				"Invalid selector ':2'",
			);
			expect(createReference).not.toHaveBeenCalled();
			expect(prepare).not.toHaveBeenCalled();
		} finally {
			createReference.mockRestore();
			prepare.mockRestore();
		}
	});
});
