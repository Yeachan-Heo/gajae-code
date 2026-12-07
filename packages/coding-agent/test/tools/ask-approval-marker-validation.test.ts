import { describe, expect, it } from "bun:test";
import { validateToolArguments } from "@gajae-code/ai/utils/validation";
import { executionApprovalOptionLabel, withExecutionApprovalOptionLabel } from "../../src/tools/ask";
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
								options: [{ label: "Option A", is_approval_option: true }, { label: "Option B" }],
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
								options: [{ label: "Option A", is_approval_option: false }, { label: "Option B" }],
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
								options: [{ label: "Option A", is_approval_option: true }, { label: "Option B" }],
							},
						],
					},
				},
			),
		).toThrow(/is_approval_option marks exactly one option/);
	});

	it("rejects duplicate option labels on marker-bearing approval gates", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-dup-1",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q-dup-1",
								question: "Approve the plan?",
								options: [
									{ label: "Continue planning" },
									{ label: "Continue planning", is_approval_option: true },
								],
								workflowGate: { stage: "ralplan", kind: "approval" },
							},
						],
					},
				},
			),
		).toThrow(/duplicate option labels/);
	});

	it("rejects duplicate labels in ordinary ask schema on marker-bearing gates", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-dup-2",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q-dup-2",
								question: "Execute?",
								options: [{ label: "Execute", is_approval_option: true }, { label: "Execute" }],
								workflowGate: { stage: "deep-interview", kind: "execution" },
							},
						],
					},
				},
			),
		).toThrow(/duplicate option labels/);
	});

	it("allows duplicate labels on non-marker-bearing gates", () => {
		expect(() =>
			validateToolArguments(
				{
					name: "ask",
					description: "test",
					parameters: askSchema,
				},
				{
					type: "toolCall",
					id: "test-dup-3",
					name: "ask",
					arguments: {
						questions: [
							{
								id: "q-dup-3",
								question: "Pick an option?",
								options: [{ label: "Option" }, { label: "Option" }],
								workflowGate: { stage: "deep-interview", kind: "question" },
							},
						],
					},
				},
			),
		).not.toThrow();
	});
});

describe("runtime approval option label", () => {
	const presentation = {
		artifact_path: "/repo/.gjc/plans/ralplan/run/final.md",
		state_path: "/repo/.gjc/plans/ralplan/state.json",
		state_revision: 1,
		run_id: "run",
		artifact_sha256: "abc123",
	};

	it("replaces only the marked option label with the runtime approval text", () => {
		const options = withExecutionApprovalOptionLabel(
			[{ label: "Continue", is_approval_option: true }, { label: "Keep planning" }],
			"ralplan",
			presentation,
		);
		expect(options.map(option => option.label)).toEqual([
			executionApprovalOptionLabel("ralplan", presentation),
			"Keep planning",
		]);
		expect(options[0]!.label).toContain("final.md");
	});

	it("rejects an unmarked option that collides with the approval text after normalization", () => {
		const approvalLabel = executionApprovalOptionLabel("deep-interview", presentation);
		expect(() =>
			withExecutionApprovalOptionLabel(
				[{ label: "Go", is_approval_option: true }, { label: ` ${approvalLabel.toUpperCase()} (Recommended)` }],
				"deep-interview",
				presentation,
			),
		).toThrow(/distinct/);
		});

		it("rejects unmarked options that collide with each other after normalization", () => {
			expect(() =>
				withExecutionApprovalOptionLabel(
					[{ label: "Go", is_approval_option: true }, { label: "Stop" }, { label: "stop (Recommended)" }],
					"ralplan",
					presentation,
				),
			).toThrow(/distinct/);
		});

		it("leaves unmarked gates unchanged", () => {
			const options = [{ label: "Approve execution via ultragoal" }, { label: "Keep planning" }];
			expect(withExecutionApprovalOptionLabel(options, "ralplan", undefined)).toEqual(options);
	});

	it("rejects unmarked options that collide with each other after normalization", () => {
		expect(() =>
			withExecutionApprovalOptionLabel(
				[{ label: "Go", is_approval_option: true }, { label: "Stop" }, { label: "stop (Recommended)" }],
				"ralplan",
				presentation,
			),
		).toThrow(/distinct/);
	});

	it("leaves unmarked gates unchanged", () => {
		const options = [{ label: "Approve execution via ultragoal" }, { label: "Keep planning" }];
		expect(withExecutionApprovalOptionLabel(options, "ralplan", undefined)).toEqual(options);
	});
});
