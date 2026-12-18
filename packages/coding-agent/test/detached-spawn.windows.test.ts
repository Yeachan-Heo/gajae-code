import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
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
		// inherit one) but no console window is visible. GetConsoleWindow may
		// return a handle even when the window is hidden, so only visibility is
		// part of the contract here.
		expect(probe.hasConsole).toBe(true);
		expect(probe.visible).toBe(false);
	});

	it("a detached host has no console", async () => {
		const probe = await probeHostConsole(false);
		expect(probe.hasConsole).toBe(false);
		expect(probe.handle).toBe(0);
		expect(probe.visible).toBe(false);
	});

	it("a hiddenConsole host survives its spawning process exiting", async () => {
		const directory = await trackedTemp.mkdtemp(path.join(os.tmpdir(), "gjc-hidden-survival-"));
		const hostScriptPath = path.join(directory, "host.ts");
		const hostPidPath = path.join(directory, "host.pid");
		const markerPath = path.join(directory, "host.marker");
		const intermediatePath = path.join(directory, "intermediate.ts");
		const detachedSpawnUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/utils/detached-spawn.ts")).href;
		await fs.writeFile(
			hostScriptPath,
			`import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(hostPidPath)}, String(process.pid));
setTimeout(() => {
	fs.writeFileSync(${JSON.stringify(markerPath)}, "alive");
	process.exit(0);
}, 700);
`,
		);
		await fs.writeFile(
			intermediatePath,
			`import { spawnDetachedChild } from ${JSON.stringify(detachedSpawnUrl)};
// Give the intermediate its own Bun kill-on-close job before the host starts.
const warm = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdio: ["ignore", "ignore", "ignore"] });
await warm.exited;
const child = spawnDetachedChild(process.execPath, [${JSON.stringify(hostScriptPath)}], {
	stdio: ["ignore", "ignore", "ignore"],
	hiddenConsole: true,
});
child.once("spawn", () => process.exit(0));
child.once("error", error => {
	console.error(error);
	process.exit(2);
});
`,
		);
		const intermediate = Bun.spawn([process.execPath, intermediatePath], {
			stdio: ["ignore", "ignore", "ignore"],
		});
		try {
			expect(await intermediate.exited).toBe(0);
			const deadline = Date.now() + 10_000;
			let marker: string | undefined;
			while (Date.now() < deadline) {
				marker = await fs.readFile(markerPath, "utf8").catch(() => undefined);
				if (marker === "alive") break;
				await Bun.sleep(50);
			}
			expect(marker).toBe("alive");
		} finally {
			const pidText = await fs.readFile(hostPidPath, "utf8").catch(() => undefined);
			if (pidText) {
				try {
					process.kill(Number(pidText), "SIGKILL");
				} catch {}
			}
		}
	}, 15_000);
});
