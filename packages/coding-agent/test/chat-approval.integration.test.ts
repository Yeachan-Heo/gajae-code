import { describe, test, expect, beforeEach } from "bun:test";
import { isApprovalPhrase, getApprovalPhraseCanonical } from "../src/gjc-runtime/approval-phrases";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

describe("Chat approval integration", () => {
	let tempDir: string;

	beforeEach(() => {
		// Create a temporary directory for test state
		// Note: tempDir is initialized but not used in these tests
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-approval-test-"));
	});

	describe("Approval phrase detection", () => {
		test("detects English approval phrases", () => {
			const phrases = ["approve", "approved", "yes", "go", "ok", "okay", "proceed", "execute", "do it"];

			for (const phrase of phrases) {
				expect(isApprovalPhrase(phrase), `${phrase} should be detected as approval`).toBe(true);
			}
		});

		test("handles translated approval labels", () => {
			const phrases = [
				// Korean
				"승인",
				"네",
				"좋아",
				// Chinese
				"同意",
				"是",
				// Japanese
				"承認",
				"はい",
			];

			for (const phrase of phrases) {
				expect(isApprovalPhrase(phrase), `${phrase} should be detected as approval`).toBe(true);
			}
		});

		test("handles punctuation and whitespace", () => {
			expect(isApprovalPhrase("approve.")).toBe(true);
			expect(isApprovalPhrase("yes!")).toBe(true);
			expect(isApprovalPhrase("  go  ")).toBe(true);
			expect(isApprovalPhrase("ok,")).toBe(true);
		});

		test("rejects non-approval phrases", () => {
			const phrases = ["no", "cancel", "what", "hello", "", "   ", null, undefined];

			for (const phrase of phrases) {
				if (phrase === null || phrase === undefined) continue;
				expect(isApprovalPhrase(phrase), `${phrase} should not be detected as approval`).toBe(false);
			}
		});

		test("handles case-insensitive approval phrases", () => {
			expect(isApprovalPhrase("APPROVE")).toBe(true);
			expect(isApprovalPhrase("Approve")).toBe(true);
			expect(isApprovalPhrase("ApProVe")).toBe(true);
		});

		test("extracts canonical approval phrase form", () => {
			expect(getApprovalPhraseCanonical("APPROVE")).toBe("approve");
			expect(getApprovalPhraseCanonical("yes!")).toBe("yes");
			expect(getApprovalPhraseCanonical("  go  ")).toBe("go");
			expect(getApprovalPhraseCanonical("no")).toBeUndefined();
		});
	});

	describe("Chat approval handler", () => {
		test("detects approval phrases correctly", () => {
			// The function should return true for approval phrases
			// In a real test, we would mock or set up actual state files
			const result = isApprovalPhrase("approve");
			expect(result).toBe(true);
		});

		test("does not process non-approval messages", () => {
			expect(isApprovalPhrase("what should I do?")).toBe(false);
			expect(isApprovalPhrase("ok, let me think about it")).toBe(false);
		});
	});

	describe("Translated approval labels", () => {
		const testCases = [
			// English
			{ phrase: "approve", language: "English" },
			{ phrase: "execute", language: "English" },
			{ phrase: "approve execution", language: "English" },
			// Korean
			{ phrase: "승인", language: "Korean (승인 = approve)" },
			{ phrase: "승인합니다", language: "Korean (formal)" },
			{ phrase: "실행", language: "Korean (execute)" },
			{ phrase: "네", language: "Korean (yes)" },
			{ phrase: "좋아", language: "Korean (okay)" },
			{ phrase: "ㄱㄱ", language: "Korean slang (go)" },
			// Simplified Chinese
			{ phrase: "批准", language: "Chinese (approve)" },
			{ phrase: "同意", language: "Chinese (agree)" },
			{ phrase: "执行", language: "Chinese (execute)" },
			{ phrase: "好", language: "Chinese (okay)" },
			{ phrase: "是", language: "Chinese (yes)" },
			// Traditional Chinese (would need proper encoding)
			// { phrase: "批准", language: "Chinese Traditional (approve)" },
			// { phrase: "同意", language: "Chinese Traditional (agree)" },
			// Japanese
			{ phrase: "承認", language: "Japanese (approve)" },
			{ phrase: "実行", language: "Japanese (execute)" },
			{ phrase: "はい", language: "Japanese (yes)" },
			{ phrase: "了解", language: "Japanese (understood)" },
		];

		for (const { phrase, language } of testCases) {
			test(`detects ${language}: "${phrase}"`, () => {
				const result = isApprovalPhrase(phrase);
				expect(result, `Should detect ${language} approval phrase`).toBe(true);
			});
		}
	});

	describe("Security boundary", () => {
		test("only recognizes exact approval phrases", () => {
			// Partial matches should not approve
			expect(isApprovalPhrase("app")).toBe(false);
			expect(isApprovalPhrase("ye")).toBe(false);
			expect(isApprovalPhrase("gooo")).toBe(false);
		});

		test("requires message to be an approval phrase, not just contain one", () => {
			// These contain "yes" but are not exactly an approval
			expect(isApprovalPhrase("yes, but maybe")).toBe(false);
			expect(isApprovalPhrase("yes and no")).toBe(false);
			// These are exactly an approval
			expect(isApprovalPhrase("yes")).toBe(true);
			expect(isApprovalPhrase("ok, go ahead")).toBe(false);
			expect(isApprovalPhrase("ok")).toBe(true);
		});
	});
});
