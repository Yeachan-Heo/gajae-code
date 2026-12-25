import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProviderModels } from "../src/model-manager";
import { Effort, getSupportedEfforts } from "../src/model-thinking";
import { getBundledModels } from "../src/models";
import { githubCopilotModelManagerOptions } from "../src/provider-models/openai-compat";

test("Copilot retains sparse live efforts over bundled defaults after a cache round trip", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-effort-"));
	const id = "gpt-6-astra";
	const discovery = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		Response.json({
			data: [
				{
					id,
					supported_endpoints: ["/responses"],
					capabilities: { supports: { reasoning_effort: ["low", "high"] } },
				},
			],
		}),
	);
	try {
		const options = {
			...githubCopilotModelManagerOptions({ apiKey: "fixture" }),
			staticModels: getBundledModels("github-copilot"),
			cacheDynamicModelProvenance: "copilot-test-account",
			cacheDbPath: path.join(dir, "models.db"),
		};
		for (const strategy of ["online", "online-if-uncached"] as const) {
			const result = await resolveProviderModels(options, strategy);
			expect(result.fetched).toBe(strategy === "online");
			const model = result.models.find(candidate => candidate.id === id);
			if (!model) throw new Error(`Missing ${id} after ${strategy}`);
			expect(model.api).toBe("openai-responses");
			expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.High]);
		}
		expect(discovery).toHaveBeenCalledTimes(1);
	} finally {
		discovery.mockRestore();
		await fs.rm(dir, { recursive: true, force: true });
	}
});
