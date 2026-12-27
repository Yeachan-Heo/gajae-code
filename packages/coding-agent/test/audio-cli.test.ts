import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@gajae-code/ai/core";
import type { Args } from "../src/cli/args";
import { processFileArguments } from "../src/cli/file-processor";
import { buildInitialMessage } from "../src/cli/initial-message";
import { runInteractiveMode, StartupUpdateOrchestrator } from "../src/main";
import type { InteractiveMode } from "../src/modes/interactive-mode";
import { runPrintMode } from "../src/modes/print-mode";
import type { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { WorkspaceConfinement } from "../src/tools/workspace-confine";
import type { AudioFileReference } from "../src/utils/audio";
import * as audioUtils from "../src/utils/audio";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-audio-cli-"));
	tempDirs.push(dir);
	return dir;
}

function createArgs(messages: string[] = []): Args {
	return { messages: [...messages], fileArgs: [] } as unknown as Args;
}

const audioBytes = () => new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]);
const webmBytes = () => new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
const pngBytes = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nS8AAAAASUVORK5CYII="),
	c => c.charCodeAt(0),
);

function makeAssistantMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

function createPrintTrackingSession(): {
	session: AgentSession;
	promptCalls: Array<{ text: string; options: Record<string, unknown> | undefined }>;
} {
	const manager = SessionManager.inMemory(import.meta.dir);
	const messages: unknown[] = [];
	const promptCalls: Array<{ text: string; options: Record<string, unknown> | undefined }> = [];
	const session = {
		configWarnings: [],
		state: { messages },
		sessionManager: {
			getHeader: () => undefined,
			getCwd: () => import.meta.dir,
			isFilesystemConfined: () => false,
			getLeafId: () => manager.getLeafId(),
			getBranch: () => manager.getBranch(),
			getEntry: (id: string) => manager.getEntry(id),
		},
		extensionRunner: undefined,
		setSlashCommands: () => {},
		subscribe: () => () => {},
		prompt: async (text: string, options?: Record<string, unknown>) => {
			promptCalls.push({ text, options });
			const assistant = makeAssistantMessage();
			manager.appendMessage(assistant);
			messages.push(assistant);
		},
		dispose: async () => {},
	} as unknown as AgentSession;
	return { session, promptCalls };
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("CLI audio @file processing", () => {
	it("attaches an escaped audio reference without reading audio bytes as text", async () => {
		const cwd = await createTempDir();
		const audioPath = path.join(cwd, "clip & take.mp3");
		await Bun.write(audioPath, audioBytes());

		const result = await processFileArguments([audioPath]);

		expect(result.audios).toHaveLength(1);
		expect(result.audios[0]).toMatchObject({
			mimeType: "audio/mpeg",
			sourcePath: await fs.realpath(audioPath),
		});
		expect(result.audios[0]?.sourceIdentity).toBeString();
		expect(result.text).toContain('name="clip &amp; take.mp3"');
		expect(result.text).toContain("(audio, audio/mpeg");
		expect(result.text).not.toContain(cwd);
		expect(result.videos).toEqual([]);
		expect(result.images).toEqual([]);
	});

	it("allows explicit audio paths outside the workspace", async () => {
		const outside = await createTempDir();
		const audioPath = path.join(outside, "outside.wav");
		await Bun.write(audioPath, audioBytes());

		const result = await processFileArguments([audioPath]);

		expect(result.audios).toHaveLength(1);
		expect(result.audios[0]?.mimeType).toMatch(/^audio\//);
	});

	it("handles mixed text, image, video, and audio inputs", async () => {
		const cwd = await createTempDir();
		const textPath = path.join(cwd, "notes.txt");
		const imagePath = path.join(cwd, "pixel.png");
		const videoPath = path.join(cwd, "clip.mp4");
		const audioPath = path.join(cwd, "voice.mp3");
		await Bun.write(textPath, "hello notes");
		await Bun.write(imagePath, pngBytes);
		await Bun.write(videoPath, webmBytes());
		await Bun.write(audioPath, audioBytes());

		const result = await processFileArguments([textPath, imagePath, videoPath, audioPath], {
			autoResizeImages: false,
		});

		expect(result.text).toContain("hello notes");
		expect(result.images).toHaveLength(1);
		expect(result.videos).toHaveLength(1);
		expect(result.videos[0]?.mimeType).toBe("video/mp4");
		expect(result.audios).toHaveLength(1);
		expect(result.audios[0]?.mimeType).toBe("audio/mpeg");
	});

	it("keeps fallback text with an escaped basename for an unsupported audio path", async () => {
		const cwd = await createTempDir();
		const fakePath = path.join(cwd, "clip & dir.mp3");
		await fs.mkdir(fakePath);

		const result = await processFileArguments([fakePath]);

		expect(result.audios).toEqual([]);
		expect(result.videos).toEqual([]);
		expect(result.text).toContain('name="clip &amp; dir.mp3"');
		expect(result.text).toContain("(audio not attached:");
		expect(result.text).not.toContain(cwd);
	});

	it("recognizes audio-only WebM as audio without attaching it as video", async () => {
		const cwd = await createTempDir();
		const webmPath = path.join(cwd, "voice.webm");
		await Bun.write(webmPath, webmBytes());
		const probe = spyOn(audioUtils, "isAudioOnlyWebm").mockResolvedValue(true);
		try {
			const result = await processFileArguments([webmPath]);

			expect(probe).toHaveBeenCalledWith(webmPath);
			expect(result.audios).toHaveLength(1);
			expect(result.audios[0]).toMatchObject({
				mimeType: "audio/webm",
				sourcePath: await fs.realpath(webmPath),
			});
			expect(result.videos).toEqual([]);
			expect(result.text).toContain("(audio, audio/webm");
			expect(result.text).not.toContain("(video");
		} finally {
			probe.mockRestore();
		}
	});

	it("fails closed for confined audio and WebM without probing or reopening", async () => {
		const dir = await createTempDir();
		const root = await fs.realpath(dir);
		const audioPath = path.join(root, "confined.mp3");
		const webmPath = path.join(root, "confined.webm");
		await Bun.write(audioPath, audioBytes());
		await Bun.write(webmPath, webmBytes());
		WorkspaceConfinement.forRoot(root);
		const probe = spyOn(audioUtils, "isAudioOnlyWebm").mockResolvedValue(true);
		const createReference = spyOn(audioUtils, "createAudioReference");
		try {
			const audio = await processFileArguments([audioPath]);
			expect(createReference).not.toHaveBeenCalled();
			expect(audio.audios).toEqual([]);
			expect(audio.text).toContain("(audio not attached:");
			expect(audio.text).toContain("confined.mp3");
			expect(audio.text).not.toContain(root);

			const webm = await processFileArguments([webmPath]);
			expect(probe).not.toHaveBeenCalled();
			expect(createReference).not.toHaveBeenCalled();
			expect(webm.audios).toEqual([]);
			expect(webm.videos).toEqual([]);
			expect(webm.text).toContain("(video not attached: video/webm");
			expect(webm.text).toContain("confined.webm");
			expect(webm.text).not.toContain(root);
		} finally {
			probe.mockRestore();
			createReference.mockRestore();
		}
	});
});

describe("buildInitialMessage with audios", () => {
	const audio: AudioFileReference = {
		sourcePath: "/tmp/clip.mp3",
		sourceIdentity: "identity-1",
		mimeType: "audio/mpeg",
	};
	const image: { type: "image"; data: string; mimeType: string } = {
		type: "image",
		data: "abc",
		mimeType: "image/png",
	};

	it("carries audios alongside images and text", () => {
		const parsed = createArgs(["prompt", "next"]);
		const result = buildInitialMessage({
			parsed,
			fileText: '<file name="clip.mp3">(audio, audio/mpeg, 12 B)</file>\n',
			fileImages: [image],
			fileAudios: [audio],
		});

		expect(result.initialMessage).toContain("clip.mp3");
		expect(result.initialImages).toEqual([image]);
		expect(result.initialAudios).toEqual([audio]);
		expect(result.initialVideos).toBeUndefined();
		expect(parsed.messages).toEqual(["next"]);
	});

	it("does not drop an audio-only initial message", () => {
		const parsed = createArgs([]);
		const result = buildInitialMessage({ parsed, fileAudios: [audio] });

		expect(result.initialMessage).toBe("");
		expect(result.initialAudios).toEqual([audio]);
		expect(result.initialImages).toBeUndefined();
		expect(result.initialVideos).toBeUndefined();
	});

	it("leaves plain prompts untouched without files", () => {
		const parsed = createArgs(["first"]);
		const result = buildInitialMessage({ parsed });

		expect(result.initialMessage).toBeUndefined();
		expect(result.initialAudios).toBeUndefined();
		expect(result.initialVideos).toBeUndefined();
		expect(parsed.messages).toEqual(["first"]);
	});
});

describe("interactive startup audio attachment scope", () => {
	it("attaches startup audio only to the initial interaction and not positional prompts", async () => {
		const stop = new Error("stop interactive input");
		const audio: AudioFileReference = {
			sourcePath: "/tmp/clip.mp3",
			sourceIdentity: "identity-1",
			mimeType: "audio/mpeg",
		};
		const promptCalls: Array<{ text: string; options?: Record<string, unknown> }> = [];
		const session = {
			resolvePromptSkillInvocation: () => undefined,
			isLocallyHandledSlashCommand: () => false,
			prompt: async (text: string, options?: Record<string, unknown>) => {
				promptCalls.push({ text, options });
			},
		} as unknown as AgentSession;
		const mode = {
			init: async () => {},
			showNewVersionNotification: () => {},
			renderInitialMessages: () => {},
			showStatus: () => {},
			showError: () => {},
			showWarning: () => {},
			maybeGenerateSessionTitle: () => {},
			getUserInput: async () => {
				throw stop;
			},
		} as unknown as InteractiveMode;

		await expect(
			runInteractiveMode(
				session,
				"test",
				undefined,
				[],
				new StartupUpdateOrchestrator(
					"interactive",
					() => false,
					async () => undefined,
				),
				["second"],
				() => {},
				undefined,
				undefined,
				undefined,
				"first",
				undefined,
				() => mode,
				undefined,
				undefined,
				undefined,
				{ initialAudios: [audio] },
			),
		).rejects.toBe(stop);

		expect(promptCalls).toHaveLength(2);
		expect(promptCalls[0]?.text).toBe("first");
		expect(promptCalls[0]?.options?.audioAttachments).toEqual([audio]);
		expect(promptCalls[1]?.text).toBe("second");
		expect(promptCalls[1]?.options).toBeUndefined();
	});
});

describe("print mode audio attachment scope", () => {
	it("attaches audio only to the initial prompt and keeps later prompts clean", async () => {
		const audio: AudioFileReference = {
			sourcePath: "/tmp/clip.mp3",
			sourceIdentity: "identity-1",
			mimeType: "audio/mpeg",
		};
		const tracking = createPrintTrackingSession();

		await runPrintMode(tracking.session, {
			mode: "json",
			initialMessage: "first",
			messages: ["second"],
			initialAudios: [audio],
			suppressProcessExit: true,
		});

		expect(tracking.promptCalls).toEqual([
			{
				text: "first",
				options: { audioAttachments: [audio], holdAwaitedJobs: true },
			},
			{
				text: "second",
				options: { holdAwaitedJobs: true },
			},
		]);
	});
});
