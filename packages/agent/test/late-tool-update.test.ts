import { describe, expect, it } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentEvent, type AgentTool, isLateToolUpdateEvent } from "@gajae-code/agent-core";
import { z } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";

type ToolUpdate = NonNullable<Parameters<AgentTool["execute"]>[3]>;

describe("late tool updates", () => {
	it("flushes already queued events before publishing a late update", async () => {
		let retainedUpdate: ToolUpdate | undefined;
		const tool: AgentTool = {
			name: "background",
			label: "Background",
			description: "Retains its update callback",
			parameters: z.object({}),
			execute: async (_toolCallId, _args, _signal, onUpdate) => {
				retainedUpdate = onUpdate;
				return { content: [{ type: "text", text: "started" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "bg-1", name: "background", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["test"], tools: [tool], messages: [] },
			streamFn: mock.stream,
		});
		const order: string[] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") order.push("agent_end");
			if (event.type === "tool_execution_update" && isLateToolUpdateEvent(event)) order.push("late");
		});
		let triggered = false;
		agent.subscribeCanonicalEvents(event => {
			if (event.type === "agent_end" && !triggered) {
				triggered = true;
				retainedUpdate!({ content: [{ type: "text", text: "late" }], details: {} });
			}
			return undefined;
		});

		await agent.prompt("go");
		await scheduler.yield();
		expect(triggered).toBe(true);
		expect(order).toEqual(["agent_end", "late"]);
	});

	it("keeps same-session late updates but fences callbacks across a session switch", async () => {
		const callbacks: ToolUpdate[] = [];
		const secondEntered = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		const parkedTool: AgentTool = {
			name: "park",
			label: "Park",
			description: "Retains its update callback",
			parameters: z.object({}),
			execute: async (_toolCallId, _args, _signal, onUpdate) => {
				const index = callbacks.length;
				if (!onUpdate) throw new Error("Expected progress callback");
				callbacks.push(onUpdate);
				if (index === 1) {
					secondEntered.resolve();
					await releaseSecond.promise;
				}
				return { content: [{ type: "text", text: `done-${index}` }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: "park", arguments: {} }] },
				{ content: ["one"] },
				{ content: [{ type: "toolCall", name: "park", arguments: {} }] },
				{ content: ["two"] },
				{ content: [{ type: "toolCall", name: "park", arguments: {} }] },
				{ content: ["three"] },
			],
		});
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["test"], tools: [parkedTool], messages: [] },
			streamFn: mock.stream,
		});
		agent.sessionId = "session-a";
		const lateUpdates: AgentEvent[] = [];
		agent.subscribe(event => {
			if (event.type === "tool_execution_update" && isLateToolUpdateEvent(event)) lateUpdates.push(event);
		});

		await agent.prompt("one");
		expect(callbacks).toHaveLength(1);
		callbacks[0]!({ content: [{ type: "text", text: "late-one" }], details: {} });
		await scheduler.yield();
		expect(lateUpdates).toHaveLength(1);

		const second = agent.prompt("two");
		await secondEntered.promise;
		expect(agent.state.isStreaming).toBe(true);
		callbacks[0]!({ content: [{ type: "text", text: "late-in-second-turn" }], details: {} });
		await scheduler.yield();
		expect(lateUpdates).toHaveLength(2);
		releaseSecond.resolve();
		await second;
		expect(callbacks).toHaveLength(2);

		agent.sessionId = "session-b";
		callbacks[0]!({ content: [{ type: "text", text: "fenced" }], details: {} });
		callbacks[1]!({ content: [{ type: "text", text: "also-fenced" }], details: {} });
		await scheduler.yield();
		expect(lateUpdates).toHaveLength(2);

		await agent.prompt("three");
		expect(callbacks).toHaveLength(3);
		callbacks[2]!({ content: [{ type: "text", text: "fresh-generation" }], details: {} });
		await scheduler.yield();
		expect(lateUpdates).toHaveLength(3);
	});
});
