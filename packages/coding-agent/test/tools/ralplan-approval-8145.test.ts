import { describe, expect, it } from "bun:test";
import { isChatExecutionApprovalPhrase } from "@gajae-code/coding-agent/tools/ask";

describe("Ralplan execution approval enhancements (#8145)", () => {
	describe("Chat approval phrase validation - isChatExecutionApprovalPhrase", () => {
		it("accepts exact approval phrase (case-insensitive, trimmed)", () => {
			expect(isChatExecutionApprovalPhrase("Approve execution via ultragoal")).toBe(true);
			expect(isChatExecutionApprovalPhrase("APPROVE EXECUTION VIA ULTRAGOAL")).toBe(true);
			expect(isChatExecutionApprovalPhrase("approve execution via ultragoal")).toBe(true);
			expect(isChatExecutionApprovalPhrase("  Approve execution via ultragoal  ")).toBe(true);
		});

		it("accepts phrase with optional trailing (Recommended)", () => {
			expect(isChatExecutionApprovalPhrase("Approve execution via ultragoal (Recommended)")).toBe(true);
			expect(isChatExecutionApprovalPhrase("Approve execution via ultragoal  (Recommended)")).toBe(true);
			expect(isChatExecutionApprovalPhrase("approve execution via ultragoal (recommended)")).toBe(true);
		});

		it("rejects ambiguous chat text", () => {
			expect(isChatExecutionApprovalPhrase("ok")).toBe(false);
			expect(isChatExecutionApprovalPhrase("yes")).toBe(false);
			expect(isChatExecutionApprovalPhrase("go")).toBe(false);
			expect(isChatExecutionApprovalPhrase("좋아")).toBe(false);
			expect(isChatExecutionApprovalPhrase("ㄱㄱ")).toBe(false);
		});

		it("rejects partial or modified phrases", () => {
			expect(isChatExecutionApprovalPhrase("Approve execution")).toBe(false);
			expect(isChatExecutionApprovalPhrase("Execute with ultragoal")).toBe(false);
			expect(isChatExecutionApprovalPhrase("Approve execution via ultragoal please")).toBe(false);
		});

		it("rejects empty or non-string input", () => {
			expect(isChatExecutionApprovalPhrase("")).toBe(false);
			expect(isChatExecutionApprovalPhrase("   ")).toBe(false);
		});
	});
});
