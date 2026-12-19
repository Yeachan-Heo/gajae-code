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

// Runs inside a console-subsystem PowerShell child and reports its own console
// attachment, window handle, and visibility using the same kernel queries as
// CONSOLE_PROBE_SCRIPT.
const POWERSHELL_CONSOLE_PROBE = [
	"$ErrorActionPreference = 'Stop'",
	"$w = Add-Type -Namespace GjcProbe -Name Win -PassThru -MemberDefinition @'",
	'[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();',
	'[DllImport("kernel32.dll")] public static extern uint GetConsoleCP();',
	'[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
	"'@",
	"$h = $w::GetConsoleWindow()",
	'Write-Output ("handle={0} has-console={1} visible={2}" -f ([int64]$h), [int]($w::GetConsoleCP() -ne 0), [int]($h -ne [IntPtr]::Zero -and $w::IsWindowVisible($h)))',
].join("\n");

function parsePowershellConsoleProbe(stdout: string): ConsoleProbe {
	const match = /handle=(\d+)\s+has-console=(\d)\s+visible=(\d)/u.exec(stdout);
	if (!match) throw new Error(`unexpected console probe output: ${stdout}`);
	return {
		handle: Number(match[1]),
		hasConsole: match[2] === "1",
		visible: match[3] === "1",
	};
}

function grandchildHostScript(hostOutputPath: string, grandchildOutputPath: string, encodedCommand: string): string {
	return `
import { dlopen } from "bun:ffi";
import { spawn } from "node:child_process";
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
fs.writeFileSync(${JSON.stringify(hostOutputPath)}, JSON.stringify({ handle, hasConsole, visible }));

// Default Win32 creation flags (windowsHide is explicitly off, the default):
// cmd.exe is the console-subsystem shell child and powershell.exe is a
// console-subsystem grandchild spawned by cmd with default flags.
const shell = spawn("cmd.exe", ["/d", "/s", "/c", ${JSON.stringify(`powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encodedCommand}`)}], {
	stdio: ["ignore", "pipe", "ignore"],
	windowsHide: false,
});
let stdout = "";
let spawnError;
shell.stdout.on("data", chunk => {
	stdout += chunk;
});
shell.once("error", error => {
	spawnError = String(error);
});
shell.once("close", code => {
	fs.writeFileSync(${JSON.stringify(grandchildOutputPath)}, JSON.stringify({ code, stdout, error: spawnError }));
	process.exitCode = code === 0 && !spawnError ? 0 : 1;
});
`;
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
		// CREATE_NEW_CONSOLE + SW_HIDE: the host owns a real hidden console so its
		// shell children and their default-flags grandchildren inherit it. A hidden
		// console still has a non-zero window handle (unlike CREATE_NO_WINDOW),
		// but no console window is visible.
		expect(probe.hasConsole).toBe(true);
		expect(probe.handle).not.toBe(0);
		expect(probe.visible).toBe(false);
	});

	it("a default-flags console grandchild inherits the host's hidden console", async () => {
		const directory = await trackedTemp.mkdtemp(path.join(os.tmpdir(), "gjc-hidden-grandchild-"));
		const hostOutputPath = path.join(directory, "host-console.json");
		const grandchildOutputPath = path.join(directory, "grandchild.json");
		const hostScriptPath = path.join(directory, "host.ts");
		const encodedCommand = Buffer.from(POWERSHELL_CONSOLE_PROBE, "utf16le").toString("base64");
		await fs.writeFile(hostScriptPath, grandchildHostScript(hostOutputPath, grandchildOutputPath, encodedCommand));
		const child = spawnDetachedChild(process.execPath, [hostScriptPath], {
			stdio: ["ignore", "ignore", "ignore"],
			hiddenConsole: true,
		});
		const exitCode = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", code => resolve(code));
		});
		expect(exitCode).toBe(0);
		const hostProbe = JSON.parse(await fs.readFile(hostOutputPath, "utf8")) as ConsoleProbe;
		const grandchild = JSON.parse(await fs.readFile(grandchildOutputPath, "utf8")) as {
			code: number | null;
			stdout?: string;
			error?: string;
		};
		expect(grandchild.error).toBeUndefined();
		expect(grandchild.code).toBe(0);
		const grandchildProbe = parsePowershellConsoleProbe(grandchild.stdout ?? "");
		expect(hostProbe.hasConsole).toBe(true);
		expect(hostProbe.handle).not.toBe(0);
		expect(hostProbe.visible).toBe(false);
		expect(grandchildProbe.hasConsole).toBe(true);
		expect(grandchildProbe.handle).toBe(hostProbe.handle);
		expect(grandchildProbe.visible).toBe(false);
	}, 60_000);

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
