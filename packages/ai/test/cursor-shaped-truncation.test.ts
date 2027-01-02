import { describe, expect, test } from "bun:test";
import { buildPiBashResult, buildPiGrepResult } from "../src/providers/cursor/exec-modern";
import type { ToolResultMessage } from "../src/types";

const shapedTruncation = {
	direction: "middle",
	truncatedBy: "middle",
	totalLines: 100,
	totalBytes: 5_000,
	outputLines: 12,
	outputBytes: 700,
	elidedLines: 88,
	artifactId: "art-shaped",
	noticeOwner: "body",
};

function shapedToolResult(toolName: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName,
		content: [{ type: "text", text: "shaped output" }],
		details: {
			meta: {
				shaping: { kind: "spotlight", artifactId: "art-shaped" },
				truncation: shapedTruncation,
			},
		},
		isError: false,
		timestamp: 1,
	};
}

describe("Cursor shaped truncation mapping", () => {
	test("maps shaped Bash meta.truncation into PiTruncation", () => {
		const result = buildPiBashResult(shapedToolResult("bash"));
		expect(result.result.case).toBe("success");
		if (result.result.case !== "success") throw new Error("expected success");
		expect(result.result.value.truncation).toMatchObject({
			truncated: true,
			truncatedBy: "middle",
			totalLines: 100,
			outputLines: 12,
			outputBytes: 700,
		});
	});

	test("does not map body-owned save-failure metadata into PiTruncation", () => {
		const failureOnlyTruncation = {
			direction: "tail",
			truncatedBy: "lines",
			totalLines: 2,
			totalBytes: 28,
			outputLines: 2,
			outputBytes: 28,
			artifactFailureDiagnostic: "no artifact reference is available",
			artifactFailureNoticeOwner: "body",
			artifactFailureNoticeText: "Artifact storage failed: no artifact reference is available",
			noticeOwner: "body",
		};
		const result = buildPiBashResult({
			...shapedToolResult("bash"),
			details: { meta: { truncation: failureOnlyTruncation } },
		});
		expect(result.result.case).toBe("success");
		if (result.result.case !== "success") throw new Error("expected success");
		expect(result.result.value.truncation).toBeUndefined();
	});

	test("maps shaped grep meta.truncation into PiTruncation", () => {
		const result = buildPiGrepResult(shapedToolResult("search"));
		expect(result.result.case).toBe("success");
		if (result.result.case !== "success") throw new Error("expected success");
		expect(result.result.value.truncation).toMatchObject({
			truncated: true,
			truncatedBy: "middle",
			totalLines: 100,
			outputLines: 12,
			outputBytes: 700,
		});
	});
});
