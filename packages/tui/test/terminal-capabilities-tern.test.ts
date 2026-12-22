import { describe, expect, it } from "bun:test";
import { detectTerminalId } from "../src/terminal-capabilities";

describe("detectTerminalId", () => {
	it("maps TERM_PROGRAM=tern to the kitty-compatible profile case-insensitively", () => {
		expect(detectTerminalId({ TERM_PROGRAM: "tern" })).toBe("kitty");
		expect(detectTerminalId({ TERM_PROGRAM: "Tern" })).toBe("kitty");
		expect(detectTerminalId({ TERM_PROGRAM: "TERN" })).toBe("kitty");
	});

	it("preserves explicit terminal environment precedence over TERM_PROGRAM=tern", () => {
		expect(detectTerminalId({ KITTY_WINDOW_ID: "1", TERM_PROGRAM: "tern" })).toBe("kitty");
		expect(detectTerminalId({ GHOSTTY_RESOURCES_DIR: "/usr/share/ghostty", TERM_PROGRAM: "tern" })).toBe("ghostty");
		expect(detectTerminalId({ WEZTERM_PANE: "2", TERM_PROGRAM: "tern" })).toBe("wezterm");
	});

	it("falls back to trueColor and base when no terminal marker is present", () => {
		expect(detectTerminalId({ COLORTERM: "truecolor" })).toBe("trueColor");
		expect(detectTerminalId({})).toBe("base");
	});
});
