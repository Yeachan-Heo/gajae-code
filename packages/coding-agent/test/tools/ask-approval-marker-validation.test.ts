import { describe, expect, it } from "bun:test";
import { validateToolArguments } from "@gajae-code/ai/utils/validation";
import { askSchema } from "../../src/tools/ask-contract";

describe("ask schema is_approval_option marker validation", () => {
	it("accepts is_approval_option on a single-select ralplan approval gate", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-1",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q1",
								question: "Approve the plan?",
								options: [
									{ label: "Approve execution via ultragoal", is_approval_option: true },
									{ label: "Continue planning" },
								],
								workflowGate: { stage: "ralplan", kind: "approval" },
							},
						],
					},
				},
			),
		).not.toThrow();
	});

	it("accepts is_approval_option on a single-select deep-interview execution gate", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-2",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q2",
								question: "Execute with ultragoal?",
								options: [
									{ label: "Execute with ultragoal", is_approval_option: true },
									{ label: "Continue research" },
								],
								workflowGate: { stage: "deep-interview", kind: "execution" },
							},
						],
					},
				},
			),
		).not.toThrow();
	});

	it("rejects is_approval_option on a non-execution gate", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-3",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q3",
								question: "Pick an option?",
								options: [
									{ label: "Option A", is_approval_option: true },
									{ label: "Option B" },
								],
								workflowGate: { stage: "deep-interview", kind: "question" },
							},
						],
					},
				},
			),
		).toThrow(/is_approval_option marks exactly one option/);
	});

	it("rejects is_approval_option on a multi-select gate", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-4",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q4",
								question: "Approve the plan?",
								multi: true,
								options: [
									{ label: "Approve execution via ultragoal", is_approval_option: true },
									{ label: "Continue planning" },
								],
								workflowGate: { stage: "ralplan", kind: "approval" },
							},
						],
					},
				},
			),
		).toThrow(/is_approval_option marks exactly one option/);
	});

	it("rejects multiple options with is_approval_option on the same gate", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-5",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q5",
								question: "Approve the plan?",
								options: [
									{ label: "Approve execution via ultragoal", is_approval_option: true },
									{ label: "Continue planning", is_approval_option: true },
								],
								workflowGate: { stage: "ralplan", kind: "approval" },
							},
						],
					},
				},
			),
		).toThrow(/is_approval_option marks exactly one option/);
	});

	it("accepts is_approval_option: false (explicit opt-out)", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-6",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q6",
								question: "Pick an option?",
								options: [
									{ label: "Option A", is_approval_option: false },
									{ label: "Option B" },
								],
								workflowGate: { stage: "deep-interview", kind: "question" },
							},
						],
					},
				},
			),
		).not.toThrow();
	});

	it("accepts is_approval_option: undefined (omitted)", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-7",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q7",
								question: "Pick an option?",
								options: [{ label: "Option A" }, { label: "Option B" }],
								workflowGate: { stage: "deep-interview", kind: "question" },
							},
						],
					},
				},
			),
		).not.toThrow();
	});

	it("accepts translated labels with is_approval_option marker", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-8",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q8",
								question: "승인 여부?",
								options: [
									{ label: "ultragoal로 실행 승인", is_approval_option: true },
									{ label: "계속 계획하기" },
								],
								workflowGate: { stage: "ralplan", kind: "approval" },
							},
						],
					},
				},
			),
		).not.toThrow();
	});

	it("rejects is_approval_option without a workflowGate", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-9",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q9",
								question: "Pick an option?",
								options: [
									{ label: "Option A", is_approval_option: true },
									{ label: "Option B" },
								],
							},
						],
					},
				},
			),
		).toThrow(/is_approval_option marks exactly one option/);
	});
});
