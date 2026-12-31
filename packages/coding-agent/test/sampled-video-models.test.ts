import { expect, test } from "bun:test";
import * as path from "node:path";
import type { Context } from "@gajae-code/ai";
import { getBundledModel, type Model } from "@gajae-code/ai/core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { buildParams } from "@gajae-code/ai/providers/openai-responses";
import { TempDir } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const previewFrame = "data:image/jpeg;base64,YQ==";

function clip(sourcePath: string) {
	return {
		type: "video" as const,
		videoId: "clip-1",
		mimeType: "video/mp4" as const,
		sourcePath,
		codexPreview: {
			durationSeconds: 2,
			width: 64,
			height: 48,
			frames: [{ timestamp_seconds: 0.5, image_url: previewFrame }],
		},
	};
}

test("switches between native Astra, sampled image models, and text-only models in both directions", async () => {
	using tmp = TempDir.createSync("gjc-sampled-model-switch-");
	const cwd = tmp.path();
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	authStorage.setRuntimeApiKey("openai", "test-key");
	const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
	const astra = getBundledModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
	const image = getBundledModel("openai", "gpt-4.1") as Model<"openai-responses">;
	const text = getBundledModel("openai", "gpt-4") as Model<"openai-responses">;
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		sessionManager: SessionManager.inMemory(cwd),
		authStorage,
		settings,
		model: astra,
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
		const requests: { active: Model; context: Context }[] = [];
		const mock = createMockModel({ responses: Array.from({ length: 20 }, () => ({ content: ["Done."] })) });
		session.agent.streamFn = (active, context, options) => {
			requests.push({ active, context });
			return mock.stream(active, context, options);
		};
		const source = path.join(cwd, "clip.mp4");
		expect(session.getActiveToolNames()).toContain("video_read");
		await session.prompt("Inspect this clip", { videoReferences: [clip(source)] });
		const first = requests.at(-1)!;
		const native = buildParams(
			first.active,
			first.context,
			undefined,
			undefined,
			"none",
			first.active.baseUrl,
		).params;
		expect(JSON.stringify(native.input)).toContain('"type":"input_video_reference"');
		expect(JSON.stringify(native.tools)).toContain('"type":"video_read"');

		await session.setModelTemporary(image, undefined, {
			cause: "temporary-operation",
			reason: "temporary-cycle",
		});
		expect(session.getActiveToolNames()).toContain("video_read");
		await session.prompt("Inspect another clip", { videoReferences: [clip(source)] });
		const sampled = requests.at(-1)!;
		expect(sampled.active.id).toBe(image.id);
		expect(sampled.context.tools?.some(tool => tool.name === "video_read")).toBe(true);
		const sampledParams = buildParams(sampled.active, sampled.context, undefined, undefined, "none").params;
		const sampledRaw = JSON.stringify(sampledParams);
		expect(sampledRaw).toContain("clip-1");
		expect(sampledRaw).toContain("sound not included for this model");
		expect(sampledRaw).toContain(previewFrame);
		expect(sampledRaw).not.toMatch(/input_video_reference|video_read_call/);
		expect(sampledParams.tools as unknown).toContainEqual(expect.objectContaining({ name: "video_read" }));
		expect((sampledParams.tools as Array<{ type?: string }>).some(tool => tool.type === "video_read")).toBe(false);

		await session.setModelTemporary(astra, undefined, {
			cause: "temporary-operation",
			reason: "temporary-cycle",
		});
		expect(session.getActiveToolNames()).toContain("video_read");
		await session.prompt("Back on native", { videoReferences: [clip(source)] });
		const back = requests.at(-1)!;
		expect(back.active.id).toBe(astra.id);
		const backParams = buildParams(
			back.active,
			back.context,
			undefined,
			undefined,
			"none",
			back.active.baseUrl,
		).params;
		expect(JSON.stringify(backParams.input)).toContain('"type":"input_video_reference"');
		expect(JSON.stringify(backParams.input)).not.toContain("base64");
		expect(backParams.tools as unknown).toContainEqual({ type: "video_read", execution: "client" });

		await session.setModelTemporary(text, undefined, {
			cause: "temporary-operation",
			reason: "temporary-cycle",
		});
		expect(session.getActiveToolNames()).not.toContain("video_read");
		await session.prompt("Text only", { videoReferences: [clip(source)] });
		const textRequest = requests.at(-1)!;
		const textUser = textRequest.context.messages.at(-1);
		expect(textUser?.role).toBe("user");
		if (textUser?.role !== "user") throw new Error("Missing user message");
		expect(JSON.stringify(textUser.content)).toContain(
			"(video not attached: this model does not accept images, so video frames cannot be sent)",
		);
		expect(textUser.videoReferences).toBeUndefined();
		expect(JSON.stringify(textUser.content)).not.toContain("base64");
	} finally {
		await session.dispose();
		authStorage.close();
	}
});

test("images.blockImages suppresses video_read and explains why attachments were not sent", async () => {
	using tmp = TempDir.createSync("gjc-blocked-video-");
	const cwd = tmp.path();
	const file = path.join(cwd, "clip.mp4");
	await Bun.write(file, "not decoded when images are blocked");
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	authStorage.setRuntimeApiKey("openai", "test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"images.blockImages": true,
	});
	const model = getBundledModel("openai", "gpt-4.1") as Model<"openai-responses">;
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		sessionManager: SessionManager.inMemory(cwd),
		authStorage,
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
		const requests: { active: Model; context: Context }[] = [];
		const mock = createMockModel({ responses: Array.from({ length: 5 }, () => ({ content: ["Done."] })) });
		session.agent.streamFn = (active, context, options) => {
			requests.push({ active, context });
			return mock.stream(active, context, options);
		};
		expect(session.getActiveToolNames()).not.toContain("video_read");
		const clipSource = clip(file);
		await session.prompt("Inspect @clip.mp4", { videoReferences: [clipSource] });
		const request = requests.at(-1)!;
		const user = request.context.messages.findLast(message => message.role === "user");
		expect(user?.role).toBe("user");
		if (user?.role !== "user") throw new Error("Missing user message");
		expect(JSON.stringify(user.content)).toContain("image input is disabled by images.blockImages");
		expect(user.videoReferences).toBeUndefined();
		expect(JSON.stringify(request.context.messages)).not.toContain(previewFrame);
		expect(request.context.tools?.some(tool => tool.name === "video_read")).toBe(false);
		const params = buildParams(request.active, request.context, undefined, undefined, "none").params;
		expect(JSON.stringify(params.input)).not.toMatch(/input_video_reference|video_read_call|base64|data:image/);
		const tools = (params.tools ?? []) as Array<{ type?: string; name?: string }>;
		expect(tools.some(tool => tool.type === "video_read" || tool.name === "video_read")).toBe(false);
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
