import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Context } from "@gajae-code/ai";
import { getBundledModel, type Model } from "@gajae-code/ai/core";
import { streamGoogle } from "@gajae-code/ai/providers/google";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { buildParams } from "@gajae-code/ai/providers/openai-responses";
import { TempDir } from "@gajae-code/utils";
import { $ } from "bun";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { omitPrivateMediaData } from "../src/session/private-media";
import { SessionManager } from "../src/session/session-manager";

const sseDone = "data: [DONE]\n\n";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
	"Google inline video switches to sampled frames and back, respects blocked images, and keeps bytes out of history",
	async () => {
		using tmp = TempDir.createSync("gjc-google-inline-session-");
		const cwd = tmp.path();
		const file = path.join(cwd, "demo.mp4");
		await $`ffmpeg -v error -f lavfi -i testsrc2=s=96x64:d=1:r=4 -c:v mpeg4 ${file}`;
		const videoBase64 = Buffer.from(await Bun.file(file).arrayBuffer()).toString("base64");
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.setRuntimeApiKey("google", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const google = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
		const openai = getBundledModel("openai", "gpt-4.1") as Model<"openai-responses">;
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			settings,
			model: google,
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
			const googleBodies: string[] = [];
			const mock = createMockModel({ responses: Array.from({ length: 20 }, () => ({ content: ["Done."] })) });
			session.agent.streamFn = (active, context, options) => {
				requests.push({ active: active as Model, context });
				if (active.provider === "google") {
					return streamGoogle(active as Model<"google-generative-ai">, context, {
						apiKey: "test-key",
						fetch: (async (_url: unknown, init?: RequestInit) => {
							googleBodies.push(String(init?.body ?? ""));
							return new Response(sseDone, {
								status: 200,
								headers: { "content-type": "text/event-stream" },
							});
						}) as typeof fetch,
					});
				}
				return mock.stream(active, context, options);
			};

			expect(session.getActiveToolNames()).toContain("video_read");
			await session.prompt("Inspect @demo.mp4");
			expect(googleBodies).toHaveLength(1);
			expect(googleBodies[0]).toContain(`"mimeType":"video/mp4","data":"${videoBase64}"`);
			expect(googleBodies[0]).not.toMatch(/sourcePath|sourceIdentity|codexPreview/);
			expect(googleBodies[0]).not.toContain(await fs.realpath(file));
			expect(JSON.stringify(session.messages)).not.toContain(videoBase64);
			expect(JSON.stringify(session.messages, omitPrivateMediaData)).not.toContain(await fs.realpath(file));

			await session.setModelTemporary(openai, undefined, {
				cause: "temporary-operation",
				reason: "temporary-cycle",
			});
			await session.prompt("Inspect the sampled frames");
			const openaiRequest = requests.at(-1);
			expect(openaiRequest?.active.id).toBe(openai.id);
			if (!openaiRequest) throw new Error("Missing OpenAI request");
			const openaiParams = buildParams(
				openaiRequest.active as Model<"openai-responses">,
				openaiRequest.context,
				undefined,
				undefined,
				"none",
			).params;
			const openaiRaw = JSON.stringify(openaiParams);
			expect(openaiRaw).toContain("data:image/jpeg;base64,");
			expect(openaiRaw).not.toContain(videoBase64);
			expect(openaiRaw).not.toMatch(/sourcePath|sourceIdentity|codexPreview/);

			await session.setModelTemporary(google, undefined, {
				cause: "temporary-operation",
				reason: "temporary-cycle",
			});
			await session.prompt("Inspect the inline video again");
			expect(googleBodies).toHaveLength(2);
			expect(googleBodies[1]).toContain(`"mimeType":"video/mp4","data":"${videoBase64}"`);
			expect(googleBodies[1]).not.toMatch(/sourcePath|sourceIdentity|codexPreview/);

			settings.set("images.blockImages", true);
			await session.prompt("Blocked images");
			expect(googleBodies).toHaveLength(3);
			expect(googleBodies[2]).not.toContain(`"mimeType":"video/`);
			expect(googleBodies[2]).not.toContain(`"mimeType":"image/jpeg"`);
			expect(googleBodies[2]).not.toContain(videoBase64);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	},
	30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
	"Google inline video falls back to sampled frames when the source changes or is deleted",
	async () => {
		using tmp = TempDir.createSync("gjc-google-inline-source-");
		const cwd = tmp.path();
		const file = path.join(cwd, "demo.mp4");
		await $`ffmpeg -v error -f lavfi -i testsrc2=s=96x64:d=1:r=4 -c:v mpeg4 ${file}`;
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.setRuntimeApiKey("google", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const google = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			settings,
			model: google,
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
			const googleBodies: string[] = [];
			session.agent.streamFn = (active, context) =>
				streamGoogle(active as Model<"google-generative-ai">, context, {
					apiKey: "test-key",
					fetch: (async (_url: unknown, init?: RequestInit) => {
						googleBodies.push(String(init?.body ?? ""));
						return new Response(sseDone, {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						});
					}) as typeof fetch,
				});
			await session.prompt("Inspect @demo.mp4");
			expect(googleBodies[0]).toContain(`"mimeType":"video/`);

			await fs.writeFile(file, "changed source video with a different size");
			await session.prompt("Source changed");
			expect(googleBodies[1]).not.toContain(`"mimeType":"video/`);
			expect(googleBodies[1]).toContain(`"mimeType":"image/jpeg"`);

			await fs.rm(file);
			await session.prompt("Source deleted");
			expect(googleBodies[2]).not.toContain(`"mimeType":"video/`);
			expect(googleBodies[2]).toContain(`"mimeType":"image/jpeg"`);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	},
	30_000,
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
	"Google inline video resumes, branches, and compacts without storing inline bytes",
	async () => {
		using tmp = TempDir.createSync("gjc-google-inline-resume-");
		const cwd = tmp.path();
		const sessionsDir = path.join(cwd, "sessions");
		const file = path.join(cwd, "demo.mp4");
		await $`ffmpeg -v error -f lavfi -i testsrc2=s=96x64:d=1:r=4 -c:v mpeg4 ${file}`;
		const videoBase64 = Buffer.from(await Bun.file(file).arrayBuffer()).toString("base64");
		const canonical = await fs.realpath(file);
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.setRuntimeApiKey("google", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const google = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
		const makeSession = async (sessionManager: SessionManager) => {
			const created = await createAgentSession({
				cwd,
				agentDir: cwd,
				sessionManager,
				authStorage,
				settings,
				model: google,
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
			const bodies: string[] = [];
			created.session.agent.streamFn = (active, context) =>
				streamGoogle(active as Model<"google-generative-ai">, context, {
					apiKey: "test-key",
					fetch: (async (_url: unknown, init?: RequestInit) => {
						bodies.push(String(init?.body ?? ""));
						return new Response(sseDone, {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						});
					}) as typeof fetch,
				});
			return { session: created.session, bodies };
		};

		let sessionFile: string | undefined;
		let branchPointId: string | undefined;
		const manager = SessionManager.create(cwd, sessionsDir);
		const first = await makeSession(manager);
		try {
			await first.session.prompt("Inspect @demo.mp4");
			expect(first.bodies[0]).toContain(videoBase64);
			const branchPoint = first.session.sessionManager.getLeafId();
			if (!branchPoint) throw new Error("Expected branch point");
			branchPointId = branchPoint;
			await first.session.sessionManager.ensureOnDisk();
			await first.session.sessionManager.flush();
			sessionFile = first.session.sessionManager.getSessionFile();
		} finally {
			await first.session.dispose();
		}
		if (!sessionFile || !branchPointId) throw new Error("Expected persisted session data");
		const saved = await Bun.file(sessionFile).text();
		expect(saved).not.toContain(videoBase64);

		const resumedManager = await SessionManager.open(sessionFile, sessionsDir);
		const resumed = await makeSession(resumedManager);
		try {
			await resumed.session.prompt("Continue inline");
			expect(resumed.bodies[0]).toContain(videoBase64);
			expect(JSON.stringify(resumed.session.messages, omitPrivateMediaData)).not.toContain(canonical);
			const compact = resumed.session.sessionManager;
			compact.appendCompaction("summary", "short", compact.getLeafId()!, 42);
			resumed.session.agent.replaceMessages(compact.buildSessionContext().messages, {
				historyRewrite: { reason: "compaction" },
			});
			await resumed.session.prompt("After compaction");
			expect(resumed.bodies[1]).not.toContain(videoBase64);
		} finally {
			await resumed.session.dispose();
		}

		const branchSource = await SessionManager.open(sessionFile, sessionsDir);
		const branchFile = branchSource.createBranchedSession(branchPointId);
		await branchSource.close();
		if (!branchFile) throw new Error("Expected branched session");
		const branchManager = await SessionManager.open(branchFile, sessionsDir);
		const branched = await makeSession(branchManager);
		try {
			await branched.session.prompt("Branch inline");
			expect(branched.bodies[0]).toContain(videoBase64);
		} finally {
			await branched.session.dispose();
			authStorage.close();
		}
	},
	30_000,
);
