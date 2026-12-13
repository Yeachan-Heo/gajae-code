import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

describe.skipIf(process.platform === "win32")("Unix terminal writer", () => {
	it("loads the native writer on first TTY write and flushes ordered UTF-8 bytes on exit", () => {
		const terminalUrl = pathToFileURL(path.join(import.meta.dir, "../src/terminal.ts")).href;
		const frames = ["frame-1\r\n\x1b[31m한글𠀀é\uD800", "\x1b[0mframe-2\r\n"];
		const payload = frames.join("");
		const script = `
const terminalUrl = ${JSON.stringify(terminalUrl)};
const nativePaths = () => Object.keys(require.cache).filter(file => file.includes("/packages/natives/native/"));
await import(terminalUrl);
if (nativePaths().length !== 0) throw new Error("native addon loaded while importing the terminal");
Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
const { ProcessTerminal } = await import(terminalUrl);
const terminal = new ProcessTerminal();
for (const frame of ${JSON.stringify(frames)}) terminal.write(frame);
if (nativePaths().length === 0) throw new Error("first terminal write did not load the native writer");
process.exit(0);
`;
		const env: Record<string, string> = { ...process.env } as Record<string, string>;
		delete env.BUN_ENV;
		delete env.NODE_ENV;
		delete env.GJC_TUI_WRITE_LOG;
		delete env.PI_TUI_WRITE_LOG;
		const reference = Bun.spawnSync({
			cmd: [
				process.execPath,
				"--eval",
				`for (const frame of ${JSON.stringify(frames)}) process.stdout.write(frame);`,
			],
			env,
			stderr: "pipe",
			stdout: "pipe",
		});
		expect(reference.exitCode, reference.stderr.toString()).toBe(0);
		const result = Bun.spawnSync({
			cmd: [process.execPath, "--eval", script],
			env,
			stderr: "pipe",
			stdout: "pipe",
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(result.stdout).toEqual(reference.stdout);
		expect(result.stdout).toEqual(Buffer.from(payload, "utf8"));
	});

	it("suppresses decorative animation ticks while the Unix native writer queue is congested", () => {
		const writerUrl = pathToFileURL(path.join(import.meta.dir, "../src/terminal-writer.ts")).href;
		const schedulerUrl = pathToFileURL(path.join(import.meta.dir, "../src/animation-scheduler.ts")).href;
		const script = `
let pendingBytes = 0;
let nativeLoaded = false;
Bun.plugin({
	setup(build) {
		build.module("@gajae-code/natives", () => {
			nativeLoaded = true;
			return {
				exports: {
					TtyWriter: class StubTtyWriter {
						write() { return pendingBytes; }
						pending() { return pendingBytes; }
						get dead() { return false; }
						flushSync() { return true; }
						stop() {}
					},
				},
				loader: "object",
			};
		});
	},
});
const { registerAnimationCallback, __animationSchedulerTestHooks } = await import(${JSON.stringify(schedulerUrl)});
const { writeTerminalOutput, terminalWriterPendingBytes } = await import(${JSON.stringify(writerUrl)});
const loadedBeforeFirstWrite = nativeLoaded;
const pendingBeforeFirstWrite = terminalWriterPendingBytes();

// Initialize the Unix native writer on first write and simulate a stalled PTY
// backlog while process.stdout.writableLength stays 0.
const threshold = __animationSchedulerTestHooks.getCongestionThresholdBytes();
pendingBytes = threshold + 16 * 1024;
writeTerminalOutput("burst");
const loadedAfterFirstWrite = nativeLoaded;
const pendingWhileCongested = terminalWriterPendingBytes();
const stdoutWritableLength = process.stdout.writableLength;

let ticksDuringCongestion = 0;
let ticksAfterDrain = 0;
let drained = false;
const reg = registerAnimationCallback(() => {
	if (drained) ticksAfterDrain += 1;
	else ticksDuringCongestion += 1;
}, 16);

for (let i = 0; i < 6; i += 1) await Bun.sleep(20);
const skippedDuringCongestion = __animationSchedulerTestHooks.getSkippedTickCount();

pendingBytes = 0;
drained = true;
const pendingAfterDrain = terminalWriterPendingBytes();
for (let i = 0; i < 5; i += 1) await Bun.sleep(20);
reg.unregister();

console.error(JSON.stringify({
	loadedBeforeFirstWrite,
	pendingBeforeFirstWrite,
	loadedAfterFirstWrite,
	pendingWhileCongested,
	stdoutWritableLength,
	ticksDuringCongestion,
	skippedDuringCongestion,
	pendingAfterDrain,
	ticksAfterDrain,
}));
process.exit(0);
`;
		const env: Record<string, string> = { ...process.env } as Record<string, string>;
		delete env.BUN_ENV;
		delete env.NODE_ENV;
		delete env.GJC_TUI_WRITE_LOG;
		delete env.PI_TUI_WRITE_LOG;
		const result = Bun.spawnSync({
			cmd: [process.execPath, "--eval", script],
			env,
			stderr: "pipe",
			stdout: "pipe",
		});
		const stderr = result.stderr.toString();
		expect(result.exitCode, stderr).toBe(0);
		const report = JSON.parse(stderr.trim().split("\n").at(-1) ?? "null") as {
			loadedBeforeFirstWrite: boolean;
			pendingBeforeFirstWrite: number;
			loadedAfterFirstWrite: boolean;
			pendingWhileCongested: number;
			stdoutWritableLength: number;
			ticksDuringCongestion: number;
			skippedDuringCongestion: number;
			pendingAfterDrain: number;
			ticksAfterDrain: number;
		};
		expect(report.loadedBeforeFirstWrite).toBe(false);
		expect(report.pendingBeforeFirstWrite).toBe(0);
		expect(report.loadedAfterFirstWrite).toBe(true);
		expect(report.pendingWhileCongested).toBeGreaterThan(64 * 1024);
		expect(report.stdoutWritableLength).toBe(0);
		expect(report.ticksDuringCongestion).toBe(0);
		expect(report.skippedDuringCongestion).toBeGreaterThanOrEqual(4);
		expect(report.pendingAfterDrain).toBe(0);
		expect(report.ticksAfterDrain).toBeGreaterThanOrEqual(3);
	});
});

describe("Windows console code page restore (#7760)", () => {
	it("re-asserts the console code pages before every frame on Windows only", () => {
		// The native module is replaced inside a child process only, so no other
		// test in this process can observe the stub.
		const writerUrl = pathToFileURL(path.join(import.meta.dir, "../src/terminal-writer.ts")).href;
		const script = `
const calls = [];
Bun.plugin({
	setup(build) {
		build.module("@gajae-code/natives", () => ({
			exports: { restoreConsoleCodePagesForRender: () => calls.push("restore") },
			loader: "object",
		}));
	},
});
process.stdout.write = data => {
	calls.push("write:" + data);
	return true;
};
const { writeTerminalOutput } = await import(${JSON.stringify(writerUrl)});
const platform = Object.getOwnPropertyDescriptor(process, "platform");
Object.defineProperty(process, "platform", { ...platform, value: "win32" });
writeTerminalOutput("frame-1");
writeTerminalOutput("frame-2");
Object.defineProperty(process, "platform", { ...platform, value: "linux" });
writeTerminalOutput("frame-3");
Object.defineProperty(process, "platform", platform);
console.error(JSON.stringify(calls));
`;
		const result = Bun.spawnSync({
			cmd: [process.execPath, "--eval", script],
			env: { ...process.env, NODE_ENV: "test" },
			stderr: "pipe",
			stdout: "pipe",
		});
		const stderr = result.stderr.toString();
		expect(result.exitCode, stderr).toBe(0);
		expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? "null")).toEqual([
			"restore",
			"write:frame-1",
			"restore",
			"write:frame-2",
			"write:frame-3",
		]);
	});
});
