import { expect, test } from "bun:test";
import * as path from "node:path";
import { getBundledModel, type Model } from "@gajae-code/ai/core";
import { streamOpenAICodexResponses } from "@gajae-code/ai/providers/openai-codex-responses";
import { TempDir } from "@gajae-code/utils";
import { $ } from "bun";
import { processFileArguments } from "../src/cli/file-processor";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

// Exercise the real serializer, tool dispatch, ffmpeg and replay. Only network I/O is substituted.
test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
	"Codex Astra samples attachments, serves a fresh interval, and respects disabled images and tools",
	async () => {
		using tmp = TempDir.createSync("gjc-codex-video-");
		const cwd = tmp.path();
		const file = path.join(cwd, "demo.mp4");
		await $`ffmpeg -v error -f lavfi -i testsrc2=s=96x64:d=2:r=8 -c:v mpeg4 ${file}`;
		const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false });
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			settings,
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
		let hold: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
		try {
			session.agent.streamFn = (_model, context) =>
				streamOpenAICodexResponses(model, context, {
					apiKey: "test-key",
					preferWebsockets: false,
					requestMaxRetries: 0,
					fetch: (async (_url: unknown, init?: RequestInit) => {
						const body = String(init?.body);
						requests.push(body);
						if (hold) {
							hold.started.resolve();
							await hold.release.promise;
						}
						const n = requests.length;
						const video_id = /video_id=([\w-]+)/.exec(body)?.[1];
						const item =
							n === 1
								? {
										type: "function_call",
										name: "video_read",
										status: "completed",
										id: "fc_1",
										call_id: "call_1",
										arguments: JSON.stringify({
											action: "read",
											video_id,
											start_seconds: 0.5,
											end_seconds: 1,
											frames: { fps: 2 },
										}),
									}
								: {
										type: "message",
										role: "assistant",
										id: `msg_${n}`,
										status: "completed",
										content: [{ type: "output_text", text: "Done.", annotations: [] }],
									};
						const response = { id: `resp_${n}`, status: "completed", output: [item] };
						const events = [
							{ type: "response.created", response: { id: response.id } },
							{ type: "response.output_item.added", output_index: 0, item },
							{ type: "response.output_item.done", output_index: 0, item },
							{ type: "response.completed", response },
						];
						return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
							headers: { "content-type": "text/event-stream" },
						});
					}) as typeof fetch,
				});
			await session.prompt("Inspect @demo.mp4");
			expect(requests).toHaveLength(2);
			expect(JSON.parse(requests[0]).tools).toContainEqual(
				expect.objectContaining({ type: "function", name: "video_read" }),
			);
			expect(requests[0].match(/data:image\/jpeg/g)).toHaveLength(2);
			expect(requests[1]).toContain("function_call_output");
			expect(requests[1].match(/data:image\/jpeg/g)).toHaveLength(3);
			expect(requests.join("")).not.toMatch(
				/input_video_reference|video_read_call|sourceIdentity|sourcePath|data:audio/,
			);
			const sm = session.sessionManager;
			const compact = { type: "compaction", encrypted_content: "opaque" };
			sm.appendCompaction("summary", "short", sm.getLeafId()!, 42, undefined, undefined, {
				openaiRemoteCompaction: {
					provider: "openai-codex",
					replacementHistory: [compact],
					compactionItem: compact,
				},
			});
			session.agent.replaceMessages(sm.buildSessionContext().messages, { historyRewrite: { reason: "compaction" } });
			await session.prompt("Inspect the same video again.");
			expect(requests.at(-1)?.match(/data:image\/jpeg/g)).toHaveLength(2);
			const { videos } = await processFileArguments([file]);
			await session.setModelTemporary(getBundledModel("openai", "gpt-6.3-astra")!, undefined, {
				cause: "temporary-operation",
				reason: "temporary-cycle",
			});
			const release = Promise.withResolvers<void>();
			const selection = session.setDefaultModelSelection(model, undefined, {
				onBeforeMutationAdmissionForTests: () => release.promise,
			});
			const before = requests.length;
			const attachment = session.prompt("Another clip", { videoReferences: videos, streamingBehavior: "followUp" });
			const following = session.prompt("Second in order", { streamingBehavior: "followUp" });
			release.resolve();
			await Promise.all([selection, attachment, following]);
			await session.waitForIdle();
			expect(requests[before]).toContain(`video_id=${videos[0].videoId}`);
			expect(requests.at(-1)).toContain("Second in order");
			expect(requests.at(-1)!.indexOf("Another clip")).toBeLessThan(requests.at(-1)!.indexOf("Second in order"));
			expect(requests.at(-1)).toContain(`video_id=${videos[0].videoId}`);
			expect(requests.at(-1)).not.toContain(file);
			for (const streamingBehavior of ["followUp", "steer"] as const) {
				hold = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
				const active = session.prompt("Hold this turn");
				try {
					await hold.started.promise;
					const first = session.prompt("Queued video", { streamingBehavior, videoReferences: videos });
					const second = session.prompt("Queued text", { streamingBehavior });
					await Promise.all([first, second]);
					const queue =
						streamingBehavior === "followUp"
							? session.agent.snapshotFollowUp()
							: session.agent.snapshotSteering();
					expect(queue).toMatchObject([
						{ content: [{ text: "Queued video" }], videoReferences: [{ videoId: videos[0].videoId }] },
						{ content: [{ text: "Queued text" }] },
					]);
				} finally {
					hold.release.resolve();
					hold = undefined;
					await active;
					await session.waitForIdle();
				}
			}
			// Tracked follow-up submissions must keep prepared video on the actual user message,
			// not just in session.prompt's streamingBehavior queue snapshot.
			hold = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			const trackedActive = session.prompt("Hold this turn for tracked follow-up");
			try {
				await hold.started.promise;
				await session.submitUserMessage("Tracked queued video", {
					deliverAs: "followUp",
					trackSubmission: true,
					videoReferences: videos,
				});
			} finally {
				hold.release.resolve();
				hold = undefined;
				await trackedActive;
				await session.waitForIdle();
			}
			const trackedMessage = session.agent.state.messages.findLast(
				message => message.role === "user" && JSON.stringify(message.content).includes("Tracked queued video"),
			);
			if (!trackedMessage) throw new Error("Missing tracked follow-up user message");
			if (trackedMessage.role !== "user") throw new Error("Unexpected tracked follow-up message role");
			const trackedVideo = trackedMessage.videoReferences?.[0];
			expect(trackedVideo).toMatchObject({ videoId: videos[0].videoId });
			const trackedPreview = trackedVideo?.codexPreview;
			if (!trackedPreview || typeof trackedPreview === "string") throw new Error("Missing prepared video preview");
			expect(trackedPreview.frames.length).toBeGreaterThan(0);
			expect(trackedPreview.frames[0]?.image_url).toStartWith("data:image/jpeg;base64,");
			settings.set("images.blockImages", true);
			await session.prompt("No images");
			expect(requests.at(-1)).not.toContain("base64");
			settings.set("images.blockImages", false);
			await session.setActiveToolsByName([]);
			await session.prompt("Disabled", { videoReferences: videos });
			expect(requests.at(-1)).not.toContain("base64");
		} finally {
			await session.dispose();
			authStorage.close();
		}
	},
	30000,
);
