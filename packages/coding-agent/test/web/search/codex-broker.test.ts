import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { AuthStorage } from "@gajae-code/ai";
import { OPENAI_HEADER_VALUES } from "@gajae-code/ai/providers/openai-codex/constants";
import { hookFetch } from "@gajae-code/utils";
import { AgentStorage } from "../../../src/session/agent-storage";
import type { SearchParams } from "../../../src/web/search/providers/base";
import { searchCodex } from "../../../src/web/search/providers/codex";

function makeSseResponse(): string {
	return [
		`data: ${JSON.stringify({
			type: "response.output_item.done",
			item: {
				type: "message",
				content: [
					{
						type: "output_text",
						text: "Broker-backed Codex answer",
						annotations: [{ type: "url_citation", url: "https://example.com/broker", title: "Broker" }],
					},
				],
			},
		})}`,
		"",
		`data: ${JSON.stringify({
			type: "response.completed",
			response: { id: "resp_codex_broker", model: "gpt-6.1-sol" },
		})}`,
		"",
	].join("\n");
}

describe("Codex web search broker auth", () => {
	afterEach(() => vi.restoreAllMocks());

	it("uses AuthStorage.getOAuthAccess for token + account metadata without opening AgentStorage", async () => {
		const getOAuthAccess = vi.fn(async () => ({
			accessToken: "broker-refreshed-access-token",
			accountId: "broker-account-id",
		}));
		const authStorage = { getOAuthAccess } as unknown as AuthStorage;
		const openSpy = vi.spyOn(AgentStorage, "open");
		let requestHeaders: Headers | undefined;
		const modelDiscoveryHeaders: Headers[] = [];

		using _hook = hookFetch(async (url, init) => {
			if (init?.method === "GET") {
				if (url.toString().startsWith("https://registry.npmjs.org/")) {
					return Response.json({ version: "0.153.4" });
				}
				modelDiscoveryHeaders.push(new Headers(init.headers));
				return Response.json({ models: [{ slug: "gpt-6.1-sol" }] });
			}
			requestHeaders = new Headers(init?.headers);
			return new Response(makeSseResponse(), { status: 200, headers: { "Content-Type": "text/event-stream" } });
		});

		const params: SearchParams = {
			query: "broker codex search",
			systemPrompt: "Use web search.",
			authStorage,
			sessionId: "codex-broker-session",
		};

		const result = await searchCodex(params);

		expect(result.provider).toBe("codex");
		expect(result.model).toBe("gpt-6.1-sol");
		expect(getOAuthAccess).toHaveBeenCalledWith("openai-codex", "codex-broker-session", {
			baseUrl: "https://chatgpt.com/backend-api/codex/responses",
			signal: undefined,
		});
		expect(modelDiscoveryHeaders).toHaveLength(1);
		expect(modelDiscoveryHeaders[0]?.get("authorization")).toBe("Bearer broker-refreshed-access-token");
		expect(modelDiscoveryHeaders[0]?.get("chatgpt-account-id")).toBe("broker-account-id");
		expect(requestHeaders?.get("authorization")).toBe("Bearer broker-refreshed-access-token");
		expect(requestHeaders?.get("chatgpt-account-id")).toBe("broker-account-id");
		expect(openSpy).not.toHaveBeenCalled();
	});

	it("sanitizes non-ASCII OS components in the User-Agent header", async () => {
		const platformSpy = vi.spyOn(os, "platform").mockReturnValue("linux" as NodeJS.Platform);
		const releaseSpy = vi.spyOn(os, "release").mockReturnValue("4.4.302-Minimal™-EAS-QTI_Haptic-R26");
		const archSpy = vi.spyOn(os, "arch").mockReturnValue("arm64" as NodeJS.Architecture);
		const getOAuthAccess = vi.fn(async () => ({
			accessToken: "broker-refreshed-access-token",
			accountId: "broker-account-id",
		}));
		const authStorage = { getOAuthAccess } as unknown as AuthStorage;
		let userAgent: string | undefined;

		using _hook = hookFetch(async (url, init) => {
			if (init?.method === "GET") {
				return Response.json(
					url.toString().startsWith("https://registry.npmjs.org/")
						? { version: "0.153.4" }
						: { models: [{ slug: "gpt-6.1-sol" }] },
				);
			}
			const headers = new Headers(init?.headers);
			userAgent = headers.get("User-Agent") ?? undefined;
			return new Response(makeSseResponse(), { status: 200, headers: { "Content-Type": "text/event-stream" } });
		});

		const result = await searchCodex({
			query: "android codex search",
			systemPrompt: "Use web search.",
			authStorage,
			sessionId: "codex-broker-session",
		});

		expect(result.provider).toBe("codex");
		expect(userAgent).toMatch(
			new RegExp(
				`^${OPENAI_HEADER_VALUES.ORIGINATOR_CODEX}/[^\\s]+ \\(linux 4\\.4\\.302-Minimal-EAS-QTI_Haptic-R26; arm64\\)$`,
			),
		);
		expect(userAgent).toMatch(/^[\x20-\x7e]+$/);
		platformSpy.mockRestore();
		releaseSpy.mockRestore();
		archSpy.mockRestore();
	});
});
