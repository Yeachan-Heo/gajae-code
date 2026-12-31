import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { defaultMessageQueueKeysForPlatform, KeybindingsManager } from "@gajae-code/coding-agent/config/keybindings";
import { type MainRootCheckpoint, runMainRootScrollbackScenario } from "./helpers/main-root-scrollback";

const goldenPath = path.join(import.meta.dirname, "fixtures", "tui", "main-root-scrollback-golden.json");

/**
 * Characterization baseline captured before extracting MainRoot. Every
 * checkpoint compares the complete native scrollback plus screen state, not a
 * filtered subset: selector and approval open/close, streaming, manual-history
 * scrolling, and resize must leave committed rows, their order, and the
 * rendered screen byte-identical.
 */
describe("main root scrollback characterization", () => {
	test("full scrollback plus screen matches the pre-extraction baseline across dialogs, streaming, manual history and resize", async () => {
		const expected = (await Bun.file(goldenPath).json()) as MainRootCheckpoint[];
		// The scenario renders Linux hints. Pin the effective binding too, independent of host and user remaps.
		const bindings = vi
			.spyOn(KeybindingsManager, "create")
			.mockImplementation(() =>
				KeybindingsManager.inMemory({ "app.message.queue": defaultMessageQueueKeysForPlatform("linux") }),
			);
		const actual = await runMainRootScrollbackScenario().finally(() => bindings.mockRestore());
		expect(actual.map(checkpoint => checkpoint.name)).toEqual(expected.map(checkpoint => checkpoint.name));
		for (let index = 0; index < expected.length; index++) {
			expect(actual[index]?.scrollback).toEqual(expected[index]?.scrollback);
			expect(actual[index]?.viewport).toEqual(expected[index]?.viewport);
			expect(actual[index]?.combined).toEqual(expected[index]?.combined);
		}
	}, 60_000);
});
