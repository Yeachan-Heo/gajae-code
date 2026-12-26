import { describe, expect, test, vi } from "bun:test";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { wrapUntrustedContent } from "@gajae-code/coding-agent/session/messages";
import { createReadonlySessionManager, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";

const secret = "persistence-test-secret-value";
const full = wrapUntrustedContent(`HEAD\n${"payload 한글\n".repeat(2000)}${secret}-sensitive-suffix-private-end TAIL`);
const image = { type: "image", data: "YWJj", mimeType: "image/png" } as const;

for (const [path, name, cap] of [
	["threshold", "probe", 0],
	["backstop", "read", 1],
	["threshold and backstop", "probe", 1],
] as const) {
	describe(`tool output persistence: ${path}`, () => {
		for (const outcome of ["throw", "reject", "saved", "undefined", "standalone"] as const) {
			test(outcome, async () => {
				const original: AgentToolResult = {
					content: [image, { type: "text", text: full }],
					isError: outcome === "reject",
					details: { exitCode: 42, meta: { source: { type: "path", value: "probe.txt" } } },
				};
				const execute = vi.fn(async () => original);
				const tool = wrapToolWithMetaNotice({
					name,
					description: "",
					parameters: {},
					execute,
				} as unknown as AgentTool);
				const manager = SessionManager.inMemory();
				const save = vi.spyOn(manager, "saveArtifact").mockImplementation(() => {
					const error = new Error("/private/session artifact://bogus");
					if (outcome === "throw") throw error;
					if (outcome === "reject") return Promise.reject(error);
					return Promise.resolve(outcome === "saved" ? "real-id" : undefined);
				});
				const previous = process.env.GJC_PERSISTENCE_TEST_SECRET;
				const previousLong = process.env.GJC_PERSISTENCE_LONG_SECRET;
				const previousCross = process.env.GJC_PERSISTENCE_CROSS_SECRET;
				try {
					process.env.GJC_PERSISTENCE_TEST_SECRET = secret;
					process.env.GJC_PERSISTENCE_LONG_SECRET = `${secret}-sensitive-suffix`;
					process.env.GJC_PERSISTENCE_CROSS_SECRET = "sensitive-suffix-private-end";
					const result = await tool.execute("call", {}, undefined, undefined, {
						settings: Settings.isolated({
							"tools.artifactSpillThreshold": 1,
							"tools.artifactTailBytes": 2,
							"tools.artifactHeadBytes": 0,
							"tools.maxInlineResultBytes": cap,
							"secrets.enabled": true,
						}),
						sessionManager: outcome === "standalone" ? undefined : createReadonlySessionManager(manager),
					} as AgentToolContext);
					expect(execute).toHaveBeenCalledTimes(1);
					expect(result.isError).toBe(original.isError);
					expect(result.details).toMatchObject(original.details);
					expect(result.content[0]).toEqual(image);
					const block = result.content[1];
					if (block.type !== "text") throw new Error("Missing text excerpt");
					if (outcome === "standalone" || outcome === "undefined") {
						expect(result).toEqual(original);
						expect(save.mock.calls.length).toBe(
							outcome === "standalone" ? 0 : path === "threshold and backstop" ? 2 : 1,
						);
						return;
					}
					expect(save.mock.calls).toEqual([[full, name]]);
					expect(block.text).toStartWith("<untrusted-content>\n");
					expect(block.text).toContain("TAIL\n</untrusted-content>");
					if (outcome === "saved") {
						expect(block.text).toContain("artifact://real-id");
						expect(result.details?.meta.truncation.outputBytes).toBeLessThanOrEqual((cap || 2) * 1024);
					} else {
						expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual((cap || 2) * 1024);
						expect(block.text).toContain("Artifact storage failed");
						expect(block.text).toContain("[REDACTED] TAIL");
						expect(block.text).not.toContain("private-end");
						expect(result.details?.meta.truncation.artifactId).toBeUndefined();
						expect(JSON.stringify(result)).not.toMatch(
							/artifact:\/\/|private\/session|persistence-test-secret-value|sensitive-suffix/,
						);
					}
				} finally {
					save.mockRestore();
					if (previous === undefined) delete process.env.GJC_PERSISTENCE_TEST_SECRET;
					else process.env.GJC_PERSISTENCE_TEST_SECRET = previous;
					if (previousLong === undefined) delete process.env.GJC_PERSISTENCE_LONG_SECRET;
					else process.env.GJC_PERSISTENCE_LONG_SECRET = previousLong;
					if (previousCross === undefined) delete process.env.GJC_PERSISTENCE_CROSS_SECRET;
					else process.env.GJC_PERSISTENCE_CROSS_SECRET = previousCross;
				}
			});
		}
	});
}
