import { describe, expect, it } from "bun:test";
import { isGpt62Model } from "./model-matchers";

describe("GPT-6.2 model matcher", () => {
	describe("ID matching", () => {
		it("matches gpt-6.2-astra", () => {
			expect(isGpt62Model({ id: "gpt-6.2-astra" })).toBe(true);
		});

		it("matches gpt-6.2-sol", () => {
			expect(isGpt62Model({ id: "gpt-6.2-sol" })).toBe(true);
		});

		it("matches with vendor prefix", () => {
			expect(isGpt62Model({ id: "openai/gpt-6.2-astra" })).toBe(true);
			expect(isGpt62Model({ id: "openai:gpt-6.2-sol" })).toBe(true);
		});

		it("matches with dot variations", () => {
			expect(isGpt62Model({ id: "gpt_6.2_astra" })).toBe(true);
			expect(isGpt62Model({ id: "gpt-6_2-sol" })).toBe(true);
		});

		it("matches case-insensitively", () => {
			expect(isGpt62Model({ id: "GPT-6.2-ASTRA" })).toBe(true);
			expect(isGpt62Model({ id: "GpT-6.2-SoL" })).toBe(true);
		});

		it("rejects gpt-6.1", () => {
			expect(isGpt62Model({ id: "gpt-6.1-astra" })).toBe(false);
		});

		it("matches gpt-6.3-astra including provider and display-name forms", () => {
			for (const id of ["gpt-6.3-astra", "openai/gpt-6.3-astra", "GPT_6_3_ASTRA", "gpt-6.3-astra-fast"]) {
				expect(isGpt62Model({ id })).toBe(true);
			}
			expect(isGpt62Model({ id: "custom", name: "GPT 6.3 Astra" })).toBe(true);
		});

		it("rejects unreleased 6.3 variants and adjacent versions", () => {
			for (const id of [
				"gpt-6.3-sol",
				"gpt-6.3-luna",
				"gpt-6.3",
				"gpt-6.4-astra",
				"gpt-6.30-astra",
				"gpt-6.3-astral",
			]) {
				expect(isGpt62Model({ id })).toBe(false);
			}
		});

		it("rejects gpt-6-astra (missing .2)", () => {
			expect(isGpt62Model({ id: "gpt-6-astra" })).toBe(false);
		});

		it("rejects gpt-6.2 without variant", () => {
			expect(isGpt62Model({ id: "gpt-6.2" })).toBe(false);
		});

		it("rejects gpt-6.2-luna", () => {
			expect(isGpt62Model({ id: "gpt-6.2-luna" })).toBe(false);
		});

		it("rejects gpt-6.2-terra", () => {
			expect(isGpt62Model({ id: "gpt-6.2-terra" })).toBe(false);
		});
	});

	describe("display name matching", () => {
		it("matches GPT 6.2 Astra by name", () => {
			expect(isGpt62Model({ id: "unknown-id", name: "GPT 6.2 Astra" })).toBe(true);
		});

		it("matches GPT 6.2 Sol by name", () => {
			expect(isGpt62Model({ id: "unknown-id", name: "GPT 6.2 Sol" })).toBe(true);
		});

		it("prefers ID match over name", () => {
			expect(isGpt62Model({ id: "gpt-6.2-astra", name: "Some Other Model" })).toBe(true);
		});

		it("falls back to name when ID doesn't match", () => {
			expect(isGpt62Model({ id: "some-custom-id", name: "gpt-6.2-astra" })).toBe(true);
		});

		it("ignores name if ID doesn't match", () => {
			expect(isGpt62Model({ id: "other-id", name: "other-name" })).toBe(false);
		});
	});

	describe("edge cases", () => {
		it("handles empty strings", () => {
			expect(isGpt62Model({ id: "" })).toBe(false);
		});

		it("handles whitespace in ID", () => {
			expect(isGpt62Model({ id: "  gpt-6.2-astra  " })).toBe(true);
		});

		it("requires exact version match", () => {
			expect(isGpt62Model({ id: "gpt-6.20-astra" })).toBe(false);
			expect(isGpt62Model({ id: "gpt-62-astra" })).toBe(true);
			expect(isGpt62Model({ id: "gpt62-sol" })).toBe(true);
			expect(isGpt62Model({ id: "gpt-620-astra" })).toBe(false);
		});

		it("requires variant after version", () => {
			expect(isGpt62Model({ id: "gpt-6.2-astra-fast" })).toBe(true);
			expect(isGpt62Model({ id: "gpt-6.2-astra" })).toBe(true);
		});
	});
});
