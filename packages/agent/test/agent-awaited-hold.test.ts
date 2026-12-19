import { expect, test } from "bun:test";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { Agent } from "../src/agent";
import type { AgentEvent } from "../src/types";

for (const cancel of [false, true]) {
	test(`awaited hold keeps one run and one terminal (cancel=${cancel})`, async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const mock = createMockModel({ responses: [{ content: ["launched"] }, { content: ["finished"] }] });
		const agent = new Agent({ initialState: { model: mock, tools: [] }, streamFn: mock.stream });
		let pause = true;
		agent.setShouldPause(() => {
			if (!pause) return false;
			pause = false;
			return "awaited_jobs";
		});
		agent.setHoldAwaitedJobs?.(async signal => {
			const wake = () => release.resolve();
			signal.addEventListener("abort", wake, { once: true });
			entered.resolve();
			try {
				await release.promise;
				return signal.aborted ? [] : [{ role: "user", content: "job result", timestamp: 0 }];
			} finally {
				signal.removeEventListener("abort", wake);
			}
		});
		const events: AgentEvent[] = [];
		const runIds = new Set<number | undefined>();
		agent.subscribe(event => {
			events.push(event);
			if (event.type === "turn_start") runIds.add(agent.activeRunId);
		});
		const run = agent.prompt("launch");
		try {
			await Promise.race([entered.promise, run]);
			expect(events.filter(e => e.type === "agent_end")).toHaveLength(0);
			if (cancel) agent.abort();
			else release.resolve();
			await run;
			const starts = events.filter(e => e.type === "agent_start");
			const ends = events.filter(e => e.type === "agent_end");
			expect(starts).toHaveLength(1);
			expect(ends).toHaveLength(1);
			expect(ends[0]).toMatchObject({ stopReason: cancel ? "cancelled" : "completed" });
			expect(runIds.size).toBe(1);
			expect(runIds.has(undefined)).toBe(false);
			expect(mock.calls).toHaveLength(cancel ? 1 : 2);
			if (!cancel) expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("job result");
		} finally {
			release.resolve();
			await run;
		}
	});
}

test("cancellation after result acceptance retains the delivered outcome exactly once", async () => {
	const mock = createMockModel({ responses: [{ content: ["launched"] }] });
	const agent = new Agent({ initialState: { model: mock }, streamFn: mock.stream });
	agent.setShouldPause(() => "awaited_jobs");
	agent.setHoldAwaitedJobs?.(async () => {
		agent.abort();
		return [{ role: "user", content: "accepted job outcome", timestamp: 0 }];
	});
	const events: AgentEvent[] = [];
	agent.subscribe(event => events.push(event));
	await agent.prompt("launch");
	expect(events.filter(e => e.type === "agent_end")).toMatchObject([{ stopReason: "cancelled" }]);
	expect(
		agent.state.messages.filter(message => message.role === "user" && message.content === "accepted job outcome"),
	).toHaveLength(1);
	expect(mock.calls).toHaveLength(1);
});

test("unhandled awaited pause keeps the existing terminal contract", async () => {
	const mock = createMockModel({ responses: [{ content: ["launched"] }] });
	const agent = new Agent({ initialState: { model: mock }, streamFn: mock.stream });
	agent.setShouldPause(() => "awaited_jobs");
	const events: AgentEvent[] = [];
	agent.subscribe(event => events.push(event));
	await agent.prompt("launch");
	expect(events.filter(e => e.type === "agent_end")).toMatchObject([
		{ stopReason: "paused", pauseReason: "awaited_jobs" },
	]);
	expect(mock.calls).toHaveLength(1);
});
