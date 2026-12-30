import { expect, test } from "bun:test";
import * as path from "node:path";
import { getBundledModel, type Model, type VideoReferenceContent } from "@gajae-code/ai/core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { TempDir } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

test("image-capable models prepare sampled previews while text-only models get a clear diagnostic", async () => {
	using tmp = TempDir.createSync("gjc-video-frames-session-");
	const cwd = tmp.path();
	const imageModel = getBundledModel("openai", "gpt-6.2-sol") as Model<"openai-responses">;
	const textOnly = getBundledModel("openai", "gpt-4") as Model<"openai-responses">;
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	authStorage.setRuntimeApiKey("openai", "test-key");
	const settings = Settings.isolated({ "compaction.enabled": false });
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		sessionManager: SessionManager.inMemory(cwd),
		authStorage,
		settings,
		model: imageModel,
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
	const reference: VideoReferenceContent = {
		type: "video",
		videoId: "clip",
		mimeType: "video/mp4",
		sourcePath: path.join(cwd, "missing.mp4"),
	};
	session.agent.streamFn = createMockModel({
		responses: [{ content: ["Done."] }, { content: ["Still done."] }],
	}).stream;
	try {
		expect(session.getActiveToolNames()).toContain("video_read");
		await session.prompt("Inspect the clip", { videoReferences: [reference] });
		const attached = session.messages.findLast(message => message.role === "user");
		if (attached?.role !== "user") throw new Error("expected a user message");
		expect(attached.videoReferences?.[0]?.codexPreview).toBeDefined();

		await session.setModelTemporary(textOnly, undefined, {
			cause: "temporary-operation",
			reason: "temporary-cycle",
		});
		expect(session.getActiveToolNames()).not.toContain("video_read");
		await session.prompt("Inspect the clip again", { videoReferences: [reference] });
		const rejected = session.messages.findLast(message => message.role === "user");
		if (rejected?.role !== "user") throw new Error("expected a user message");
		expect(rejected.videoReferences).toBeUndefined();
		const text = Array.isArray(rejected.content)
			? rejected.content
					.filter((block): block is { type: "text"; text: string } => block.type === "text")
					.map(block => block.text)
					.join("\n")
			: rejected.content;
		expect(text).toContain("(video not attached: the active model does not accept images)");
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
