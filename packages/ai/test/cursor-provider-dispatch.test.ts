import { describe, expect, it, vi } from "bun:test";
import * as http2 from "node:http2";
import { disposeCursorConversation, streamCursor } from "../src/providers/cursor";
import type { Model, ProviderDispatch } from "../src/types";

const cursorModel: Model<"cursor-agent"> = {
	id: "cursor-composer-2.5",
	name: "Cursor Composer 2.5",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1,
	maxTokens: 1,
};

describe("Cursor provider dispatch fence", () => {
	it("refuses at the authenticated handoff before opening an HTTP/2 request stream", async () => {
		const server = http2.createServer();
		let streamCount = 0;
		server.on("stream", () => {
			streamCount++;
		});
		const listening = Promise.withResolvers<void>();
		server.once("error", listening.reject);
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected TCP server address");
		const conversationId = `dispatch-refusal-${crypto.randomUUID()}`;
		const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {
			throw Object.assign(new Error("Provider configuration changed."), { code: "model_unavailable" });
		});

		try {
			const message = await streamCursor(
				{ ...cursorModel, baseUrl: `http://127.0.0.1:${address.port}` },
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				{ apiKey: "test-token", conversationId, onProviderDispatch: dispatch },
			).result();

			expect(streamCount).toBe(0);
			expect(dispatch).toHaveBeenCalledTimes(1);
			const dispatchArg = dispatch.mock.calls[0]?.[0];
			expect(dispatchArg?.url).toBe(`http://127.0.0.1:${address.port}/agent.v1.AgentService/Run`);
			expect(dispatchArg?.method).toBe("POST");
			expect(dispatchArg?.headers.get("authorization")).toBe("Bearer test-token");
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
			expect(message.errorMessage).toContain("Provider configuration changed");
		} finally {
			disposeCursorConversation(conversationId);
			const closed = Promise.withResolvers<void>();
			server.close(error => (error ? closed.reject(error) : closed.resolve()));
			await closed.promise;
		}
	});

	it("invokes the dispatch callback once and runs its finalizer before the HTTP/2 request", async () => {
		const server = http2.createServer();
		let streamCount = 0;
		server.on("stream", () => {
			streamCount++;
		});
		const listening = Promise.withResolvers<void>();
		server.once("error", listening.reject);
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected TCP server address");
		const conversationId = `dispatch-finalizer-${crypto.randomUUID()}`;
		let finalized = 0;
		const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {
			return () => {
				finalized++;
				throw Object.assign(new Error("Provider configuration changed."), { code: "model_unavailable" });
			};
		});

		try {
			const message = await streamCursor(
				{ ...cursorModel, baseUrl: `http://127.0.0.1:${address.port}` },
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				{ apiKey: "test-token", conversationId, onProviderDispatch: dispatch },
			).result();

			expect(streamCount).toBe(0);
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(finalized).toBe(1);
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
		} finally {
			disposeCursorConversation(conversationId);
			const closed = Promise.withResolvers<void>();
			server.close(error => (error ? closed.reject(error) : closed.resolve()));
			await closed.promise;
		}
	});
});
