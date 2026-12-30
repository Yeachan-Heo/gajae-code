import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolResultMessage, UserMessage, VideoReadMediaWireOutput } from "@gajae-code/ai";
import { formatSessionDumpText } from "@gajae-code/coding-agent/session/session-dump-format";
import {
	SessionManager,
	SessionManagerTestHooks,
	type SessionMessageEntry,
	SessionTranscriptOversizedError,
} from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDir, getBlobsDir, setAgentDir } from "@gajae-code/utils";

const ORIGINAL_AGENT_DIR = getAgentDir();
const tempDirs: string[] = [];
let isolatedAgentDir: string | undefined;

function isolateAgentDir(): void {
	if (!isolatedAgentDir) {
		isolatedAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-video-persistence-agent-"));
	}
	setAgentDir(isolatedAgentDir);
}

afterEach(async () => {
	setAgentDir(ORIGINAL_AGENT_DIR);
	if (isolatedAgentDir) {
		fs.rmSync(isolatedAgentDir, { recursive: true, force: true });
		isolatedAgentDir = undefined;
	}
	for (const dir of tempDirs.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-video-persistence-"));
	tempDirs.push(dir);
	return dir;
}

function base64Payload(label: string): string {
	return Buffer.from(`${label}:`.repeat(512)).toString("base64");
}

function mediaDataUrl(mimeType: string, label: string): string {
	return `data:${mimeType};base64,${base64Payload(label)}`;
}

function dataUrlBase64(url: string): string {
	return url.slice(url.indexOf(",") + 1);
}

function videoResultMessage(frames: string[], audio: string, timestamp = 1): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-video",
		toolName: "video_read",
		content: [{ type: "text", text: "2 frames + audio slice" }],
		providerMetadata: {
			type: "video_read",
			execution: "client",
			output: {
				frames: frames.map((image_url, index) => ({ timestamp_seconds: index, image_url })),
				audio: { start_seconds: 0, audio_url: audio },
			},
		},
		isError: false,
		timestamp,
	};
}

function codexVideoResultMessage(frames: string[], timestamp = 4): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-codex-video",
		toolName: "video_read",
		content: [{ type: "text", text: "1 frame" }],
		providerMetadata: {
			type: "video_read",
			execution: "client",
			codex: true,
			output: {
				frames: frames.map((image_url, index) => ({ timestamp_seconds: index, image_url })),
			},
		},
		isError: false,
		timestamp,
	};
}

function historyUserMessage(imageUrl: string, audioUrl: string, smallAudioUrl: string, timestamp = 2): UserMessage {
	return {
		role: "user",
		content: "history",
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: "openai",
			items: [
				{ type: "input_image", image_url: imageUrl },
				{
					type: "video_read_call_output",
					call_id: "call-video",
					execution: "client",
					status: "completed",
					output: {
						frames: [{ timestamp_seconds: 0, image_url: imageUrl }],
						audio: { start_seconds: 0, audio_url: audioUrl },
					},
				},
				{
					type: "video_read_call_output",
					call_id: "call-small",
					execution: "client",
					output: { audio: { start_seconds: 0, audio_url: smallAudioUrl } },
				},
			],
		},
		timestamp,
	};
}

function expectNoMediaLeak(text: string, urls: readonly string[]): void {
	for (const url of urls) {
		expect(text).not.toContain(url);
		const base64 = dataUrlBase64(url);
		if (base64.length >= 16) expect(text).not.toContain(base64);
	}
	expect(text).not.toContain("data:image/");
	expect(text).not.toContain("data:audio/");
	expect(text).not.toContain("blob:sha256:");
	expect(text).not.toContain("__gjcResidentBlob");
}

function expectVideoOutput(metadata: ToolResultMessage["providerMetadata"], frames: string[], audio: string): void {
	expect(metadata?.type).toBe("video_read");
	if (metadata?.type !== "video_read") throw new Error("Expected video_read provider metadata");
	const output = metadata.output as VideoReadMediaWireOutput;
	expect(output.frames?.map(frame => frame.image_url)).toEqual(frames);
	expect(output.audio?.audio_url).toBe(audio);
}

function expectCodexVideoOutput(metadata: ToolResultMessage["providerMetadata"], frames: string[]): void {
	expect(metadata?.type).toBe("video_read");
	if (metadata?.type !== "video_read") throw new Error("Expected video_read provider metadata");
	expect(metadata.codex).toBe(true);
	const output = metadata.output as VideoReadMediaWireOutput;
	expect(output.frames?.map(frame => frame.image_url)).toEqual(frames);
	expect(output.audio).toBeUndefined();
}

describe("video_read session persistence", () => {
	it("externalizes video_read frames and audio on disk and restores them across reload", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const frame0 = mediaDataUrl("image/png", "frame-0");
		const frame1 = mediaDataUrl("image/png", "frame-1");
		const audio = mediaDataUrl("audio/wav", "audio-slice");
		const payloadImage = mediaDataUrl("image/png", "payload-image");
		const payloadAudio = mediaDataUrl("audio/mp4", "payload-audio");
		const smallAudio = "data:audio/mp4;base64,AAAA";
		const largeUrls = [frame0, frame1, audio, payloadImage, payloadAudio];
		const allUrls = [...largeUrls, smallAudio];

		const toolResultId = sm.appendMessage(videoResultMessage([frame0, frame1], audio));
		const historyId = sm.appendMessage(historyUserMessage(payloadImage, payloadAudio, smallAudio));

		for (const id of [toolResultId, historyId]) {
			const canonical = JSON.stringify(sm.getCanonicalEntryForTests(id));
			expect(canonical).toContain("__gjcResidentBlob");
			for (const url of allUrls) expect(canonical).not.toContain(url);
			for (const url of largeUrls) expect(canonical).not.toContain(dataUrlBase64(url));
		}

		await sm.ensureOnDisk();
		await sm.flush();
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sm.close();

		const persisted = await Bun.file(sessionFile).text();
		for (const url of allUrls) expect(persisted).not.toContain(url);
		for (const url of largeUrls) expect(persisted).not.toContain(dataUrlBase64(url));
		expect(persisted).not.toContain("data:image/");
		expect(persisted).not.toContain("data:audio/");
		expect(persisted).toContain("blob:sha256:");
		expect(persisted).toContain('"type":"video_read"');
		expect(persisted).toContain("video_read_call_output");

		const reopened = await SessionManager.open(sessionFile);
		try {
			for (const id of [toolResultId, historyId]) {
				const canonical = JSON.stringify(reopened.getCanonicalEntryForTests(id));
				expect(canonical).toContain("__gjcResidentBlob");
				expect(canonical).toContain("imageUrl");
				for (const url of allUrls) expect(canonical).not.toContain(url);
				for (const url of largeUrls) expect(canonical).not.toContain(dataUrlBase64(url));
			}

			const entries = reopened.getEntries();
			const resultEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === toolResultId && entry.type === "message",
			);
			if (resultEntry?.message.role !== "toolResult") throw new Error("Expected tool result entry");
			expectVideoOutput(resultEntry.message.providerMetadata, [frame0, frame1], audio);

			const historyEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === historyId && entry.type === "message",
			);
			if (historyEntry?.message.role !== "user") throw new Error("Expected user entry");
			expect(historyEntry.message.providerPayload?.type).toBe("openaiResponsesHistory");
			const items =
				historyEntry.message.providerPayload?.type === "openaiResponsesHistory"
					? historyEntry.message.providerPayload.items
					: [];
			expect(items[0]?.image_url).toBe(payloadImage);
			const replayOutput = (items[1] as { output?: VideoReadMediaWireOutput } | undefined)?.output;
			expect(replayOutput?.frames?.[0]?.image_url).toBe(payloadImage);
			expect(replayOutput?.audio?.audio_url).toBe(payloadAudio);
			const smallOutput = (items[2] as { output?: VideoReadMediaWireOutput } | undefined)?.output;
			expect(smallOutput?.audio?.audio_url).toBe(smallAudio);

			const entriesSerialized = JSON.stringify(entries);
			for (const url of allUrls) expect(entriesSerialized).toContain(url);
			expect(entriesSerialized).not.toContain("blob:sha256:");
			expect(entriesSerialized).not.toContain("__gjcResidentBlob");

			const context = reopened.buildSessionContext();
			const contextSerialized = JSON.stringify(context.messages);
			for (const url of allUrls) expect(contextSerialized).toContain(url);
			expect(contextSerialized).not.toContain("blob:sha256:");
			expect(contextSerialized).not.toContain("__gjcResidentBlob");

			const contextResult = context.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "call-video",
			);
			if (contextResult?.role !== "toolResult") throw new Error("Expected context tool result");
			expectVideoOutput(contextResult.providerMetadata, [frame0, frame1], audio);

			const contextHistory = context.messages.find(message => message.role === "user" && message.timestamp === 2);
			if (contextHistory?.role !== "user") throw new Error("Expected context user message");
			expect(contextHistory.providerPayload?.type).toBe("openaiResponsesHistory");
			const contextItems =
				contextHistory.providerPayload?.type === "openaiResponsesHistory"
					? contextHistory.providerPayload.items
					: [];
			expect(contextItems[0]?.image_url).toBe(payloadImage);

			const dump = formatSessionDumpText({ messages: context.messages, model: null, thinkingLevel: null });
			expect(dump).toContain("### Tool Result: video_read");
			expectNoMediaLeak(dump, allUrls);
		} finally {
			await reopened.close();
		}
	});

	it("externalizes Codex preview frames and restores frame-only codex results across reload", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const userFrame0 = mediaDataUrl("image/jpeg", "codex-user-frame-0");
		const userFrame1 = mediaDataUrl("image/jpeg", "codex-user-frame-1");
		const mentionFrame = mediaDataUrl("image/jpeg", "codex-mention-frame");
		const resultFrame = mediaDataUrl("image/jpeg", "codex-result-frame");
		const urls = [userFrame0, userFrame1, mentionFrame, resultFrame];
		const userPreview = {
			durationSeconds: 12.5,
			width: 1280,
			height: 720,
			frames: [
				{ timestamp_seconds: 0, image_url: userFrame0 },
				{ timestamp_seconds: 5, image_url: userFrame1 },
			],
		};
		const mentionPreview = {
			durationSeconds: 4.25,
			width: 640,
			height: 360,
			frames: [{ timestamp_seconds: 2, image_url: mentionFrame }],
		};
		const unavailablePreview = "Codex preview unavailable for this video";
		const userId = sm.appendMessage({
			role: "user",
			content: "codex video",
			videoReferences: [
				{
					type: "video",
					videoId: "codex-user-video",
					mimeType: "video/mp4",
					sourcePath: path.join(root, "codex-user.mp4"),
					codexPreview: userPreview,
				},
				{
					type: "video",
					videoId: "codex-unavailable-video",
					mimeType: "video/mp4",
					sourcePath: path.join(root, "codex-unavailable.mp4"),
					codexPreview: unavailablePreview,
				},
			],
			timestamp: 1,
		});
		const mentionId = sm.appendMessage({
			role: "fileMention",
			files: [
				{
					path: "clip.mov",
					content: "(video, video/quicktime, 2 MB)",
					video: {
						type: "video",
						videoId: "codex-mention-video",
						mimeType: "video/quicktime",
						sourcePath: path.join(root, "clip.mov"),
						codexPreview: mentionPreview,
					},
				},
			],
			timestamp: 2,
		});
		const resultId = sm.appendMessage(codexVideoResultMessage([resultFrame]));

		for (const id of [userId, mentionId, resultId]) {
			const canonical = JSON.stringify(sm.getCanonicalEntryForTests(id));
			expect(canonical).toContain("__gjcResidentBlob");
			expect(canonical).toContain("imageUrl");
			for (const url of urls) {
				expect(canonical).not.toContain(url);
				expect(canonical).not.toContain(dataUrlBase64(url));
			}
		}

		await sm.ensureOnDisk();
		await sm.flush();
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sm.close();

		const persisted = await Bun.file(sessionFile).text();
		for (const url of urls) {
			expect(persisted).not.toContain(url);
			expect(persisted).not.toContain(dataUrlBase64(url));
		}
		expect(persisted).not.toContain("data:image/");
		expect(persisted).not.toContain("data:audio/");
		expect(persisted).toContain("blob:sha256:");
		expect(persisted).toContain('"type":"video_read"');
		expect(persisted).toContain('"codex":true');
		expect(persisted).toContain('"codexPreview"');
		expect(persisted).toContain(unavailablePreview);

		const reopened = await SessionManager.open(sessionFile);
		try {
			for (const id of [userId, mentionId, resultId]) {
				const canonical = JSON.stringify(reopened.getCanonicalEntryForTests(id));
				expect(canonical).toContain("__gjcResidentBlob");
				for (const url of urls) expect(canonical).not.toContain(dataUrlBase64(url));
			}

			const entries = reopened.getEntries();
			const userEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === userId && entry.type === "message",
			);
			if (userEntry?.message.role !== "user") throw new Error("Expected user entry");
			expect(userEntry.message.videoReferences?.[0]?.codexPreview).toEqual(userPreview);
			expect(userEntry.message.videoReferences?.[1]?.codexPreview).toBe(unavailablePreview);

			const mentionEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === mentionId && entry.type === "message",
			);
			if (mentionEntry?.message.role !== "fileMention") throw new Error("Expected file mention entry");
			expect(mentionEntry.message.files[0]?.video?.codexPreview).toEqual(mentionPreview);

			const resultEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === resultId && entry.type === "message",
			);
			if (resultEntry?.message.role !== "toolResult") throw new Error("Expected codex tool result entry");
			expectCodexVideoOutput(resultEntry.message.providerMetadata, [resultFrame]);

			const context = reopened.buildSessionContext();
			const serialized = JSON.stringify(context.messages);
			for (const url of urls) expect(serialized).toContain(url);
			expect(serialized).not.toContain("blob:sha256:");
			expect(serialized).not.toContain("__gjcResidentBlob");

			const contextUser = context.messages.find(message => message.role === "user" && message.timestamp === 1);
			if (contextUser?.role !== "user") throw new Error("Expected context user message");
			expect(contextUser.videoReferences?.[0]?.codexPreview).toEqual(userPreview);
			expect(contextUser.videoReferences?.[1]?.codexPreview).toBe(unavailablePreview);

			const contextMention = context.messages.find(
				message => message.role === "fileMention" && message.timestamp === 2,
			);
			if (contextMention?.role !== "fileMention") throw new Error("Expected context file mention");
			expect(contextMention.files[0]?.video?.codexPreview).toEqual(mentionPreview);

			const contextResult = context.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "call-codex-video",
			);
			if (contextResult?.role !== "toolResult") throw new Error("Expected context codex result");
			expectCodexVideoOutput(contextResult.providerMetadata, [resultFrame]);

			const dump = formatSessionDumpText({ messages: context.messages, model: null, thinkingLevel: null });
			expectNoMediaLeak(dump, urls);
		} finally {
			await reopened.close();
		}
	});

	it("resumes parent and fork in separate processes without inheriting sibling attachments", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const attach = (videoId: string) =>
			sm.appendMessage({
				role: "user",
				timestamp: 1,
				content: "clip",
				videoReferences: [
					{ type: "video", videoId, mimeType: "video/mp4", sourcePath: path.join(root, `${videoId}.mp4`) },
				],
			});
		attach("shared");
		const frame = mediaDataUrl("image/jpeg", "fork-frame"),
			audio = mediaDataUrl("audio/wav", "fork-audio");
		const leaf = sm.appendMessage(videoResultMessage([frame], audio));
		attach("parent-only");
		await sm.ensureOnDisk();
		await sm.flush();
		const parent = sm.getSessionFile();
		const fork = sm.createBranchedSession(leaf);
		await sm.close();
		if (!parent || !fork) throw new Error("Expected two persisted sessions");
		const script = `
			import { setAgentDir } from "@gajae-code/utils";
			import { SessionManager } from "../src/session/session-manager";
			setAgentDir(process.env.TEST_AGENT_DIR);
			const sm=await SessionManager.open(process.env.TEST_SESSION);
			const {messages}=sm.buildSessionContext();
			const ids=messages.flatMap(m=>m.videoReferences?.map(ref=>ref.videoId)??[]);
			const output=messages.find(m=>m.role==="toolResult").providerMetadata.output;
			await sm.close();
			process.stdout.write(JSON.stringify({ids,frame:output.frames[0].image_url,audio:output.audio.audio_url}));`;
		const resume = async (file: string) => {
			const raw = await Bun.file(file).text();
			expect(raw).not.toMatch(/data:(audio|image)/);
			const child = Bun.spawn([process.execPath, "-e", script], {
				cwd: import.meta.dir,
				env: { ...process.env, TEST_AGENT_DIR: getAgentDir(), TEST_SESSION: file },
				stdout: "pipe",
				stderr: "inherit",
			});
			const data = await new Response(child.stdout).text();
			expect(await child.exited).toBe(0);
			return JSON.parse(data);
		};
		const [original, branch] = await Promise.all([resume(parent), resume(fork)]);
		expect(original).toEqual({ ids: ["shared", "parent-only"], frame, audio });
		expect(branch).toEqual({ ids: ["shared"], frame, audio });
	}, 20_000);

	it("keeps remote replacementHistory media resident and restores provider replay context", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const frame = mediaDataUrl("image/png", "compact-frame");
		const audio = mediaDataUrl("audio/wav", "compact-audio");
		const inputImage = mediaDataUrl("image/png", "compact-input");
		const urls = [frame, audio, inputImage];
		const anchorId = sm.appendMessage({ role: "user", content: "anchor", timestamp: 1 });
		const compactionId = sm.appendCompaction("summary", "short", anchorId, 42, undefined, undefined, {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [
					{
						type: "video_read_call_output",
						call_id: "call-video",
						execution: "client",
						status: "completed",
						output: {
							frames: [{ timestamp_seconds: 0, image_url: frame }],
							audio: { start_seconds: 0, audio_url: audio },
						},
					},
					{ type: "input_image", image_url: inputImage },
				],
			},
		});

		const canonicalBefore = JSON.stringify(sm.getCanonicalEntryForTests(compactionId));
		expect(canonicalBefore).toContain("__gjcResidentBlob");
		for (const url of urls) expect(canonicalBefore).not.toContain(dataUrlBase64(url));

		await sm.ensureOnDisk();
		await sm.flush();
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sm.close();

		const persisted = await Bun.file(sessionFile).text();
		for (const url of urls) expect(persisted).not.toContain(url);
		expect(persisted).not.toContain("data:image/");
		expect(persisted).not.toContain("data:audio/");
		expect(persisted).toContain("blob:sha256:");

		const reopened = await SessionManager.open(sessionFile);
		try {
			const canonical = JSON.stringify(reopened.getCanonicalEntryForTests(compactionId));
			expect(canonical).toContain("__gjcResidentBlob");
			for (const url of urls) expect(canonical).not.toContain(dataUrlBase64(url));

			const context = reopened.buildSessionContext();
			const summary = context.messages.find(message => message.role === "compactionSummary");
			if (summary?.role !== "compactionSummary") throw new Error("Expected compaction summary");
			expect(summary.providerPayload?.type).toBe("openaiResponsesHistory");
			const items = summary.providerPayload?.type === "openaiResponsesHistory" ? summary.providerPayload.items : [];
			const output = (items[0] as { output?: VideoReadMediaWireOutput } | undefined)?.output;
			expect(output?.frames?.[0]?.image_url).toBe(frame);
			expect(output?.audio?.audio_url).toBe(audio);
			expect(items[1]?.image_url).toBe(inputImage);
			const serialized = JSON.stringify(context.messages);
			for (const url of urls) expect(serialized).toContain(url);
			expect(serialized).not.toContain("blob:sha256:");
			expect(serialized).not.toContain("__gjcResidentBlob");

			const dump = formatSessionDumpText({ messages: context.messages, model: null, thinkingLevel: null });
			expectNoMediaLeak(dump, urls);
		} finally {
			await reopened.close();
		}
	});

	it("forks compacted sessions with >16 MiB frames and audio and rejects same-size corruption", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const payload = "A".repeat(16 * 1024 * 1024);
		const audio = `data:audio/wav;base64,${payload}`;
		const frame = `data:image/jpeg;base64,${payload}`;
		const resultId = sm.appendMessage(videoResultMessage([frame], audio));
		const anchor = sm.appendMessage({ role: "user", content: "continue", timestamp: 2 });
		sm.appendCompaction("summary", "short", anchor, 42);
		await sm.ensureOnDisk();
		await sm.flush();
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sm.close();

		const persisted = await Bun.file(sessionFile).text();
		expect(persisted).not.toContain("data:audio/");
		expect(persisted.length).toBeLessThan(64 * 1024);
		const digest = (url: string) => crypto.createHash("sha256").update(url).digest("hex");
		expect(persisted).toContain(`blob:sha256:${digest(frame)}`);
		const blobHash = digest(audio);
		expect(persisted).toContain(`blob:sha256:${blobHash}`);
		const blobPath = path.join(getBlobsDir(), blobHash);

		const expectForkedMedia = (manager: SessionManager): void => {
			const entry = manager.getEntry(resultId);
			if (entry?.type !== "message" || entry.message.role !== "toolResult")
				throw new Error("Expected forked video result entry");
			expectVideoOutput(entry.message.providerMetadata, [frame], audio);
		};

		const destination = SessionManager.explicitDestination(makeTempDir());
		const captured = SessionManager.captureTranscriptStrict(sessionFile);
		if (captured.kind !== "captured") throw new Error(captured.reason);
		const fork = () => SessionManager.forkFrom(sessionFile, root, destination, undefined, undefined, "enabled");
		const forkCaptured = () =>
			SessionManager.forkFromCaptured(captured.snapshot, root, destination, undefined, "enabled");
		const previousOverride = SessionManagerTestHooks.eagerHydrationMaxBytesOverride;
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
		try {
			const direct = await fork();
			try {
				expectForkedMedia(direct);
			} finally {
				await direct.close();
			}
			const fromCapture = await forkCaptured();
			if (fromCapture.kind !== "forked") throw new Error(fromCapture.reason);
			try {
				expectForkedMedia(fromCapture.manager);
			} finally {
				await fromCapture.manager.close();
			}

			// Alter the final base64 byte, beyond the first hash chunk, without changing the size.
			await using file = await fs.promises.open(blobPath, "r+");
			await file.write("B", audio.length - 1);
			expect((await file.stat()).size).toBe(audio.length);
			await expect(fork()).rejects.toThrow(SessionTranscriptOversizedError);
			await expect(forkCaptured()).resolves.toMatchObject({ kind: "error", reason: "oversized" });
		} finally {
			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = previousOverride;
			captured.snapshot.close();
		}
	}, 30_000);

	it("uses safe resident placeholders when video media blobs are missing", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const frame = mediaDataUrl("image/png", "missing-frame");
		const audio = mediaDataUrl("audio/wav", "missing-audio");
		sm.appendMessage(videoResultMessage([frame], audio));
		sm.appendMessage(historyUserMessage(frame, audio, "data:audio/mp4;base64,AAAA"));
		await sm.ensureOnDisk();
		await sm.flush();
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sm.close();

		await fs.promises.rm(getBlobsDir(), { recursive: true, force: true });
		const reopened = await SessionManager.open(sessionFile);
		try {
			const entriesSerialized = JSON.stringify(reopened.getEntries());
			expect(entriesSerialized).toContain("Session resident imageUrl blob missing");
			expect(entriesSerialized).toContain("original content unavailable");
			expect(entriesSerialized).not.toContain("blob:sha256:");
			expect(entriesSerialized).not.toContain("__gjcResidentBlob");

			const context = reopened.buildSessionContext();
			const contextSerialized = JSON.stringify(context.messages);
			expect(contextSerialized).toContain("Session resident imageUrl blob missing");
			expect(contextSerialized).toContain("original content unavailable");
			expect(contextSerialized).not.toContain("blob:sha256:");
			expect(contextSerialized).not.toContain("__gjcResidentBlob");
			expect(contextSerialized).not.toContain(dataUrlBase64(frame));
			expect(contextSerialized).not.toContain(dataUrlBase64(audio));

			const dump = formatSessionDumpText({ messages: context.messages, model: null, thinkingLevel: null });
			expect(dump).not.toContain("blob:sha256:");
			expect(dump).not.toContain("__gjcResidentBlob");
		} finally {
			await reopened.close();
		}
	});
});
