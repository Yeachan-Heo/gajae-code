import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnDetachedChild } from "../src/utils/detached-spawn";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const isWindows = process.platform === "win32";
const trackedTemp = trackTempDirs();

const CONSOLE_PROBE_SCRIPT = (outputPath: string): string => `
import { dlopen } from "bun:ffi";
import * as fs from "node:fs";

const kernel32 = dlopen("kernel32.dll", {
	GetConsoleWindow: { args: [], returns: "ptr" },
	GetConsoleCP: { args: [], returns: "u32" },
});
const user32 = dlopen("user32.dll", {
	IsWindowVisible: { args: ["ptr"], returns: "bool" },
});
const handle = Number(kernel32.symbols.GetConsoleWindow());
const hasConsole = kernel32.symbols.GetConsoleCP() !== 0;
const visible = handle !== 0 && Boolean(user32.symbols.IsWindowVisible(handle));
fs.writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify({ handle, hasConsole, visible }));
`;

interface ConsoleProbe {
	handle: number;
	hasConsole: boolean;
	visible: boolean;
}

async function probeHostConsole(hiddenConsole: boolean): Promise<ConsoleProbe> {
	const directory = await trackedTemp.mkdtemp(path.join(os.tmpdir(), "gjc-detached-spawn-windows-"));
	const outputPath = path.join(directory, "console.json");
	const child = spawnDetachedChild(process.execPath, ["-e", CONSOLE_PROBE_SCRIPT(outputPath)], {
		stdio: ["ignore", "ignore", "ignore"],
		hiddenConsole,
	});
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", code => {
			if (code === 0) resolve();
			else reject(new Error(`console probe exited with ${code ?? "no code"}`));
		});
	});
	return JSON.parse(await fs.readFile(outputPath, "utf8")) as ConsoleProbe;
}

describe.skipIf(!isWindows)("Windows detached-spawn console ownership", () => {
	it("a hiddenConsole host owns a hidden console", async () => {
		const probe = await probeHostConsole(true);
		// CREATE_NO_WINDOW: the host owns a headless console (so its shell children
		// inherit one) but no console window exists or is visible.
		expect(probe.hasConsole).toBe(true);
		expect(probe.handle).toBe(0);
		expect(probe.visible).toBe(false);
	});

	it("a detached host has no console", async () => {
		const probe = await probeHostConsole(false);
		expect(probe.hasConsole).toBe(false);
		expect(probe.handle).toBe(0);
		expect(probe.visible).toBe(false);
	});
});
