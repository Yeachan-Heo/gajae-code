import { describe, expect, it } from "bun:test";
import { isProviderRetryableError } from "@gajae-code/ai/providers/anthropic";

describe("isProviderRetryableError", () => {
	it("retries known transient rate-limit errors", () => {
		expect(isProviderRetryableError(new Error("Rate limit exceeded"))).toBe(true);
		expect(isProviderRetryableError(new Error("error 1302 from upstream"))).toBe(true);
	});

	it("retries transient stream parse errors and pre-content envelope failures", () => {
		expect(isProviderRetryableError(new Error("JSON Parse error: Unterminated string"))).toBe(true);
		expect(isProviderRetryableError(new Error("Unexpected end of JSON input"))).toBe(true);
		expect(
			isProviderRetryableError(
				new Error("Anthropic stream envelope error: received content_block_start before message_start"),
			),
		).toBe(true);
		expect(
			isProviderRetryableError(new Error("Anthropic stream envelope error: stream ended before message_start")),
		).toBe(true);
	});

	it("does not classify post-content envelope failures as provider-retryable", () => {
		expect(
			isProviderRetryableError(
				new Error("Anthropic stream envelope error: stream ended before terminal stop signal"),
			),
		).toBe(false);
	});

	it("retries HTTP/2 stream errors (INTERNAL_ERROR)", () => {
		expect(
			isProviderRetryableError(new Error("stream error: stream ID 391; INTERNAL_ERROR; received from peer")),
		).toBe(true);
	});

	it("retries Bun socket closure errors", () => {
		expect(
			isProviderRetryableError(
				new Error(
					"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
				),
			),
		).toBe(true);
	});

	it("retries first-event timeout errors", () => {
		expect(isProviderRetryableError(new Error("Anthropic stream timed out while waiting for the first event"))).toBe(
			true,
		);
	});

	it("does not retry non-transient validation errors", () => {
		expect(isProviderRetryableError(new Error("Invalid tool schema"))).toBe(false);
		expect(isProviderRetryableError(new Error("Bad request"))).toBe(false);
	});

	it("retries Copilot transient model_not_supported only for github-copilot provider", () => {
		const err = new Error("400 The requested model is not supported.");
		(err as unknown as { status: number; code: string }).status = 400;
		(err as unknown as { status: number; code: string }).code = "model_not_supported";
		expect(isProviderRetryableError(err, "github-copilot")).toBe(true);
		expect(isProviderRetryableError(err, "anthropic")).toBe(false);
		expect(isProviderRetryableError(err)).toBe(false);
	});
});

// Issue #7917: an explicit `x-should-retry: false` response header is the
// server's verdict and must win over the message/status heuristics above.
describe("isProviderRetryableError honors x-should-retry: false", () => {
	function overloaded(headers: unknown, via: "headers" | "response" | "cause" = "headers"): Error {
		const error = new Error("529 overloaded_error: Overloaded");
		if (via === "headers") (error as unknown as { headers: unknown }).headers = headers;
		if (via === "response") (error as unknown as { response: { headers: unknown } }).response = { headers };
		if (via === "cause") (error as unknown as { cause: unknown }).cause = { headers };
		return error;
	}

	it("does not retry an otherwise retryable error carrying x-should-retry: false", () => {
		expect(isProviderRetryableError(overloaded(new Headers({ "x-should-retry": "false" })))).toBe(false);
		expect(isProviderRetryableError(overloaded({ "X-Should-Retry": "false" }))).toBe(false);
		expect(isProviderRetryableError(overloaded(new Headers({ "x-should-retry": "false" }), "response"))).toBe(false);
		expect(isProviderRetryableError(overloaded(new Headers({ "x-should-retry": "false" }), "cause"))).toBe(false);
	});

	it("keeps the existing classification when the header is absent, true, or unrecognised", () => {
		expect(isProviderRetryableError(overloaded(new Headers()))).toBe(true);
		expect(isProviderRetryableError(overloaded(new Headers({ "x-should-retry": "true" })))).toBe(true);
		expect(isProviderRetryableError(overloaded(new Headers({ "x-should-retry": "maybe" })))).toBe(true);
	});

	it("lets x-should-retry: false override the Copilot transient model_not_supported retry", () => {
		const err = new Error("400 The requested model is not supported.");
		Object.assign(err, {
			status: 400,
			code: "model_not_supported",
			headers: new Headers({ "x-should-retry": "false" }),
		});
		expect(isProviderRetryableError(err, "github-copilot")).toBe(false);
	});
});
