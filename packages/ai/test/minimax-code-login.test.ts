import { describe, expect, test } from "bun:test";
import { hookFetch } from "@gajae-code/utils";
import { isRetiredModelKey } from "../src/model-retirements";
import { getBundledModel } from "../src/models";
import { loginMiniMaxCode, loginMiniMaxCodeCn } from "../src/utils/oauth/minimax-code";

type Probe = { url: string; model: string };

type Login = typeof loginMiniMaxCode;

async function captureProbe(login: Login, probes: Probe[]): Promise<string> {
	using _hook = hookFetch(async (input, init) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as { model?: unknown };
		probes.push({ url: String(input), model: typeof body.model === "string" ? body.model : "" });
		return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
	});
	return await login({ onAuth: () => {}, onPrompt: async () => "sk-minimax-test" });
}

describe("MiniMax Coding Plan login validation", () => {
	// #8716: MiniMax retired MiniMax-M2 on the Coding Plan endpoint (404 / 2069),
	// so a valid key failed login while validation probed that id.
	test("international login validates against a currently advertised model, not MiniMax-M2", async () => {
		const probes: Probe[] = [];
		const apiKey = await captureProbe(loginMiniMaxCode, probes);

		expect(apiKey).toBe("sk-minimax-test");
		expect(probes).toHaveLength(1);
		const [probe] = probes;
		expect(probe?.url).toBe("https://api.minimax.io/v1/chat/completions");
		expect(probe?.model).toBe("MiniMax-M3");
		expect(probe?.model).not.toBe("MiniMax-M2");
	});

	test("China login validates against a currently advertised model, not MiniMax-M2", async () => {
		const probes: Probe[] = [];
		const apiKey = await captureProbe(loginMiniMaxCodeCn, probes);

		expect(apiKey).toBe("sk-minimax-test");
		expect(probes).toHaveLength(1);
		const [probe] = probes;
		expect(probe?.url).toBe("https://api.minimaxi.com/v1/chat/completions");
		expect(probe?.model).toBe("MiniMax-M3");
		expect(probe?.model).not.toBe("MiniMax-M2");
	});

	test("validation model stays in both Coding Plan catalogs and is not retired", async () => {
		const probes: Probe[] = [];
		await captureProbe(loginMiniMaxCode, probes);
		const modelId = probes[0]?.model ?? "";

		expect(modelId).not.toBe("");
		for (const provider of ["minimax-code", "minimax-code-cn"] as const) {
			expect(getBundledModel(provider, modelId)?.id).toBe(modelId);
			expect(isRetiredModelKey(provider, modelId)).toBe(false);
		}
	});
});
