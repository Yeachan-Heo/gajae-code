import { describe, expect, test } from "bun:test";
import { Effort, getBundledModel, type Model } from "@gajae-code/ai/core";
import {
	projectDesktopModel,
	projectDesktopThinking,
	projectDesktopThinkingOption,
	validateModelThinking,
	validateSessionThinking,
} from "../src/model-controls";

const reasoning: Model = {
	id: "discrete",
	name: "Discrete reasoning",
	provider: "desktop-fixture",
	api: "anthropic-messages",
	baseUrl: "https://example.invalid",
	reasoning: true,
	thinking: {
		mode: "budget",
		minLevel: Effort.Low,
		maxLevel: Effort.Max,
		levels: [Effort.Low, Effort.High, Effort.Max],
	},
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 4096,
};
const plain: Model = { ...reasoning, id: "plain", reasoning: false, thinking: undefined };
const toggle: Model = {
	...reasoning,
	id: "MiniMax-M3",
	provider: "minimax",
	baseUrl: "https://api.minimax.io/anthropic",
	thinking: { mode: "effort", minLevel: Effort.High, maxLevel: Effort.High },
};
const alwaysOn: Model = { ...toggle, id: "MiniMax-M2.7", thinking: undefined };
const noOff: Model = {
	...reasoning,
	id: "no-off",
	thinking: {
		mode: "budget",
		minLevel: Effort.Low,
		maxLevel: Effort.Max,
		levels: [Effort.Low, Effort.High, Effort.Max],
		supportsOff: false,
	},
};

describe("desktop public model capability mapping", () => {
	test("keeps discrete public effort membership and detached wire metadata", () => {
		const projected = projectDesktopModel(reasoning);
		expect(projected).toMatchObject({
			id: "desktop-fixture/discrete",
			contextWindow: 32_768,
			thinking: { mode: "budget" },
		});
		expect(projected.thinking.options.map(option => option.value)).toEqual(["off", "low", "high", "max"]);
		projected.thinking.options[0]!.label = "caller mutation";
		expect(projectDesktopModel(reasoning).thinking.options[0]!.label).toBe("off");
		expect(reasoning.thinking?.levels).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(projectDesktopThinkingOption(Effort.Minimal)).toEqual({ value: "minimal", label: "min" });
	});

	test("session projection reads the resolved level and SDK-owned scope", () => {
		const session = {
			model: reasoning,
			thinkingLevel: Effort.High,
			getThinkingScopeForControl: () => "session" as const,
		};
		expect(projectDesktopThinking(session)).toMatchObject({ level: "high", scope: "session", available: true });
		expect(validateSessionThinking(session, "max")).toBe(Effort.Max);
		for (const value of [undefined, null, true, {}, [], "", " high", "HIGH", "ultra", "medium", "xhigh", "inherit"])
			expect(() => validateSessionThinking(session, value)).toThrow(/thinking level/i);
	});

	test("no-model and nonreasoning sessions never advertise writable controls", () => {
		expect(projectDesktopThinking()).toMatchObject({
			available: false,
			scope: null,
			options: [],
			reason: "Open the session to read reasoning controls.",
		});
		const empty = {
			model: undefined,
			thinkingLevel: undefined,
			getThinkingScopeForControl: () => "session" as const,
		};
		expect(projectDesktopThinking(empty)).toMatchObject({
			level: null,
			available: false,
			reason: "No model is selected.",
		});
		expect(() => validateSessionThinking(empty, "off")).toThrow("No model is selected");
		const session = { ...empty, model: plain };
		expect(projectDesktopThinking(session)).toMatchObject({ options: [], available: false });
		expect(() => validateSessionThinking(session, "off")).toThrow("does not support");
		expect(validateModelThinking(plain, "off")).toBe("off");
		expect(() => validateModelThinking(plain, "high")).toThrow("Unsupported thinking level");
	});

	test("always-on models with effort controls reject Off without losing real effort choices", () => {
		const minimax = getBundledModel("minimax", "MiniMax-M4[1m]");
		const fable = getBundledModel("anthropic", "claude-fable-5-2");
		if (!minimax || !fable) throw new Error("Expected bundled always-on models");
		for (const model of [minimax, fable]) {
			const session = { model, thinkingLevel: Effort.High, getThinkingScopeForControl: () => "session" as const };
			const options = projectDesktopModel(model).thinking.options;
			const expected: Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
			if (model === fable) expected.unshift(Effort.Minimal);
			expect(options.map(option => option.value)).toEqual(expected);
			expect(projectDesktopThinking(session)).toMatchObject({ available: true, options });
			expect(() => validateSessionThinking(session, "off")).toThrow("Unsupported thinking level");
			expect(() => validateModelThinking(model, "off")).toThrow("Unsupported thinking level");
			expect(validateSessionThinking(session, "low")).toBe(Effort.Low);
			expect(validateModelThinking(model, "max")).toBe(Effort.Max);
		}
		const custom = { ...minimax, provider: "anthropic" as const, baseUrl: "https://gateway.invalid/anthropic" };
		expect(validateModelThinking(custom, "off")).toBe("off");
	});

	test("native toggle and always-on capabilities cannot become invented effort ranges", () => {
		expect(projectDesktopModel(toggle).thinking).toEqual({
			mode: "toggle",
			options: [
				{ value: "off", label: "off" },
				{ value: "high", label: "on" },
			],
		});
		expect(projectDesktopModel(alwaysOn).thinking).toEqual({ mode: "always-on", options: [] });
		expect(validateModelThinking(toggle, "off")).toBe("off");
		expect(validateModelThinking(toggle, "high")).toBe(Effort.High);
		for (const value of ["off", "low", "high", "inherit"])
			expect(() => validateModelThinking(alwaysOn, value)).toThrow("Unsupported thinking level");
	});

	test("supportsOff:false models omit Off and reject it for sessions and models", () => {
		const session = { model: noOff, thinkingLevel: Effort.Low, getThinkingScopeForControl: () => "session" as const };
		const expected: Effort[] = [Effort.Low, Effort.High, Effort.Max];
		expect(projectDesktopModel(noOff).thinking).toEqual({
			mode: "budget",
			options: expected.map(level => projectDesktopThinkingOption(level)),
		});
		expect(projectDesktopThinking(session)).toMatchObject({ available: true });
		expect(projectDesktopThinking(session).options.map(option => option.value)).toEqual(expected);
		expect(() => validateSessionThinking(session, "off")).toThrow("Unsupported thinking level");
		expect(() => validateModelThinking(noOff, "off")).toThrow("Unsupported thinking level");
		expect(validateSessionThinking(session, "high")).toBe(Effort.High);
		expect(validateModelThinking(noOff, "max")).toBe(Effort.Max);
	});

	test("malformed capability metadata fails closed rather than guessing levels", () => {
		const invalid: Model = {
			...reasoning,
			thinking: { mode: "effort", minLevel: Effort.High, maxLevel: Effort.Low, levels: [] },
		};
		expect(projectDesktopModel(invalid).thinking.options).toEqual([]);
		expect(() => validateModelThinking(invalid, "high")).toThrow("Unsupported thinking level");
	});
});
