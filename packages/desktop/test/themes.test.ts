import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	DEFAULT_THEME_ID,
	DESKTOP_THEMES,
	isThemeId,
	readThemePreference,
	THEME_IDS,
	THEME_STORAGE_KEY,
	themeLabel,
	writeThemePreference,
} from "../src/themes";

const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map(index => Number.parseInt(hex.slice(index, index + 2), 16) / 255) as Rgb;
/** `color-mix(in srgb, a weight%, b)`, as styles.css derives `--surface-2`. */
const mix = (a: Rgb, b: Rgb, weight: number): Rgb =>
	a.map((channel, index) => channel * weight + b[index]! * (1 - weight)) as Rgb;
const luminance = (color: Rgb) => {
	const [r, g, b] = color.map(channel => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: Rgb, b: Rgb) => {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (light! + 0.05) / (dark! + 0.05);
};

const stored = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
function installStorage(setItem?: () => void): void {
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => stored.get(key) ?? null,
			setItem: (key: string, value: string) => {
				setItem?.();
				stored.set(key, value);
			},
		},
	});
}
afterEach(() => {
	stored.clear();
	if (original) Object.defineProperty(globalThis, "localStorage", original);
	else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("desktop themes", () => {
	test("ports every bundled TUI theme and defaults to red-claw", () => {
		expect(THEME_IDS).toEqual([
			"red-claw",
			"blue-crab",
			"claude-code",
			"codex",
			"gruvbox-dark",
			"opencode",
			"ouroboros",
		]);
		expect(DEFAULT_THEME_ID).toBe("red-claw");
		expect(new Set(THEME_IDS.map(themeLabel)).size).toBe(THEME_IDS.length);
		for (const id of THEME_IDS) {
			const palette = DESKTOP_THEMES[id];
			expect(palette.bg).toMatch(/^#[0-9a-f]{6}$/u);
			expect(palette.accent).toMatch(/^#[0-9a-f]{6}$/u);
			expect(palette.onAccent).not.toBe(palette.accent);
		}
	});

	test("accepts only catalog ids", () => {
		expect(isThemeId("gruvbox-dark")).toBe(true);
		expect(isThemeId("red-crab")).toBe(false);
		expect(isThemeId(undefined)).toBe(false);
		expect(isThemeId("toString")).toBe(false);
	});

	test("falls back to the default when storage is empty, invalid or blocked", () => {
		installStorage();
		expect(readThemePreference()).toBe(DEFAULT_THEME_ID);
		localStorage.setItem(THEME_STORAGE_KEY, "not-a-theme");
		expect(readThemePreference()).toBe(DEFAULT_THEME_ID);
		localStorage.setItem(THEME_STORAGE_KEY, "codex");
		expect(readThemePreference()).toBe("codex");
		expect(writeThemePreference("ouroboros")).toBe(true);
		expect(readThemePreference()).toBe("ouroboros");
	});

	test("reports a blocked write without losing the in-memory render", () => {
		installStorage(() => {
			throw new Error("denied");
		});
		expect(writeThemePreference("blue-crab")).toBe(false);
		expect(readThemePreference()).toBe(DEFAULT_THEME_ID);
	});
	test("field edges reach 3:1 and muted and error ink 4.5:1 on every surface of every theme", () => {
		const failures: string[] = [];
		for (const id of THEME_IDS) {
			const palette = DESKTOP_THEMES[id];
			// Every background a field, hovered row or card text can sit on, including the 62% field fill.
			const surfaces: Record<string, Rgb> = {
				bg: rgb(palette.bg),
				sidebar: rgb(palette.sidebar),
				card: rgb(palette.card),
				surface: rgb(palette.surface),
				"surface-2": mix(rgb(palette.surface), rgb(palette.bg), 0.62),
			};
			for (const [name, background] of Object.entries(surfaces)) {
				for (const [token, minimum] of [
					["inputBorder", 3],
					["muted", 4.5],
					["error", 4.5],
				] as const) {
					const ratio = contrast(rgb(palette[token]), background);
					if (ratio < minimum) failures.push(`${id} ${token} on ${name}: ${ratio.toFixed(2)}`);
				}
			}
		}
		expect(failures).toEqual([]);
	});

	test("fields draw the input border, the model search shows focus, and the fallback matches red-claw", () => {
		const fields = /\ninput, textarea, select \{[^}]*\}/u.exec(styles)?.[0];
		expect(fields).toContain("border: 1px solid var(--input-border);");
		expect(styles).toMatch(/\.model-search \{[^}]*border: 1px solid var\(--input-border\);/u);
		expect(styles).toMatch(
			/\.model-search:focus-within \{ border-color: var\(--accent\); box-shadow: var\(--ring\); \}/u,
		);
		const fallback = /:root \{[^}]*\}/u.exec(styles)![0];
		const red = DESKTOP_THEMES["red-claw"];
		for (const [property, value] of [
			["--bg", red.bg],
			["--card", red.card],
			["--surface", red.surface],
			["--input-border", red.inputBorder],
			["--muted", red.muted],
			["--error", red.error],
		]) {
			expect(fallback).toContain(`${property}: ${value};`);
		}
	});
});
