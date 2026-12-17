import { describe, expect, test } from "bun:test";
import { executionApprovalOptionLabel, withExecutionApprovalOptionLabel } from "../../src/tools/ask";

describe("execution approval option label", () => {
	test("generates label with compact artifact path for deep-interview", () => {
		const label = executionApprovalOptionLabel("deep-interview", {
			artifact_path: "/home/user/.gjc/_session-xyz/specs/deep-interview-abc.md",
			state_path: "/home/user/.gjc/_session-xyz/state/deep-interview.json",
			state_revision: 1,
			run_id: null,
		});
		expect(label).toContain("spec");
		expect(label).toContain("deep-interview-abc.md");
		expect(label).not.toContain("/home/user");
	});

	test("generates label with compact artifact path for ralplan", () => {
		const label = executionApprovalOptionLabel("ralplan", {
			artifact_path: "/home/user/.gjc/plans/ralplan/xyz123/pending-approval.md",
			state_path: "/home/user/.gjc/plans/ralplan/state.json",
			state_revision: 1,
			run_id: "xyz123",
		});
		expect(label).toContain("final plan");
		expect(label).toContain("pending-approval.md");
		expect(label).toContain("xyz123");
		expect(label).not.toContain("/home/user");
	});

	test("keeps label within 256-byte bound even with long paths", () => {
		const longPath = `/very/long/path/with/many/segments/that/would/normally/exceed/limit/.gjc/plans/ralplan/abcdefghij-1234567890-abcdefghij-1234567890/pending-approval.md`;
		const label = executionApprovalOptionLabel("ralplan", {
			artifact_path: longPath,
			state_path: "/path/to/state.json",
			state_revision: 1,
			run_id: "abcdefghij-1234567890-abcdefghij-1234567890",
		});
		expect(Buffer.byteLength(label, "utf8")).toBeLessThanOrEqual(256);
	});

	test("withExecutionApprovalOptionLabel replaces marked option", () => {
		const options = [
			{ label: "Refine with ralplan", is_approval_option: false },
			{ label: "Execute directly", is_approval_option: true },
			{ label: "Cancel", is_approval_option: false },
		];

		const result = withExecutionApprovalOptionLabel(options, "deep-interview", {
			artifact_path: "/path/to/spec.md",
			state_path: "/path/to/state.json",
			state_revision: 1,
			run_id: null,
		});

		expect(result).toHaveLength(3);
		expect(result[0].label).toBe("Refine with ralplan");
		expect(result[1].label).toContain("Approve: start ultragoal");
		expect(result[1].label).toContain("spec.md");
		expect(result[2].label).toBe("Cancel");
	});

	test("withExecutionApprovalOptionLabel ensures distinct labels", () => {
		const options = [
			{ label: "Option A", is_approval_option: false },
			{ label: "OPTION A", is_approval_option: true },
			{ label: "Option B", is_approval_option: false },
		];

		// Should not throw because the approval label is different from "OPTION A"
		const result = withExecutionApprovalOptionLabel(options, "deep-interview", {
			artifact_path: "/path/to/spec.md",
			state_path: "/path/to/state.json",
			state_revision: 1,
			run_id: null,
		});

		const normalizedLabels = new Set(
			result.map(o =>
				o.label
					.trim()
					.replace(/\s*\(Recommended\)\s*$/i, "")
					.trim()
					.toLowerCase(),
			),
		);
		// All labels must be unique after normalization
		expect(normalizedLabels.size).toBe(result.length);
	});

	test("withExecutionApprovalOptionLabel throws when no presentation", () => {
		const options = [{ label: "Execute", is_approval_option: true }];

		try {
			withExecutionApprovalOptionLabel(options, "deep-interview", undefined);
			expect.unreachable("Should have thrown");
		} catch (error) {
			expect(String(error)).toContain("Execution approval publication could not be authenticated");
		}
	});

	test("withExecutionApprovalOptionLabel returns copy when no marked option", () => {
		const options = [
			{ label: "Option A", is_approval_option: false },
			{ label: "Option B", is_approval_option: false },
		];

		const result = withExecutionApprovalOptionLabel(options, "deep-interview", {
			artifact_path: "/path/to/spec.md",
			state_path: "/path/to/state.json",
			state_revision: 1,
			run_id: null,
		});

		expect(result).toHaveLength(2);
		expect(result[0].label).toBe("Option A");
		expect(result[1].label).toBe("Option B");
	});

	test("fixes regression: extremely long paths are now handled correctly", () => {
		// Simulate a path that would exceed 256 bytes with the old format
		// Old format: `Approve: start ultragoal execution of the final plan /full/path/here`
		const extremeLongPath = `/home/bellman/.gajaeway/workspace/tmp/wt-cr-8147-par/.gjc/plans/ralplan/abcdefghij-1234567890-abcdefghij-1234567890-extremely-long-id/pending-approval.md`;

		const label = executionApprovalOptionLabel("ralplan", {
			artifact_path: extremeLongPath,
			state_path: "/path/to/state.json",
			state_revision: 1,
			run_id: "abcdefghij-1234567890-abcdefghij-1234567890-extremely-long-id",
		});

		// Verify it stays under 256 bytes
		const byteLength = Buffer.byteLength(label, "utf8");
		expect(byteLength).toBeLessThanOrEqual(256);

		// Verify it still contains recognizable artifact info (basename)
		expect(label).toContain("pending-approval.md");
		expect(label).toContain("final plan");

		// Verify it still contains recognizable run-id info (at least start or end)
		expect(label).toMatch(/abcdef|long-id/);
	});

	test("supports long artifact paths with UTF-8 characters", () => {
		// Test with multi-byte UTF-8 characters
		const utf8RunId = "测试-1234567890-абвгд";
		const label = executionApprovalOptionLabel("ralplan", {
			artifact_path: "/path/to/pending-approval.md",
			state_path: "/path/to/state.json",
			state_revision: 1,
			run_id: utf8RunId,
		});

		// Verify it stays under 256 bytes
		const byteLength = Buffer.byteLength(label, "utf8");
		expect(byteLength).toBeLessThanOrEqual(256);

		// Verify the label was generated successfully
		expect(label).toContain("pending-approval.md");
		expect(label).toContain("final plan");
	});

	test("full path display with extremely long run-id and basename", () => {
		// Create a scenario with both a very long run-id and a compound artifact path
		const veryLongRunId = `${"a".repeat(100)}-${"b".repeat(100)}-${"c".repeat(100)}`;
		const longBasename = `complex-spec-${"d".repeat(50)}.md`;
		const label = executionApprovalOptionLabel("deep-interview", {
			artifact_path: `/home/user/.gjc/_session-xyz/specs/${longBasename}`,
			state_path: "/path/to/state.json",
			state_revision: 1,
			run_id: veryLongRunId,
		});

		// Verify it stays under 256 bytes
		const byteLength = Buffer.byteLength(label, "utf8");
		expect(byteLength).toBeLessThanOrEqual(256);

		// Verify it still contains the basename
		expect(label).toContain(longBasename);
		expect(label).toContain("spec");
	});
});
