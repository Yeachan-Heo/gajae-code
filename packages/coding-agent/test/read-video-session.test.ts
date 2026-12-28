import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getBundledModel,
	type Model,
	type ToolResultMessage,
	type UserMessage,
	type VideoReferenceContent,
} from "@gajae-code/ai/core";
import { streamOpenAICodexResponses } from "@gajae-code/ai/providers/openai-codex-responses";
import { resetAgentDirFromEnvironment, setAgentDir, TempDir } from "@gajae-code/utils";
import { $ } from "bun";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { omitPrivateMediaData } from "../src/session/private-media";
import { SessionManager } from "../src/session/session-manager";

type WireItem = Record<string, unknown>;

function sseResponse(responseId: string, output: WireItem[]): Response {
	const response = { id: responseId, status: "completed", output };
	const events = [
		{ type: "response.created", response: { id: response.id } },
		...output.flatMap((item, output_index) => [
			{ type: "response.output_item.added", output_index, item },
			{ type: "response.output_item.done", output_index, item },
		]),
		{ type: "response.completed", response },
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function functionCallItem(index: number, name: string, args: Record<string, unknown>): WireItem {
	return {
		type: "function_call",
		name,
		status: "completed",
		id: `fc_${index}`,
		call_id: `call_${index}`,
		arguments: JSON.stringify(args),
	};
}

function completedMessageItem(index: number): WireItem {
	return {
		type: "message",
		role: "assistant",
		id: `msg_${index}`,
		status: "completed",
		content: [{ type: "output_text", text: "Done.", annotations: [] }],
	};
}

function parseBody(body: string): { raw: string; input: WireItem[]; tools: WireItem[] } {
	const parsed = JSON.parse(body) as Record<string, unknown>;
	const input = Array.isArray(parsed.input)
		? parsed.input.filter((item): item is WireItem => item !== null && typeof item === "object")
		: [];
	const tools = Array.isArray(parsed.tools)
		? parsed.tools.filter((item): item is WireItem => item !== null && typeof item === "object")
		: [];
	return { raw: body, input, tools };
}

function contentParts(input: readonly WireItem[], type: string): WireItem[] {
	return input.flatMap(item => {
		if (!Array.isArray(item.content)) return [];
		return item.content.filter(
			(part: unknown): part is WireItem =>
				part !== null && typeof part === "object" && (part as WireItem).type === type,
		);
	});
}

function functionOutput(input: readonly WireItem[], callId: string): string | undefined {
	const output = input.find(item => item.type === "function_call_output" && item.call_id === callId);
	return typeof output?.output === "string" ? output.output : undefined;
}

function extractVideoId(text: string): string {
	const match = /video_id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(text);
	if (!match) throw new Error(`Expected video_id=<uuid> in read output: ${text}`);
	return match[1];
}

function previewFrameCount(reference: VideoReferenceContent): number {
	const preview = reference.codexPreview;
	return typeof preview === "object" && preview !== null ? preview.frames.length : 0;
}

function installCodexHttpMock(
	session: AgentSession,
	model: Model<"openai-codex-responses">,
	requests: string[],
	onRequest: (body: string, requestNumber: number) => Response,
): void {
	session.agent.streamFn = (_model, context) =>
		streamOpenAICodexResponses(model, context, {
			apiKey: "test-key",
			preferWebsockets: false,
			requestMaxRetries: 0,
			fetch: (async (_url: unknown, init?: RequestInit) => {
				const body = String(init?.body ?? "");
				requests.push(body);
				return onRequest(body, requests.length);
			}) as typeof fetch,
		});
}

async function withIsolatedAgentDir<T>(agentDir: string, run: () => Promise<T>): Promise<T> {
	const previousGjcAgentDir = process.env.GJC_CODING_AGENT_DIR;
	const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(agentDir);
	try {
		return await run();
	} finally {
		if (previousGjcAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
		else process.env.GJC_CODING_AGENT_DIR = previousGjcAgentDir;
		if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
		resetAgentDirFromEnvironment();
	}
}

async function createCodexVideoSession(input: {
	cwd: string;
	agentDir: string;
	authStorage: AuthStorage;
	sessionManager: SessionManager;
	model: Model<"openai-codex-responses">;
}): Promise<AgentSession> {
	const { session } = await createAgentSession({
		cwd: input.cwd,
		agentDir: input.agentDir,
		sessionManager: input.sessionManager,
		authStorage: input.authStorage,
		settings: Settings.isolated({ "compaction.enabled": false }),
		model: input.model,
		deferOptionalModelRefresh: true,
		toolNames: ["read", "video_read"],
		disableExtensionDiscovery: true,
		extensions: [],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
	});
	return session;
}

// Exercise the real serializer, projections, tool dispatch, ffmpeg, and persisted branch hydration.
// Only the Codex HTTP transport is substituted, and no personal or network data is used.
test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
	"Codex Astra read video resolves video_read and persists branch-scoped video_id access",
	async () => {
		using tmp = TempDir.createSync("gjc-read-video-session-");
		const cwd = tmp.path();
		const agentDir = path.join(cwd, "agent");
		const sessionsDir = path.join(cwd, "sessions");
		await fs.mkdir(agentDir, { recursive: true });
		const file = path.join(cwd, "demo.mp4");
		await $`ffmpeg -v error -f lavfi -i testsrc2=s=96x64:d=1:r=4 -f lavfi -i sine=frequency=440:duration=1 -c:v mpeg4 -c:a aac -shortest ${file}`;
		const canonicalFile = await fs.realpath(file);
		const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;

		await withIsolatedAgentDir(agentDir, async () => {
			const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
			authStorage.setRuntimeApiKey("openai-codex", "test-key");
			authStorage.setRuntimeApiKey("openai", "test-key");
			const destination = SessionManager.explicitDestination(sessionsDir);
			try {
				const sessionManager = SessionManager.create(cwd, destination);
				const session = await createCodexVideoSession({ cwd, agentDir, authStorage, sessionManager, model });
				let videoId = "";
				let originalFile = "";
				let branchPointId = "";
				const requests: string[] = [];
				try {
					expect(session.getActiveToolNames()).toContain("read");
					expect(session.getActiveToolNames()).toContain("video_read");
					installCodexHttpMock(session, model, requests, (body, requestNumber) => {
						if (requestNumber === 1) {
							return sseResponse(`resp_${requestNumber}`, [functionCallItem(1, "read", { path: "demo.mp4" })]);
						}
						if (requestNumber === 2) {
							const readText = functionOutput(parseBody(body).input, "call_1");
							if (!readText) throw new Error("Expected projected read function_call_output");
							videoId = extractVideoId(readText);
							return sseResponse(`resp_${requestNumber}`, [
								functionCallItem(2, "video_read", {
									action: "read",
									video_id: videoId,
									start_seconds: 0,
									end_seconds: 1,
									modalities: ["frames", "audio"],
									frames: { fps: 2 },
								}),
							]);
						}
						return sseResponse(`resp_${requestNumber}`, [completedMessageItem(requestNumber)]);
					});

					await session.prompt("Inspect the clip.");
					expect(videoId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
					expect(requests).toHaveLength(3);

					const initial = parseBody(requests[0]);
					expect(initial.raw).not.toMatch(/input_video_reference|data:image\/|data:audio\//);

					const afterRead = parseBody(requests[1]);
					const readText = functionOutput(afterRead.input, "call_1");
					if (!readText) throw new Error("Expected read output in projected context");
					expect(readText).toContain(`video_id=${videoId}`);
					expect(readText).not.toContain(canonicalFile);
					expect(readText).not.toMatch(/sourcePath|sourceIdentity/);
					const previewImages = contentParts(afterRead.input, "input_image");
					expect(previewImages.length).toBeGreaterThan(0);
					expect(contentParts(afterRead.input, "input_audio")).toHaveLength(0);
					expect(afterRead.tools).toContainEqual(
						expect.objectContaining({ type: "function", name: "video_read" }),
					);
					const readCallIndex = afterRead.input.findIndex(
						item => item.type === "function_call" && item.call_id === "call_1",
					);
					const readOutputIndex = afterRead.input.findIndex(
						item => item.type === "function_call_output" && item.call_id === "call_1",
					);
					const imageBatchIndex = afterRead.input.findIndex(
						item =>
							item.role === "user" &&
							Array.isArray(item.content) &&
							contentParts([item], "input_image").length > 0,
					);
					expect(readCallIndex).toBeGreaterThanOrEqual(0);
					expect(readOutputIndex).toBeGreaterThan(readCallIndex);
					expect(imageBatchIndex).toBeGreaterThan(readOutputIndex);
					expect(afterRead.raw).not.toMatch(
						/sourcePath|sourceIdentity|codexPreview|providerMetadata|input_video_reference/,
					);
					expect(afterRead.raw).not.toContain(canonicalFile);
					expect(afterRead.raw).not.toContain(file);

					const afterFollowUp = parseBody(requests[2]);
					const videoText = functionOutput(afterFollowUp.input, "call_2");
					if (!videoText) throw new Error("Expected video_read output in projected context");
					expect(videoText).not.toContain("Unknown video_id");
					expect(videoText).not.toContain(canonicalFile);
					const followUpImages = contentParts(afterFollowUp.input, "input_image");
					expect(followUpImages.length).toBeGreaterThan(previewImages.length);
					const followUpAudio = contentParts(afterFollowUp.input, "input_audio");
					expect(followUpAudio.length).toBeGreaterThan(0);
					expect(
						followUpAudio.some(
							part =>
								typeof part.audio_url === "string" &&
								/^data:audio\/(wav|mpeg|mp4|ogg|webm|pcm);base64,/.test(part.audio_url),
						),
					).toBe(true);
					expect(afterFollowUp.raw).not.toMatch(
						/sourcePath|sourceIdentity|codexPreview|providerMetadata|input_video_reference|video_read_call_output/,
					);
					expect(afterFollowUp.raw).not.toContain(canonicalFile);
					expect(afterFollowUp.raw).not.toContain(file);

					const readResult = session.messages.find(
						message => message.role === "toolResult" && message.toolName === "read",
					);
					if (readResult?.role !== "toolResult") throw new Error("Expected read video tool result");
					expect(readResult.isError).not.toBe(true);
					expect(readResult.content.length).toBeGreaterThan(0);
					expect(readResult.content.every(block => block.type === "text")).toBe(true);
					const readMetadata = readResult.providerMetadata;
					expect(readMetadata?.type).toBe("video_file");
					if (readMetadata?.type !== "video_file") throw new Error("Expected video_file metadata");
					expect(readMetadata.output.reference.videoId).toBe(videoId);
					expect(readMetadata.output.reference.sourcePath).toBe(canonicalFile);
					expect(readMetadata.output.reference.sourceIdentity).toBeDefined();
					expect(readMetadata.output.frames).toBeUndefined();
					expect(previewFrameCount(readMetadata.output.reference)).toBeGreaterThan(0);

					const videoResult = session.messages.find(
						message => message.role === "toolResult" && message.toolName === "video_read",
					);
					if (videoResult?.role !== "toolResult") throw new Error("Expected video_read tool result");
					expect(videoResult.isError).not.toBe(true);
					expect(videoResult.content.length).toBeGreaterThan(0);
					expect(videoResult.content.every(block => block.type === "text")).toBe(true);
					const videoMetadata = videoResult.providerMetadata;
					expect(videoMetadata?.type).toBe("video_read");
					if (videoMetadata?.type !== "video_read") throw new Error("Expected video_read metadata");
					expect(videoMetadata.codex).toBe(true);
					if (typeof videoMetadata.output === "string") throw new Error("Expected successful video_read output");
					expect(videoMetadata.output.frames?.length).toBeGreaterThan(0);
					expect(videoMetadata.output.audio?.audio_url).toMatch(/^data:audio\//);

					const branchPoint = session.sessionManager
						.getBranch()
						.find(entry => entry.type === "message" && entry.message.role === "user");
					if (!branchPoint) throw new Error("Expected persisted user branch point");
					branchPointId = branchPoint.id;
					await session.sessionManager.ensureOnDisk();
					await session.sessionManager.flush();
					const sessionFile = session.sessionManager.getSessionFile();
					if (!sessionFile) throw new Error("Expected persisted session file");
					originalFile = sessionFile;
				} finally {
					await session.dispose();
				}

				const branchSource = await SessionManager.open(originalFile, destination);
				let branchFile: string | undefined;
				try {
					branchFile = branchSource.createBranchedSession(branchPointId);
				} finally {
					await branchSource.close();
				}
				if (!branchFile) throw new Error("Expected branched session file");

				const resumedManager = await SessionManager.open(originalFile, destination);
				const resumed = await createCodexVideoSession({
					cwd,
					agentDir,
					authStorage,
					sessionManager: resumedManager,
					model,
				});
				const resumedRequests: string[] = [];
				try {
					const resumedRead = resumed.messages.find(
						message => message.role === "toolResult" && message.toolName === "read",
					);
					if (resumedRead?.role !== "toolResult") throw new Error("Expected rehydrated read video result");
					const resumedMetadata = resumedRead.providerMetadata;
					expect(resumedMetadata?.type).toBe("video_file");
					if (resumedMetadata?.type !== "video_file") throw new Error("Expected rehydrated video_file metadata");
					expect(resumedMetadata.output.reference.videoId).toBe(videoId);
					expect(previewFrameCount(resumedMetadata.output.reference)).toBeGreaterThan(0);

					expect(JSON.stringify(resumedRead, omitPrivateMediaData)).not.toMatch(
						/sourcePath|sourceIdentity|codexPreview|base64/,
					);
					const sm = resumed.sessionManager;
					const compact = { type: "compaction", encrypted_content: "opaque" };
					sm.appendCompaction("summary", "short", sm.getLeafId()!, 42, undefined, undefined, {
						openaiRemoteCompaction: {
							provider: "openai-codex",
							replacementHistory: [compact],
							compactionItem: compact,
						},
					});
					resumed.agent.replaceMessages(sm.buildSessionContext().messages, {
						historyRewrite: { reason: "compaction" },
					});
					expect(
						resumed.messages.some(message => message.role === "toolResult" && message.toolName === "read"),
					).toBe(false);
					installCodexHttpMock(resumed, model, resumedRequests, (_body, requestNumber) => {
						if (requestNumber === 1) {
							return sseResponse(`resp_resumed_${requestNumber}`, [
								functionCallItem(3, "video_read", {
									action: "read",
									video_id: videoId,
									start_seconds: 0,
									end_seconds: 0.5,
									modalities: ["frames", "audio"],
									frames: { fps: 1 },
								}),
							]);
						}
						return sseResponse(`resp_resumed_${requestNumber}`, [completedMessageItem(4)]);
					});
					await resumed.prompt("Use the previously read clip.");
					expect(resumedRequests).toHaveLength(2);
					const beforeResume = parseBody(resumedRequests[0]);
					expect(beforeResume.raw).toContain(`video_id=${videoId}`);
					expect(contentParts(beforeResume.input, "input_image")).toHaveLength(
						previewFrameCount(resumedMetadata.output.reference),
					);
					const afterResume = parseBody(resumedRequests[1]);
					const resumeOutput = functionOutput(afterResume.input, "call_3");
					if (!resumeOutput) throw new Error("Expected resumed video_read function_call_output");
					expect(resumeOutput).not.toContain("Unknown video_id");
					expect(contentParts(afterResume.input, "input_image").length).toBeGreaterThan(
						contentParts(beforeResume.input, "input_image").length,
					);
					expect(contentParts(afterResume.input, "input_audio").length).toBeGreaterThan(
						contentParts(beforeResume.input, "input_audio").length,
					);
					expect(afterResume.raw).not.toMatch(
						/sourcePath|sourceIdentity|codexPreview|providerMetadata|input_video_reference/,
					);
					expect(afterResume.raw).not.toContain(canonicalFile);
					expect(afterResume.raw).not.toContain(file);
				} finally {
					await resumed.dispose();
				}

				const branchManager = await SessionManager.open(branchFile, destination);
				const branchSession = await createCodexVideoSession({
					cwd,
					agentDir,
					authStorage,
					sessionManager: branchManager,
					model,
				});
				const branchRequests: string[] = [];
				try {
					const branchContext = JSON.stringify(branchSession.sessionManager.buildSessionContext().messages);
					expect(branchContext).not.toContain(videoId);
					expect(branchContext).not.toContain("video_file");

					installCodexHttpMock(branchSession, model, branchRequests, (_body, requestNumber) => {
						if (requestNumber === 1) {
							return sseResponse(`resp_branch_${requestNumber}`, [
								functionCallItem(4, "video_read", {
									action: "read",
									video_id: videoId,
									start_seconds: 0,
									end_seconds: 0.5,
									modalities: ["frames", "audio"],
									frames: { fps: 1 },
								}),
							]);
						}
						return sseResponse(`resp_branch_${requestNumber}`, [completedMessageItem(6)]);
					});
					await branchSession.prompt("Try the previous id.");
					expect(branchRequests).toHaveLength(2);
					expect(branchRequests[1]).toContain("Unknown video_id");
					const attempt = parseBody(branchRequests[1]);
					expect(contentParts(attempt.input, "input_image")).toHaveLength(0);
					expect(contentParts(attempt.input, "input_audio")).toHaveLength(0);
					const failedResult = branchSession.messages.find(
						message => message.role === "toolResult" && message.toolName === "video_read",
					);
					if (failedResult?.role !== "toolResult") throw new Error("Expected failed branch video_read result");
					expect(failedResult.providerMetadata?.type).toBe("video_read");
					if (failedResult.providerMetadata?.type === "video_read") {
						expect(typeof failedResult.providerMetadata.output).toBe("string");
						expect(failedResult.providerMetadata.output).toContain("Unknown video_id");
					}
				} finally {
					await branchSession.dispose();
				}
			} finally {
				authStorage.close();
			}
		});
	},
	30_000,
);

// Compacted video references resolve newest-first inside the shared 48-frame preview window.
// Retained IDs stay unloaded, and previews outside the window keep only video_id text.
test("restores compacted Codex video previews newest-first within the replay window", async () => {
	using tmp = TempDir.createSync("gjc-compacted-video-window-");
	const cwd = tmp.path();
	const agentDir = path.join(cwd, "agent");
	const sessionsDir = path.join(cwd, "sessions");
	await fs.mkdir(agentDir, { recursive: true });
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;

	await withIsolatedAgentDir(agentDir, async () => {
		const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const destination = SessionManager.explicitDestination(sessionsDir);
		try {
			const videoIds: string[] = [];
			const frameUrls: string[][] = [];
			const entryIds: string[] = [];
			const manager = SessionManager.create(cwd, destination);
			for (let index = 0; index < 8; index++) {
				const videoId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
				const frames = Array.from({ length: 8 }, (_, frame) => ({
					timestamp_seconds: frame,
					image_url: `data:image/jpeg;base64,${Buffer.from(`clip-${index}-frame-${frame}:${"A".repeat(1024)}`).toString("base64")}`,
				}));
				videoIds.push(videoId);
				frameUrls.push(frames.map(frame => frame.image_url));
				const reference: VideoReferenceContent = {
					type: "video",
					videoId,
					mimeType: "video/mp4",
					sourcePath: path.join(cwd, `clip-${index}.mp4`),
					sourceIdentity: `identity-${index}`,
					codexPreview: { durationSeconds: 8, width: 96, height: 64, frames },
				};
				if (index % 2 === 0) {
					const message: ToolResultMessage = {
						role: "toolResult",
						toolCallId: `call_${index}`,
						toolName: "read",
						isError: false,
						timestamp: index + 1,
						content: [{ type: "text", text: `Video: video_id=${videoId}` }],
						providerMetadata: { type: "video_file", execution: "client", output: { reference } },
					};
					entryIds.push(manager.appendMessage(message));
				} else {
					const message: UserMessage = {
						role: "user",
						content: `Attached clip ${index}.`,
						videoReferences: [reference],
						timestamp: index + 1,
					};
					entryIds.push(manager.appendMessage(message));
				}
			}
			const compact = { type: "compaction", encrypted_content: "opaque" };
			// The last user attachment remains in the live tail and consumes eight of the 48 frames.
			manager.appendCompaction("summary", "short", manager.getLeafId()!, 42, undefined, undefined, {
				openaiRemoteCompaction: {
					provider: "openai-codex",
					replacementHistory: [compact],
					compactionItem: compact,
				},
			});
			await manager.ensureOnDisk();
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await manager.close();

			const reopenedManager = await SessionManager.open(sessionFile, destination);
			const session = await createCodexVideoSession({
				cwd,
				agentDir,
				authStorage,
				sessionManager: reopenedManager,
				model,
			});
			const requests: string[] = [];
			using getEntry = vi.spyOn(reopenedManager, "getEntry");
			try {
				installCodexHttpMock(session, model, requests, (_body, requestNumber) =>
					sseResponse(`resp_window_${requestNumber}`, [completedMessageItem(1)]),
				);
				await session.prompt("Continue after compaction.");
				expect(requests).toHaveLength(1);
				const loadedCompacted = getEntry.mock.calls.map(([id]) => id).filter(id => entryIds.includes(id));
				expect(loadedCompacted).toEqual(entryIds.slice(2, 7).reverse());

				const raw = requests[0];
				const body = parseBody(raw);
				const labels = contentParts(body.input, "input_text").filter(part =>
					String(part.text).startsWith("Video video_id="),
				);
				expect(labels.map(part => extractVideoId(String(part.text)))).toEqual(videoIds.toReversed());
				for (const label of labels.slice(-2)) expect(String(label.text)).not.toContain("Sampled frames");

				const imageUrls = contentParts(body.input, "input_image").map(part => part.image_url);
				expect(imageUrls).toEqual(frameUrls.slice(2).reverse().flat());
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
		}
	});
});
