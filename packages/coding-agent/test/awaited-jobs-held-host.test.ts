import { expect, test, vi } from "bun:test";
import { runPrintMode } from "../src/modes/print-mode";
import { awaitedJobSession } from "./helpers/awaited-job-session";

for (const filesystem of [false, true]) {
	test(`held SDK prompt delivers results in the same turn (filesystem=${filesystem})`, async () => {
		const h = await awaitedJobSession();
		if (filesystem) {
			const tools = h.session.agent.state.tools;
			h.session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
			h.session.agent.setTools(tools);
		}
		let settled = false;
		const run = h.session.sendUserMessage("launch", { holdAwaitedJobs: true }).finally(() => {
			settled = true;
		});
		try {
			await Promise.race([h.waiting, run, h.continued]);
			expect(h.events.some(e => e.type === "notice" && e.source === "awaited-jobs-wait")).toBe(true);
			expect(settled).toBe(false);
			expect(h.events.filter(e => e.type === "agent_end")).toHaveLength(0);
			h.complete();
			await h.continued;
			expect(settled).toBe(false);
			expect(JSON.stringify(h.mock.calls[1]?.context.messages).match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
			h.finish();
			await run;
			expect(h.events.filter(e => e.type === "agent_start")).toHaveLength(1);
			expect(h.events.filter(e => e.type === "agent_end")).toHaveLength(1);
		} finally {
			await h.dispose();
			await run.catch(() => {});
		}
	});
}

test("turn cancel releases an indefinite held monitor without cancelling or losing its result", async () => {
	const h = await awaitedJobSession();
	const run = h.session.prompt("launch", { holdAwaitedJobs: true });
	try {
		await Promise.race([h.waiting, run]);
		expect(h.events.filter(e => e.type === "agent_end")).toHaveLength(0);
		await h.session.abort();
		await run;
		expect(h.job().status).toBe("running");
		expect(h.job().abortController.signal.aborted).toBe(false);
		h.complete();
		await h.job().promise;
		expect(h.mock.calls).toHaveLength(1);
		const next = h.session.prompt("collect the result", { holdAwaitedJobs: true });
		await h.continued;
		h.finish();
		await next;
		const results = h.session.state.messages.filter(m => m.role === "custom" && m.customType === "async-result");
		expect(results).toHaveLength(1);
		expect(JSON.stringify(results)).toContain("EXACT-ONCE-OUTCOME");
	} finally {
		await h.dispose();
		await run.catch(() => {});
	}
});

for (const mode of ["text", "json"] as const) {
	test(`${mode} print host waits for job result and the entire continuation before disposal`, async () => {
		const h = await awaitedJobSession();
		let output = "";
		const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk, ...args: unknown[]) => {
			output += String(chunk);
			const callback = args.find(arg => typeof arg === "function") as (() => void) | undefined;
			callback?.();
			return true;
		});
		let settled = false;
		const run = runPrintMode(h.session, { mode, initialMessage: "launch", suppressProcessExit: true }).finally(() => {
			settled = true;
		});
		try {
			await Promise.race([h.waiting, run]);
			expect(settled).toBe(false);
			expect(h.session.isDisposed).toBe(false);
			h.complete();
			await h.continued;
			expect(h.session.isDisposed).toBe(false);
			expect(settled).toBe(false);
			h.finish();
			await run;
			expect(h.session.isDisposed).toBe(true);
			expect(output).toContain("CONTINUATION-FINISHED");
			expect(h.mock.calls).toHaveLength(2);
			expect(JSON.stringify(h.mock.calls[1]?.context.messages).match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
		} finally {
			write.mockRestore();
			await h.dispose();
			await run.catch(() => {});
		}
	});
}

for (const route of ["prompt", "skill"] as const) {
	test(`without hold opt-in a non-ACP ${route} still publishes the awaited pause`, async () => {
		const h = await awaitedJobSession();
		try {
			if (route === "skill") await h.session.invokeSkill("held-fixture");
			else await h.session.prompt("launch");
			expect(h.job().status).toBe("running");
			expect(h.events.filter(e => e.type === "notice" && e.source === "awaited-jobs-wait")).toHaveLength(0);
			expect(h.events.filter(e => e.type === "agent_end")).toMatchObject([
				{ stopReason: "paused", pauseReason: "awaited_jobs" },
			]);
		} finally {
			await h.dispose();
		}
	});
}
