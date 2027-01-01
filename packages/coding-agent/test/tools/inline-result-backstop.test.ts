import { describe, expect, test, vi } from "bun:test";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { createReadonlySessionManager, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import {
	formatOutputNotice,
	stripOutputNotice,
	wrapToolWithMetaNotice,
} from "@gajae-code/coding-agent/tools/output-meta";

const HEAD_MARKER = "HEAD_MARKER_START";
const TAIL_MARKER = "TAIL_MARKER_END";

/** Build a multi-line payload of ~`kb` KB with distinctive head/tail markers. */
function bigText(kb: number): string {
	const target = kb * 1024;
	const lines: string[] = [HEAD_MARKER];
	let bytes = HEAD_MARKER.length + 1;
	let i = 0;
	while (bytes < target) {
		const line = `line ${i} ${"x".repeat(64)}`;
		lines.push(line);
		bytes += line.length + 1;
		i++;
	}
	lines.push(TAIL_MARKER);
	return lines.join("\n");
}

function makeTool(name: string, result: AgentToolResult): AgentTool {
	return {
		name,
		description: "",
		parameters: {},
		execute: async () => result,
	} as unknown as AgentTool;
}

function makeContext(settings: Settings, saved: Array<{ content: string; toolType: string }>): AgentToolContext {
	const manager = SessionManager.inMemory();
	const publish = async (content: string, toolType: string) => {
		saved.push({ content, toolType });
		return `art-${saved.length}`;
	};
	vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => publish);
	return {
		settings,
		sessionManager: createReadonlySessionManager(manager),
	} as AgentToolContext;
}

function inlineText(result: AgentToolResult): string {
	return result.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map(b => b.text)
		.join("\n");
}

describe("inline-result backstop (Finding 12)", () => {
	test("default settings cap a 40KB read below the 50KB spill threshold at 12KB with artifact recovery (#5945)", async () => {
		const full = bigText(40);
		const saved: Array<{ content: string; toolType: string }> = [];
		const tool = wrapToolWithMetaNotice(makeTool("read", { content: [{ type: "text", text: full }] }));
		const ctx = makeContext(Settings.isolated(), saved);

		const result = await tool.execute("c1", {}, undefined, undefined, ctx);
		const text = inlineText(result);

		expect(result.details?.meta?.truncation?.maxBytes).toBe(12 * 1024);
		expect(text).toContain(HEAD_MARKER);
		expect(text).toContain(TAIL_MARKER);
		expect(text).toContain("artifact://art-1");
		expect(saved).toEqual([{ content: full, toolType: "read" }]);
	});

	test("default settings leave results at or below 12KB untouched", async () => {
		const small = bigText(11);
		const saved: Array<{ content: string; toolType: string }> = [];
		const tool = wrapToolWithMetaNotice(makeTool("read", { content: [{ type: "text", text: small }] }));

		const result = await tool.execute("c1b", {}, undefined, undefined, makeContext(Settings.isolated(), saved));

		expect(inlineText(result)).toBe(small);
		expect(saved).toHaveLength(0);
	});

	test("leaves output uncapped when no artifact can be stored (standalone gjc read)", async () => {
		const full = bigText(40);
		const tool = wrapToolWithMetaNotice(makeTool("read", { content: [{ type: "text", text: full }] }));

		const result = await tool.execute("c1d", {}, undefined, undefined, {
			settings: Settings.isolated(),
		} as AgentToolContext);

		expect(inlineText(result)).toBe(full);
		expect(result.details?.meta?.truncation).toBeUndefined();
	});

	test("a 0 cap disables the backstop", async () => {
		const full = bigText(40);
		const saved: Array<{ content: string; toolType: string }> = [];
		const tool = wrapToolWithMetaNotice(makeTool("read", { content: [{ type: "text", text: full }] }));
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 0 }), saved);

		const result = await tool.execute("c1c", {}, undefined, undefined, ctx);

		expect(inlineText(result)).toBe(full);
		expect(saved).toHaveLength(0);
		expect(result.details?.meta?.truncation).toBeUndefined();
	});

	test("opt-in cap: 40KB (below 50KB spill threshold) spills via backstop retaining head+tail", async () => {
		const full = bigText(40);
		const saved: Array<{ content: string; toolType: string }> = [];
		const tool = wrapToolWithMetaNotice(makeTool("mytool", { content: [{ type: "text", text: full }] }));
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 10 }), saved);

		const result = await tool.execute("c2", {}, undefined, undefined, ctx);
		const text = inlineText(result);

		// No final tool-result text exceeds the configured inline cap.
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(10 * 1024);
		// Head+tail retained (middle elision).
		expect(text).toContain(HEAD_MARKER);
		expect(text).toContain(TAIL_MARKER);
		// Full output saved exactly once, referenced by the truncation meta.
		expect(saved).toHaveLength(1);
		expect(saved[0]?.content).toBe(full);
		expect(result.details?.meta?.truncation?.artifactId).toBe("art-1");
	});

	test("already-spilled results are not double-artifacted (existing artifactId reused)", async () => {
		const full = bigText(40);
		const saved: Array<{ content: string; toolType: string }> = [];
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: full }],
				details: {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "bytes",
							totalLines: 1,
							totalBytes: full.length,
							outputLines: 1,
							outputBytes: full.length,
							artifactId: "preexisting",
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 10 }), saved);

		const result = await tool.execute("c3", {}, undefined, undefined, ctx);
		const text = inlineText(result);

		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(10 * 1024);
		// No new artifact created; the pre-existing one is reused.
		expect(saved).toHaveLength(0);
		expect(result.details?.meta?.truncation?.artifactId).toBe("preexisting");
	});

	test("read-tool spill exemption is still covered by the backstop", async () => {
		const full = bigText(40);
		const saved: Array<{ content: string; toolType: string }> = [];
		// The threshold spill early-returns for `read`; the backstop must still cap it.
		const tool = wrapToolWithMetaNotice(makeTool("read", { content: [{ type: "text", text: full }] }));
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 10 }), saved);

		const result = await tool.execute("c4", {}, undefined, undefined, ctx);
		const text = inlineText(result);

		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(10 * 1024);
		expect(saved).toHaveLength(1);
		expect(result.details?.meta?.truncation?.artifactId).toBe("art-1");
	});

	test("output at or below the cap is left untouched", async () => {
		const small = bigText(5);
		const saved: Array<{ content: string; toolType: string }> = [];
		const tool = wrapToolWithMetaNotice(makeTool("mytool", { content: [{ type: "text", text: small }] }));
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 10 }), saved);

		const result = await tool.execute("c5", {}, undefined, undefined, ctx);

		expect(inlineText(result)).toBe(small);
		expect(saved).toHaveLength(0);
	});

	test("read-range window metadata with nextOffset survives backstop truncation (#5966 blocker item 2)", async () => {
		// Simulate a read tool that returns a 20KB window of a 3000-line file, with nextOffset indicator.
		// The detection is based on nextOffset presence, not rangeBase (which is not set for explicit ranges).
		const windowText = bigText(20);
		const textWithOffset = `${windowText}\n\n[2700 more lines in file. Use :304 to continue]`;
		const saved: Array<{ content: string; toolType: string }> = [];

		const tool = wrapToolWithMetaNotice(
			makeTool("read", {
				content: [{ type: "text", text: textWithOffset }],
				details: {
					meta: {
						// Simulate read tool's window metadata:
						// totalLines = file lines (3000), totalBytes = window bytes
						// nextOffset: indicates tool-owned window, not from spill
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 3000, // full file
							totalBytes: 3000 * 128, // full file ~384KB
							outputLines: 303, // shown window
							outputBytes: Buffer.byteLength(textWithOffset, "utf-8"),
							shownRange: { start: 1, end: 303 },
							nextOffset: 304, // KEY: marks this as tool-owned window, not from spill
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated(), saved); // default 12KB backstop

		const result = await tool.execute("c6", {}, undefined, undefined, ctx);
		const text = inlineText(result);

		// The backstop should cap at 12KB
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
		// The artifact holds the FULL 20KB window (the original input to backstop),
		// not the 3000-line file (which never existed)
		expect(saved).toHaveLength(1);
		expect(Buffer.byteLength(saved[0]!.content, "utf-8")).toBeGreaterThan(12 * 1024);
		expect(saved[0]!.content).toContain("Use :304 to continue"); // the nextOffset is preserved in the saved artifact
		// The truncation metadata should preserve the file line count from the original window,
		// NOT the backstop truncation's reduced line count.
		// The nextOffset must survive so the model can request the next page.
		const truncMeta = result.details?.meta?.truncation;
		expect(truncMeta?.nextOffset).toBe(304); // pagination hint survives backstop
		expect(truncMeta?.totalLines).toBe(3000); // file lines preserved, not mixed with window lines
		expect(truncMeta?.totalBytes).toBeGreaterThan(12 * 1024); // artifact size
		expect(truncMeta?.artifactId).toBe("art-1");
	});

	test("over-50KB non-read tool spill preserves totals through backstop (regression: #5945 part 1/2)", async () => {
		// Simulate spillLargeResultToArtifact followed by backstop:
		// A 100KB non-read tool result spills at 50KB threshold, then backstop applies 12KB cap.
		const full = bigText(100);
		const spilled40KBHeadTail = `${bigText(20)}\n...(elided)...\n${bigText(20)}`;
		const saved: Array<{ content: string; toolType: string }> = [];

		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: spilled40KBHeadTail }],
				details: {
					meta: {
						// Simulate spillLargeResultToArtifact output:
						// This has totalLines/totalBytes from the FULL output (100KB),
						// not from the head+tail view (40KB)
						truncation: {
							direction: "middle",
							truncatedBy: "middle",
							totalLines: 3200, // full output
							totalBytes: full.length, // full output ~100KB
							outputLines: 1600, // head+tail shown
							outputBytes: Buffer.byteLength(spilled40KBHeadTail, "utf-8"),
							artifactId: "art-full-output", // points to the 100KB full output
							headRange: { start: 1, end: 800 },
							tailRange: { start: 2400, end: 3200 },
							// NO rangeBase: "window" - this is from spill, not tool-owned window
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated(), saved); // default 12KB backstop

		const result = await tool.execute("c7", {}, undefined, undefined, ctx);
		const text = inlineText(result);

		// The backstop should cap at 12KB
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
		// The artifact should be the FULL 100KB output, not re-saved
		expect(saved).toHaveLength(0); // no new artifact (existing one is reused)
		// The truncation metadata should PRESERVE the original spill totals (3200 lines, 100KB),
		// even though the current inline view is much smaller (12KB)
		const truncMeta = result.details?.meta?.truncation;
		expect(truncMeta?.totalLines).toBe(3200); // preserved from spill
		expect(truncMeta?.totalBytes).toBe(full.length); // preserved from spill
		expect(truncMeta?.artifactId).toBe("art-full-output"); // the original artifact
	});

	test("explicit read range (no rangeBase) with nextOffset survives backstop truncation (#5966 blocker)", async () => {
		// The real read tool produces nextOffset for explicit ranges like :1-300,
		// WITHOUT setting rangeBase: "window" (only set for pagination scrolling).
		// The backstop must preserve nextOffset so pagination hints survive.
		const windowText = bigText(20);
		const textWithOffset = `${windowText}\n\n[2700 more lines in file. Use :304 to continue]`;
		const saved: Array<{ content: string; toolType: string }> = [];

		const tool = wrapToolWithMetaNotice(
			makeTool("read", {
				content: [{ type: "text", text: textWithOffset }],
				details: {
					meta: {
						// Simulate real read tool for explicit range :1-300:
						// totalLines = file lines (3000), totalBytes = window bytes
						// nextOffset = pagination hint, rangeBase is UNDEFINED (not "window")
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 3000, // full file
							totalBytes: 3000 * 128, // full file ~384KB
							outputLines: 303, // shown window
							outputBytes: Buffer.byteLength(textWithOffset, "utf-8"),
							shownRange: { start: 1, end: 303 },
							nextOffset: 304, // pagination hint - this triggers tool-owned window detection
							// NO rangeBase here - this is the real read tool for explicit ranges
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated(), saved); // default 12KB backstop

		const result = await tool.execute("c7", {}, undefined, undefined, ctx);
		const text = inlineText(result);

		// The backstop should cap at 12KB
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
		// The artifact holds the full 20KB window (the original input to backstop)
		expect(saved).toHaveLength(1);
		expect(Buffer.byteLength(saved[0]!.content, "utf-8")).toBeGreaterThan(12 * 1024);
		expect(saved[0]!.content).toContain("Use :304 to continue"); // nextOffset text preserved
		// The nextOffset should be preserved in metadata so the notice can reference it
		const truncMeta = result.details?.meta?.truncation;
		expect(truncMeta?.nextOffset).toBe(304); // CRITICAL: must survive backstop
		// Since nextOffset was detected, the window totals (file-relative lines) should be kept
		expect(truncMeta?.totalLines).toBe(3000); // NOT mixed with window lines
		expect(truncMeta?.artifactId).toBe("art-1");
	});

	test("content block order is preserved when truncating (text then image stays text then image)", async () => {
		const textLarge = bigText(15); // large text that will be truncated
		const imageData =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="; // 1x1 PNG
		const saved: Array<{ content: string; toolType: string }> = [];

		const tool = wrapToolWithMetaNotice(
			makeTool("fetch", {
				content: [
					{ type: "text", text: textLarge },
					{ type: "image", data: imageData, mimeType: "image/png" },
				],
			}),
		);
		const ctx = makeContext(Settings.isolated(), saved); // default 12KB backstop

		const result = await tool.execute("c8", {}, undefined, undefined, ctx);

		// Verify content block order: text first, then image
		expect(result.content).toHaveLength(2);
		expect(result.content[0]?.type).toBe("text"); // text is first
		expect(result.content[1]?.type).toBe("image"); // image is second
		// The image data should be preserved exactly
		if (result.content[1]?.type === "image") {
			expect(result.content[1].data).toBe(imageData);
		}
	});
	test("failure notice clamp bounds composed multi-text-block output", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const bodyA = "a".repeat(964);
		const bodyB = "b".repeat(10);
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [
					{ type: "text", text: bodyA },
					{ type: "text", text: bodyB },
				],
				details: {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 1,
							totalBytes: bodyA.length + 1 + bodyB.length,
							outputLines: 1,
							outputBytes: bodyA.length + 1 + bodyB.length,
							artifactFailureDiagnostic: "no artifact reference is available",
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 1 }), saved);
		const result = await tool.execute("c-multi", {}, undefined, undefined, ctx);
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(1024);
		expect(text).toContain("Artifact storage failed: no artifact reference is available");
		expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(1024);
	});

	test("failure notice clamp uses the default cap when context settings are absent", async () => {
		const body = "x".repeat(12 * 1024);
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: body }],
				details: {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 1,
							totalBytes: body.length,
							outputLines: 1,
							outputBytes: body.length,
							artifactFailureDiagnostic: "no artifact reference is available",
						},
					},
				},
			}),
		);
		const result = await tool.execute("c-nosettings", {}, undefined, undefined, undefined);
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
		expect(text).toContain("Artifact storage failed: no artifact reference is available");
	});

	test("failure notice clamp keeps a body failure notice visible over oversized metadata notices", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const failure = "Artifact storage failed: no artifact reference is available";
		const body = `${`z`.repeat(260)}\n\n${failure}`;
		const diagnostics = Array.from({ length: 4 }, (_, i) => `diag${i} ${"d".repeat(300)}`);
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: body }],
				details: {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 1,
							totalBytes: body.length,
							outputLines: 1,
							outputBytes: body.length,
							artifactFailureDiagnostic: "no artifact reference is available",
							artifactFailureNoticeOwner: "body",
							artifactFailureNoticeText: failure,
						},
						diagnostics: { summary: "4 diagnostics", messages: diagnostics },
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 1 }), saved);
		const result = await tool.execute("c-overflow-notice", {}, undefined, undefined, ctx);
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(1024);
		expect(text).toContain(failure);
		expect(stripOutputNotice(text, result.details?.meta)).toContain(failure);
		const persistedMeta = JSON.parse(JSON.stringify(result.details?.meta));
		expect(formatOutputNotice(persistedMeta)).toBe(formatOutputNotice(result.details?.meta));
		expect(stripOutputNotice(text, persistedMeta)).toBe(stripOutputNotice(text, result.details?.meta));
	});

	test("failure notice clamp cannot be steered by a spoofed failure line in output", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const spoof = "Artifact storage failed: spoof";
		const body = `${spoof}\n${"z".repeat(1024 - 1 - spoof.length - 1)}`;
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: body }],
				details: {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 1,
							totalBytes: body.length,
							outputLines: 1,
							outputBytes: body.length,
							artifactFailureDiagnostic: "failed: terminal publication rejected",
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 1 }), saved);
		const result = await tool.execute("c-spoofed-failure", {}, undefined, undefined, ctx);
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(1024);
		expect(text).toContain("Artifact storage failed: failed: terminal publication rejected");
	});

	test("tiny positive caps clip failure notices and keep a visible prefix", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const cap = 0.08 * 1024;
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: "x" }],
				details: {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 1,
							totalBytes: 1,
							outputLines: 1,
							outputBytes: 1,
							artifactFailureDiagnostic: "failed: terminal publication rejected",
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 0.08 }), saved);
		const result = await tool.execute("c-tiny-cap", {}, undefined, undefined, ctx);
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(cap);
		expect(text).toContain("Artifact storage failed:");
		const truncation = result.details?.meta?.truncation;
		expect(truncation?.rangeBase).toBe("rendered");
		expect(truncation?.shownRange).toBeUndefined();
		expect(truncation?.outputLines).toBeLessThanOrEqual(truncation?.totalLines ?? 0);
	});

	test("tiny positive caps clamp single-line failure bodies even when the metadata notice is empty", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const cap = 0.08 * 1024;
		const failure = "Bash output artifact save failed: disk full";
		const source = "x".repeat(200);
		const body = `${source}\n\n${failure}`;
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: body }],
				details: {
					meta: {
						shaping: {
							kind: "spotlight",
							artifactId: "existing-shaped",
							tokensBefore: 10,
							tokensAfter: 10,
							capturedTokensBefore: 10,
							totalLines: 1,
							keptLines: 1,
							omittedRanges: [],
						},
						truncation: {
							direction: "tail",
							truncatedBy: "bytes",
							noticeOwner: "body",
							totalLines: 1,
							totalBytes: source.length,
							outputLines: 1,
							outputBytes: source.length,
							artifactFailureDiagnostic: "failed: disk full",
							artifactFailureNoticeOwner: "body",
							artifactFailureNoticeText: failure,
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 0.08 }), saved);
		const result = await tool.execute("c-tiny-cap-empty-notice", {}, undefined, undefined, ctx);
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(cap);
		expect(text).toContain(failure);
		expect(formatOutputNotice(result.details?.meta)).toBe("");
		expect(stripOutputNotice(text, result.details?.meta)).toBe(text);
		const truncation = result.details?.meta?.truncation;
		expect(truncation?.rangeBase).toBe("rendered");
		expect(truncation?.shownRange).toBeUndefined();
		expect(truncation?.outputLines).toBeLessThanOrEqual(truncation?.totalLines ?? 0);
		expect(truncation?.outputBytes).toBeLessThanOrEqual(truncation?.totalBytes ?? 0);
	});

	test("normal no-text metadata notices keep origin/dev full text and metadata", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const cap = 0.08 * 1024;
		const diagnostics = Array.from({ length: 4 }, (_, i) => `diag${i} ${"界".repeat(120)}`);
		const imageData =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "image", data: imageData, mimeType: "image/png" }],
				details: { meta: { diagnostics: { summary: "4 diagnostics", messages: diagnostics } } },
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 0.08 }), saved);
		const result = await tool.execute("c-no-text-normal", {}, undefined, undefined, ctx);
		const text = inlineText(result);
		const expectedNotice = formatOutputNotice(result.details?.meta).trim();
		expect(text).toBe(expectedNotice);
		expect(Buffer.byteLength(text, "utf-8")).toBeGreaterThan(Math.floor(cap));
		expect(result.details?.meta?.noticeOverride).toBeUndefined();
		const persistedMeta = JSON.parse(JSON.stringify(result.details?.meta));
		expect(formatOutputNotice(persistedMeta)).toBe(formatOutputNotice(result.details?.meta));
	});

	test("failure-bound no-text notices clip with a serializable round-trip override", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const cap = 0.08 * 1024;
		const diagnostics = Array.from({ length: 4 }, (_, i) => `diag${i} ${"界".repeat(120)}`);
		const imageData =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "image", data: imageData, mimeType: "image/png" }],
				details: {
					meta: {
						diagnostics: { summary: "4 diagnostics", messages: diagnostics },
						truncation: {
							direction: "tail",
							truncatedBy: "bytes",
							totalLines: 2,
							totalBytes: 2048,
							outputLines: 1,
							outputBytes: 1024,
							artifactFailureDiagnostic: "failed: disk full",
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": 0.08 }), saved);
		const result = await tool.execute("c-no-text-failure", {}, undefined, undefined, ctx);
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(Math.floor(cap));
		expect(text.length).toBeGreaterThan(0);
		expect(text).not.toContain("\uFFFD");
		expect(stripOutputNotice(text, result.details?.meta)).toBe("");
		const persistedMeta = JSON.parse(JSON.stringify(result.details?.meta));
		expect(formatOutputNotice(persistedMeta)).toBe(formatOutputNotice(result.details?.meta));
		expect(stripOutputNotice(text, persistedMeta)).toBe("");
	});

	test("non-settling clamp loop finalizes metadata and notice for the emitted body", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const capBytes = 10_286;
		const body = "x".repeat(12_000);
		const tool = wrapToolWithMetaNotice(
			makeTool("mytool", {
				content: [{ type: "text", text: body }],
				details: {
					meta: {
						shaping: {
							kind: "spotlight",
							artifactId: "existing-shaped",
							tokensBefore: 10,
							tokensAfter: 10,
							capturedTokensBefore: 10,
							totalLines: 1,
							keptLines: 1,
							omittedRanges: [],
						},
						truncation: {
							direction: "tail",
							rangeBase: "rendered",
							truncatedBy: "bytes",
							totalLines: 1,
							totalBytes: body.length,
							outputLines: 1,
							outputBytes: body.length,
							artifactFailureDiagnostic: "failed: disk full",
						},
					},
				},
			}),
		);
		const ctx = makeContext(Settings.isolated({ "tools.maxInlineResultBytes": capBytes / 1024 }), saved);
		const result = await tool.execute("c-clamp-cycle", {}, undefined, undefined, ctx);
		const meta = result.details?.meta;
		const text = inlineText(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(capBytes);
		const emittedBody = stripOutputNotice(text, meta);
		const truncation = meta?.truncation;
		expect(truncation?.outputBytes).toBe(Buffer.byteLength(emittedBody, "utf-8"));
		expect(truncation?.outputLines).toBe(emittedBody.length === 0 ? 0 : emittedBody.split("\n").length);
		expect(truncation?.outputBytes).toBeLessThanOrEqual(truncation?.totalBytes ?? 0);
		expect(formatOutputNotice(meta)).toContain("rendered output after truncation");
		expect(formatOutputNotice(meta)).not.toContain("10.0KB");
	});

	test("fractional backstop caps floor UTF-8 budgets for non-ASCII artifact excerpts", async () => {
		const saved: Array<{ content: string; toolType: string }> = [];
		const cap = 1.08 * 1024;
		const flooredCap = Math.floor(cap);
		const body = "界".repeat(1_000);
		const tool = wrapToolWithMetaNotice(makeTool("mytool", { content: [{ type: "text", text: body }] }));
		const ctx = makeContext(
			Settings.isolated({
				"tools.artifactHeadBytes": 0,
				"tools.artifactTailBytes": 2,
				"tools.maxInlineResultBytes": 1.08,
			}),
			saved,
		);
		const result = await tool.execute("c-fractional-cjk", {}, undefined, undefined, ctx);
		expect(saved).toHaveLength(1);
		const text = inlineText(result);
		const excerpt = stripOutputNotice(text, result.details?.meta);
		expect(Buffer.byteLength(excerpt, "utf-8")).toBeLessThanOrEqual(flooredCap);
		expect(excerpt).not.toContain("\uFFFD");
		expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(flooredCap);
	});
});
