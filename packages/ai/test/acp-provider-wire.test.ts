/**
 * What the ACP client providers put on the wire, checked against an agent that
 * does not use the ACP SDK.
 */

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { streamAntigravityAcp } from "../src/providers/antigravity-acp";
import { streamDevinAcp } from "../src/providers/devin-acp";
import type { AssistantMessage, Context, Model, ProviderDispatch, StreamOptions } from "../src/types";

const FIXTURE = path.join(import.meta.dir, "fixtures", "raw-acp-agent.ts");

function model<Api extends "devin-acp" | "antigravity-acp">(api: Api, provider: string): Model<Api> {
	return {
		id: "default",
		name: "default",
		api,
		provider,
		baseUrl: "acp://raw",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
}

function context(): Context {
	return { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }] };
}

interface ProviderRunOptions {
	onProviderDispatch?: StreamOptions["onProviderDispatch"];
	antigravityMode?: "agent" | "bridge";
}

const providers: ReadonlyArray<
	[string, (scenario: string, options?: ProviderRunOptions) => Promise<AssistantMessage>]
> = [
	[
		"devin",
		(scenario, options = {}) =>
			streamDevinAcp(model("devin-acp", "devin"), context(), {
				devinAcp: { cliPath: process.execPath, cliArgs: [FIXTURE, scenario] },
				providerSessionId: "raw-conversation",
				...(options.onProviderDispatch ? { onProviderDispatch: options.onProviderDispatch } : {}),
			}).result(),
	],
	[
		"antigravity",
		(scenario, options = {}) =>
			streamAntigravityAcp(model("antigravity-acp", "antigravity"), context(), {
				antigravityAcp: {
					cliPath: process.execPath,
					cliArgs: [FIXTURE, scenario],
					...(options.antigravityMode ? { mode: options.antigravityMode } : {}),
				},
				providerSessionId: "raw-conversation",
				...(options.onProviderDispatch ? { onProviderDispatch: options.onProviderDispatch } : {}),
			}).result(),
	],
];

function text(message: AssistantMessage): string {
	expect(message.errorMessage).toBeUndefined();
	expect(message.stopReason).toBe("stop");
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

describe.each(providers)("%s ACP prompt dispatch admission", (name, run) => {
	const modes: Array<ProviderRunOptions["antigravityMode"]> =
		name === "antigravity" ? ["bridge", "agent"] : [undefined];

	for (const antigravityMode of modes) {
		const suffix = antigravityMode ? ` (${antigravityMode} mode)` : "";

		test(`invokes the callback once and runs its finalizer before the prompt${suffix}`, async () => {
			let calls = 0;
			let finalized = 0;
			const message = await run("chat", {
				antigravityMode,
				onProviderDispatch: async () => {
					calls++;
					return () => {
						finalized++;
					};
				},
			});

			expect(message.stopReason).toBe("stop");
			expect(calls).toBe(1);
			expect(finalized).toBe(1);
		});

		test(`refuses a stale dispatch at prompt handoff${suffix}`, async () => {
			let dispatched: ProviderDispatch | undefined;
			const message = await run("chat", {
				antigravityMode,
				onProviderDispatch: async dispatch => {
					dispatched = dispatch;
					throw Object.assign(new Error("Provider configuration changed."), { code: "model_unavailable" });
				},
			});

			expect(dispatched).toBeDefined();
			expect(dispatched!.api).toBe(name === "devin" ? "devin-acp" : "antigravity-acp");
			expect(dispatched!.url).toBe("acp://raw");
			expect(dispatched!.method).toBe("PROMPT");
			expect([...dispatched!.headers]).toHaveLength(0);
			expect(dispatched!.body).toBeUndefined();
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
			expect(message.errorMessage).toContain("Provider configuration changed.");
		});
	}
});

describe.each(providers)("%s ACP client wire behaviour", (_name, run) => {
	test("answers client methods it does not implement", async () => {
		expect(JSON.parse(text(await run("client-calls")))).toEqual({
			"fs/write_text_file": { error: -32601 },
			"fs/read_text_file": { error: -32601 },
			"terminal/create": { error: -32601 },
			"terminal/output": { error: -32601 },
			"terminal/release": { error: -32601 },
			"terminal/wait_for_exit": { error: -32601 },
			"terminal/kill": { error: -32601 },
			"malformed fs/read_text_file": { error: -32601 },
			"malformed terminal/kill": { error: -32601 },
			"malformed session/request_permission": { error: -32602 },
			"elicitation/create": { error: -32601 },
			"_vendor/unknown": { error: -32601 },
		});
	});

	test("applies updates that arrive together with the prompt response", async () => {
		expect(text(await run("burst"))).toBe("abcd");
	});

	test("keeps the whole reply of an agent that exits right after it", async () => {
		expect(text(await run("burst-exit"))).toBe("x".repeat(2000));
	});

	test("reports the signal and the stderr of an agent that was killed", async () => {
		const message = await run("killed");
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("exited with code SIGKILL: boom detail");
	});
});
