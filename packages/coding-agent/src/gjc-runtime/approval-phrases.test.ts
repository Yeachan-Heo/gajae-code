import { describe, expect, test } from "bun:test";
import { isApprovalPhrase } from "./approval-phrases";

describe("approval phrase detection", () => {
	test("detects English approval phrases", () => {
		expect(isApprovalPhrase("approve")).toBe(true);
		expect(isApprovalPhrase("approved")).toBe(true);
		expect(isApprovalPhrase("yes")).toBe(true);
		expect(isApprovalPhrase("go")).toBe(true);
		expect(isApprovalPhrase("ok")).toBe(true);
		expect(isApprovalPhrase("okay")).toBe(true);
		expect(isApprovalPhrase("proceed")).toBe(true);
		expect(isApprovalPhrase("do it")).toBe(true);
	});

	test("detects approval phrases with punctuation", () => {
		expect(isApprovalPhrase("approve.")).toBe(true);
		expect(isApprovalPhrase("yes!")).toBe(true);
		expect(isApprovalPhrase("go?")).toBe(true);
		expect(isApprovalPhrase("okay,")).toBe(true);
	});

	test("detects approval phrases with case variation", () => {
		expect(isApprovalPhrase("APPROVE")).toBe(true);
		expect(isApprovalPhrase("Approve")).toBe(true);
		expect(isApprovalPhrase("EXECUTE")).toBe(true);
	});

	test("detects approval phrases with whitespace", () => {
		expect(isApprovalPhrase("  approve  ")).toBe(true);
		expect(isApprovalPhrase("  yes  ")).toBe(true);
	});

	test("rejects non-approval phrases", () => {
		expect(isApprovalPhrase("no")).toBe(false);
		expect(isApprovalPhrase("cancel")).toBe(false);
		expect(isApprovalPhrase("what?")).toBe(false);
		expect(isApprovalPhrase("")).toBe(false);
		expect(isApprovalPhrase(undefined)).toBe(false);
		expect(isApprovalPhrase(null as any)).toBe(false);
	});

	test("detects translated approval phrases - Korean", () => {
		expect(isApprovalPhrase("승인")).toBe(true);
		expect(isApprovalPhrase("네")).toBe(true);
		expect(isApprovalPhrase("좋아")).toBe(true);
	});

	test("detects translated approval phrases - Chinese", () => {
		expect(isApprovalPhrase("同意")).toBe(true);
		expect(isApprovalPhrase("是")).toBe(true);
	});

	test("detects translated approval phrases - Japanese", () => {
		expect(isApprovalPhrase("承認")).toBe(true);
		expect(isApprovalPhrase("はい")).toBe(true);
	});

	test("detects execute with ultragoal pattern", () => {
		expect(isApprovalPhrase("Execute with ultragoal")).toBe(true);
		expect(isApprovalPhrase("execute with ultragoal")).toBe(true);
		expect(isApprovalPhrase("EXECUTE WITH ULTRAGOAL")).toBe(true);
	});

	test("rejects empty or whitespace-only input", () => {
		expect(isApprovalPhrase("   ")).toBe(false);
		expect(isApprovalPhrase("\t\n")).toBe(false);
	});
});
