import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setKeybindings } from "@gajae-code/tui";
import { KeybindingsManager } from "../src/config/keybindings";

describe("KeybindingsManager.create", () => {
	beforeEach(() => {
		setKeybindings(KeybindingsManager.inMemory());
	});

	afterEach(() => {
		setKeybindings(KeybindingsManager.inMemory());
	});

	it("migrates legacy keybinding names on disk during create", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-keybindings-"));
		const configPath = path.join(agentDir, "keybindings.json");

		await Bun.write(
			configPath,
			`${JSON.stringify(
				{
					fork: "ctrl+f",
					selectConfirm: "enter",
					cursorUp: "ctrl+p",
					selectModelTemporary: "alt+y",
				},
				null,
				2,
			)}\n`,
		);

		try {
			const manager = KeybindingsManager.create(agentDir);
			const writtenConfig = await Bun.file(configPath).json();

			expect(manager.getKeys("app.session.fork")).toEqual(["ctrl+f"]);
			expect(manager.getKeys("tui.select.confirm")).toEqual(["enter"]);
			expect(manager.getKeys("tui.editor.cursorUp")).toEqual(["ctrl+p"]);
			expect(manager.getKeys("app.model.selectTemporary")).toEqual(["alt+y"]);
			expect(writtenConfig).toEqual({
				"app.model.selectTemporary": "alt+y",
				"app.session.fork": "ctrl+f",
				"tui.editor.cursorUp": "ctrl+p",
				"tui.select.confirm": "enter",
			});
			expect(writtenConfig).not.toHaveProperty("selectModelTemporary");
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("applies removed Hub action migrations in memory when marker lookup fails", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-keybindings-hub-marker-error-"));
		const configPath = path.join(agentDir, "keybindings.json");
		const original = `${JSON.stringify({ "app.jobs.open": "alt+j", "app.irc.sidebar.toggle": "alt+i" })}\n`;
		const originalLstat = nodeFs.lstatSync;
		const lstat = spyOn(nodeFs, "lstatSync").mockImplementation(((target: nodeFs.PathLike, ...args: never[]) => {
			if (String(target).endsWith(".migration-v1")) {
				const error = new Error("simulated marker lookup failure") as NodeJS.ErrnoException;
				error.code = "EACCES";
				throw error;
			}
			return originalLstat(target, ...args);
		}) as typeof nodeFs.lstatSync);
		try {
			await Bun.write(configPath, original);
			const manager = KeybindingsManager.create(agentDir);
			expect(manager.getKeys("app.tasks.toggle")).toEqual(["alt+j"]);
			expect(manager.getKeys("app.hub.irc.open")).toEqual(["alt+i"]);
			expect(await Bun.file(configPath).text()).toBe(original);
			await expect(fs.access(`${configPath}.migration-v1`)).rejects.toThrow();
		} finally {
			lstat.mockRestore();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("migrates removed Hub action IDs with or without the v1 marker and favors current IDs", async () => {
		for (const markerPresent of [false, true]) {
			const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-keybindings-hub-"));
			const configPath = path.join(agentDir, "keybindings.json");
			try {
				await Bun.write(
					configPath,
					`${JSON.stringify({
						"app.jobs.open": "alt+j",
						"app.irc.sidebar.toggle": "alt+i",
					})}\n`,
				);
				if (markerPresent) await Bun.write(`${configPath}.migration-v1`, "v1\n");
				const manager = KeybindingsManager.create(agentDir);
				expect(manager.getKeys("app.tasks.toggle")).toEqual(["alt+j"]);
				expect(manager.getKeys("app.hub.irc.open")).toEqual(["alt+i"]);
				if (!markerPresent) {
					const written = await Bun.file(configPath).json();
					expect(written).toEqual({ "app.tasks.toggle": "alt+j", "app.hub.irc.open": "alt+i" });
				}
			} finally {
				await fs.rm(agentDir, { recursive: true, force: true });
			}
		}

		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-keybindings-hub-precedence-"));
		const configPath = path.join(agentDir, "keybindings.json");
		try {
			await Bun.write(
				configPath,
				`${JSON.stringify({
					"app.tasks.toggle": "alt+t",
					"app.jobs.open": "alt+j",
					"app.hub.irc.open": "ctrl+i",
					"app.irc.sidebar.toggle": "alt+i",
				})}\n`,
			);
			const manager = KeybindingsManager.create(agentDir);
			expect(manager.getKeys("app.tasks.toggle")).toEqual(["alt+t"]);
			expect(manager.getKeys("app.hub.irc.open")).toEqual(["ctrl+i"]);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
});
