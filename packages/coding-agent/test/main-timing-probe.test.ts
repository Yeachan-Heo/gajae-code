import { describe, expect, it, vi } from "bun:test";
import { runInteractiveMode, StartupUpdateOrchestrator } from "@gajae-code/coding-agent/main";
import type { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { logger } from "@gajae-code/utils";

describe("first-paint timing probe", () => {
	it.each([false, true])("prints before shutdown can exit (exit: %s)", async exits => {
		const events: string[] = [];
		const exit = new Error("process exited");
		const print = vi.spyOn(logger, "printTimings").mockImplementation(() => {
			events.push("print");
		});
		const mode = {
			init: async () => {
				events.push("init");
			},
			renderInitialMessages: () => {
				events.push("paint");
			},
			shutdown: async () => {
				events.push("shutdown");
				if (exits) throw exit;
			},
			stop: () => {
				events.push("stop");
			},
		} as unknown as InteractiveMode;
		try {
			const probe = runInteractiveMode(
				{} as AgentSession,
				"test",
				undefined,
				[],
				new StartupUpdateOrchestrator(
					"interactive",
					() => false,
					async () => undefined,
				),
				[],
				() => {},
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				() => mode,
				undefined,
				undefined,
				undefined,
				{ stopAfterFirstPaint: true },
			);
			if (exits) await expect(probe).rejects.toBe(exit);
			else await probe;
			expect(events).toEqual(
				exits ? ["init", "paint", "print", "shutdown"] : ["init", "paint", "print", "shutdown", "stop"],
			);
			expect(print).toHaveBeenCalledTimes(1);
		} finally {
			print.mockRestore();
		}
	});
});
