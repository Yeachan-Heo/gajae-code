import { expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { type AudioAttachment, getBundledModel, type Model } from "@gajae-code/ai/core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { streamOpenAICodexResponses } from "@gajae-code/ai/providers/openai-codex-responses";
import { TempDir } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import * as audioUtils from "../src/utils/audio";

type Holding = { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

const PREPARED_AUDIO: AudioAttachment = {
	audio_url: "data:audio/wav;base64,UklGRg==",
	durationSeconds: 0.1,
	codec: "pcm_s16le",
	sampleRate: 16_000,
	channels: 1,
};

function assistantResponseBody(turn: number): string {
	const item = {
		type: "message",
		role: "assistant",
		id: `msg_${turn}`,
		status: "completed",
		content: [{ type: "output_text", text: "Done.", annotations: [] }],
	};
	const response = { id: `resp_${turn}`, status: "completed", output: [item] };
	return [
		{ type: "response.created", response: { id: response.id } },
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response },
	]
		.map(event => `data: ${JSON.stringify(event)}\n\n`)
		.join("");
}

function installStream(session: AgentSession, requests: string[], getHold: () => Holding | undefined): void {
	session.agent.streamFn = (streamModel, context) =>
		streamOpenAICodexResponses(streamModel as Model<"openai-codex-responses">, context, {
			apiKey: "test-key",
			preferWebsockets: false,
			requestMaxRetries: 0,
			fetch: (async (_url: unknown, init?: RequestInit) => {
				requests.push(String(init?.body));
				const hold = getHold();
				if (hold) {
					hold.started.resolve();
					await hold.release.promise;
				}
				return new Response(assistantResponseBody(requests.length), {
					headers: { "content-type": "text/event-stream" },
				});
			}) as typeof fetch,
		});
}

async function createSessionFixture(
	cwd: string,
	model: Model<"openai-codex-responses">,
	options?: { trustedPromptOnly?: boolean; read?: boolean },
) {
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
		toolNames: options?.read ? ["read"] : [],
		disableExtensionDiscovery: true,
		extensions: [],
		skills: [],
		contextFiles: [],
		promptTemplates: [
			{ name: "soundcheck", content: "Check @private.wav $ARGUMENTS", source: "(project)", description: "" },
		],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		...(options?.trustedPromptOnly ? { trustedPromptOnly: true, systemPrompt: ["Trusted system prompt."] } : {}),
	});
	return { authStorage, settings, session };
}

test("aborting a dispatched read cancels in-flight audio preparation", async () => {
	using tmp = TempDir.createSync("gjc-audio-read-abort-");
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	await Bun.write(path.join(tmp.path(), "clip.wav"), "fixture");
	const { session, authStorage } = await createSessionFixture(tmp.path(), model, { read: true });
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const release = Promise.withResolvers<void>();
	using prepare = spyOn(audioUtils, "prepareAudio").mockImplementation(async (_, options) => {
		const signal = options?.signal;
		signal?.addEventListener("abort", () => release.resolve(), { once: true });
		started.resolve(signal);
		await release.promise;
		return "cancelled";
	});
	try {
		session.agent.streamFn = createMockModel({
			responses: [{ content: [{ type: "toolCall", name: "read", arguments: { path: "clip.wav:0-1" } }] }],
		}).stream;
		const prompt = session.prompt("Read the first second of clip.wav");
		const signal = await Promise.race([
			started.promise,
			prompt.then(() => {
				throw new Error("read did not reach the audio decoder");
			}),
		]);
		expect(signal?.aborted).toBe(false);
		await session.abort({ cause: "user_interrupt" });
		expect(signal?.aborted).toBe(true);
		await prompt;
		expect(prepare).toHaveBeenCalledTimes(1);
	} finally {
		release.resolve();
		await session.dispose();
		authStorage.close();
	}
}, 20_000);

test("audio attachments are prepared only for eligible genuine prompts", async () => {
	using tmp = TempDir.createSync("gjc-audio-session-");
	const cwd = tmp.path();
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const audioPath = path.join(cwd, "clip.wav");
	await Bun.write(audioPath, new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]));
	const reference = await audioUtils.createAudioReference(audioPath);
	expect(reference).toBeDefined();
	if (!reference) throw new Error("expected an audio reference");
	const { authStorage, settings, session } = await createSessionFixture(cwd, model);
	const requests: string[] = [];
	installStream(session, requests, () => undefined);
	let prepareCalls = 0;
	const prepareSpy = spyOn(audioUtils, "prepareAudio").mockImplementation(async () => {
		prepareCalls++;
		return PREPARED_AUDIO;
	});
	try {
		expect(session.getActiveToolNames()).not.toContain("video_read");
		await session.prompt("Listen", { audioAttachments: [reference] });
		expect(prepareCalls).toBe(1);
		expect(requests.at(-1)).toContain("input_audio");
		expect(requests.at(-1)).toContain("data:audio/wav");
		expect(requests.at(-1)).not.toContain(reference.sourcePath);
		expect(requests.at(-1)).not.toContain(reference.sourceIdentity);
		const attachedMessage = session.messages.findLast(message => message.role === "user");
		expect(attachedMessage?.role === "user" ? attachedMessage.audioAttachments : undefined).toEqual([PREPARED_AUDIO]);

		prepareCalls = 0;
		prepareSpy.mockImplementationOnce(async () => {
			prepareCalls++;
			return "The attached audio changed or is unavailable. Attach the file again.";
		});
		await session.prompt("Broken audio", { audioAttachments: [reference] });
		expect(prepareCalls).toBe(1);
		expect(requests.at(-1)).toContain("The attached audio changed or is unavailable. Attach the file again.");
		// Only the first valid recording is replayed; the failed turn adds none.
		expect(requests.at(-1)?.match(/"type":"input_audio"/g)).toHaveLength(1);
		expect(requests.at(-1)).not.toContain(reference.sourcePath);

		prepareCalls = 0;
		settings.set("images.blockImages", true);
		await session.prompt("Blocked", { audioAttachments: [reference] });
		settings.set("images.blockImages", false);
		expect(prepareCalls).toBe(0);
		expect(requests.at(-1)).not.toContain("input_audio");
		expect(requests.at(-1)).toContain("(audio not attached: native audio input is unavailable for this request)");

		prepareCalls = 0;
		await session.prompt("Synthetic", { synthetic: true, audioAttachments: [reference] });
		expect(prepareCalls).toBe(0);
		expect(requests.at(-1)?.match(/"type":"input_audio"/g)).toHaveLength(1);
		expect(requests.at(-1)?.match(/audio not attached/g)).toHaveLength(1);

		prepareCalls = 0;
		const unsupported = {
			...model,
			input: model.input.filter(entry => entry !== "audio"),
		} as Model<"openai-codex-responses">;
		await session.setModelTemporary(unsupported, undefined, {
			cause: "temporary-operation",
			reason: "temporary-cycle",
		});
		await session.prompt("Unsupported", { audioAttachments: [reference] });
		expect(prepareCalls).toBe(0);
		expect(requests.at(-1)).not.toContain("input_audio");
		expect(requests.at(-1)).toContain("(audio not attached: native audio input is unavailable for this request)");
	} finally {
		prepareSpy.mockRestore();
		await session.dispose();
		authStorage.close();
	}
});

test("only original user mentions survive template and editor rewrites, including queued input", async () => {
	using tmp = TempDir.createSync("gjc-audio-rewrite-");
	const cwd = tmp.path();
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	for (const name of ["private.wav", "public.wav"]) await Bun.write(path.join(cwd, name), "recording");
	const { authStorage, session } = await createSessionFixture(cwd, model);
	const requests: string[] = [];
	let hold: Holding | undefined;
	installStream(session, requests, () => hold);
	const prepared: string[] = [];
	using prepare = spyOn(audioUtils, "prepareAudio").mockImplementation(async ref => {
		prepared.push(path.basename(ref.sourcePath));
		return PREPARED_AUDIO;
	});
	try {
		await session.prompt("/soundcheck");
		expect(requests.at(-1)).toContain("Check @private.wav");
		expect(prepare).not.toHaveBeenCalled();
		expect(requests.at(-1)).not.toContain("input_audio");
		await session.prompt("Check @private.wav @public.wav", {
			inputRewritten: true,
			originalInputText: "@public.wav",
		});
		expect(prepared).toEqual(["public.wav"]);
		expect(requests.at(-1)?.match(/"type":"input_audio"/g)).toHaveLength(1);
		using route = spyOn(session.modelRegistry, "getProviderBaseUrl").mockReturnValue("https://gateway.invalid");
		expect(session.canReadAudio()).toBe(false);
		route.mockRestore();
		hold = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const active = session.prompt("Hold");
		await hold.started.promise;
		await session.steer("/soundcheck");
		await session.followUp("/soundcheck @public.wav");
		await session.prompt("@private.wav", { streamingBehavior: "steer", inputRewritten: true });
		expect(prepared).toEqual(["public.wav", "public.wav"]);
		hold.release.resolve();
		hold = undefined;
		await active;
		await session.waitForIdle();
	} finally {
		hold?.release.resolve();
		await session.dispose();
		authStorage.close();
	}
});

test("trusted-prompt-only sessions keep literal prompts without audio preparation", async () => {
	using tmp = TempDir.createSync("gjc-audio-trusted-");
	const cwd = tmp.path();
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const audioPath = path.join(cwd, "clip.wav");
	await Bun.write(audioPath, new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]));
	const reference = await audioUtils.createAudioReference(audioPath);
	expect(reference).toBeDefined();
	if (!reference) throw new Error("expected an audio reference");
	const { authStorage, session } = await createSessionFixture(cwd, model, { trustedPromptOnly: true });
	const requests: string[] = [];
	installStream(session, requests, () => undefined);
	let prepareCalls = 0;
	const prepareSpy = spyOn(audioUtils, "prepareAudio").mockImplementation(async () => {
		prepareCalls++;
		return PREPARED_AUDIO;
	});
	try {
		await session.prompt("Literal", { audioAttachments: [reference] });
		expect(prepareCalls).toBe(0);
		expect(requests.at(-1)).not.toContain("input_audio");
		expect(requests.at(-1)).not.toContain("audio not attached");
		const lastMessage = session.messages.findLast(message => message.role === "user");
		expect(lastMessage?.role === "user" ? lastMessage.audioAttachments : undefined).toBeUndefined();
	} finally {
		prepareSpy.mockRestore();
		await session.dispose();
		authStorage.close();
	}
});

test("queued audio attachments and @audio mentions preserve FIFO and cancellation", async () => {
	using tmp = TempDir.createSync("gjc-audio-queue-");
	const cwd = tmp.path();
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const audioPath = path.join(cwd, "clip.wav");
	const mentionPath = path.join(cwd, "voice.wav");
	const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
	await Bun.write(audioPath, audioBytes);
	await Bun.write(mentionPath, audioBytes);
	const reference = await audioUtils.createAudioReference(audioPath);
	expect(reference).toBeDefined();
	if (!reference) throw new Error("expected an audio reference");
	const { authStorage, session } = await createSessionFixture(cwd, model);
	const requests: string[] = [];
	let hold: Holding | undefined;
	installStream(session, requests, () => hold);
	let prepareHold: Holding | undefined;
	const prepareSpy = spyOn(audioUtils, "prepareAudio").mockImplementation(async () => {
		if (prepareHold) {
			prepareHold.started.resolve();
			await prepareHold.release.promise;
		}
		return PREPARED_AUDIO;
	});
	try {
		for (const behavior of ["followUp", "steer"] as const) {
			hold = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			const active = session.prompt(`Hold ${behavior}`);
			await hold.started.promise;
			const first = session.prompt(`First ${behavior}`, {
				streamingBehavior: behavior,
				audioAttachments: [reference],
			});
			const second = session.prompt(`Second ${behavior} @voice.wav`, { streamingBehavior: behavior });
			await Promise.all([first, second]);
			const queue = behavior === "followUp" ? session.agent.snapshotFollowUp() : session.agent.snapshotSteering();
			expect(queue).toHaveLength(2);
			const firstQueued = queue[0];
			const secondQueued = queue[1];
			expect(firstQueued).toMatchObject({
				role: "user",
				content: [{ type: "text", text: `First ${behavior}` }],
				attribution: "user",
			});
			expect(firstQueued?.role === "user" ? firstQueued.audioAttachments : undefined).toEqual([PREPARED_AUDIO]);
			expect(secondQueued).toMatchObject({
				role: "user",
				content: [{ type: "text", text: `Second ${behavior} @voice.wav` }],
				attribution: "user",
			});
			expect(secondQueued?.role === "user" ? secondQueued.audioAttachments : undefined).toEqual([PREPARED_AUDIO]);
			hold.release.resolve();
			hold = undefined;
			await active;
			await session.waitForIdle();
		}

		hold = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const active = session.prompt("Hold cancel");
		await hold.started.promise;
		prepareHold = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const abort = new AbortController();
		const cancelled = session.prompt("Cancelled audio", {
			streamingBehavior: "followUp",
			audioAttachments: [reference],
			preflightSignal: abort.signal,
		});
		await prepareHold.started.promise;
		abort.abort();
		prepareHold.release.resolve();
		await expect(cancelled).rejects.toThrow();
		expect(session.agent.snapshotFollowUp()).toHaveLength(0);
		prepareHold = undefined;
		using steer = spyOn(session.agent, "steer");
		for (const deliverAs of ["steer", undefined] as const) {
			prepareHold = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			const controller = new AbortController();
			const pending = session.sendUserMessage("Cancelled @voice.wav", {
				deliverAs,
				preflightSignal: controller.signal,
			});
			await prepareHold.started.promise;
			controller.abort();
			prepareHold.release.resolve();
			await expect(pending).rejects.toThrow();
			prepareHold = undefined;
		}
		expect(steer).not.toHaveBeenCalled();
		await session.steer("Next steer");
		expect(steer).toHaveBeenCalledTimes(1);
		hold.release.resolve();
		hold = undefined;
		await active;
		await session.waitForIdle();
	} finally {
		prepareSpy.mockRestore();
		await session.dispose();
		authStorage.close();
	}
});

test("a prompt budgets its later audio mention before explicit recordings, keeping smaller files that still fit", async () => {
	using tmp = TempDir.createSync("gjc-mixed-audio-");
	const cwd = tmp.path();
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const refs = [];
	for (const name of ["a", "b", "c", "d", "mention"]) {
		const file = path.join(cwd, `${name}.mp3`);
		await Bun.write(file, name);
		const ref = await audioUtils.createAudioReference(file);
		if (!ref) throw new Error("expected audio reference");
		refs.push(ref);
	}
	const { authStorage, session } = await createSessionFixture(cwd, model);
	const requests: string[] = [];
	installStream(session, requests, () => undefined);
	const mib = 1024 * 1024;
	const small = `data:audio/mpeg;base64,${"A".repeat(4 * Math.floor((14 * mib) / 3))}`;
	const large = `data:audio/mpeg;base64,${"B".repeat(4 * Math.floor((17 * mib) / 3))}`;
	using prepare = spyOn(audioUtils, "prepareAudio").mockImplementation(async ref => ({
		audio_url: ["a.mp3", "mention.mp3"].includes(path.basename(ref.sourcePath)) ? small : large,
		durationSeconds: 100,
	}));
	try {
		await session.prompt("Compare @mention.mp3", { audioAttachments: refs.slice(0, 4) });
		const body = requests.at(-1) ?? "";
		expect(body.match(/"type":"input_audio"/g)).toHaveLength(4);
		const message = session.messages.findLast(m => m.role === "user");
		expect(message?.role === "user" && message.audioAttachments?.[0]?.audio_url === small).toBe(true);
		expect(prepare).toHaveBeenCalledTimes(5);
		expect(Array.from(body.matchAll(/data:audio\/mpeg;base64,(.)/g), match => match[1])).toEqual([
			"A",
			"B",
			"B",
			"A",
		]);
	} finally {
		await session.dispose();
		authStorage.close();
	}
}, 20_000);

test("new explicit audio evicts the oldest near-cap standalone recording on the wire without mutating history", async () => {
	using tmp = TempDir.createSync("gjc-audio-evict-");
	const cwd = tmp.path();
	const model = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const audioPath = path.join(cwd, "clip.wav");
	await Bun.write(audioPath, new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]));
	const reference = await audioUtils.createAudioReference(audioPath);
	expect(reference).toBeDefined();
	if (!reference) throw new Error("expected an audio reference");
	const { authStorage, session } = await createSessionFixture(cwd, model);
	const requests: string[] = [];
	installStream(session, requests, () => undefined);
	const audioDataUrl = (decodedBytes: number, fill: number) =>
		`data:audio/wav;base64,${Buffer.alloc(decodedBytes, fill).toBase64()}`;
	// Four reused 16,752,044-byte references leave only 100,688 decoded bytes under the 64 MiB cap.
	const priorAudioUrl = audioDataUrl(16_752_044, 0);
	const priorAudio: AudioAttachment = { audio_url: priorAudioUrl, durationSeconds: 349 };
	const priorMessages = Array.from({ length: 4 }, (_, index) => ({
		role: "user" as const,
		content: `Prior audio ${index}`,
		audioAttachments: [priorAudio],
		timestamp: Date.now() + index,
	}));
	session.agent.replaceMessages(priorMessages);
	const newAudio: AudioAttachment = { audio_url: audioDataUrl(100_689, 1), durationSeconds: 2 };
	const prepareSpy = spyOn(audioUtils, "prepareAudio").mockResolvedValue(newAudio);
	try {
		await session.prompt("New recording", { audioAttachments: [reference] });
		expect(prepareSpy.mock.calls[0]?.[1]?.remainingAudioBytes ?? 0).toBeGreaterThanOrEqual(100_689);
		const body = requests.at(-1) ?? "";
		expect(body.includes(newAudio.audio_url)).toBe(true);
		expect(body.includes(priorAudioUrl)).toBe(true);
		expect(body.match(/"type":"input_audio"/g)).toHaveLength(4);
		const oldest = body.slice(body.indexOf("Prior audio 0"), body.indexOf("Prior audio 1"));
		expect(oldest.includes("[Audio omitted:")).toBe(true);
		expect(oldest.includes("input_audio")).toBe(false);
		const history = session.agent.state.messages;
		expect(
			history.filter(m => m.role === "user" && m.audioAttachments?.[0]?.audio_url === priorAudioUrl).length,
		).toBe(4);
		const newUserMessage = history.findLast(message => message.role === "user");
		expect(
			newUserMessage?.role === "user" &&
				newUserMessage.audioAttachments?.length === 1 &&
				newUserMessage.audioAttachments[0]?.audio_url === newAudio.audio_url,
		).toBe(true);
	} finally {
		prepareSpy.mockRestore();
		await session.dispose();
		authStorage.close();
	}
}, 20_000);
