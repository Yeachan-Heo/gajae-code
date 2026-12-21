import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { buildEvidenceBundle, extractTrace, extractUserRequests } from "@gajae-code/coding-agent/fresh-audit/evidence";
import { formatSessionDumpText } from "@gajae-code/coding-agent/session/session-dump-format";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

const FIXTURE = fileURLToPath(new URL("./fixtures/base-format-intent-session.jsonl", import.meta.url));

describe("base-format persisted session intent upgrade", () => {
	it("loads base _i entries and filters legacy tracing metadata from dump and audit projections", async () => {
		const session = await SessionManager.open(FIXTURE);
		try {
			const entries = session.getEntries();
			expect(JSON.stringify(entries)).toContain('"_i":"Reading the chart"');

			const messages = entries
				.filter(
					(entry): entry is Extract<(typeof entries)[number], { type: "message" }> => entry.type === "message",
				)
				.map(entry => entry.message);
			const dump = formatSessionDumpText({ messages, model: null, thinkingLevel: null });
			expect(dump).not.toContain("Reading the chart");
			expect(dump).not.toContain('name="_i"');

			const trace = extractTrace(entries);
			expect(JSON.stringify(trace)).not.toContain("Reading the chart");
			expect(JSON.stringify(trace)).not.toContain('"_i"');

			const bundle = buildEvidenceBundle({
				sessionId: "base-format-fixture",
				cwd: "/tmp/base-intent-session",
				entries,
				userRequests: extractUserRequests(entries),
				workspace: { kind: "not_git" },
				artifactPaths: [],
			}).bundle;
			const serialized = JSON.stringify(bundle);
			expect(serialized).not.toContain("Reading the chart");
			expect(serialized).not.toContain('"_i"');
		} finally {
			await session.close();
		}
	});
});
