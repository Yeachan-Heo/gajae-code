import { expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import type { Context } from "@gajae-code/ai";
import { getBundledModel, type Model } from "@gajae-code/ai/core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { buildParams, streamOpenAIResponses } from "@gajae-code/ai/providers/openai-responses";
import { getVideoMediaBudget, type VideoMediaBudget } from "@gajae-code/ai/video-limits";
import { TempDir } from "@gajae-code/utils";
import { $ } from "bun";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import * as audioUtils from "../src/utils/audio";

for (const [enableVideo, queued] of [
	[true, false],
	[false, false],
	[true, true],
	[false, true],
]) {
	const direction = enableVideo ? "proxy to OpenAI" : "OpenAI to proxy";
	const delivery = queued ? "queued" : "direct";
	test(`${delivery} Astra prompt rebinds video references and tool inventory from ${direction}`, async () => {
		using tmp = TempDir.createSync("gjc-astra-rebind-");
		const cwd = tmp.path();
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.setRuntimeApiKey("openai", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"), settings, {
			agentDir: cwd,
			automaticRefresh: false,
		});
		const official = "https://api.openai.com/v1";
		const proxy = "https://proxy.invalid/v1";
		const target = enableVideo ? official : proxy;
		try {
			modelRegistry.registerProvider("openai", { baseUrl: enableVideo ? proxy : official });
			const model = modelRegistry.find("openai", "gpt-6.3-astra")!;
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				sessionManager: SessionManager.inMemory(cwd),
				modelRegistry,
				settings,
				model,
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
			try {
				const mock = createMockModel({ responses: [{ content: ["Done."] }, { content: ["Done."] }] });
				const requests: { active: Model; context: Context }[] = [];
				session.agent.streamFn = (active, context, options) => {
					requests.push({ active, context });
					return mock.stream(active, context, options);
				};
				expect(session.getActiveToolNames().includes("video_read")).toBe(true);
				const videoId = `${delivery}-astra-video`;
				const clip = {
					type: "video" as const,
					videoId,
					mimeType: "video/mp4",
					sourcePath: path.join(cwd, "clip.mp4"),
				};
				if (queued) {
					await session.prompt("Hello");
					await session.waitForIdle();
					requests.length = 0;
					using continuation = spyOn(session.agent, "continueQueuedMessages");
					const admissionHeld = Promise.withResolvers<void>();
					const releaseAdmission = Promise.withResolvers<void>();
					const heldPrompt = session.runWithPromptAdmissionForTests(async () => {
						admissionHeld.resolve();
						await releaseAdmission.promise;
					});
					await admissionHeld.promise;
					try {
						await session.prompt("Inspect this clip", {
							streamingBehavior: "followUp",
							videoReferences: [clip],
						});
						const batch = session.agent.snapshotFollowUp();
						expect(batch).toHaveLength(1);
						const [message] = batch;
						expect(message.role).toBe("user");
						if (message.role === "user") {
							expect(message.videoReferences?.map(reference => reference.videoId)).toEqual([videoId]);
						}
						modelRegistry.registerProvider("openai", { baseUrl: target });
					} finally {
						releaseAdmission.resolve();
						await heldPrompt;
					}
					await session.waitForIdle();
					expect(continuation).toHaveBeenCalledTimes(1);
				} else {
					modelRegistry.registerProvider("openai", { baseUrl: target });
					await session.prompt("Inspect this clip", { videoReferences: [clip] });
				}
				expect(requests).toHaveLength(1);
				const { active, context } = requests[0];
				expect(active).toMatchObject({ baseUrl: target, api: "openai-responses", id: model.id });
				expect(session.getActiveToolNames().includes("video_read")).toBe(true);
				expect(context.tools?.some(tool => tool.name === "video_read")).toBe(true);
				const { params } = buildParams(
					active as Model<"openai-responses">,
					context,
					undefined,
					undefined,
					"none",
					active.baseUrl,
				);
				const last = context.messages.at(-1);
				expect(last?.role).toBe("user");
				expect(last?.role === "user" && last.videoReferences?.map(reference => reference.videoId)).toEqual([
					videoId,
				]);
				const wire = JSON.stringify(params);
				expect(wire).not.toContain("clip.mp4");
				if (enableVideo) {
					expect(wire.match(/"type":"input_video_reference"/g)).toHaveLength(1);
					const body = JSON.parse(wire);
					expect(body.input.at(-1).content).toContainEqual({
						type: "input_video_reference",
						video_id: videoId,
						execution: "client",
					});
					expect(body.tools).toContainEqual({ type: "video_read", execution: "client" });
				} else {
					expect(wire).not.toMatch(/input_video_reference|video_read_call|base64/);
					expect(wire).toContain(videoId);
					const body = JSON.parse(wire);
					const tools = body.tools as Array<{ type?: string; name?: string }>;
					expect(tools.some(tool => tool.type === "function" && tool.name === "video_read")).toBe(true);
				}
				const inventory = /<inventory>([\s\S]*?)<\/inventory>/.exec(context.systemPrompt?.join("\n") ?? "")?.[1];
				expect(inventory).toMatch(/\bread\b/);
				expect(inventory?.includes("video_read")).toBe(true);
			} finally {
				await session.dispose();
			}
		} finally {
			await modelRegistry.dispose();
			authStorage.close();
		}
	});
}

// Only the HTTP transport is substituted. Exercise prompt expansion, the native stream,
// tool admission, the local decoder, result wrappers and the subsequent replay request.
test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
	"Astra session reads an attached clip and switches away and back",
	async () => {
		using tmp = TempDir.createSync("gjc-astra-session-");
		const cwd = tmp.path();
		const file = path.join(cwd, "demo.mp4");
		await $`ffmpeg -v error -f lavfi -i color=c=red:s=96x64:d=1:r=4 -f lavfi -i sine=frequency=440:duration=1 -c:v mpeg4 -c:a aac -shortest ${file}`;
		const model = getBundledModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.setRuntimeApiKey("openai", "test-key");
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			toolNames: ["video_read"],
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		const requests: string[] = [];
		try {
			expect(session.getActiveToolNames()).toContain("video_read");
			session.agent.streamFn = (_model, context) =>
				streamOpenAIResponses(model, context, {
					apiKey: "test-key",
					fetch: (async (_url: unknown, init?: RequestInit) => {
						const body = String(init?.body);
						requests.push(body);
						const video_id = /"video_id":"([^"]+)"/.exec(body)?.[1];
						const n = requests.length;
						const item =
							n === 1
								? { type: "video_metadata_call", id: "vmc_1", call_id: "call_1", execution: "client", video_id }
								: n === 2
									? {
											type: "video_read_call",
											id: "vrc_2",
											call_id: "call_2",
											status: "completed",
											video_id,
											start_seconds: 0,
											end_seconds: 0.5,
											modalities: ["frames", "audio"],
											frames: { fps: 2 },
											compression: 0.05,
										}
									: {
											type: "message",
											role: "assistant",
											id: "msg_done",
											status: "completed",
											content: [{ type: "output_text", text: "Done.", annotations: [] }],
										};
						const output =
							n === 2
								? [item, { ...item, id: "vrc_3", call_id: "call_3", start_seconds: 0.5, end_seconds: 1 }]
								: [item];
						const response = { id: `resp_${n}`, status: "completed", output };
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
					}) as typeof fetch,
				});
			// Both reads arrive together. The second must see the first result before decoding,
			// not just have its output trimmed during final request serialization.
			const budgets: VideoMediaBudget[] = [];
			const unsubscribe = session.agent.subscribe(event => {
				if (event.type === "tool_execution_start" && event.toolName === "video_read")
					budgets.push(getVideoMediaBudget(session.messages));
			});
			try {
				await session.prompt("Inspect @demo.mp4");
			} finally {
				unsubscribe();
			}
			expect(budgets).toHaveLength(3); // metadata, then two reads
			expect(budgets[2].remainingInlineBytes).toBeLessThan(budgets[1].remainingInlineBytes);
			expect(budgets[2].remainingAudioBytes).toBeLessThan(budgets[1].remainingAudioBytes);
			expect(requests).toHaveLength(3);
			expect(requests[0]).toContain("input_video_reference");
			expect(requests[0]).not.toContain(file);
			expect(requests[1]).toContain('"width":96');
			expect(JSON.parse(requests[2]).input).toContainEqual(
				expect.objectContaining({ type: "video_read_call", execution: "client" }),
			);
			expect(requests[2].match(/data:image\/jpeg;base64,/g)).toHaveLength(2);
			expect(requests[2].match(/data:audio\/wav;base64,/g)).toHaveLength(2);
			// A standalone @mention must see the reserved native soundtracks before choosing a codec.
			const remaining = getVideoMediaBudget(session.messages).remainingAudioBytes;
			const voice = path.join(cwd, "voice.wav");
			await $`ffmpeg -v error -f lavfi -i sine=frequency=660:duration=0.1 ${voice}`;
			using prepare = spyOn(audioUtils, "prepareAudio");
			await session.prompt("Compare @voice.wav");
			expect(prepare.mock.calls[0]?.[1]?.remainingAudioBytes).toBe(remaining);
			expect(requests[3].match(/data:audio\/wav;base64,/g)).toHaveLength(3);
			await session.setModelTemporary(getBundledModel("openai", "gpt-5-mini")!, undefined, {
				cause: "temporary-operation",
				reason: "temporary-cycle",
			});
			// An ordinary image model keeps the local tool and uses sampled frames.
			expect(session.getActiveToolNames()).toContain("video_read");
			await session.setModelTemporary(model, undefined, { cause: "temporary-operation", reason: "temporary-cycle" });
			expect(session.getActiveToolNames()).toContain("video_read");
			const sm = session.sessionManager;
			const videoId = JSON.parse(requests[0])
				.input.flatMap((item: { content: unknown }) => item.content)
				.find((part: { type: string }) => part.type === "input_video_reference").video_id;
			const compact = { type: "compaction", encrypted_content: "opaque" };
			for (const kept of [false, true]) {
				const replacementHistory = kept
					? [
							{
								role: "user",
								content: [{ type: "input_video_reference", execution: "client", video_id: videoId }],
							},
							compact,
						]
					: [compact];
				sm.appendCompaction("summary", "short", sm.getLeafId()!, 42, undefined, undefined, {
					openaiRemoteCompaction: { provider: "openai", replacementHistory, compactionItem: compact },
				});
				session.agent.replaceMessages(sm.buildSessionContext().messages, {
					historyRewrite: { reason: "compaction" },
				});
				await session.prompt("What happened after that?");
				const body = requests.at(-1)!;
				expect(body.match(/input_video_reference/g)).toHaveLength(1);
				expect(body).toContain(videoId);
				expect(body).not.toMatch(/base64|sourcePath|sourceIdentity/);
				expect(JSON.parse(body).tools).toContainEqual({ type: "video_read", execution: "client" });
				if (!kept)
					expect(JSON.parse(body).input.at(-1).content).toContainEqual({
						type: "input_video_reference",
						video_id: videoId,
						execution: "client",
					});
			}
			await session.setActiveToolsByName([]);
			await session.setModelTemporary(getBundledModel("openai", "gpt-5-mini")!, undefined, {
				cause: "temporary-operation",
				reason: "temporary-cycle",
			});
			await session.setModelTemporary(model, undefined, { cause: "temporary-operation", reason: "temporary-cycle" });
			expect(session.getActiveToolNames()).not.toContain("video_read");
			await session.prompt("Follow up");
			expect(requests.at(-1)).not.toMatch(/input_video_reference|video_read_call|base64|"type":"video_read"/);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	},
	30_000,
);
