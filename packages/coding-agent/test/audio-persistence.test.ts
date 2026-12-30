import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AudioAttachment, ToolResultMessage, UserMessage } from "@gajae-code/ai";
import { exportFromFile, exportSessionToHtml } from "@gajae-code/coding-agent/export/html";
import type { FileMentionMessage } from "@gajae-code/coding-agent/session/messages";
import { formatSessionDumpText } from "@gajae-code/coding-agent/session/session-dump-format";
import { SessionManager, type SessionMessageEntry } from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";

const ORIGINAL_AGENT_DIR = getAgentDir();
const tempDirs: string[] = [];
let isolatedAgentDir: string | undefined;

function isolateAgentDir(): void {
	if (!isolatedAgentDir) {
		isolatedAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-audio-persistence-agent-"));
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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-audio-persistence-"));
	tempDirs.push(dir);
	return dir;
}

function base64Payload(label: string): string {
	return Buffer.from(`${label}:`.repeat(512)).toString("base64");
}

function audioDataUrl(label: string): string {
	return `data:audio/wav;base64,${base64Payload(label)}`;
}

function dataUrlBase64(url: string): string {
	return url.slice(url.indexOf(",") + 1);
}

function audioAttachment(label: string, overrides: Partial<AudioAttachment> = {}): AudioAttachment {
	return {
		audio_url: audioDataUrl(label),
		durationSeconds: 1.25,
		format: { type: "audio/pcm", sample_rate: 16000 },
		codec: "pcm_s16le",
		sampleRate: 16000,
		channels: 1,
		waveform: [0, 0.25, 0.5, 0.25],
		...overrides,
	};
}

function userAudioMessage(audio: AudioAttachment, text: string, timestamp: number): UserMessage {
	return {
		role: "user",
		content: text,
		audioAttachments: [audio],
		timestamp,
	};
}

function fileAudioMessage(audio: AudioAttachment, timestamp: number): FileMentionMessage {
	return {
		role: "fileMention",
		files: [
			{ path: "notes.txt", content: "visible notes" },
			{ path: "clip.wav", content: "(audio, audio/wav, 1 MB)", audio },
		],
		timestamp,
	};
}

function audioToolResultMessage(audio: AudioAttachment, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-audio",
		toolName: "audio_read",
		content: [{ type: "text", text: "audio slice" }],
		providerMetadata: {
			type: "audio_read",
			execution: "client",
			output: audio,
		},
		isError: false,
		timestamp,
	};
}

function rawAudioHistoryMessage(rawAudio: string, plainText: string, timestamp: number): UserMessage {
	return {
		role: "user",
		content: "raw history",
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: "openai",
			items: [
				{
					type: "message",
					role: "user",
					content: [
						{ type: "input_text", text: plainText },
						{ type: "input_audio", audio_url: rawAudio, format: { type: "audio/pcm", sample_rate: 16000 } },
					],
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
	expect(text).not.toContain("data:audio/");
	expect(text).not.toContain("blob:sha256:");
	expect(text).not.toContain("__gjcResidentBlob");
}

function embeddedSessionText(html: string): string {
	const match = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
	if (!match?.[1]) throw new Error("HTML export is missing embedded session data");
	return Buffer.from(match[1], "base64").toString("utf8");
}

describe("audio session persistence", () => {
	it("externalizes user, file, tool and raw-history audio and restores them across reload", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const userAudio = audioAttachment("user-audio");
		const fileAudio = audioAttachment("file-audio");
		const toolAudio = audioAttachment("tool-audio");
		const rawAudio = audioDataUrl("raw-audio");
		const urls = [userAudio.audio_url, fileAudio.audio_url, toolAudio.audio_url, rawAudio];

		const userId = sm.appendMessage(userAudioMessage(userAudio, "describe the recording", 1));
		const mentionId = sm.appendMessage(fileAudioMessage(fileAudio, 2));
		const toolId = sm.appendMessage(audioToolResultMessage(toolAudio, 3));
		const rawId = sm.appendMessage(rawAudioHistoryMessage(rawAudio, "raw history text", 4));

		for (const id of [userId, mentionId, toolId, rawId]) {
			const canonical = JSON.stringify(sm.getCanonicalEntryForTests(id));
			expect(canonical).toContain("__gjcResidentBlob");
			for (const url of urls) expect(canonical).not.toContain(url);
			for (const url of urls) expect(canonical).not.toContain(dataUrlBase64(url));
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
		expect(persisted).not.toContain("data:audio/");
		expect(persisted).toContain("blob:sha256:");
		expect(persisted).toContain('"type":"audio_read"');
		expect(persisted).toContain('"audioAttachments"');
		expect(persisted).toContain('"input_audio"');

		const reopened = await SessionManager.open(sessionFile);
		try {
			const entries = reopened.getEntries();
			const userEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === userId && entry.type === "message",
			);
			if (userEntry?.message.role !== "user") throw new Error("Expected user entry");
			expect(userEntry.message.audioAttachments).toEqual([userAudio]);

			const mentionEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === mentionId && entry.type === "message",
			);
			if (mentionEntry?.message.role !== "fileMention") throw new Error("Expected file mention entry");
			expect(mentionEntry.message.files[1]?.audio).toEqual(fileAudio);

			const toolEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === toolId && entry.type === "message",
			);
			if (toolEntry?.message.role !== "toolResult") throw new Error("Expected tool result entry");
			expect(toolEntry.message.providerMetadata?.type).toBe("audio_read");
			if (toolEntry.message.providerMetadata?.type !== "audio_read") throw new Error("Expected audio_read metadata");
			expect(toolEntry.message.providerMetadata.output).toEqual(toolAudio);

			const rawEntry = entries.find(
				(entry): entry is SessionMessageEntry => entry.id === rawId && entry.type === "message",
			);
			if (rawEntry?.message.role !== "user") throw new Error("Expected raw history entry");
			expect(rawEntry.message.providerPayload?.type).toBe("openaiResponsesHistory");
			const rawItems =
				rawEntry.message.providerPayload?.type === "openaiResponsesHistory"
					? rawEntry.message.providerPayload.items
					: [];
			const rawContent = (rawItems[0] as { content?: Array<Record<string, unknown>> } | undefined)?.content;
			expect(rawContent?.[1]).toMatchObject({ type: "input_audio", audio_url: rawAudio });

			const entriesSerialized = JSON.stringify(entries);
			for (const url of urls) expect(entriesSerialized).toContain(url);
			expect(entriesSerialized).not.toContain("blob:sha256:");
			expect(entriesSerialized).not.toContain("__gjcResidentBlob");

			const context = reopened.buildSessionContext();
			const contextSerialized = JSON.stringify(context.messages);
			for (const url of urls) expect(contextSerialized).toContain(url);
			expect(contextSerialized).not.toContain("blob:sha256:");
			expect(contextSerialized).not.toContain("__gjcResidentBlob");

			const dump = formatSessionDumpText({ messages: context.messages, model: null, thinkingLevel: null });
			expectNoMediaLeak(dump, urls);
			expect(dump).toContain("[Audio attached]");
			expect(dump).toContain("[Audio output]");
			expect(dump).toContain("describe the recording");
			expect(dump).toContain("visible notes");
			expect(dump).toContain("audio slice");
			expect(dump).not.toContain(rawAudio);
		} finally {
			await reopened.close();
		}
	});

	it("forks user, file and tool audio without inheriting parent-only attachments", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const sharedAudio = audioAttachment("shared-audio");
		const fileAudio = audioAttachment("fork-file-audio");
		const toolAudio = audioAttachment("fork-tool-audio");
		const parentOnlyAudio = audioAttachment("parent-only-audio");
		const urls = [sharedAudio.audio_url, fileAudio.audio_url, toolAudio.audio_url, parentOnlyAudio.audio_url];

		sm.appendMessage(userAudioMessage(sharedAudio, "shared ask", 1));
		sm.appendMessage(fileAudioMessage(fileAudio, 2));
		const leaf = sm.appendMessage(audioToolResultMessage(toolAudio, 3));
		sm.appendMessage(userAudioMessage(parentOnlyAudio, "parent only ask", 4));
		await sm.ensureOnDisk();
		await sm.flush();
		const parent = sm.getSessionFile();
		const fork = sm.createBranchedSession(leaf);
		await sm.close();
		if (!parent || !fork) throw new Error("Expected two persisted sessions");

		const inspect = async (file: string, includeParentOnly: boolean) => {
			const raw = await Bun.file(file).text();
			expect(raw).not.toContain("data:audio/");
			for (const url of urls) expect(raw).not.toContain(dataUrlBase64(url));
			expect(raw).toContain("blob:sha256:");

			const manager = await SessionManager.open(file);
			try {
				const { messages } = manager.buildSessionContext();
				const serialized = JSON.stringify(messages);
				expect(serialized).toContain(sharedAudio.audio_url);
				expect(serialized).toContain(fileAudio.audio_url);
				expect(serialized).toContain(toolAudio.audio_url);
				if (includeParentOnly) expect(serialized).toContain(parentOnlyAudio.audio_url);
				else expect(serialized).not.toContain(parentOnlyAudio.audio_url);
				expect(serialized).not.toContain("blob:sha256:");
				expect(serialized).not.toContain("__gjcResidentBlob");

				const dump = formatSessionDumpText({ messages, model: null, thinkingLevel: null });
				expect(dump).toContain("shared ask");
				expectNoMediaLeak(dump, includeParentOnly ? urls : urls.slice(0, 3));
				expect(dump.includes("parent only ask")).toBe(includeParentOnly);
			} finally {
				await manager.close();
			}
		};

		await inspect(parent, true);
		await inspect(fork, false);
	});

	it("keeps HTML exports and file dumps private for audio attachments, tool metadata and raw history", async () => {
		isolateAgentDir();
		const root = makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const userAudio = audioAttachment("html-user-audio");
		const fileAudio = audioAttachment("html-file-audio");
		const toolAudio = audioAttachment("html-tool-audio");
		const rawAudio = audioDataUrl("html-raw-audio");
		const extraPrivate = {
			sourcePath: "/private/recordings/secret.wav",
			sourceIdentity: "2049:41001:987654:1700000000000000000",
		};
		const userWithPrivate = { ...userAudio, ...extraPrivate } as AudioAttachment;
		const fileWithPrivate = { ...fileAudio, ...extraPrivate } as AudioAttachment;
		const toolWithPrivate = { ...toolAudio, ...extraPrivate } as AudioAttachment;
		const urls = [userAudio.audio_url, fileAudio.audio_url, toolAudio.audio_url, rawAudio];

		sm.appendMessage(userAudioMessage(userWithPrivate, "private recording", 1));
		sm.appendMessage(fileAudioMessage(fileWithPrivate, 2));
		sm.appendMessage(audioToolResultMessage(toolWithPrivate, 3));
		sm.appendMessage(rawAudioHistoryMessage(rawAudio, "visible raw text", 4));

		const entriesBefore = JSON.stringify(sm.getEntries());
		const sessionOutput = path.join(root, "session-export.html");
		await exportSessionToHtml(sm, undefined, { outputPath: sessionOutput });
		expect(JSON.stringify(sm.getEntries())).toBe(entriesBefore);
		const sessionEmbedded = embeddedSessionText(await Bun.file(sessionOutput).text());
		expectNoMediaLeak(sessionEmbedded, urls);

		const parsed = JSON.parse(sessionEmbedded) as {
			entries: Array<{ message?: Record<string, unknown> }>;
		};
		const messages = parsed.entries.flatMap(entry => (entry.message ? [entry.message] : []));
		const exportedUser = messages.find(message => message.role === "user" && message.content === "private recording");
		if (!exportedUser) throw new Error("Expected exported user message");
		expect(Object.hasOwn(exportedUser, "audioAttachments")).toBe(false);
		expect(JSON.stringify(exportedUser)).not.toContain("secret.wav");
		expect(JSON.stringify(exportedUser)).not.toContain("waveform");

		const exportedMention = messages.find(message => message.role === "fileMention");
		if (!exportedMention) throw new Error("Expected exported file mention");
		const exportedFiles = exportedMention.files as Array<{ path?: string; audio?: unknown }>;
		expect(exportedFiles[0]).toMatchObject({ path: "notes.txt", content: "visible notes" });
		expect(exportedFiles[1]?.audio).toBeUndefined();
		expect(Object.hasOwn(exportedFiles[1] ?? {}, "audio")).toBe(false);
		expect(JSON.stringify(exportedMention)).not.toContain("secret.wav");

		const exportedTool = messages.find(message => message.role === "toolResult");
		if (!exportedTool) throw new Error("Expected exported tool result");
		expect(exportedTool.providerMetadata).toEqual({ type: "audio_read", execution: "client", output: {} });
		expect(JSON.stringify(exportedTool)).not.toContain("waveform");

		const exportedRaw = messages.find(message => message.role === "user" && message.content === "raw history");
		if (!exportedRaw) throw new Error("Expected exported raw history message");
		const rawPayload = exportedRaw.providerPayload as {
			items?: Array<{ content?: Array<Record<string, unknown>> }>;
		};
		const rawParts = rawPayload.items?.[0]?.content ?? [];
		expect(rawParts.some(part => part.type === "input_audio")).toBe(false);
		expect(rawParts).toContainEqual({ type: "input_text", text: "visible raw text" });
		expect(JSON.stringify(exportedRaw)).not.toContain("input_audio");

		const dump = formatSessionDumpText({
			messages: sm.buildSessionContext().messages,
			model: null,
			thinkingLevel: null,
		});
		expectNoMediaLeak(dump, urls);
		expect(dump).not.toContain("secret.wav");
		expect(dump).not.toContain("2049:41001");
		expect(dump).toContain("[Audio attached]");
		expect(dump).toContain("[Audio output]");

		await sm.ensureOnDisk();
		await sm.flush();
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		const sourceBefore = await Bun.file(sessionFile).text();
		await sm.close();

		const fileOutput = path.join(root, "file-export.html");
		await exportFromFile(sessionFile, { outputPath: fileOutput });
		expect(await Bun.file(sessionFile).text()).toBe(sourceBefore);
		expectNoMediaLeak(embeddedSessionText(await Bun.file(fileOutput).text()), urls);
	});
});
