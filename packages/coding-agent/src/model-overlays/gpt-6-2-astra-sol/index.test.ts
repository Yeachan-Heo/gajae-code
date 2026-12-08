import { describe, it, expect } from "bun:test";
import { ADDITION_MARKER } from "./behavior";
import {
	applyGpt62OverlayToSystemPrompt,
	selectBehaviorOverlay,
	type BeforeAgentStartEvent,
	type OverlayContext,
} from "./index";

describe("GPT-6.2 Astra/Sol overlay", () => {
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
			expect(subOverlay[1]).toContain("Specialist role");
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
				systemPrompt: [] as any,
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
