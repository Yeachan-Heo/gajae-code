import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentState } from "@gajae-code/agent-core";
import { exportFromFile, exportSessionToHtml } from "@gajae-code/coding-agent/export/html";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

const API_KEY = "sk-htmlExportFakeKey1234";
const GITHUB_TOKEN = "ghp_htmlExportFakeToken123456";
const ESCAPED_CREDENTIAL = String.raw`password=\"correct horse battery\" payload={\"password\":\"correct horse battery\"}`;
const ESCAPED_BACKTICK_CREDENTIAL = "password=\\`shell-escaped horse battery staple\\`";
const BACKTICK_QUOTED_KEY_CREDENTIAL = "`password`=`backtick-key horse battery staple`";
const ESCAPED_BACKTICK_QUOTED_KEY_CREDENTIAL = "\\`password\\`=\\`escaped-backtick-key horse battery staple\\`";
const ORDINARY_SENTENCE = "The harbor ferry leaves at noon.";
const QUOTED_SENTENCE = 'he said "hello" and walked on';
const VIDEO_SOURCE_PATH = "/private/attachments/hidden-video.mp4";
const VIDEO_SOURCE_IDENTITY = "2049:41001:987654:1700000000000000000:1700000000000000001";
const MENTION_VIDEO_SOURCE_PATH = "/private/attachments/mentioned-video.mov";
const MENTION_VIDEO_SOURCE_IDENTITY = "2049:41002:123456:1700000000000000002:1700000000000000003";
const VIDEO_FRAME_URL = "data:image/jpeg;base64,VklERU8tRlJBTUUtREFUQQ==";
const VIDEO_AUDIO_URL = "data:audio/wav;base64,VklERU8tQVVESU8tREFUQQ==";
const RAW_VIDEO_FRAME_URL = "data:image/png;base64,UkFXLVZJREVPLUZSQU1F";
const RAW_VIDEO_AUDIO_URL = "data:audio/mp4;base64,UkFXLVZJREVPLUFVRElP";
const COMPACT_VIDEO_FRAME_URL = "data:image/jpeg;base64,Q09NUEFDVC1WSURFTy1GUkFNRQ==";
const COMPACT_VIDEO_AUDIO_URL = "data:audio/wav;base64,Q09NUEFDVC1WSURFTy1BVURJTw==";
const CODEX_PREVIEW_FRAME_URL = "data:image/jpeg;base64,Q09ERVgtUFJFVklFVy1GUkFNRQ==";
const CODEX_PREVIEW_LAST_FRAME_URL = "data:image/jpeg;base64,Q09ERVgtUFJFVklFVy1MQVNU";
const CODEX_MENTION_PREVIEW_FRAME_URL = "data:image/jpeg;base64,Q09ERVgtTUVOVElPTi1GUkFNRQ==";
const CODEX_RESULT_FRAME_URL = "data:image/jpeg;base64,Q09ERVgtUkVTVUxULUZSQU1F";
const CODEX_PREVIEW_FALLBACK = "Codex preview unavailable for this clip";
const VISIBLE_IMAGE_DATA = "dmlzaWJsZS1pbWFnZS1kYXRh";
const RAW_VISIBLE_IMAGE_URL = "data:image/png;base64,dmlzaWJsZS1yYXctaW1hZ2U=";
const COMPACT_VISIBLE_IMAGE_URL = "data:image/png;base64,dmlzaWJsZS1jb21wYWN0LWltYWdl";

function embeddedSessionText(html: string): string {
	const match = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
	if (!match?.[1]) throw new Error("HTML export is missing embedded session data");
	return Buffer.from(match[1], "base64").toString("utf8");
}

function stateWith(systemPrompt: string, toolDescription: string): AgentState {
	return {
		systemPrompt: [systemPrompt],
		tools: [{ name: "echo", description: toolDescription }],
	} as unknown as AgentState;
}

type ExportedSessionEntry = {
	type?: string;
	summary?: string;
	preserveData?: { openaiRemoteCompaction?: { replacementHistory?: Array<Record<string, unknown>> } };
	message?: {
		role?: string;
		toolCallId?: string;
		content?: unknown;
		videoReferences?: Array<Record<string, unknown>>;
		files?: Array<{
			path?: string;
			content?: string;
			video?: Record<string, unknown>;
			image?: Record<string, unknown>;
		}>;
		providerMetadata?: {
			type?: string;
			execution?: string;
			codex?: boolean;
			output?: Record<string, unknown>;
		};
		providerPayload?: { type?: string; items?: Array<Record<string, unknown>> };
		details?: Record<string, unknown>;
	};
};

function expectVideoExportRedacted(embedded: string): void {
	for (const secret of [
		VIDEO_SOURCE_PATH,
		VIDEO_SOURCE_IDENTITY,
		MENTION_VIDEO_SOURCE_PATH,
		MENTION_VIDEO_SOURCE_IDENTITY,
		VIDEO_FRAME_URL,
		VIDEO_AUDIO_URL,
		RAW_VIDEO_FRAME_URL,
		RAW_VIDEO_AUDIO_URL,
		COMPACT_VIDEO_FRAME_URL,
		COMPACT_VIDEO_AUDIO_URL,
		CODEX_PREVIEW_FRAME_URL,
		CODEX_PREVIEW_LAST_FRAME_URL,
		CODEX_MENTION_PREVIEW_FRAME_URL,
		CODEX_RESULT_FRAME_URL,
		CODEX_PREVIEW_FALLBACK,
	]) {
		expect(embedded).not.toContain(secret);
	}
	const parsed = JSON.parse(embedded) as { entries: ExportedSessionEntry[] };
	const entries = parsed.entries;
	const user = entries.find(entry => entry.message?.role === "user")?.message;
	if (!user) throw new Error("Expected exported user message");
	expect(user.videoReferences).toEqual([
		{ type: "video", videoId: "video-1", mimeType: "video/mp4" },
		{ type: "video", videoId: "video-2", mimeType: "video/mp4" },
	]);
	const reference = user.videoReferences?.[0];
	if (!reference) throw new Error("Expected exported video reference");
	for (const video of user.videoReferences ?? []) {
		expect(Object.hasOwn(video, "sourcePath")).toBe(false);
		expect(Object.hasOwn(video, "sourceIdentity")).toBe(false);
		expect(Object.hasOwn(video, "codexPreview")).toBe(false);
	}
	expect(user.content).toContainEqual({ type: "image", data: VISIBLE_IMAGE_DATA, mimeType: "image/png" });
	expect(user.content).toContainEqual({ type: "text", text: "describe the video" });
	const rawItems = user.providerPayload?.items ?? [];
	expect(rawItems.some(item => item.type === "video_read_call_output")).toBe(false);
	expect(rawItems).toContainEqual({ type: "input_image", image_url: RAW_VISIBLE_IMAGE_URL });

	const mention = entries.find(entry => entry.message?.role === "fileMention")?.message;
	if (!mention) throw new Error("Expected exported file mention");
	expect(mention.files?.[0]).toMatchObject({ path: "notes.txt", content: "visible notes" });
	const mentionVideo = mention.files?.[1]?.video;
	expect(mentionVideo).toEqual({
		type: "video",
		videoId: "video-mention",
		mimeType: "video/quicktime",
	});
	if (!mentionVideo) throw new Error("Expected exported mentioned video");
	expect(Object.hasOwn(mentionVideo, "sourcePath")).toBe(false);
	expect(Object.hasOwn(mentionVideo, "sourceIdentity")).toBe(false);
	expect(Object.hasOwn(mentionVideo, "codexPreview")).toBe(false);
	expect(mention.files?.[2]?.image).toEqual({ type: "image", data: VISIBLE_IMAGE_DATA, mimeType: "image/png" });

	const toolResult = entries.find(
		entry => entry.message?.role === "toolResult" && entry.message.toolCallId === "call-video",
	)?.message;
	if (!toolResult) throw new Error("Expected exported tool result");
	expect(toolResult.content).toEqual([{ type: "text", text: "2 frames + audio slice" }]);
	expect(toolResult.details).toEqual({ action: "read", videoId: "video-1", frameCount: 2, hasAudio: true });
	expect(toolResult.providerMetadata).toEqual({ type: "video_read", execution: "client", output: {} });

	const codexToolResult = entries.find(
		entry => entry.message?.role === "toolResult" && entry.message.toolCallId === "call-codex-video",
	)?.message;
	if (!codexToolResult) throw new Error("Expected exported codex tool result");
	expect(codexToolResult.content).toEqual([{ type: "text", text: "1 frame" }]);
	expect(codexToolResult.details).toEqual({
		action: "read",
		videoId: "video-mention",
		frameCount: 1,
		hasAudio: false,
	});
	expect(codexToolResult.providerMetadata?.type).toBe("video_read");
	expect(codexToolResult.providerMetadata?.execution).toBe("client");
	expect(codexToolResult.providerMetadata?.output).toEqual({});

	const compaction = entries.find(entry => entry.type === "compaction");
	expect(compaction?.summary).toBe("visible compaction summary");
	expect(compaction?.preserveData?.openaiRemoteCompaction?.replacementHistory).toEqual([
		{ type: "input_image", image_url: COMPACT_VISIBLE_IMAGE_URL },
	]);
}

describe("session HTML export embed", () => {
	it("does not pair a private-key excerpt with a certificate footer", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-excerpt-"));
		const excerpt = "-----BEGIN PRIVATE KEY-----\nRFVNTVlfRVhDRVJQVA==\n-----END CERTIFICATE-----";
		const session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		try {
			session.appendMessage({ role: "user", content: excerpt, timestamp: 1 });
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			expect(embeddedSessionText(await Bun.file(outputPath).text())).toContain(JSON.stringify(excerpt));
		} finally {
			await session.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs a lower-case padded Basic continuation from the embedded session", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-basic-continuation-"));
		const token = "ajphajphajphajp=";
		const session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		try {
			session.appendMessage({ role: "user", content: `Basic\n${token} keep`, timestamp: 1 });
			session.appendMessage({
				role: "user",
				content: `{"detail":"Basic\\n${token} keep"}`,
				timestamp: 2,
			});
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			expect(embedded).not.toContain(token);
			expect(embedded).toContain("«redacted-auth» keep");
		} finally {
			await session.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs a CRLF secret quoted after a possessive from the embedded session", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-crlf-possessive-"));
		const session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		try {
			session.appendMessage({
				role: "user",
				content: [
					"password:",
					"[",
					"users' 'alpha]",
					"Error: FAKECANARYz793'",
					"]",
					"Error: usefulDiagnostic",
					" at main (app.ts:2:3)",
				].join("\r\n"),
				timestamp: 1,
			});
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			expect(embedded).not.toContain("FAKECANARYz793");
			expect(embedded).toContain("Error: usefulDiagnostic");
		} finally {
			await session.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs credential-shaped text from the embedded session", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-scrub-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "user",
				content:
					`${ORDINARY_SENTENCE} ${API_KEY} ${GITHUB_TOKEN} private_token=abc123 AWS_SECRET_ACCESS_KEY=x password="correct horse battery" ` +
					`password=\`correct horse battery staple\` ${BACKTICK_QUOTED_KEY_CREDENTIAL} ${ESCAPED_BACKTICK_QUOTED_KEY_CREDENTIAL} ` +
					`authorization="Bearer abc" Authorization: ApiKey opaque-secret\n${ESCAPED_CREDENTIAL} ${ESCAPED_BACKTICK_CREDENTIAL}`,
				timestamp: 1,
			});
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, stateWith(`system ${API_KEY}`, `tool ${GITHUB_TOKEN}`), { outputPath });
			const html = await Bun.file(outputPath).text();
			const embedded = embeddedSessionText(html);
			const parsed = JSON.parse(embedded) as {
				systemPrompt?: string;
				tools?: Array<{ description?: string }>;
			};
			expect(html).not.toContain(API_KEY);
			expect(html).not.toContain(GITHUB_TOKEN);
			expect(embedded).not.toContain(API_KEY);
			expect(embedded).not.toContain(GITHUB_TOKEN);
			expect(embedded).not.toContain("private_token=abc123");
			expect(embedded).not.toContain("AWS_SECRET_ACCESS_KEY=x");
			expect(embedded).not.toContain("correct horse battery");
			expect(embedded).not.toContain("shell-escaped horse battery staple");
			expect(embedded).not.toContain("backtick-key horse battery staple");
			expect(embedded).not.toContain("escaped-backtick-key horse battery staple");
			expect(embedded).toContain("password=`«redacted»`");
			expect(embedded).not.toContain("Bearer abc");
			expect(embedded).not.toContain("opaque-secret");
			expect(embedded).toContain("«redacted»");
			expect(embedded).toContain("payload=");
			expect(embedded).toContain("«redacted-api-key»");
			expect(embedded).toContain("«redacted-github-token»");
			expect(embedded).toContain(ORDINARY_SENTENCE);
			expect(parsed.systemPrompt).toContain("«redacted-api-key»");
			expect(parsed.tools?.[0]?.description).toContain("«redacted-github-token»");
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs raw-at URL, backtick-container, and compound cookie diagnostics", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-compound-diagnostics-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "user",
				content: [
					"clone: https://alice:correct@horse@example.com/repo.git?keep=1",
					"database: postgresql+asyncpg://alice:opaque-database-password@example.com/db",
					"Endpoint=sb://host/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=opaque-servicebus-secret-123",
					"Endpoint=https://host/;SharedAccessSignature=sv=2026-01-01&sig=opaque-sas-secret&sp=rw",
					"password_confirmation=opaque-snake-confirmation passwordConfirmation=opaque-camel-confirmation",
					'password="correct-horse-"battery-staple note=keep',
					"password=opaque-secret status: failed",
					"password=correct,horse",
					"password=correct;horse",
					"items:\n  - password: |\n      opaque-html-sequence-secret\n    note: keep",
					"password: &credential !!str |\n  opaque-html-anchored-secret\nnote: keep",
					"password=correct horse battery staple token=second-secret note=keep",
					"credentials={secret=abc\nstack frame\nafter=keep",
					"credentials={primary:`alpha}suffix`,secondary:`beta-secret`}",
					"cookie=session=topsecret; csrf=alsosecret",
					"set_cookie=refresh=opaque-refresh-cookie; xsrf=opaque-xsrf-token",
					'password="secret\nstack "frame"\nafter=keep',
				].join("\n"),
				timestamp: 1,
			});
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as { entries: Array<{ message?: { content?: string } }> };
			const exportedContent = parsed.entries[0]?.message?.content;
			for (const secret of [
				"correct@horse",
				"opaque-database-password",
				"opaque-servicebus-secret-123",
				"opaque-sas-secret",
				"correct,horse",
				"correct;horse",
				"opaque-snake-confirmation",
				"opaque-camel-confirmation",
				"correct-horse-",
				"battery-staple",
				"opaque-secret",
				"correct horse battery staple",
				"opaque-html-sequence-secret",
				"opaque-html-anchored-secret",
				"second-secret",
				"alpha}suffix",
				"beta-secret",
				"topsecret",
				"alsosecret",
				"opaque-refresh-cookie",
				"opaque-xsrf-token",
			]) {
				expect(embedded).not.toContain(secret);
			}
			expect(embedded).toContain("https://«redacted-url-credential»@example.com/repo.git?keep=1");
			expect(embedded).toContain("postgresql+asyncpg://«redacted-url-credential»@example.com/db");
			expect(exportedContent).toContain("password=«redacted»");
			expect(exportedContent).toContain("  - password: |\n      «redacted»\n    note: keep");
			expect(exportedContent).toContain("password: &credential !!str |\n  «redacted»\nnote: keep");
			expect(exportedContent).toContain(
				"Endpoint=sb://host/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=«redacted»",
			);
			expect(exportedContent).toContain("Endpoint=https://host/;SharedAccessSignature=«redacted»");
			expect(exportedContent).toContain("password_confirmation=«redacted» passwordConfirmation=«redacted»");
			expect(exportedContent).toContain('password="«redacted»" note=keep');
			expect(exportedContent).toContain("password=«redacted» status: failed");
			expect(exportedContent).toContain("password=«redacted» token=«redacted» note=keep");
			expect(exportedContent).toContain('password="«redacted»\n«redacted»\n«redacted»');
			expect(exportedContent).not.toContain('stack "frame"');
			expect(exportedContent).toContain("credentials=«redacted»\nstack frame\nafter=keep");
			expect(embedded).toContain("credentials=«redacted»");
			expect(embedded).toContain("cookie=«redacted»");
			expect(embedded).toContain("set_cookie=«redacted»");
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
	it("does not resume unterminated credentials at Error-like or EOF status-like lines", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-forged-boundary-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			for (const input of ['password="first\nTypeError: opaque-secret', 'password="first\nstatus: 12345678']) {
				session.appendMessage({ role: "user", content: input, timestamp: 1 });
			}
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			expect(embedded).not.toContain("first");
			expect(embedded).not.toContain("opaque-secret");
			expect(embedded).not.toContain("12345678");
			expect(embedded).toContain("«redacted»");
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("redacts standalone multiline quoted credentials without a colon", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-multiline-no-colon-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "user",
				content: 'password="first-secret\nsecret-continuation"',
				timestamp: 1,
			});
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			expect(embedded).not.toContain("first-secret");
			expect(embedded).not.toContain("secret-continuation");
			expect(embedded).toContain("«redacted»");
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs a labeled secret that contains a quotation mark", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-quote-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "user",
				content: 'password=abcdefgh"suffix',
				timestamp: 1,
			});
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as { entries: Array<{ message?: { content?: string } }> };
			const content = JSON.stringify(parsed);
			expect(content).not.toContain("abcdefgh");
			expect(content).toContain("suffix");
			expect(content).toContain("«redacted»");
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs a nested password field in a tool-call argument", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-key-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "echo",
						arguments: {
							password: "abcdefgh1234",
							password_confirmation: "opaque-nested-snake-confirmation",
							passwordConfirmation: "opaque-nested-camel-confirmation",
							SharedAccessKey: "opaque-nested-servicebus-key",
							SharedAccessKeyName: "RootManageSharedAccessKey",
							SharedAccessSignature: "sv=2026-01-01&sig=opaque-nested-sas-secret&sp=rw",
							note: ORDINARY_SENTENCE,
						},
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			expect(embedded).not.toContain("abcdefgh1234");
			expect(embedded).not.toContain("opaque-nested-snake-confirmation");
			expect(embedded).not.toContain("opaque-nested-camel-confirmation");
			expect(embedded).not.toContain("opaque-nested-servicebus-key");
			expect(embedded).not.toContain("opaque-nested-sas-secret");
			expect(embedded).toContain("«redacted»");
			expect(embedded).toContain('"password_confirmation":"«redacted»"');
			expect(embedded).toContain('"passwordConfirmation":"«redacted»"');
			expect(embedded).toContain('"SharedAccessKey":"«redacted»"');
			expect(embedded).toContain('"SharedAccessKeyName":"RootManageSharedAccessKey"');
			expect(embedded).toContain('"SharedAccessSignature":"«redacted»"');
			expect(embedded).toContain(ORDINARY_SENTENCE);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("redacts YAML block-scalar credentials in tool-call arguments", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-yaml-block-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-yaml-block",
						name: "echo",
						arguments: {
							config: [
								"password: | # retained YAML header",
								"  opaque-html-yaml-secret-123",
								"",
								"  opaque-html-yaml-second-secret",
								"note=keep",
							].join("\n"),
						},
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: Array<{ arguments?: { config?: string } }> } }>;
			};
			const config = parsed.entries[0]?.message?.content?.[0]?.arguments?.config;
			expect(config).not.toContain("opaque-html-yaml-secret-123");
			expect(config).not.toContain("opaque-html-yaml-second-secret");
			expect(config).toContain("password: | # retained YAML header");
			expect(config).toContain("note=keep");
			expect(config).toContain("  «redacted»\n\n  «redacted»\nnote=keep");
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("redacts credentials in tuple, flat, and name-value header records", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-header-tuples-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-header-tuples",
						name: "echo",
						arguments: {
							headers: [
								["X-Api-Key", "opaque-secret-123"],
								["Authorization", "Bearer opaque-auth-secret"],
								["Content-Type", "application/json"],
							],
							rawHeaders: [
								"X-Api-Key",
								"opaque-flat-secret",
								"Authorization",
								"Bearer opaque-flat-auth-secret",
								"Content-Type",
								"application/json",
							],
							headerRecords: [
								{ name: "X-Api-Key", value: "opaque-record-api-secret" },
								{ key: "AccountKey", value: "opaque-record-account-secret" },
								{ Key: "Authorization", Value: "opaque-pascal-header-auth-secret" },
								{ Name: "X-Api-Key", Value: "opaque-pascal-header-api-secret" },
								{
									Name: "Authorization",
									Values: ["opaque-plural-auth-secret-one", "opaque-plural-auth-secret-two"],
								},
								{ name: "Content-Type", value: "application/json" },
								{ Name: "Content-Type", Values: ["application/json", "text/plain"] },
							],
						},
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: Array<{ arguments?: Record<string, unknown> }> } }>;
			};
			const args = parsed.entries[0]?.message?.content?.[0]?.arguments;
			const headers = args?.headers;
			const rawHeaders = args?.rawHeaders;
			const headerRecords = args?.headerRecords;
			expect(embedded).not.toContain("opaque-secret-123");
			expect(embedded).not.toContain("opaque-auth-secret");
			expect(embedded).not.toContain("opaque-flat-secret");
			expect(embedded).not.toContain("opaque-flat-auth-secret");
			expect(embedded).not.toContain("opaque-record-api-secret");
			expect(embedded).not.toContain("opaque-record-account-secret");
			expect(embedded).not.toContain("opaque-pascal-header-auth-secret");
			expect(embedded).not.toContain("opaque-pascal-header-api-secret");
			expect(embedded).not.toContain("opaque-plural-auth-secret-one");
			expect(embedded).not.toContain("opaque-plural-auth-secret-two");
			expect(headers).toEqual([
				["X-Api-Key", "«redacted»"],
				["Authorization", "«redacted»"],
				["Content-Type", "application/json"],
			]);
			expect(rawHeaders).toEqual([
				"X-Api-Key",
				"«redacted»",
				"Authorization",
				"«redacted»",
				"Content-Type",
				"application/json",
			]);
			expect(headerRecords).toEqual([
				{ name: "X-Api-Key", value: "«redacted»" },
				{ key: "AccountKey", value: "«redacted»" },
				{ Key: "Authorization", Value: "«redacted»" },
				{ Name: "X-Api-Key", Value: "«redacted»" },
				{ Name: "Authorization", Values: ["«redacted»", "«redacted»"] },
				{ name: "Content-Type", value: "application/json" },
				{ Name: "Content-Type", Values: ["application/json", "text/plain"] },
			]);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("masks opaque credentials under generic field names", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-generic-credentials-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-generic-credentials",
						name: "echo",
						arguments: {
							sensitive_values: {
								bearer: "opaque-bearer-value",
								"client.secret": "opaque-dotted-client-secret-value",
								"db.password": "opaque-dotted-db-password-value",
								"api.key": "opaque-dotted-api-key-value",
								"API Key": "opaque-spaced-api-key-value",
								"Private Key": "opaque-spaced-private-key-value",
								"Secret Access Key": "opaque-spaced-secret-access-key-value",
								"aws.secret.access.key": "opaque-dotted-aws-secret-value",
								token: "opaque-token-value",
								authToken: "opaque-auth-token-value",
								githubToken: "opaque-github-token-value",
								dbPassword: "opaque-db-password-value",
								pwd: "opaque-pwd-value",
								dbPwd: "opaque-db-pwd-value",
								user_pwd: "opaque-user-pwd-value",
								secret: "opaque-secret-value",
								secret_key_base: "opaque-secret-key-base-value",
								SECRET_KEY_BASE: "opaque-uppercase-secret-key-base-value",
								secretKeyBase: "opaque-camel-secret-key-base-value",
								session_key: "opaque-session-key-value",
								credential: "opaque-credential-value",
								private_key: "opaque-private-key-value",
								private_token: "opaque-private-token-value",
								passphrase: "opaque-passphrase-value",
								sshPassphrase: "opaque-ssh-passphrase-value",
								key_passphrase: "opaque-key-passphrase-value",
								gitHubAccessToken: "opaque-github-access-value",
								azureDevOpsToken: "opaque-azure-devops-value",
								myDatabasePassword: "opaque-my-database-value",
								GoogleCloudSecretKey: "opaque-google-cloud-value",
								encryptionKey: "opaque-encryption-key-value",
								signingKey: "opaque-signing-key-value",
								myEncryptionKey: "opaque-prefixed-encryption-key-value",
								mySigningKey: "opaque-prefixed-signing-key-value",
								AccountKey: "opaque-account-key-value",
								accountKey: "opaque-camel-account-key-value",
								account_key: "opaque-separated-account-key-value",
								storageAccountKey: "opaque-storage-account-key-value",
								aws_secret_access_key: "opaque-aws-secret-key-value",
								OPENAI_API_KEY: "opaque-openai-api-key-value",
								api_token: "opaque-api-token-value",
								cookie: "opaque-cookie-value",
								cookies: [{ name: "session", value: "opaque-cookie-jar-secret" }],
							},
							auth: "opaque-auth-value",
							bearer: "opaque-bearer-field-value",
							credentials: "opaque-credentials-value",
							secrets: ["opaque-secrets-value"],
							session_id: "session-id-123",
							source_session_id: "source-session-id-456",
							native_session_id: "native-session-id-789",
							tokensBefore: 12,
							maxTokens: 32,
							token_budget: { available: 4096 },
							note: ORDINARY_SENTENCE,
						},
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: Array<{ arguments?: Record<string, unknown> }> } }>;
			};
			const args = parsed.entries[0]?.message?.content?.[0]?.arguments;
			const sensitiveValues = args?.sensitive_values as Record<string, unknown> | undefined;
			for (const secret of [
				"opaque-token-value",
				"opaque-bearer-value",
				"opaque-dotted-client-secret-value",
				"opaque-dotted-db-password-value",
				"opaque-dotted-api-key-value",
				"opaque-spaced-api-key-value",
				"opaque-spaced-private-key-value",
				"opaque-spaced-secret-access-key-value",
				"opaque-dotted-aws-secret-value",
				"opaque-auth-token-value",
				"opaque-github-token-value",
				"opaque-db-password-value",
				"opaque-pwd-value",
				"opaque-db-pwd-value",
				"opaque-user-pwd-value",
				"opaque-secret-value",
				"opaque-secret-key-base-value",
				"opaque-uppercase-secret-key-base-value",
				"opaque-camel-secret-key-base-value",
				"opaque-session-key-value",
				"opaque-credential-value",
				"opaque-private-key-value",
				"opaque-private-token-value",
				"opaque-passphrase-value",
				"opaque-ssh-passphrase-value",
				"opaque-key-passphrase-value",
				"opaque-github-access-value",
				"opaque-azure-devops-value",
				"opaque-my-database-value",
				"opaque-google-cloud-value",
				"opaque-encryption-key-value",
				"opaque-signing-key-value",
				"opaque-prefixed-encryption-key-value",
				"opaque-prefixed-signing-key-value",
				"opaque-account-key-value",
				"opaque-camel-account-key-value",
				"opaque-separated-account-key-value",
				"opaque-storage-account-key-value",
				"opaque-aws-secret-key-value",
				"opaque-openai-api-key-value",
				"opaque-api-token-value",
				"opaque-cookie-value",
				"opaque-cookie-jar-secret",
				"opaque-auth-value",
				"opaque-bearer-field-value",
				"opaque-credentials-value",
				"opaque-secrets-value",
			]) {
				expect(embedded).not.toContain(secret);
			}
			expect(sensitiveValues).toEqual({
				bearer: "«redacted»",
				"client.secret": "«redacted»",
				"db.password": "«redacted»",
				"api.key": "«redacted»",
				"API Key": "«redacted»",
				"Private Key": "«redacted»",
				"Secret Access Key": "«redacted»",
				"aws.secret.access.key": "«redacted»",
				token: "«redacted»",
				authToken: "«redacted»",
				githubToken: "«redacted»",
				dbPassword: "«redacted»",
				pwd: "«redacted»",
				dbPwd: "«redacted»",
				user_pwd: "«redacted»",
				secret: "«redacted»",
				secret_key_base: "«redacted»",
				SECRET_KEY_BASE: "«redacted»",
				secretKeyBase: "«redacted»",
				session_key: "«redacted»",
				credential: "«redacted»",
				private_key: "«redacted»",
				private_token: "«redacted»",
				passphrase: "«redacted»",
				sshPassphrase: "«redacted»",
				key_passphrase: "«redacted»",
				gitHubAccessToken: "«redacted»",
				azureDevOpsToken: "«redacted»",
				myDatabasePassword: "«redacted»",
				GoogleCloudSecretKey: "«redacted»",
				encryptionKey: "«redacted»",
				signingKey: "«redacted»",
				myEncryptionKey: "«redacted»",
				mySigningKey: "«redacted»",
				AccountKey: "«redacted»",
				accountKey: "«redacted»",
				account_key: "«redacted»",
				storageAccountKey: "«redacted»",
				aws_secret_access_key: "«redacted»",
				OPENAI_API_KEY: "«redacted»",
				api_token: "«redacted»",
				cookie: "«redacted»",
				cookies: "«redacted»",
			});
			expect(args?.auth).toBe("«redacted»");
			expect(args?.bearer).toBe("«redacted»");
			expect(args?.credentials).toBe("«redacted»");
			expect(args?.secrets).toBe("«redacted»");
			expect(args?.session_id).toBe("session-id-123");
			expect(args?.source_session_id).toBe("source-session-id-456");
			expect(args?.native_session_id).toBe("native-session-id-789");
			expect(args?.tokensBefore).toBe(12);
			expect(args?.maxTokens).toBe(32);
			expect(args?.token_budget).toEqual({ available: 4096 });
			expect(args?.note).toBe(ORDINARY_SENTENCE);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("redacts credential-shaped object keys without dropping colliding values", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-credential-keys-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-credential-keys",
						name: "echo",
						arguments: {
							credentialKeyMap: {
								"«redacted-api-key»": "ordinary-key-value",
								"sk-abcdefghijklmnop": true,
								"sk-qrstuvwxyz012345": false,
							},
						},
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: Array<{ arguments?: Record<string, unknown> }> } }>;
			};
			const args = parsed.entries[0]?.message?.content?.[0]?.arguments;
			const credentialKeyMap = args?.credentialKeyMap as Record<string, unknown> | undefined;

			expect(embedded).not.toContain("sk-abcdefghijklmnop");
			expect(embedded).not.toContain("sk-qrstuvwxyz012345");
			expect(credentialKeyMap).toEqual({
				"«redacted-api-key»": "ordinary-key-value",
				"«redacted-api-key»#2": true,
				"«redacted-api-key»#3": false,
			});
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("assigns suffixes efficiently for large credential-key collisions", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-many-credential-keys-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			const credentialKeyMap: Record<string, unknown> = { "«redacted-api-key»": "existing-value" };
			for (let index = 0; index < 10_000; index++) {
				credentialKeyMap[`sk-${index.toString(36).padStart(12, "0")}`] = index;
			}
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-many-credential-keys",
						name: "echo",
						arguments: { credentialKeyMap },
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);

			const outputPath = path.join(tempDir, "export.html");
			const startedAt = performance.now();
			await exportSessionToHtml(session, undefined, { outputPath });
			expect(performance.now() - startedAt).toBeLessThan(5_000);

			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{
					message?: {
						content?: Array<{ arguments?: { credentialKeyMap?: Record<string, unknown> } }>;
					};
				}>;
			};
			const exportedKeys = parsed.entries[0]?.message?.content?.[0]?.arguments?.credentialKeyMap;
			expect(Object.keys(exportedKeys ?? {})).toHaveLength(10_001);
			expect(exportedKeys?.["«redacted-api-key»"]).toBe("existing-value");
			expect(exportedKeys?.["«redacted-api-key»#10001"]).toBe(9_999);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("redacts complete bracketed credential containers in free text", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-credential-containers-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			const note =
				'safe=keep credentials=["alpha","beta"] secrets={primary:alpha,secondary:{nested:[beta]}} metadata=["public"] credentials={primary:\\`a}x\\`,secondary:\\`second-secret\\`} escaped-note=keep\nCookie: theme=dark; sid=opaque-cookie-session\nafter=keep\nCookie: theme=light\\nserialized-after=keep\npassword: "opaqueFirstLine\napi_key=\'nested\' QWERTYopaqueTAIL"';
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-credential-containers",
						name: "echo",
						arguments: { note },
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: Array<{ arguments?: Record<string, unknown> }> } }>;
			};
			const exportedNote = parsed.entries[0]?.message?.content?.[0]?.arguments?.note as string;

			expect(embedded).not.toContain("alpha");
			expect(embedded).not.toContain("beta");
			expect(exportedNote).toContain("credentials=«redacted»");
			expect(exportedNote).toContain("secrets=«redacted»");
			expect(exportedNote).not.toContain("second-secret");
			expect(exportedNote).toContain("escaped-note=keep");
			expect(exportedNote).toContain('metadata=["public"]');
			expect(exportedNote).not.toContain("theme=dark");
			expect(exportedNote).not.toContain("opaque-cookie-session");
			expect(exportedNote).not.toContain("theme=light");
			expect(exportedNote).toContain("Cookie: «redacted»");
			expect(exportedNote).toContain("after=keep");
			expect(exportedNote).toContain("Cookie: «redacted»\\nserialized-after=keep");
			expect(exportedNote).toContain("serialized-after=keep");
			expect(embedded).not.toContain("opaqueFirstLine");
			expect(embedded).not.toContain("QWERTYopaqueTAIL");
			expect(exportedNote).toContain('password: "«redacted»\n«redacted»"');
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
	it("scrubs a short value under a password key", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-key-short-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-short",
						name: "echo",
						arguments: { password: "abc123", note: ORDINARY_SENTENCE },
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			expect(embedded).not.toContain("abc123");
			expect(embedded).toContain("«redacted»");
			expect(embedded).toContain(ORDINARY_SENTENCE);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("masks a password field that is not a string", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-key-typed-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-typed",
						name: "echo",
						arguments: {
							password: 123456,
							wrapped: { password: ["abc123"] },
							count: 7,
							tags: ["public"],
							meta: { visible: true },
						},
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: Array<{ arguments?: Record<string, unknown> }> } }>;
			};
			const args = parsed.entries[0]?.message?.content?.[0]?.arguments;
			expect(embedded).not.toContain("123456");
			expect(embedded).not.toContain("abc123");
			expect(args?.password).toBe("«redacted»");
			expect(args?.count).toBe(7);
			expect(args?.tags).toEqual(["public"]);
			expect(args?.meta).toEqual({ visible: true });
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs a nested password field that contains a quotation mark", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-key-quote-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "echo",
						arguments: { password: 'abcdefgh"suffix', note: QUOTED_SENTENCE },
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as { entries: unknown[] };
			expect(embedded).not.toContain("abcdefgh");
			expect(embedded).toContain("«redacted»");
			expect(parsed.entries.length).toBeGreaterThan(0);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("masks a password field when the quotation mark is early", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-key-early-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-3",
						name: "echo",
						arguments: { password: 'abc"defghijkl1234', note: QUOTED_SENTENCE },
					},
				],
				timestamp: 1,
			} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
			const outputPath = path.join(tempDir, "export.html");
			await exportSessionToHtml(session, undefined, { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: Array<{ arguments?: { note?: string } }> } }>;
			};
			expect(embedded).not.toContain("defghijkl1234");
			expect(embedded).toContain("«redacted»");
			expect(parsed.entries[0]?.message?.content?.[0]?.arguments?.note).toBe(QUOTED_SENTENCE);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps an ordinary message that contains a quotation mark", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-plain-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "user",
				content: QUOTED_SENTENCE,
				timestamp: 1,
			});
			const outputPath = path.join(tempDir, "export.html");
			const prompt = 'prompt says "ready"';
			await exportSessionToHtml(session, stateWith(prompt, "prints text"), { outputPath });
			const embedded = embeddedSessionText(await Bun.file(outputPath).text());
			const parsed = JSON.parse(embedded) as {
				entries: Array<{ message?: { content?: string } }>;
				systemPrompt?: string;
				tools?: Array<{ name?: string; description?: string }>;
			};
			expect(parsed.entries.some(entry => entry.message?.content === QUOTED_SENTENCE)).toBe(true);
			expect(parsed.systemPrompt).toBe(prompt);
			expect(parsed.tools?.[0]?.name).toBe("echo");
			expect(parsed.tools?.[0]?.description).toBe("prints text");
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps an own __proto__ field from the session header", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-proto-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({
				role: "user",
				content: ORDINARY_SENTENCE,
				timestamp: 1,
			});
			await session.ensureOnDisk();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("session file missing");
			const raw = await Bun.file(sessionFile).text();
			await session.close();
			session = undefined;
			const nl = raw.indexOf("\n");
			const headerJson = raw.slice(0, nl);
			JSON.parse(headerJson);
			const protoField = `${JSON.stringify("__proto__")}:{"marker":"kept-proto-field"}`;
			const copy = path.join(tempDir, "session.jsonl");
			await Bun.write(copy, `${headerJson.slice(0, -1)},${protoField}}${raw.slice(nl)}`);
			const outputPath = path.join(tempDir, "export.html");
			await exportFromFile(copy, { outputPath });
			const parsed = JSON.parse(embeddedSessionText(await Bun.file(outputPath).text())) as {
				header?: Record<string, unknown>;
			};
			expect(JSON.stringify(parsed.header)).toContain(protoField);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("omits hidden video paths, identities, media and raw video outputs from both exports without mutating the session", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-export-video-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			const anchorId = session.appendMessage({
				role: "user",
				content: [
					{ type: "text", text: "describe the video" },
					{ type: "image", data: VISIBLE_IMAGE_DATA, mimeType: "image/png" },
				],
				videoReferences: [
					{
						type: "video",
						videoId: "video-1",
						mimeType: "video/mp4",
						sourcePath: VIDEO_SOURCE_PATH,
						sourceIdentity: VIDEO_SOURCE_IDENTITY,
						codexPreview: {
							durationSeconds: 12.5,
							width: 1280,
							height: 720,
							frames: [
								{ timestamp_seconds: 0, image_url: CODEX_PREVIEW_FRAME_URL },
								{ timestamp_seconds: 5, image_url: CODEX_PREVIEW_LAST_FRAME_URL },
							],
						},
					},
					{
						type: "video",
						videoId: "video-2",
						mimeType: "video/mp4",
						sourcePath: MENTION_VIDEO_SOURCE_PATH,
						sourceIdentity: MENTION_VIDEO_SOURCE_IDENTITY,
						codexPreview: CODEX_PREVIEW_FALLBACK,
					},
				],
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: "openai",
					items: [
						{ type: "input_image", image_url: RAW_VISIBLE_IMAGE_URL },
						{
							type: "video_read_call_output",
							call_id: "call-video",
							execution: "client",
							status: "completed",
							output: {
								frames: [{ timestamp_seconds: 0, image_url: RAW_VIDEO_FRAME_URL }],
								audio: { start_seconds: 0, audio_url: RAW_VIDEO_AUDIO_URL },
							},
						},
					],
				},
				timestamp: 1,
			});
			session.appendMessage({
				role: "fileMention",
				files: [
					{ path: "notes.txt", content: "visible notes" },
					{
						path: "clip.mp4",
						content: "(video, video/mp4, 1 MB)",
						video: {
							type: "video",
							videoId: "video-mention",
							mimeType: "video/quicktime",
							sourcePath: MENTION_VIDEO_SOURCE_PATH,
							sourceIdentity: MENTION_VIDEO_SOURCE_IDENTITY,
							codexPreview: {
								durationSeconds: 4.25,
								width: 640,
								height: 360,
								frames: [{ timestamp_seconds: 2, image_url: CODEX_MENTION_PREVIEW_FRAME_URL }],
							},
						},
					},
					{
						path: "diagram.png",
						content: "(image)",
						image: { type: "image", data: VISIBLE_IMAGE_DATA, mimeType: "image/png" },
					},
				],
				timestamp: 2,
			});
			session.appendMessage({
				role: "toolResult",
				toolCallId: "call-video",
				toolName: "video_read",
				content: [{ type: "text", text: "2 frames + audio slice" }],
				details: { action: "read", videoId: "video-1", frameCount: 2, hasAudio: true },
				providerMetadata: {
					type: "video_read",
					execution: "client",
					output: {
						frames: [
							{ timestamp_seconds: 0, image_url: VIDEO_FRAME_URL },
							{ timestamp_seconds: 1, image_url: VIDEO_FRAME_URL },
						],
						audio: { start_seconds: 0, audio_url: VIDEO_AUDIO_URL },
					},
				},
				isError: false,
				timestamp: 3,
			});
			session.appendMessage({
				role: "toolResult",
				toolCallId: "call-codex-video",
				toolName: "video_read",
				content: [{ type: "text", text: "1 frame" }],
				details: { action: "read", videoId: "video-mention", frameCount: 1, hasAudio: false },
				providerMetadata: {
					type: "video_read",
					execution: "client",
					codex: true,
					output: {
						frames: [{ timestamp_seconds: 0, image_url: CODEX_RESULT_FRAME_URL }],
					},
				},
				isError: false,
				timestamp: 4,
			});
			session.appendCompaction("visible compaction summary", "visible short", anchorId, 42, undefined, undefined, {
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [
						{
							type: "video_read_call_output",
							call_id: "call-compacted",
							execution: "client",
							status: "completed",
							output: {
								frames: [{ timestamp_seconds: 0, image_url: COMPACT_VIDEO_FRAME_URL }],
								audio: { start_seconds: 0, audio_url: COMPACT_VIDEO_AUDIO_URL },
							},
						},
						{ type: "input_image", image_url: COMPACT_VISIBLE_IMAGE_URL },
					],
				},
			});
			const entriesBefore = JSON.stringify(session.getEntries());
			expect(entriesBefore).toContain(VIDEO_SOURCE_PATH);
			expect(entriesBefore).toContain(VIDEO_FRAME_URL);
			expect(entriesBefore).toContain(CODEX_PREVIEW_FRAME_URL);
			expect(entriesBefore).toContain(CODEX_PREVIEW_FALLBACK);
			expect(entriesBefore).toContain(CODEX_RESULT_FRAME_URL);

			const sessionOutput = path.join(tempDir, "session-export.html");
			await exportSessionToHtml(session, undefined, { outputPath: sessionOutput });
			expect(JSON.stringify(session.getEntries())).toBe(entriesBefore);
			expectVideoExportRedacted(embeddedSessionText(await Bun.file(sessionOutput).text()));

			await session.ensureOnDisk();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("session file missing");
			const sourceBefore = await Bun.file(sessionFile).text();
			await session.close();
			session = undefined;
			expect(sourceBefore).toContain(VIDEO_SOURCE_PATH);
			expect(sourceBefore).toContain("video_read_call_output");

			const fileOutput = path.join(tempDir, "file-export.html");
			await exportFromFile(sessionFile, { outputPath: fileOutput });
			expect(await Bun.file(sessionFile).text()).toBe(sourceBefore);
			expectVideoExportRedacted(embeddedSessionText(await Bun.file(fileOutput).text()));
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
});
