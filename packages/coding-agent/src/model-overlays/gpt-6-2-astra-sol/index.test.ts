import { describe, expect, it } from "bun:test";
import { ADDITION_MARKER, buildBehavior } from "./behavior";
import {
	applyGpt62OverlayToSystemPrompt,
	type BeforeAgentStartEvent,
	type OverlayContext,
	selectBehaviorOverlay,
} from "./index";

describe("GPT-6.2 Astra/Sol overlay", () => {
	it("preserves upstream text and only adapts host routing and tools", () => {
		const text = buildBehavior(false, ["ask", "todo_write", "task", "subagent"]);
		expect(text).toContain(
			"Answer information, comparison, and review questions without editing. Follow the host's actual routing for a request phrased as a question: an informational question permits an answer, not an edit; only an explicit request for a concrete change or command execution authorizes implementation.",
		);
		expect(text).toContain("Run independent reads, searches, and lookups in parallel. Inspect every tool result.");
		expect(text).toContain("Once it works, move on without waiting for “continue”; deliver after the last item.");
		expect(text).toContain("Use `todo_write` to track the separate outcomes of multi-step work as they change.");
		expect(text).not.toContain("curl");
		expect(text).not.toContain("The `ask` tool blocks until answered.");
		expect(buildBehavior(false, ["todo"])).not.toContain("Track the separate outcomes");
		expect(buildBehavior(false, ["todo"])).not.toContain("todo_write");
		const sub = buildBehavior(true, ["ask", "todo_write", "task", "subagent"]);
		expect(sub).toContain(
			"## Specialist Reply\n\nReturn the assigned result, evidence and blockers to the parent through the host's completion protocol. Leave user-facing updates and progress tracking to the parent.",
		);
		expect(sub).toContain(
			"Run only checks assigned to you and permitted by your specialist role. Leave parent-owned builds, tests and real-surface checks to the parent.",
		);
		expect(sub).toContain("Read affected code and callers before changing behavior.");
		expect(sub).not.toContain("todo_write");
		expect(sub).not.toContain("A `task` is for an independent track");
		expect(sub).not.toContain("curl");
	});

	it("preserves extension blocks and never accumulates additions across turns", () => {
		const base = ["Base", "Extension override"];
		const model = { id: "gpt-6.2-sol" };
		const first = applyGpt62OverlayToSystemPrompt(base, model, false, []);
		expect(first.slice(0, 2)).toEqual(base);
		expect(applyGpt62OverlayToSystemPrompt(first, model, false, [])).toBe(first);
		expect(applyGpt62OverlayToSystemPrompt(base, model, false, [])).toEqual(first);
	});

	it("requires a nonempty model ID even when the display name matches", () => {
		const base = ["Base"];
		expect(applyGpt62OverlayToSystemPrompt(base, { id: " ", name: "GPT 6.2 Astra" }, false, [])).toBe(base);
	});
	it("reuses the same behavior and marker when switching from 6.2 Astra to 6.3 Astra", () => {
		const base = ["Base prompt"];
		for (const subagent of [false, true]) {
			const astra62 = applyGpt62OverlayToSystemPrompt(base, { id: "gpt-6.2-astra" }, subagent, ["read", "ask"]);
			const astra63 = applyGpt62OverlayToSystemPrompt(base, { id: "gpt-6.3-astra" }, subagent, ["read", "ask"]);
			expect(astra63).toEqual(astra62);
			expect(applyGpt62OverlayToSystemPrompt(astra62, { id: "gpt-6.3-astra" }, subagent, ["read", "ask"])).toBe(
				astra62,
			);
		}
	});
	describe("model matching", () => {
		it("matches gpt-6.2-astra by ID", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => ["read", "edit"],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
			expect(result.systemPrompt.length).toBe(2);
			expect(result.systemPrompt[1]).toContain(ADDITION_MARKER);
		});

		it("matches gpt-6.2-sol by ID", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => ["read"],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
		});

		it("matches by display name when ID doesn't match", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "some-custom-id", name: "GPT 6.2 Astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
		});

		it("skips non-matching models", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.1-astra", name: "GPT-6.1 Astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("skipped");
			expect(result.reason).toBe("non-target-model");
		});

		it("skips when model is undefined", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: undefined,
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("skipped");
			expect(result.reason).toBe("unknown-model");
		});

		it("refuses when marker already present", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt", `Some content ${ADDITION_MARKER} more`],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("refused");
			expect(result.reason).toBe("preexisting-addition-marker");
		});
	});

	describe("session validation", () => {
		it("validates session metadata for main agent", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
		});

		it("validates session metadata for subagent", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "sub", taskDepth: 1, parentTaskPrefix: "task-1" },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
		});

		it("refuses with invalid session role", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: undefined,
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("refused");
			expect(result.reason).toBe("unknown-session-role");
		});

		it("refuses contradictory main role metadata", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 1 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("refused");
			expect(result.reason).toBe("contradictory-main-role");
		});
	});

	describe("tool gating", () => {
		it("includes ask guidance when ask tool is available", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => ["read", "ask"],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
			const overlay = result.systemPrompt[1];
			// Overlay should contain the ask tool guidance text
			expect(overlay).toContain("`ask` tool");
		});

		it("includes todo guidance for main agent", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => ["read", "todo_write"],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
			const overlay = result.systemPrompt[1];
			expect(overlay).toContain("todo_write");
		});

		it("includes task delegation for main agent", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => ["read", "task"],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("applied");
			const overlay = result.systemPrompt[1];
			expect(overlay).toContain("independent track");
		});
	});

	describe("applyGpt62OverlayToSystemPrompt", () => {
		it("applies overlay for matching model", () => {
			const systemPrompt = ["Base prompt"];
			const model = { id: "gpt-6.2-astra", name: "GPT-6.2 Astra" };

			const result = applyGpt62OverlayToSystemPrompt(systemPrompt, model, false, ["read"]);

			expect(result.length).toBe(2);
			expect(result[0]).toBe("Base prompt");
			expect(result[1]).toContain(ADDITION_MARKER);
		});

		it("skips overlay for non-matching model", () => {
			const systemPrompt = ["Base prompt"];
			const model = { id: "gpt-6.1-astra" };

			const result = applyGpt62OverlayToSystemPrompt(systemPrompt, model, false, ["read"]);

			expect(result).toEqual(systemPrompt);
		});

		it("skips overlay for undefined model", () => {
			const systemPrompt = ["Base prompt"];

			const result = applyGpt62OverlayToSystemPrompt(systemPrompt, undefined, false, ["read"]);

			expect(result).toEqual(systemPrompt);
		});

		it("skips if marker already present", () => {
			const systemPrompt = ["Base prompt", `Contains ${ADDITION_MARKER} marker`];
			const model = { id: "gpt-6.2-astra" };

			const result = applyGpt62OverlayToSystemPrompt(systemPrompt, model, false, ["read"]);

			expect(result).toEqual(systemPrompt);
		});

		it("applies different overlay for subagent", () => {
			const systemPrompt = ["Base prompt"];
			const model = { id: "gpt-6.2-astra" };

			const mainOverlay = applyGpt62OverlayToSystemPrompt(systemPrompt, model, false, ["read"]);
			const subOverlay = applyGpt62OverlayToSystemPrompt(systemPrompt, model, true, ["read"]);

			expect(mainOverlay.length).toBe(2);
			expect(subOverlay.length).toBe(2);
			// Subagent should have different core behavior than main
			expect(subOverlay[1]).toContain("Stay within the parent's assignment, permitted tools and output contract.");
			expect(subOverlay[1]).toContain("## Specialist Reply");
			expect(mainOverlay[1]).toContain("Deliver the outcome requested");
		});
	});

	describe("marker enforcement", () => {
		it("includes opening marker", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			const overlay = result.systemPrompt[1];
			expect(overlay.startsWith(ADDITION_MARKER)).toBe(true);
		});

		it("includes closing marker", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			const overlay = result.systemPrompt[1];
			expect(overlay.endsWith("</omp-superkit-gjc-astra-sol-additive-v1>")).toBe(true);
		});
	});

	describe("error handling", () => {
		it("refuses invalid prompt blocks", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: [],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => [],
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("refused");
			expect(result.reason).toBe("invalid-prompt-blocks");
		});

		it("refuses when tool contract fails", () => {
			const event: BeforeAgentStartEvent = {
				systemPrompt: ["Base prompt"],
			};
			const ctx: OverlayContext = {
				model: { id: "gpt-6.2-astra" },
				sessionMetadata: { kind: "main", taskDepth: 0 },
				getActiveTools: () => {
					throw new Error("Tool contract failed");
				},
			};

			const result = selectBehaviorOverlay(event, ctx);
			expect(result.status).toBe("refused");
			expect(result.reason).toBe("unknown-tool-contract");
		});
	});
});
