import { describe, expect, test } from "bun:test";
import { AssistantBodies } from "../src/assistant-bodies";
import {
	ASSISTANT_CACHE_BYTES,
	anchorNotices,
	clearAssistantRedactions,
	copyableMessageText,
	fitDisplay,
	fitMessages,
	HISTORY_LIMIT,
	HISTORY_PAGE_BYTES,
	IMAGE_PREVIEW_BYTES,
	projectHistoryPage,
	projectMessages,
	TEXT_LIMIT,
} from "../src/message-projection";
import type { DesktopMessage } from "../src/protocol";

const image = { type: "image", mimeType: "image/png", data: "QUFB" } as const;

describe("desktop message projection", () => {
	test("keeps supplied content in order without provider metadata", () => {
		const [message] = projectMessages([
			{
				role: "assistant",
				headers: { authorization: "header-secret" },
				content: [
					{ type: "thinking", thinking: "reasoning", thinkingSignature: "signature-secret" },
					{ type: "text", text: "first" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { token: "argument-secret" } },
					image,
					{ type: "text", text: "second" },
				],
			},
		]);
		expect(message?.text).toBe("first\nsecond");
		expect(message?.blocks).toEqual([
			{ type: "thinking", text: "reasoning" },
			{ type: "text", text: "first" },
			image,
			{ type: "text", text: "second" },
		]);
		expect(JSON.stringify(message)).not.toContain("secret");
	});

	test("a tool row shows only its allowlisted argument, redacted in full before the cut", () => {
		const secret = "sk-abcdefghij1234567890";
		// The secret straddles the subject bound: a cut before redaction would leak its prefix.
		const command = `${"echo ".repeat(58)}${secret} done\nsecond line`;
		const assistant = {
			role: "assistant",
			headers: { authorization: "header-secret" },
			stopReason: "toolUse",
			content: [
				{ type: "thinking", thinking: "reasoning", thinkingSignature: "signature-secret" },
				{
					type: "toolCall",
					id: "call-1",
					name: "bash",
					arguments: { command, env: { API_TOKEN: "argument-secret" }, cwd: "argument-secret/dir" },
					intent: "List the files",
				},
			],
		};
		const result = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "listing" }],
			isError: false,
		};
		const redact = (text: string) => text.replaceAll(secret, "[redacted]");
		for (const messages of [
			projectMessages([assistant, result], redact),
			projectHistoryPage([assistant, result], 0, 10, redact).page,
		]) {
			const tool = messages.find(message => message.role === "tool");
			expect(tool?.tool).toEqual({
				callId: "call-1",
				status: "done",
				family: "shell",
				subject: `$ ${"echo ".repeat(58)}[redacted] done`.slice(0, 300),
				intent: "List the files",
				detail: false,
			});
			// The cut lands inside the redaction marker, never inside the secret.
			expect(tool?.tool?.subject).toHaveLength(300);
			expect(tool?.tool?.subject?.endsWith(" [redacte")).toBe(true);
			const serialized = JSON.stringify(messages);
			expect(serialized).not.toContain("argument-secret");
			expect(serialized).not.toContain("header-secret");
			expect(serialized).not.toContain("signature-secret");
			expect(serialized).not.toContain("sk-abcdefghij");
			expect(serialized).not.toContain("second line");
		}
	});

	test("places each notice before the first projected message at or after its anchor", () => {
		const transcript = projectMessages([
			{ role: "user", content: "zero", timestamp: 1 },
			{ role: "assistant", content: [], stopReason: "stop" },
			{ role: "assistant", content: "two", stopReason: "stop", timestamp: 2 },
			{ role: "user", content: "three", timestamp: 3 },
		]);
		const notice = (text: string, anchor: number) => ({
			anchor,
			message: { id: text, role: "system" as const, text },
		});
		const merged = anchorNotices(transcript, [
			notice("at start", 0),
			// Index 1 is not visible, so this lands before the next visible message.
			notice("after zero", 1),
			notice("also after zero", 1),
			notice("after three", 4),
			notice("past a shrunken transcript", 9),
		]);
		expect(merged.map(message => message.text)).toEqual([
			"at start",
			"zero",
			"after zero",
			"also after zero",
			"two",
			"three",
			"after three",
			"past a shrunken transcript",
		]);
		// Transcript message ids are untouched by the merge.
		expect(merged.filter(message => message.role !== "system").map(message => message.id)).toEqual(
			transcript.map(message => message.id),
		);
	});

	test("omits empty assistant turns consistently from history offsets", () => {
		const input = [
			{ role: "assistant", content: [{ type: "toolCall", arguments: {} }] },
			{ role: "assistant", content: " \n " },
			{ role: "assistant", content: [{ type: "thinking", thinking: "thought" }] },
			{ role: "assistant", content: [image] },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "provider failed" },
			{ role: "toolResult", content: [image] },
			{ role: "user", content: [image] },
		];
		const first = projectHistoryPage(input, 0, 2);
		const second = projectHistoryPage(input, 2, 10);
		expect(first.total).toBe(5);
		expect(first.page.map(item => item.id)).toEqual(["2:", "3:"]);
		expect(second.page.map(item => item.id)).toEqual(["4:", "5:", "6:"]);
		expect(second.page[0]?.text).toBe("provider failed");
		expect(projectMessages(input).map(item => item.id)).toEqual(["2:", "3:", "4:", "5:", "6:"]);
	});

	test("keeps the latest answer together with full long thinking and earlier text", () => {
		const thinking = "t".repeat(12_000);
		const earlier = "old".repeat(4_000);
		const message = projectMessages([
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking },
					{ type: "text", text: earlier },
					{ type: "text", text: "final answer" },
				],
			},
		])[0]!;
		expect(message.blocks).toEqual([
			{ type: "thinking", text: thinking },
			{ type: "text", text: earlier },
			{ type: "text", text: "final answer" },
		]);
		expect(message.text).toBe(`${earlier}\nfinal answer`);
		expect(message.truncated).toBeUndefined();
	});

	test("keeps full Korean streaming and completed assistant bodies without storeBody", () => {
		const text = "한국어 응답입니다. ".repeat(1_500);
		const thinking = "생각 중입니다. ".repeat(1_200);
		const content = [
			{ type: "thinking", thinking },
			{ type: "text", text },
		];
		const messages = projectMessages([
			{ role: "assistant", content },
			{ role: "assistant", stopReason: "stop", content },
		]);
		expect(messages).toHaveLength(2);
		for (const message of messages) {
			expect(message.text).toBe(text);
			expect(message.blocks).toEqual([
				{ type: "thinking", text: thinking },
				{ type: "text", text },
			]);
			expect(message.truncated).toBeUndefined();
		}
	});

	test("keeps full history assistant text and thinking beyond 32,000 characters", () => {
		const text = "역사 기록 응답입니다. ".repeat(4_000);
		const thinking = "역사 생각입니다. ".repeat(3_000);
		const page = projectHistoryPage(
			[
				{
					role: "assistant",
					stopReason: "stop",
					content: [
						{ type: "thinking", thinking },
						{ type: "text", text },
					],
				},
			],
			0,
			10,
		);
		expect(page.page[0]?.text).toBe(text);
		expect(page.page[0]?.blocks).toEqual([
			{ type: "thinking", text: thinking },
			{ type: "text", text },
		]);
		expect(page.page[0]?.truncated).toBeUndefined();
		expect(page.truncated).toBe(false);
	});

	test("keeps every assistant block and full content past the redaction cap", () => {
		const blocks = Array.from({ length: 140 }, (_, index) =>
			index % 2 === 0
				? { type: "thinking" as const, thinking: `생각 ${index}` }
				: { type: "text" as const, text: `응답 ${index}` },
		);
		const many = projectMessages([{ role: "assistant", stopReason: "stop", content: blocks }])[0]!;
		expect(many.blocks).toHaveLength(140);
		expect(many.blocks?.[139]).toEqual({ type: "text", text: "응답 139" });
		expect(many.truncated).toBeUndefined();

		const maximum = 8 * 1024 * 1024;
		const body = `${"a".repeat(maximum)}끝`;
		const seen: string[] = [];
		const [message] = projectMessages(
			[
				{
					role: "assistant",
					stopReason: "stop",
					content: [
						{ type: "thinking", thinking: body },
						{ type: "text", text: body },
					],
				},
			],
			value => {
				seen.push(value);
				return value.replaceAll("끝", "[끝]");
			},
		);
		expect(seen).toEqual([body, body]);
		expect(message?.blocks).toEqual([
			{ type: "thinking", text: `${"a".repeat(maximum)}[끝]` },
			{ type: "text", text: `${"a".repeat(maximum)}[끝]` },
		]);
		expect(message?.truncated).toBeUndefined();
	});

	test("storeBody transforms projected assistants before history page budgeting", () => {
		const streamed = "스트리밍 응답입니다. ".repeat(800);
		const completed = "완료된 응답입니다. ".repeat(800);
		const received: Array<{ id: string; text: string; blocks?: number }> = [];
		const store = (message: DesktopMessage): DesktopMessage => {
			received.push({ id: message.id, text: message.text, blocks: message.blocks?.length });
			return { id: message.id, role: message.role, text: `[stored:${message.id}]` };
		};
		const projected = projectMessages(
			[
				{ role: "user", content: "질문" },
				{ role: "assistant", content: [{ type: "text", text: streamed }] },
				{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: completed }] },
				{ role: "toolResult", content: "도구 결과" },
			],
			undefined,
			500_000,
			undefined,
			store,
		);
		expect(projected.map(message => message.text)).toEqual(["질문", "[stored:1:]", "[stored:2:]", "도구 결과"]);
		expect(received).toEqual([
			{ id: "2:", text: completed, blocks: undefined },
			{ id: "1:", text: streamed, blocks: undefined },
		]);

		const long = Array.from({ length: 200 }, (_, index) => ({
			role: "assistant" as const,
			stopReason: "stop" as const,
			content: "z".repeat(32_000),
			timestamp: index,
		}));
		const plain = projectHistoryPage(long, 0, 200);
		expect(plain.page.length).toBeLessThan(200);
		expect(plain.truncated).toBe(true);
		const bodies: string[] = [];
		const page = projectHistoryPage(long, 0, 200, undefined, undefined, message => {
			bodies.push(message.text);
			return { id: message.id, role: "assistant", text: "[stored]" };
		});
		expect(page.page).toHaveLength(200);
		expect(page.truncated).toBe(false);
		expect(page.page.every(message => message.text === "[stored]")).toBe(true);
		expect(bodies).toHaveLength(200);
		expect(bodies.every(body => body.length === 32_000)).toBe(true);
	});

	test("fitMessages and fitDisplay store over-budget assistant bodies before fitting", () => {
		const large: DesktopMessage = {
			id: "0:",
			role: "assistant",
			text: "가".repeat(5_000),
			blocks: [{ type: "text", text: "가".repeat(5_000) }],
		};
		const short: DesktopMessage = { id: "1:", role: "assistant", text: "짧은 응답" };
		const user: DesktopMessage = { id: "2:", role: "user", text: "질문" };
		const stored: DesktopMessage[] = [];
		const store = (message: DesktopMessage): DesktopMessage => {
			stored.push(message);
			return { id: message.id, role: "assistant", text: "[stored]" };
		};
		const fitted = fitMessages([large, short, user], 200, store);
		expect(stored).toEqual([large]);
		expect(fitted.messages).toEqual([{ id: "0:", role: "assistant", text: "[stored]" }, short, user]);
		expect(fitted.truncated).toBe(false);

		stored.length = 0;
		const display = fitDisplay([large], [user], 200, store);
		expect(stored).toEqual([large]);
		expect(display.messages).toEqual([{ id: "0:", role: "assistant", text: "[stored]" }, user]);
		expect(display.truncated).toBe(false);
	});

	test("fits the newest rich answer into a small serialized-byte budget", () => {
		const projected = projectMessages([
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "想法".repeat(4_000) },
					{ type: "text", text: `${"前部分".repeat(3_000)}final answer` },
				],
			},
		]);
		const budget = 250;
		const fitted = fitMessages(projected, budget);
		expect(fitted.truncated).toBe(true);
		expect(fitted.messages).toHaveLength(1);
		const message = fitted.messages[0]!;
		expect(message.truncated).toBe(true);
		expect(message.text.endsWith("final answer")).toBe(true);
		expect(
			message.blocks
				?.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n"),
		).toBe(message.text);
		expect(Buffer.byteLength(JSON.stringify(message)) + 1).toBeLessThanOrEqual(budget);
		const plain = fitMessages([{ id: "id", role: "assistant", text: `${'漢"'.repeat(1000)}end` }], 120);
		expect(plain.truncated).toBe(true);
		expect(plain.messages[0]?.text.endsWith("end")).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(plain.messages[0])) + 1).toBeLessThanOrEqual(120);
	});

	test("accounts for array brackets at the exact serialized boundary", () => {
		const message = { id: "array-boundary", role: "assistant" as const, text: `${"漢".repeat(100)}end` };
		const budget = Buffer.byteLength(JSON.stringify([message])) - 1;
		const fitted = fitMessages([message], budget);
		expect(fitted.truncated).toBe(true);
		expect(fitted.messages[0]?.text.endsWith("end")).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(fitted.messages))).toBeLessThanOrEqual(budget);
	});

	test("skips an oversized trailing image placeholder to preserve a small answer", () => {
		const message = {
			id: "0:",
			role: "assistant" as const,
			text: "end",
			blocks: [
				{ type: "text" as const, text: "end" },
				{ type: "image-unavailable" as const, reason: "Image preview is unavailable." },
			],
		};
		const result = fitMessages([message], 120);
		expect(result.truncated).toBe(true);
		expect(result.messages[0]?.text).toBe("end");
		expect(result.messages[0]?.blocks).toEqual([{ type: "text", text: "end" }]);
		expect(result.messages[0]?.truncated).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(result.messages[0])) + 1).toBeLessThanOrEqual(120);
	});

	test("validates inline data and allowlisted media types before previewing", () => {
		const parts = [
			image,
			{ ...image, data: "https://example.com/a.png" },
			{ ...image, data: "%%%=" },
			{ ...image, mimeType: "image/svg+xml" },
			{ ...image, data: "A".repeat(IMAGE_PREVIEW_BYTES + 4) },
		];
		const message = projectMessages([{ role: "user", content: parts }])[0]!;
		expect(message.blocks?.map(block => block.type)).toEqual([
			"image",
			"image-unavailable",
			"image-unavailable",
			"image-unavailable",
			"image-unavailable",
		]);
		expect(JSON.stringify(message)).not.toContain("https://example.com");
	});

	for (const limit of [TEXT_LIMIT, 32_000]) {
		const project = (messages: readonly unknown[], redact: (text: string) => string) =>
			limit === TEXT_LIMIT ? projectMessages(messages, redact) : projectHistoryPage(messages, 0, 100, redact).page;

		test(`redacts complete strings before the ${limit}-character tail cap in every display path`, () => {
			const secret = "sk-abcdefghij1234567890";
			const tail = "x".repeat(limit - 10);
			const raw = `${secret}${tail}`;
			const expected = `[redacted]${tail}`;
			const input = [
				{ role: "user", content: raw },
				{ role: "user", content: [{ type: "text", text: raw }] },
				{ role: "assistant", stopReason: "stop", content: raw },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: raw },
						{ type: "text", text: raw },
					],
				},
				{ role: "toolResult", content: raw },
				{
					role: "toolResult",
					isError: true,
					content: [
						{ type: "thinking", thinking: "reasoning" },
						{ type: "text", text: raw },
					],
				},
				{ role: "assistant", stopReason: "error", content: [], errorMessage: raw },
				{
					role: "assistant",
					stopReason: "error",
					content: [{ type: "thinking", thinking: "reasoning" }],
					errorMessage: raw,
				},
				{ role: "bashExecution", command: "echo safe", output: raw, exitCode: 0, excludeFromContext: true },
				{ role: "pythonExecution", code: "print('safe')", output: raw, exitCode: 1 },
			];
			const canonical = JSON.stringify(input);
			const seen: string[] = [];
			const messages = project(input, text => {
				seen.push(text);
				return text.replaceAll(secret, "[redacted]");
			});
			expect(messages).toHaveLength(input.length);
			for (const [index, message] of messages.entries()) {
				expect(message.text).toBe(expected);
				expect(message.text).toHaveLength(limit);
				// Assistant text and thinking stay whole; error messages keep their display cap.
				expect(message.truncated).toBe(index === 2 || index === 3 ? undefined : true);
			}
			expect(messages[3]?.blocks).toEqual([
				{ type: "thinking", text: expected },
				{ type: "text", text: expected },
			]);
			for (const index of [5, 7]) {
				expect(messages[index]?.blocks).toEqual([
					{ type: "thinking", text: "reasoning" },
					{ type: "text", text: expected },
				]);
				expect(messages[index]?.isError).toBe(true);
			}
			expect(messages[6]?.isError).toBe(true);
			expect(messages[8]?.excludeFromContext).toBe(true);
			expect(messages[8]?.toolName).toBe("Direct shell");
			expect(messages[9]?.toolName).toBe("Direct Python");
			expect(messages[9]?.isError).toBe(true);
			expect(seen).toContain(raw);
			expect(seen).toContain(`echo safe\n${raw}`);
			expect(seen).toContain(`print('safe')\n${raw}`);
			expect(JSON.stringify(messages)).not.toContain("1234567890");
			expect(JSON.stringify(messages)).not.toContain("sk-abcdefghij");
			expect(JSON.stringify(input)).toBe(canonical);
			expect(copyableMessageText(input[0])).toBe(raw);
			expect(copyableMessageText(input[2])).toBe(raw);
		});

		test(`redacts direct execution source and source/output seams before the ${limit}-character cap`, () => {
			const secret = "command-secret\noutput-secret";
			const tail = "x".repeat(limit - 10);
			const sourceSecret = "sk-abcdefghij1234567890";
			const sourceTail = "s".repeat(limit - 11);
			const input = [
				{ role: "bashExecution", command: "command-secret", output: `output-secret${tail}` },
				{ role: "pythonExecution", code: "command-secret", output: `output-secret${tail}` },
				{ role: "bashExecution", command: `${sourceSecret}${sourceTail}`, output: "" },
				{ role: "pythonExecution", code: `${sourceSecret}${sourceTail}`, output: "" },
			];
			const canonical = JSON.stringify(input);
			const messages = project(input, text =>
				text.replaceAll(secret, "[redacted]").replaceAll(sourceSecret, "[redacted]"),
			);
			expect(messages.map(message => message.text)).toEqual([
				`[redacted]${tail}`,
				`[redacted]${tail}`,
				`[redacted]${sourceTail}\n`,
				`[redacted]${sourceTail}\n`,
			]);
			for (const message of messages) {
				expect(message.text).toHaveLength(limit);
				expect(message.truncated).toBe(true);
			}
			expect(JSON.stringify(messages)).not.toContain("output-secret");
			expect(JSON.stringify(messages)).not.toContain("1234567890");
			expect(JSON.stringify(input)).toBe(canonical);
		});

		test(`redacts before the remaining structured tool-text budget at ${limit} characters`, () => {
			const secret = "sk-abcdefghij1234567890";
			const tail = "x".repeat(limit - "final".length - 10);
			const input = [
				{
					role: "toolResult",
					content: [
						{ type: "thinking", thinking: "reasoning" },
						{ type: "text", text: `${secret}${tail}` },
						{ type: "text", text: "final" },
					],
				},
			];
			const canonical = JSON.stringify(input);
			const [message] = project(input, text => text.replaceAll(secret, "[redacted]"));
			expect(message?.blocks).toEqual([
				{ type: "thinking", text: "reasoning" },
				{ type: "text", text: `[redacted]${tail}` },
				{ type: "text", text: "final" },
			]);
			expect(message?.text).toBe(`[redacted]${tail}\nfinal`);
			expect(message?.text).toHaveLength(limit + 1);
			expect(message?.truncated).toBe(true);
			expect(JSON.stringify(message)).not.toContain("1234567890");
			expect(JSON.stringify(input)).toBe(canonical);
		});

		test(`keeps shared-prefix credentials intact for redaction before ${limit}-character truncation`, () => {
			const credentials = ["sk-abcdefghij1234567890", "sk-abcdefghij"];
			const tail = "x".repeat(limit - credentials[1]!.length - 11);
			const raw = `${credentials[0]}/${credentials[1]}${tail}`;
			const [message] = project([{ role: "toolResult", content: [{ type: "text", text: raw }] }], text => {
				for (const credential of credentials) text = text.split(credential).join("[redacted]");
				return text;
			});
			expect(message?.text).toBe(`[redacted]/[redacted]${tail}`);
			expect(message?.text.length).toBeLessThanOrEqual(limit);
			expect(message?.truncated).toBe(true);
			expect(message?.text).not.toContain("1234567890");
			expect(message?.text).not.toContain("sk-abcdefghij");
		});

		test(`redacts the full tool name before its prefix cap in the ${limit}-character projection`, () => {
			const secret = "sk-abcdefghij1234567890";
			const toolName = `${"n".repeat(95)}${secret}`;
			const input = [{ role: "toolResult", toolName, content: "result" }];
			const [message] = project(input, text => text.replaceAll(secret, "[redacted]"));
			expect(message?.toolName).toBe(`${"n".repeat(95)}[reda`);
			expect(message?.toolName).toHaveLength(100);
			expect(message?.text).toBe("result");
			expect(message?.toolName).not.toContain("sk-ab");
			expect(input[0]?.toolName).toBe(toolName);
		});

		test(`keeps expanded redactions within the ${limit}-character text and thinking budgets`, () => {
			const input = [
				{
					role: "toolResult",
					toolName: "k".repeat(100),
					content: [
						{ type: "text", text: "k".repeat(limit / 2) },
						{ type: "thinking", thinking: "k".repeat(limit) },
						{ type: "text", text: "k".repeat(limit / 2) },
					],
				},
			];
			const canonical = JSON.stringify(input);
			const [message] = project(input, text => text.replaceAll("k", "[redacted]"));
			expect(message?.text).toBe("[redacted]".repeat(limit / 10));
			expect(message?.blocks).toEqual([
				{ type: "thinking", text: message?.text },
				{ type: "text", text: message?.text },
			]);
			expect(message?.text).toHaveLength(limit);
			expect(message?.toolName).toBe("[redacted]".repeat(10));
			expect(message?.truncated).toBe(true);
			expect(JSON.stringify(input)).toBe(canonical);
		});
	}

	test("redacts a multi-line secret split across assistant text blocks inline and in chunks", () => {
		const secret = "first-line\nsecond-line";
		const redact = (text: string) => text.replaceAll(secret, "[redacted]");
		const prefix = `${"가".repeat(40_000)}before `;
		const suffix = ` after${"나".repeat(40_000)}`;
		const message = {
			role: "assistant",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "thinking kept" },
				{ type: "text", text: `${prefix}first-line` },
				{ type: "text", text: `second-line${suffix}` },
				{ type: "text", text: "another block kept" },
			],
		};
		const inline = projectMessages([message], redact)[0]!;
		expect(inline.text).toBe(`${prefix}[redacted]${suffix}\nanother block kept`);
		expect(inline.blocks).toEqual([
			{ type: "thinking", text: "thinking kept" },
			{ type: "text", text: `${prefix}[redacted]${suffix}` },
			{ type: "text", text: "another block kept" },
		]);
		expect(JSON.stringify(inline)).not.toContain("first-line");
		expect(JSON.stringify(inline)).not.toContain("second-line");

		const bodies = new AssistantBodies("session", 0);
		const [chunked] = projectMessages([message], redact, 500_000, undefined, bodies.project);
		expect(chunked?.bodyRef).toBeDefined();
		const serialized = chunked!
			.bodyRef!.chunks.map((hash, index) => bodies.read({ messageId: chunked!.id, index, hash }).text)
			.join("");
		expect(serialized).not.toContain("first-line");
		expect(serialized).not.toContain("second-line");
		expect(JSON.parse(serialized)).toEqual({ text: inline.text, blocks: inline.blocks });

		const historyBodies = new AssistantBodies("session", 0);
		const history = projectHistoryPage([message], 0, 10, redact, undefined, historyBodies.project).page[0]!;
		expect(history.bodyRef).toBeDefined();
		const historySerialized = history
			.bodyRef!.chunks.map((hash, index) => historyBodies.read({ messageId: history.id, index, hash }).text)
			.join("");
		expect(JSON.parse(historySerialized)).toEqual({ text: inline.text, blocks: inline.blocks });

		const normal = {
			role: "assistant",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "reason" },
				{ type: "text", text: "first" },
				{ type: "text", text: "second" },
			],
		};
		const normalRow = projectMessages([normal], redact)[0]!;
		expect(normalRow.text).toBe("first\nsecond");
		expect(normalRow.blocks).toEqual([
			{ type: "thinking", text: "reason" },
			{ type: "text", text: "first" },
			{ type: "text", text: "second" },
		]);
	});

	test("keeps a safe suffix after an image when a multi-line secret spans text blocks", () => {
		const secret = "first-line\nsecond-line]";
		const redact = (text: string) => text.replaceAll(secret, "[redacted]");
		const prefix = "before ";
		const suffix = " after";
		const message = {
			role: "assistant",
			stopReason: "stop",
			content: [
				{ type: "text", text: `${prefix}first-line` },
				image,
				{ type: "text", text: `second-line]${suffix}` },
				image,
			],
		};
		const [row] = projectMessages([message], redact);
		expect(row?.text).toBe(`${prefix}[redacted]\n${suffix}`);
		expect(row?.blocks).toEqual([
			{ type: "text", text: `${prefix}[redacted]` },
			image,
			{ type: "text", text: suffix },
			image,
		]);
		expect(JSON.stringify(row)).not.toContain("first-line");
		expect(JSON.stringify(row)).not.toContain("second-line");
	});

	test("withholds oversized strings in full without passing a raw slice to redaction", () => {
		const maximum = 8 * 1024 * 1024;
		const huge = "s".repeat(maximum + 1);
		const half = "s".repeat(maximum / 2);
		const final = "x".repeat(TEXT_LIMIT - 1);
		const input = [
			{ role: "user", content: huge },
			{ role: "assistant", stopReason: "error", content: [], errorMessage: huge },
			{
				role: "toolResult",
				toolName: huge,
				content: [
					{ type: "thinking", thinking: huge },
					{ type: "text", text: huge },
					{ type: "text", text: final },
				],
			},
			{ role: "bashExecution", command: half, output: half },
			{ role: "pythonExecution", code: huge, output: "" },
		];
		const seen: string[] = [];
		const messages = projectMessages(input, text => {
			seen.push(text);
			return text;
		});
		expect(seen).toEqual([final]);
		expect(messages.map(message => message.text)).toEqual([
			"[withheld: display limit]",
			"[withheld: display limit]",
			`[\n${final}`,
			"[withheld: display limit]",
			"[withheld: display limit]",
		]);
		expect(messages[2]?.blocks).toEqual([
			{ type: "thinking", text: "[withheld: display limit]" },
			{ type: "text", text: "[" },
			{ type: "text", text: final },
		]);
		expect(messages[2]?.toolName).toBe("[withheld: display limit]");
		expect(messages.every(message => message.truncated)).toBe(true);
		expect(input[0]?.content).toBe(huge);
		expect(input[1]?.errorMessage).toBe(huge);
		expect(input[2]?.toolName).toBe(huge);
		expect(input[3]?.command).toBe(half);
		expect(input[3]?.output).toBe(half);
		expect(input[4]?.code).toBe(huge);
	});

	test("withholds overlarge redaction results instead of forwarding them into display fitting", () => {
		const expanded = "s".repeat(8 * 1024 * 1024 + 1);
		const [message] = projectMessages(
			[{ role: "toolResult", toolName: "expand", content: "expand" }],
			() => expanded,
		);
		expect(message?.text).toBe("[withheld: display limit]");
		expect(message?.toolName).toBe("[withheld: display limit]");
		expect(message?.truncated).toBe(true);
	});

	test("bounds repeated images, rich text and aggregate sessions by serialized bytes", () => {
		const data = "A".repeat(200_000);
		const input = Array.from({ length: 40 }, () => ({
			role: "user",
			content: [
				{ type: "text", text: '漢"'.repeat(4000) },
				{ type: "image", mimeType: "image/png", data },
			],
		}));
		const page = projectHistoryPage(input, 0, 100);
		expect(Buffer.byteLength(JSON.stringify(page.page))).toBeLessThanOrEqual(HISTORY_PAGE_BYTES + 2);
		expect(page.page.flatMap(message => message.blocks ?? []).some(block => block.type === "image")).toBe(true);
		expect(page.page.flatMap(message => message.blocks ?? []).some(block => block.type === "image-unavailable")).toBe(
			true,
		);
		const sessions = Array.from(
			{ length: 20 },
			() =>
				fitMessages(
					projectMessages(input, text => text, 25_000),
					25_000,
				).messages,
		);
		expect(Buffer.byteLength(JSON.stringify(sessions))).toBeLessThan(510_000);
	});

	test("reuses redaction for large completed assistant bodies while storeBody still runs", () => {
		const text = `secret-token ${"x".repeat(70_000)}`;
		const secrets = new Set(["secret-token"]);
		const copy = { sessionGeneration: 1, secrets };
		const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp: 1 };
		let redactions = 0;
		const redact = (value: string) => {
			redactions++;
			return value.replaceAll("secret-token", "[redacted]");
		};
		const stored: DesktopMessage[] = [];
		const store = (projected: DesktopMessage): DesktopMessage => {
			stored.push(projected);
			return {
				...projected,
				text: "",
				blocks: undefined,
				bodyRef: { sessionId: "session", secretEpoch: 0, chunks: ["hash"] },
			};
		};
		const first = projectMessages([message], redact, 500_000, copy, store);
		const second = projectMessages([message], redact, 500_000, copy, store);
		expect(redactions).toBe(1);
		expect(stored).toHaveLength(2);
		expect(stored[0]?.text).toBe(`[redacted] ${"x".repeat(70_000)}`);
		expect(stored[1]).toEqual(stored[0]);
		expect(first).toEqual(second);
		expect(JSON.stringify(first)).not.toContain("secret-token");

		const stringMessage = { role: "assistant", stopReason: "stop", content: text, timestamp: 2 };
		projectMessages([stringMessage], redact, 500_000, copy, store);
		projectMessages([stringMessage], redact, 500_000, copy, store);
		expect(redactions).toBe(2);
	});

	test("withholds known-credential prefixes from streaming assistant text", () => {
		const secret = "sk-stream-secret-0123456789";
		const redact = (value: string) => value.replaceAll(secret, "[redacted]");
		const single = { role: "assistant", content: [{ type: "text", text: `before ${secret.slice(0, 12)}` }] };
		const projected = projectMessages([single], redact, 500_000, {
			sessionGeneration: 1,
			secrets: new Set([secret]),
			streamingMessage: single,
		});
		expect(projected[0]?.text).toBe("before ");

		const multilineSecret = "sk-multiline-secret\nnext-part";
		const across = {
			role: "assistant",
			content: [
				{ type: "text", text: "before sk-multiline-secret" },
				{ type: "text", text: "next" },
			],
		};
		const blocks = projectMessages([across], redact, 500_000, {
			sessionGeneration: 1,
			secrets: new Set([multilineSecret]),
			streamingMessage: across,
		});
		expect(blocks[0]?.text).toBe("before ");
		expect(JSON.stringify(blocks)).not.toContain("sk-multiline");
	});

	test("never caches streaming or incomplete assistant redactions", () => {
		const text = `secret-token ${"x".repeat(70_000)}`;
		const secrets = new Set(["secret-token"]);
		let redactions = 0;
		const redact = (value: string) => {
			redactions++;
			return value.replaceAll("secret-token", "[redacted]");
		};
		const streaming = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] };
		const liveCopy = { sessionGeneration: 1, secrets, streamingMessage: streaming };
		projectMessages([streaming], redact, 500_000, liveCopy);
		projectMessages([streaming], redact, 500_000, liveCopy);
		expect(redactions).toBe(2);
		const partial = { role: "assistant", content: [{ type: "text", text }] };
		projectMessages([partial], redact, 500_000, { sessionGeneration: 1, secrets });
		projectMessages([partial], redact, 500_000, { sessionGeneration: 1, secrets });
		expect(redactions).toBe(4);
	});

	test("invalidates cached assistant redaction when source text or secret scope changes", () => {
		const block = { type: "text", text: `secret-one ${"x".repeat(70_000)}` };
		const message = { role: "assistant", stopReason: "stop", content: [block], timestamp: 1 };
		const secrets = new Set(["secret-one"]);
		const copy = { sessionGeneration: 1, secrets };
		let redactions = 0;
		const redact = (value: string) => {
			redactions++;
			let safe = value.replaceAll("secret-one", "[one]");
			if (secrets.has("secret-two")) safe = safe.replaceAll("secret-two", "[two]");
			return safe;
		};
		expect(projectMessages([message], redact, 500_000, copy)[0]?.text).toBe(`[one] ${"x".repeat(70_000)}`);
		expect(redactions).toBe(1);
		projectMessages([message], redact, 500_000, copy);
		expect(redactions).toBe(1);

		block.text = `secret-one secret-two ${"y".repeat(70_000)}`;
		expect(projectMessages([message], redact, 500_000, copy)[0]?.text).toBe(`[one] secret-two ${"y".repeat(70_000)}`);
		expect(redactions).toBe(2);

		secrets.add("secret-two");
		expect(projectMessages([message], redact, 500_000, copy)[0]?.text).toBe(`[one] [two] ${"y".repeat(70_000)}`);
		expect(redactions).toBe(3);

		projectMessages([message], redact, 500_000, { sessionGeneration: 2, secrets });
		expect(redactions).toBe(4);
	});

	test("re-redacts the same assistant body after cached redactions are cleared", () => {
		const text = `secret-token ${"x".repeat(70_000)}`;
		const secrets = new Set(["secret-token"]);
		const copy = { sessionGeneration: 1, secrets };
		const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp: 1 };
		let redactions = 0;
		const redact = (value: string) => {
			redactions++;
			return value.replaceAll("secret-token", "[redacted]");
		};
		projectMessages([message], redact, 500_000, copy);
		projectMessages([message], redact, 500_000, copy);
		expect(redactions).toBe(1);

		clearAssistantRedactions();
		expect(projectMessages([message], redact, 500_000, copy)[0]?.text).toBe(`[redacted] ${"x".repeat(70_000)}`);
		expect(redactions).toBe(2);
	});

	test("bounds cached assistant redactions by bytes", () => {
		const chunk = Math.ceil(ASSISTANT_CACHE_BYTES / 10);
		const secrets = new Set(["secret"]);
		const copy = { sessionGeneration: 1, secrets };
		let redactions = 0;
		const redact = (value: string) => {
			redactions++;
			return value;
		};
		const messages = Array.from({ length: 3 }, (_, index) => ({
			role: "assistant",
			stopReason: "stop",
			content: `${"x".repeat(chunk)}${index}`,
			timestamp: index,
		}));
		projectMessages([messages[0]], redact, 500_000, copy);
		projectMessages([messages[0]], redact, 500_000, copy);
		expect(redactions).toBe(1);
		projectMessages([messages[1]], redact, 500_000, copy);
		projectMessages([messages[2]], redact, 500_000, copy);
		projectMessages([messages[0]], redact, 500_000, copy);
		expect(redactions).toBe(4);
	});

	test("live rows come on top of the transcript window, and a budget they crowd reports the cut", () => {
		const transcript = Array.from({ length: 150 }, (_, index) => ({
			id: `${index}:1`,
			role: "user" as const,
			text: `row ${index} ${"x".repeat(1_000)}`,
		}));
		const live = Array.from({ length: 20 }, (_, index) => ({
			id: `call:c${index}`,
			role: "tool" as const,
			text: "o".repeat(4_000),
		}));
		const roomy = fitDisplay(transcript, live, 2_000_000);
		expect(roomy.messages).toHaveLength(170);
		expect(roomy.messages[0]?.id).toBe("0:1");
		expect(roomy.truncated).toBe(false);
		// The transcript alone fits this budget; with the live rows it cannot, and that is reported.
		const budget = Buffer.byteLength(JSON.stringify(transcript)) + 1_000;
		expect(fitMessages(transcript, budget).truncated).toBe(false);
		const crowded = fitDisplay(transcript, live, budget);
		expect(crowded.truncated).toBe(true);
		expect(crowded.messages.slice(-20)).toEqual(live);
		// More transcript rows than the window are cut by the window and reported too.
		const long = [...transcript, ...transcript.map(row => ({ ...row, id: `${row.id}b` }))];
		const windowed = fitDisplay(long, live, 10_000_000);
		expect(windowed.messages).toHaveLength(HISTORY_LIMIT + 20);
		expect(windowed.truncated).toBe(true);
	});
});
