import { describe, expect, test } from "bun:test";
import { CustomApiRegistry } from "../src/api-registry";
import { completeBatch } from "../src/completion-batch";
import { MOCK_API, MockModel, streamMock } from "../src/providers/mock";

function requests(model: MockModel, length: number) {
	const customApiRegistry = new CustomApiRegistry();
	customApiRegistry.register(MOCK_API, streamMock);
	return Array.from({ length }, (_, index) => ({
		model,
		context: { messages: [], systemPrompt: [String(index)] },
		options: { customApiRegistry, apiKey: "mock" },
	}));
}

describe("completeBatch", () => {
	test("limits concurrent completions and restores input order after out-of-order replies", async () => {
		let active = 0;
		let peak = 0;
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const model = new MockModel({
			async handler({ systemPrompt }) {
				peak = Math.max(peak, ++active);
				if (systemPrompt?.[0] === "0") await first.promise;
				else second.resolve();
				await Bun.sleep(0);
				active--;
				return { content: [String(systemPrompt)] };
			},
		});
		const pending = completeBatch(requests(model, 6), { concurrency: 2 });
		await second.promise;
		await Bun.sleep(0);
		first.resolve();
		const rows = await pending;
		expect(peak).toBe(2);
		expect(model.calls).toHaveLength(6);
		expect(rows.map(row => row.index)).toEqual([0, 1, 2, 3, 4, 5]);
		for (const { index, result } of rows) {
			expect(result.status).toBe("fulfilled");
			if (result.status === "fulfilled") {
				expect(result.value.content).toEqual([{ type: "text", text: String(index) }]);
			}
		}
	});

	test("a rejected completion does not stop the remaining requests", async () => {
		const good = new MockModel({ handler: { content: ["ok"] } });
		const bad = new MockModel();
		const rows = await completeBatch([...requests(bad, 1), ...requests(good, 1)], { concurrency: 1 });
		expect(rows.map(({ index, result }) => [index, result.status])).toEqual([
			[0, "rejected"],
			[1, "fulfilled"],
		]);
	});

	test("each shard executes only its zero-based modulo partition", async () => {
		const model = new MockModel({ handler: { content: ["ok"] } });
		const input = requests(model, 8);
		for (const [index, expected] of [
			[0, 3, 6],
			[1, 4, 7],
			[2, 5],
		].entries()) {
			model.reset();
			const rows = await completeBatch(input, { concurrency: 2, shard: { index, count: 3 } });
			expect(rows.map(row => row.index)).toEqual(expected);
			expect(model.calls.map(call => Number(call.context.systemPrompt)).sort()).toEqual(expected);
		}
	});

	test("empty batches and empty shards dispatch nothing", async () => {
		const model = new MockModel();
		expect(await completeBatch([], { concurrency: 1 })).toEqual([]);
		expect(await completeBatch(requests(model, 1), { concurrency: 2, shard: { index: 1, count: 2 } })).toEqual([]);
		expect(model.calls).toHaveLength(0);
	});

	test("rejects invalid concurrency and shard coordinates before dispatch", async () => {
		const model = new MockModel();
		const input = requests(model, 3);
		for (const invalid of [0, -1, 1.5, NaN, Infinity]) {
			await expect(completeBatch(input, { concurrency: invalid })).rejects.toThrow();
			await expect(completeBatch(input, { concurrency: 1, shard: { index: 0, count: invalid } })).rejects.toThrow();
		}
		for (const index of [-1, 0.5, 2, NaN, Infinity]) {
			await expect(completeBatch(input, { concurrency: 1, shard: { index, count: 2 } })).rejects.toThrow();
		}
		expect(model.calls).toHaveLength(0);
	});

	test("a pre-aborted signal rejects the entire batch before dispatch", async () => {
		const model = new MockModel();
		const signal = AbortSignal.abort();
		await expect(completeBatch(requests(model, 3), { concurrency: 2, signal })).rejects.toThrow();
		expect(model.calls).toHaveLength(0);
	});
});
