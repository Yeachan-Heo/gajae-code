import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { type GeneratedProvider, getBundledModels, getBundledProviders } from "@gajae-code/ai/core";
import { canonicalModelPresetRegistryJson } from "../src/config/model-preset-registry";

function referenceCanonicalJson(value: unknown, stack = new Set<object>()): string {
	if (value === null) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("Canonical JSON rejects non-finite numbers.");
		return JSON.stringify(Object.is(value, -0) ? 0 : value);
	}
	if (typeof value === "string") {
		if (!value.isWellFormed()) throw new TypeError("Canonical JSON rejects lone surrogates.");
		return JSON.stringify(value);
	}
	if (typeof value !== "object") throw new TypeError(`Canonical JSON rejects ${typeof value}.`);
	if (stack.has(value)) throw new TypeError("Canonical JSON rejects cycles.");
	stack.add(value);
	try {
		if (Array.isArray(value)) {
			const entries: string[] = [];
			for (let i = 0; i < value.length; i++) {
				if (!Object.hasOwn(value, i)) throw new TypeError("Canonical JSON rejects sparse arrays.");
				entries.push(referenceCanonicalJson(value[i], stack));
			}
			return `[${entries.join(",")}]`;
		}
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null)
			throw new TypeError("Canonical JSON accepts plain objects only.");
		const record = value as Record<string, unknown>;
		const entries: string[] = [];
		for (const key of Object.keys(record).sort()) {
			if (!key.isWellFormed()) throw new TypeError("Canonical JSON rejects lone surrogates.");
			entries.push(`${JSON.stringify(key)}:${referenceCanonicalJson(record[key], stack)}`);
		}
		return `{${entries.join(",")}}`;
	} finally {
		stack.delete(value);
	}
}

describe("canonicalModelPresetRegistryJson optimization parity", () => {
	test("matches reference canonical JSON byte-for-byte and SHA-256 across the full bundled catalog", () => {
		const presets: Record<string, unknown>[] = [];
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider as GeneratedProvider)) {
				presets.push({
					id: model.id,
					provider: model.provider,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: {
						input: model.cost.input,
						output: model.cost.output,
						cacheRead: model.cost.cacheRead,
						cacheWrite: model.cost.cacheWrite,
					},
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					...(model.output ? { output: model.output } : {}),
					...(model.thinking ? { thinking: model.thinking } : {}),
					...(model.longContextPricing ? { longContextPricing: model.longContextPricing } : {}),
				});
			}
		}
		const unsortedDoc = { schemaVersion: "1.0.0", revision: "20261201", presets };
		const expected = referenceCanonicalJson(unsortedDoc);
		const actualUnsorted = canonicalModelPresetRegistryJson(unsortedDoc);
		const sortedDoc = JSON.parse(expected);
		const actualSorted = canonicalModelPresetRegistryJson(sortedDoc);

		expect(actualUnsorted).toBe(expected);
		expect(actualSorted).toBe(expected);
		const expectedSha = crypto.createHash("sha256").update(expected).digest("hex");
		expect(crypto.createHash("sha256").update(actualUnsorted).digest("hex")).toBe(expectedSha);
		expect(crypto.createHash("sha256").update(actualSorted).digest("hex")).toBe(expectedSha);
	});

	test("handles numeric keys, toJSON, __proto__, null prototypes, >24 keys, DAG sharing, -0, and Unicode", () => {
		const manyKeys: Record<string, number> = {};
		for (let i = 30; i >= 0; i--) {
			manyKeys[`k_${String(i).padStart(2, "0")}`] = i;
		}
		const shared = { b: 1, a: [true, false, null, -0, "😀", 'a"b\\c\n\t\u0000\u001f'] };
		const nullProto = Object.assign(Object.create(null), { z: 2, a: 1 });
		const arrWithToJson = Object.assign([3, 1, 2], { toJSON: () => "hijacked" });
		const protoObj = JSON.parse('{"z":1,"__proto__":{"b":2,"a":1},"a":0}');

		const cases: unknown[] = [
			null,
			true,
			false,
			0,
			-0,
			42,
			0.1 + 0.2,
			1e21,
			1e-7,
			"",
			"plain",
			'quotes"and\\slashes\n\r\t\b\f\u0000\u001f',
			"emoji 😀 and astral 𐐷 and 한글",
			[],
			{},
			[null, true, false, -0, "ok"],
			{ "10": 1, "2": 2 },
			{ "!": 1, "0": 2 },
			{ "0": 1 },
			{ "01": 1, a: 2 },
			{ b: 1, a: 2, toJSON: "literal-string" },
			{ nested: [{ toJSON: "nested-string", z: 1, a: 2 }] },
			arrWithToJson,
			protoObj,
			{ wrapped: protoObj },
			nullProto,
			{ y: shared, x: shared },
			manyKeys,
		];

		for (const sample of cases) {
			expect(canonicalModelPresetRegistryJson(sample)).toBe(referenceCanonicalJson(sample));
		}
	});

	test("reads stateful getters once in sorted key order", () => {
		const order: string[] = [];
		const obj = {
			get b() {
				order.push("b");
				return 2;
			},
			get a() {
				order.push("a");
				return 1;
			},
		};
		expect(canonicalModelPresetRegistryJson(obj)).toBe('{"a":1,"b":2}');
		expect(order).toEqual(["a", "b"]);
	});

	test("evaluates getters once without replaying on nested numeric-key, __proto__, toJSON, or prototype-toJSON fallback", () => {
		let numericCalls = 0;
		const withNestedNumeric = {
			get a() {
				return ++numericCalls;
			},
			b: { "10": 1, "2": 2 },
		};
		expect(canonicalModelPresetRegistryJson(withNestedNumeric)).toBe('{"a":1,"b":{"10":1,"2":2}}');
		expect(numericCalls).toBe(1);

		let arrayCalls = 0;
		const arrayWithNestedNumeric: unknown[] = [0, { "10": 1, "2": 2 }];
		Object.defineProperty(arrayWithNestedNumeric, 0, {
			enumerable: true,
			configurable: true,
			get() {
				return ++arrayCalls;
			},
		});
		expect(canonicalModelPresetRegistryJson(arrayWithNestedNumeric)).toBe('[1,{"10":1,"2":2}]');
		expect(arrayCalls).toBe(1);

		let protoCalls = 0;
		const nestedProto = JSON.parse('{"__proto__":{"b":2,"a":1}}');
		const withNestedProto = {
			get a() {
				return ++protoCalls;
			},
			b: nestedProto,
		};
		expect(canonicalModelPresetRegistryJson(withNestedProto)).toBe('{"a":1,"b":{"__proto__":{"a":1,"b":2}}}');
		expect(protoCalls).toBe(1);

		let toJsonCalls = 0;
		const withNestedToJson = {
			get a() {
				return ++toJsonCalls;
			},
			b: { toJSON: "literal", z: 1 },
		};
		expect(canonicalModelPresetRegistryJson(withNestedToJson)).toBe('{"a":1,"b":{"toJSON":"literal","z":1}}');
		expect(toJsonCalls).toBe(1);

		let pollutedCalls = 0;
		const withProtoPollution = {
			get a() {
				pollutedCalls++;
				(Object.prototype as Record<string, unknown>).toJSON = () => "hijacked";
				return pollutedCalls;
			},
			b: { z: 2, a: 1 },
		};
		try {
			expect(canonicalModelPresetRegistryJson(withProtoPollution)).toBe('{"a":1,"b":{"a":1,"z":2}}');
			expect(pollutedCalls).toBe(1);
		} finally {
			delete (Object.prototype as Record<string, unknown>).toJSON;
		}
	});

	test("preserves dynamic array length semantics when index getters shorten, lengthen, or delete elements", () => {
		const shortened: unknown[] = [0, 2];
		Object.defineProperty(shortened, 0, {
			enumerable: true,
			configurable: true,
			get() {
				shortened.length = 1;
				return 1;
			},
		});
		expect(canonicalModelPresetRegistryJson(shortened)).toBe("[1]");

		const emptied: unknown[] = [0, 2];
		Object.defineProperty(emptied, 0, {
			enumerable: true,
			configurable: true,
			get() {
				emptied.length = 0;
				return 1;
			},
		});
		expect(canonicalModelPresetRegistryJson(emptied)).toBe("[1]");

		const lengthened: unknown[] = [0];
		Object.defineProperty(lengthened, 0, {
			enumerable: true,
			configurable: true,
			get() {
				lengthened.push(2);
				return 1;
			},
		});
		expect(canonicalModelPresetRegistryJson(lengthened)).toBe("[1,2]");

		const lengthenedSparse: unknown[] = [0];
		Object.defineProperty(lengthenedSparse, 0, {
			enumerable: true,
			configurable: true,
			get() {
				lengthenedSparse.length = 3;
				return 1;
			},
		});
		expect(() => canonicalModelPresetRegistryJson(lengthenedSparse)).toThrow("Canonical JSON rejects sparse arrays.");

		const selfDeleting: unknown[] = [0];
		Object.defineProperty(selfDeleting, 0, {
			enumerable: true,
			configurable: true,
			get() {
				delete selfDeleting[0];
				return undefined;
			},
		});
		expect(() => canonicalModelPresetRegistryJson(selfDeleting)).toThrow("Canonical JSON rejects undefined.");

		(Array.prototype as unknown as Record<number, unknown>)[1] = "inherited";
		try {
			const sparseWithProto = new Array<number>(3);
			sparseWithProto[0] = 1;
			sparseWithProto[2] = 3;
			expect(() => canonicalModelPresetRegistryJson(sparseWithProto)).toThrow(
				"Canonical JSON rejects sparse arrays.",
			);
		} finally {
			delete (Array.prototype as unknown as Record<number, unknown>)[1];
		}
	});

	test("preserves sorted key and value validation error order without prechecking later keys", () => {
		expect(() => canonicalModelPresetRegistryJson({ a: undefined, "\ud800": 1 })).toThrow(
			"Canonical JSON rejects undefined.",
		);
		expect(() => canonicalModelPresetRegistryJson({ a: undefined, "\udc00": 1 })).toThrow(
			"Canonical JSON rejects undefined.",
		);
		expect(() => canonicalModelPresetRegistryJson({ "10": 1, "2": undefined, "\ud800": 3 })).toThrow(
			"Canonical JSON rejects undefined.",
		);
		expect(() =>
			canonicalModelPresetRegistryJson({
				get a() {
					throw new RangeError("earlier-getter-error");
				},
				"\ud800": 1,
			}),
		).toThrow("earlier-getter-error");

		let laterGetterCalled = false;
		expect(() =>
			canonicalModelPresetRegistryJson({
				"\ud800": 1,
				get "\uffff"() {
					laterGetterCalled = true;
					return undefined;
				},
			}),
		).toThrow("Canonical JSON rejects lone high surrogates.");
		expect(laterGetterCalled).toBe(false);

		let ownGetterCalled = false;
		expect(() =>
			canonicalModelPresetRegistryJson({
				get "\ud800"() {
					ownGetterCalled = true;
					return undefined;
				},
			}),
		).toThrow("Canonical JSON rejects lone high surrogates.");
		expect(ownGetterCalled).toBe(false);
	});

	test("rejects cycles, sparse arrays, non-plain objects, non-finite numbers, unsupported types, and lone surrogates", () => {
		const selfCycle: Record<string, unknown> = {};
		selfCycle.self = selfCycle;
		const arrayCycle: unknown[] = [];
		arrayCycle.push(arrayCycle);
		const sparseArray = new Array(2);
		sparseArray[0] = 1;
		class CustomBox {
			value = 1;
		}

		expect(() => canonicalModelPresetRegistryJson(selfCycle)).toThrow("Canonical JSON rejects cycles.");
		expect(() => canonicalModelPresetRegistryJson(arrayCycle)).toThrow("Canonical JSON rejects cycles.");
		expect(() => canonicalModelPresetRegistryJson(sparseArray)).toThrow("Canonical JSON rejects sparse arrays.");
		expect(() => canonicalModelPresetRegistryJson([undefined])).toThrow("Canonical JSON rejects undefined.");
		expect(() => canonicalModelPresetRegistryJson({ a: undefined })).toThrow("Canonical JSON rejects undefined.");
		expect(() => canonicalModelPresetRegistryJson(undefined)).toThrow("Canonical JSON rejects undefined.");
		expect(() => canonicalModelPresetRegistryJson(Number.NaN)).toThrow("Canonical JSON rejects non-finite numbers.");
		expect(() => canonicalModelPresetRegistryJson(Number.POSITIVE_INFINITY)).toThrow(
			"Canonical JSON rejects non-finite numbers.",
		);
		expect(() => canonicalModelPresetRegistryJson({ a: Number.NEGATIVE_INFINITY })).toThrow(
			"Canonical JSON rejects non-finite numbers.",
		);
		expect(() => canonicalModelPresetRegistryJson([Number.NaN])).toThrow(
			"Canonical JSON rejects non-finite numbers.",
		);
		expect(() => canonicalModelPresetRegistryJson(1n)).toThrow("Canonical JSON rejects bigint.");
		expect(() => canonicalModelPresetRegistryJson(Symbol("s"))).toThrow("Canonical JSON rejects symbol.");
		expect(() => canonicalModelPresetRegistryJson(() => {})).toThrow("Canonical JSON rejects function.");
		expect(() => canonicalModelPresetRegistryJson({ toJSON: () => "bad" })).toThrow(
			"Canonical JSON rejects function.",
		);
		expect(() => canonicalModelPresetRegistryJson(new Date())).toThrow("Canonical JSON accepts plain objects only.");
		expect(() => canonicalModelPresetRegistryJson(new Map())).toThrow("Canonical JSON accepts plain objects only.");
		expect(() => canonicalModelPresetRegistryJson(new CustomBox())).toThrow(
			"Canonical JSON accepts plain objects only.",
		);
		expect(() => canonicalModelPresetRegistryJson("\ud800")).toThrow("Canonical JSON rejects lone high surrogates.");
		expect(() => canonicalModelPresetRegistryJson({ a: "x\ud800" })).toThrow(
			"Canonical JSON rejects lone high surrogates.",
		);
		expect(() => canonicalModelPresetRegistryJson(["\udc00"])).toThrow("Canonical JSON rejects lone low surrogates.");
		expect(() => canonicalModelPresetRegistryJson({ "\udc00": 1 })).toThrow(
			"Canonical JSON rejects lone low surrogates.",
		);
	});
});
