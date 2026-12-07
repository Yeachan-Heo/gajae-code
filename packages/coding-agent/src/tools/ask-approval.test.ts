import { describe, expect, test } from "bun:test";
import { executionApprovalOptionLabel, withExecutionApprovalOptionLabel } from "./ask";

describe("execution approval option label", () => {
	test("generates label with compact artifact path for deep-interview", () => {
		const label = executionApprovalOptionLabel("deep-interview", {
			artifact_path: "/home/user/.gjc/_session-xyz/specs/deep-interview-abc.md",
		});
		expect(label).toContain("spec");
		expect(label).toContain("deep-interview-abc.md");
		expect(label).not.toContain("/home/user");
	});

	test("generates label with compact artifact path for ralplan", () => {
		const label = executionApprovalOptionLabel("ralplan", {
			artifact_path: "/home/user/.gjc/plans/ralplan/xyz123/pending-approval.md",
		});
		expect(label).toContain("final plan");
		expect(label).toContain("pending-approval.md");
		expect(label).not.toContain("/home/user");
		expect(label).not.toContain("ralplan/xyz123");
	});

	test("keeps label within 256-byte bound even with long paths", () => {
		const longPath = `/very/long/path/with/many/segments/that/would/normally/exceed/limit/.gjc/plans/ralplan/abcdefghij-1234567890-abcdefghij-1234567890/pending-approval.md`;
		const label = executionApprovalOptionLabel("ralplan", { artifact_path: longPath });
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
		});

		expect(result).toHaveLength(2);
		expect(result[0].label).toBe("Option A");
		expect(result[1].label).toBe("Option B");
	});

	test("fixes regression: extremely long paths are now handled correctly", () => {
		// Simulate a path that would exceed 256 bytes with the old format
		// Old format: `Approve: start ultragoal execution of the final plan /full/path/here`
		const extremeLongPath = `/home/bellman/.gajaeway/workspace/tmp/wt-cr-8147-par/.gjc/plans/ralplan/abcdefghij-1234567890-abcdefghij-1234567890-extremely-long-id/pending-approval.md`;

		const label = executionApprovalOptionLabel("ralplan", { artifact_path: extremeLongPath });

		// Verify it stays under 256 bytes
		const byteLength = Buffer.byteLength(label, "utf8");
		expect(byteLength).toBeLessThanOrEqual(256);

		// Verify it still contains recognizable artifact info (basename)
		expect(label).toContain("pending-approval.md");
		expect(label).toContain("final plan");

		// Verify it doesn't contain excessive path segments
		const pathSegments = label.split("/").length;
		expect(pathSegments).toBeLessThan(5); // Should only have a few segments, not the full path
	});
});
