import { describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "../src/providers/anthropic";
import type { Context, FetchImpl, Model } from "../src/types";

// Issue #7917: the provider retry loop re-uploaded requests that the upstream
// had already marked `x-should-retry: false`, so one turn produced several wire
// calls for a request the server said not to replay.

const model: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://gateway.example.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const context: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: Date.now() }],
};

function overloaded(extraHeaders: Record<string, string>): Response {
	return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), {
		status: 529,
		headers: { "content-type": "application/json", ...extraHeaders },
	});
}

function sseError(type: string, message: string, extraHeaders: Record<string, string>): Response {
	const data = JSON.stringify({ type: "error", error: { type, message } });
	return new Response(`event: error\ndata: ${data}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream", ...extraHeaders },
	});
}

// The same overloaded error delivered as an SSE `error` event on an HTTP-200 stream.
function overloadedSse(extraHeaders: Record<string, string>): Response {
	return sseError("overloaded_error", "Overloaded", extraHeaders);
}

// An SSE `error` event whose message matches the transient-parse heuristic, which
// the retry loop checks separately from isProviderRetryableError.
function transientParseSse(extraHeaders: Record<string, string>): Response {
	return sseError("api_error", "Unexpected end of JSON input", extraHeaders);
}

async function run(
	extraHeaders: Record<string, string>,
	respond: (extraHeaders: Record<string, string>) => Response = overloaded,
) {
	let wireCalls = 0;
	const fetch = (async () => {
		wireCalls += 1;
		return respond(extraHeaders);
	}) as unknown as FetchImpl;
	const providerRetryWait = vi.fn(async () => {});
	const message = await streamAnthropic(model, context, {
		apiKey: "test-key",
		fetch,
		// Disable SDK-level retries so only the provider retry loop can replay.
		requestMaxRetries: 0,
		streamMaxRetries: 2,
		providerRetryWait,
	}).result();
	return { message, wireCalls, providerRetryWait };
}

describe("provider retry loop and x-should-retry (#7917)", () => {
	it("makes exactly one wire call when the upstream answers x-should-retry: false", async () => {
		const { message, wireCalls, providerRetryWait } = await run({ "x-should-retry": "false" });

		expect(message.stopReason).toBe("error");
		expect(wireCalls).toBe(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
	});

	it("still retries the same overloaded error when the header is absent", async () => {
		const { message, wireCalls, providerRetryWait } = await run({});

		expect(message.stopReason).toBe("error");
		expect(wireCalls).toBe(3);
		expect(providerRetryWait).toHaveBeenCalledTimes(2);
	});

	it("makes exactly one wire call when an HTTP-200 SSE error carries x-should-retry: false", async () => {
		const { message, wireCalls, providerRetryWait } = await run({ "x-should-retry": "false" }, overloadedSse);

		expect(message.stopReason).toBe("error");
		expect(wireCalls).toBe(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
	});

	it("makes exactly one wire call when a transient-parse SSE error carries x-should-retry: false", async () => {
		const { message, wireCalls, providerRetryWait } = await run({ "x-should-retry": "false" }, transientParseSse);

		expect(message.stopReason).toBe("error");
		expect(wireCalls).toBe(1);
		expect(providerRetryWait).not.toHaveBeenCalled();
	});

	it("still retries the same transient-parse SSE error when the header is absent", async () => {
		const { message, wireCalls, providerRetryWait } = await run({}, transientParseSse);

		expect(message.stopReason).toBe("error");
		expect(wireCalls).toBe(3);
		expect(providerRetryWait).toHaveBeenCalledTimes(2);
	});

	it("still retries the same HTTP-200 SSE error when the header is absent", async () => {
		const { message, wireCalls, providerRetryWait } = await run({}, overloadedSse);

		expect(message.stopReason).toBe("error");
		expect(wireCalls).toBe(3);
		expect(providerRetryWait).toHaveBeenCalledTimes(2);
	});
});
