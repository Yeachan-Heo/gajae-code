import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
// Resolve the host addon before the Windows console tests override process.platform.
import "@gajae-code/natives";
import { __setReassertRawTtyForTests, ProcessTerminal } from "@gajae-code/tui/terminal";

const stdinIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
const processPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const stdinSetRawModeDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "setRawMode");
const originalWslDistroName = Bun.env.WSL_DISTRO_NAME;
const originalWslInterop = Bun.env.WSL_INTEROP;
const originalDisableOsc11Poll = Bun.env.GJC_TUI_DISABLE_OSC11_POLL;

function restoreProperty(target: object, key: string, descriptor: PropertyDescriptor | undefined): void {
	if (descriptor) {
		Object.defineProperty(target, key, descriptor);
		return;
	}
	delete (target as Record<string, unknown>)[key];
}

function restoreEnv(key: string, original: string | undefined): void {
	if (original === undefined) {
		delete Bun.env[key];
		return;
	}
	Bun.env[key] = original;
}

describe("ProcessTerminal OSC 11 appearance detection", () => {
	beforeEach(() => {
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdin, "setRawMode", { value: vi.fn(), configurable: true });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		restoreProperty(process.stdin, "isTTY", stdinIsTtyDescriptor);
		restoreProperty(process.stdout, "isTTY", stdoutIsTtyDescriptor);
		restoreProperty(process.stdin, "setRawMode", stdinSetRawModeDescriptor);
		restoreProperty(process, "platform", processPlatformDescriptor);
		restoreEnv("WSL_INTEROP", originalWslInterop);
		restoreEnv("WSL_DISTRO_NAME", originalWslDistroName);
		restoreEnv("GJC_TUI_DISABLE_OSC11_POLL", originalDisableOsc11Poll);
	});

	function setupTerminal() {
		const writes: string[] = [];
		const received: string[] = [];
		vi.spyOn(process, "kill").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
			writes.push(typeof chunk === "string" ? chunk : chunk.toString());
			return true;
		});

		const terminal = new ProcessTerminal();
		terminal.start(
			data => received.push(data),
			() => {},
		);

		const queryCount = () => writes.filter(w => w === "\x1b]11;?\x07").length;
		const sentinelCount = () => writes.filter(w => w === "\x1b[c").length;

		return { terminal, writes, received, queryCount, sentinelCount };
	}

	it("swallows the DA1 sentinel even when the OSC 11 reply arrives first", () => {
		const { terminal, writes, received } = setupTerminal();

		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		process.stdin.emit("data", "\x1b[?1;2c");

		expect(received).toEqual([]);
		expect(writes).toContain("\x1b]11;?\x07");
		expect(writes).toContain("\x1b[c");

		terminal.stop();
	});

	it("queues overlapping OSC 11 queries until the in-flight DA1 sentinel is consumed", () => {
		vi.useFakeTimers();
		const { terminal, queryCount, sentinelCount } = setupTerminal();

		expect(queryCount()).toBe(1);
		expect(sentinelCount()).toBe(1);

		process.stdin.emit("data", "\x1b[?997;1n");
		vi.advanceTimersByTime(100);

		expect(queryCount()).toBe(1);
		expect(sentinelCount()).toBe(1);

		process.stdin.emit("data", "\x1b[?1;2c");

		expect(queryCount()).toBe(2);
		expect(sentinelCount()).toBe(2);

		terminal.stop();
	});

	it("OSC 11 updates terminal.appearance and fires callbacks with dedup", () => {
		const { terminal } = setupTerminal();
		const appearances: string[] = [];
		terminal.onAppearanceChange(a => appearances.push(a));

		// Send dark background response + DA1
		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
		process.stdin.emit("data", "\x1b[?1;2c");

		expect(terminal.appearance).toBe("dark");
		expect(appearances).toEqual(["dark"]);

		// Send same color again — callback should NOT fire again
		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
		process.stdin.emit("data", "\x1b[?1;2c");

		expect(appearances).toEqual(["dark"]);

		terminal.stop();
	});

	it("2-digit hex OSC 11 response is correctly normalized", () => {
		const { terminal } = setupTerminal();

		// Send dark 2-digit response + DA1
		process.stdin.emit("data", "\x1b]11;rgb:1a/1a/1a\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
		expect(terminal.appearance).toBe("dark");

		terminal.stop();
	});

	it("2-digit hex light background is detected correctly", () => {
		const { terminal } = setupTerminal();

		process.stdin.emit("data", "\x1b]11;rgb:ff/ff/ff\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
		expect(terminal.appearance).toBe("light");

		terminal.stop();
	});

	it("Mode 2031 debounce: multiple notifications coalesce into one re-query", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();

		// Complete the initial OSC 11 + DA1 cycle
		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		process.stdin.emit("data", "\x1b[?1;2c");

		const baseline = queryCount();

		// Send 3 rapid Mode 2031 notifications
		process.stdin.emit("data", "\x1b[?997;1n");
		process.stdin.emit("data", "\x1b[?997;1n");
		process.stdin.emit("data", "\x1b[?997;1n");

		// Advance past debounce
		vi.advanceTimersByTime(100);

		// Only one additional query should have been sent (debounced)
		expect(queryCount()).toBe(baseline + 1);

		terminal.stop();
	});

	it("poll timer self-disables when Mode 2031 fires outside WSL", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();

		// Complete initial OSC 11 + DA1 cycle
		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		process.stdin.emit("data", "\x1b[?1;2c");

		const afterInitial = queryCount();

		// Advance 2s — poll should fire and send another query
		vi.advanceTimersByTime(2000);
		expect(queryCount()).toBe(afterInitial + 1);

		// Complete poll's OSC 11 + DA1
		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
		// Send Mode 2031 notification — this activates push mode and stops polling
		process.stdin.emit("data", "\x1b[?997;1n");
		vi.advanceTimersByTime(100);

		// Complete Mode 2031's re-query
		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
		process.stdin.emit("data", "\x1b[?1;2c");

		const afterMode2031 = queryCount();

		// Advance 4s — no additional poll queries should fire
		vi.advanceTimersByTime(4000);
		expect(queryCount()).toBe(afterMode2031);

		terminal.stop();
	});

	it("does not start the OSC 11 poll timer under WSL", () => {
		vi.useFakeTimers();
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		Bun.env.WSL_INTEROP = "/run/WSL/1_interop";
		const { terminal, queryCount } = setupTerminal();

		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
		const afterInitial = queryCount();

		vi.advanceTimersByTime(4000);

		expect(queryCount()).toBe(afterInitial);

		terminal.stop();
	});

	it("skips poll ticks while appearance polling is disabled and resumes when re-enabled", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();
		try {
			process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
			process.stdin.emit("data", "\x1b[?1;2c");
			const afterInitial = queryCount();

			terminal.setAppearancePolling(false);
			vi.advanceTimersByTime(4000);
			expect(queryCount()).toBe(afterInitial);

			terminal.setAppearancePolling(true);
			vi.advanceTimersByTime(2000);
			expect(queryCount()).toBe(afterInitial + 1);
		} finally {
			terminal.stop();
		}
	});

	it("keeps appearance polling disabled across a stop()/start() cycle", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();
		try {
			terminal.setAppearancePolling(false);
			terminal.stop();
			terminal.start(
				() => {},
				() => {},
			);

			process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
			process.stdin.emit("data", "\x1b[?1;2c");
			const afterRestart = queryCount();
			vi.advanceTimersByTime(4000);
			expect(queryCount()).toBe(afterRestart);
		} finally {
			terminal.stop();
		}
	});

	it("a new start() cycle polls again after Mode 2031 retired the previous one", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();
		try {
			process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
			process.stdin.emit("data", "\x1b[?1;2c");
			process.stdin.emit("data", "\x1b[?997;1n");
			vi.advanceTimersByTime(100);
			process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
			process.stdin.emit("data", "\x1b[?1;2c");
			const retired = queryCount();
			vi.advanceTimersByTime(4000);
			expect(queryCount()).toBe(retired);

			terminal.stop();
			terminal.start(
				() => {},
				() => {},
			);
			process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
			process.stdin.emit("data", "\x1b[?1;2c");
			const restarted = queryCount();
			expect(restarted).toBe(retired + 1);
			vi.advanceTimersByTime(2000);
			expect(queryCount()).toBe(restarted + 1);
		} finally {
			terminal.stop();
		}
	});

	it("GJC_TUI_DISABLE_OSC11_POLL keeps only the startup query even when polling is requested", () => {
		vi.useFakeTimers();
		Bun.env.GJC_TUI_DISABLE_OSC11_POLL = "1";
		const { terminal, queryCount } = setupTerminal();
		try {
			process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
			process.stdin.emit("data", "\x1b[?1;2c");
			expect(queryCount()).toBe(1);

			terminal.setAppearancePolling(true);
			vi.advanceTimersByTime(4000);
			expect(queryCount()).toBe(1);
		} finally {
			terminal.stop();
		}
	});

	it("partial OSC 11 buffer does not swallow unrelated input", () => {
		vi.useFakeTimers();
		const { terminal, received } = setupTerminal();

		// Send a partial OSC 11 start (no terminator)
		process.stdin.emit("data", "\x1b]11;rgb:ff");
		// Flush StdinBuffer timeout so the partial sequence is emitted
		vi.advanceTimersByTime(50);

		// Send an unrelated escape sequence (up arrow)
		process.stdin.emit("data", "\x1b[A");
		vi.advanceTimersByTime(50);

		// The up arrow must be forwarded to the input handler
		expect(received).toContain("\x1b[A");

		terminal.stop();
	});

	it("DA1 from old query does not cancel new queued query", () => {
		vi.useFakeTimers();
		const { terminal, queryCount, sentinelCount } = setupTerminal();
		const appearances: string[] = [];
		terminal.onAppearanceChange(a => appearances.push(a));

		// Step 1: initial query was sent on start
		expect(queryCount()).toBe(1);
		expect(sentinelCount()).toBe(1);

		// Step 2: Mode 2031 notification arrives — queues re-query since initial is pending
		process.stdin.emit("data", "\x1b[?997;1n");

		// Step 3: Complete initial OSC 11 response (light)
		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");

		// Advance past debounce timer
		vi.advanceTimersByTime(100);

		// Step 4: Complete initial DA1 — should start queued query
		process.stdin.emit("data", "\x1b[?1;2c");

		expect(queryCount()).toBe(2);
		expect(sentinelCount()).toBe(2);

		// Step 5: Complete 2nd OSC 11 response with a different color (dark)
		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");

		// Step 6: Complete 2nd DA1
		process.stdin.emit("data", "\x1b[?1;2c");

		// Step 7: Verify appearance changed and callback fired
		expect(terminal.appearance).toBe("dark");
		expect(appearances).toContain("light");
		expect(appearances).toContain("dark");
		expect(appearances.length).toBe(2);

		terminal.stop();
	});

	it("reassembles a DA1 response split across stdin reads without leaking to input (#1238)", () => {
		vi.useFakeTimers();
		const { terminal, received } = setupTerminal();

		// OSC 11 completes normally.
		process.stdin.emit("data", "\x1b]11;rgb:1c1c/1c1c/1c1c\x07");

		// DA1 reply arrives split: the prefix appears as one event and then the StdinBuffer
		// flush timeout (10ms) elapses before the rest of the response is delivered.
		// xterm-style "VT420 with extensions" response: \x1b[?62;6;7;14;...;52c
		process.stdin.emit("data", "\x1b[?62");
		vi.advanceTimersByTime(50);
		process.stdin.emit("data", ";6;7;14;21;22;23;24;28;32;42;52c");

		expect(received).toEqual([]);
		expect(terminal.appearance).toBe("dark");

		terminal.stop();
	});

	it("reassembles a DA1 response delivered byte-by-byte", () => {
		vi.useFakeTimers();
		const { terminal, received } = setupTerminal();

		process.stdin.emit("data", "\x1b]11;rgb:1c1c/1c1c/1c1c\x07");
		process.stdin.emit("data", "\x1b[?62");
		vi.advanceTimersByTime(50);
		for (const ch of ";6;7;14;21;22;23;24;28;32;42;52c") {
			process.stdin.emit("data", ch);
		}

		expect(received).toEqual([]);
		expect(terminal.appearance).toBe("dark");

		terminal.stop();
	});

	it("abandons private CSI reassembly when a new escape arrives mid-stream", () => {
		vi.useFakeTimers();
		const { terminal, received } = setupTerminal();

		// Start a partial DA1, then a fresh CSI (up arrow) interrupts before the terminator.
		process.stdin.emit("data", "\x1b[?62");
		vi.advanceTimersByTime(50);
		process.stdin.emit("data", "\x1b[A");
		vi.advanceTimersByTime(50);

		// Up arrow must reach the input handler; probe noise must not.
		expect(received).toContain("\x1b[A");
		expect(received.some(seq => seq.includes("?62"))).toBe(false);

		terminal.stop();
	});
	it("stops polling after DA1 proves OSC 11 unsupported", () => {
		vi.useFakeTimers();
		const { terminal, received, queryCount } = setupTerminal();

		process.stdin.emit("data", "\x1b[?1;2c");
		process.stdin.emit("data", "x");
		vi.advanceTimersByTime(6000);

		expect(queryCount()).toBe(1);
		expect(received).toContain("x");
		terminal.stop();
	});
	it("stops a periodic query after negative DA1", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();

		vi.advanceTimersByTime(2000);
		expect(queryCount()).toBe(2);

		process.stdin.emit("data", "\x1b[?1;2c");
		vi.advanceTimersByTime(6000);

		expect(queryCount()).toBe(2);
		terminal.stop();
	});

	it("promotes queued Mode 2031 over a periodic poll before delayed DA1", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();

		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		vi.advanceTimersByTime(2000);
		expect(queryCount()).toBe(1);

		process.stdin.emit("data", "\x1b[?997;1n");
		vi.advanceTimersByTime(100);
		process.stdin.emit("data", "\x1b[?1;2c");

		expect(queryCount()).toBe(2);
		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
		expect(terminal.appearance).toBe("dark");

		vi.advanceTimersByTime(6000);
		expect(queryCount()).toBe(2);
		terminal.stop();
	});

	it("preserves exactly one queued Mode 2031 query after negative DA1", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();

		process.stdin.emit("data", "\x1b[?997;1n");
		vi.advanceTimersByTime(100);
		process.stdin.emit("data", "\x1b[?1;2c");

		expect(queryCount()).toBe(2);
		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
		expect(terminal.appearance).toBe("dark");

		vi.advanceTimersByTime(6000);
		expect(queryCount()).toBe(2);
		terminal.stop();
	});

	it("keeps one queued follow-up when positive OSC arrives before delayed DA1", () => {
		vi.useFakeTimers();
		const { terminal, queryCount } = setupTerminal();

		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		vi.advanceTimersByTime(2000);
		expect(queryCount()).toBe(1);

		process.stdin.emit("data", "\x1b[?1;2c");
		expect(queryCount()).toBe(2);

		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
		expect(terminal.appearance).toBe("dark");
		terminal.stop();
	});

	it("swallows a late OSC reply after negative DA1 without reviving polling", () => {
		vi.useFakeTimers();
		const { terminal, received, queryCount } = setupTerminal();
		const appearances: string[] = [];
		terminal.onAppearanceChange(appearance => appearances.push(appearance));

		process.stdin.emit("data", "\x1b[?1;2c");
		process.stdin.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x07");
		vi.advanceTimersByTime(6000);

		expect(queryCount()).toBe(1);
		expect(appearances).toEqual([]);
		expect(terminal.appearance).toBeUndefined();
		expect(received).toEqual([]);
		terminal.stop();
	});
	it("recovers one queued Mode 2031 query after the watchdog expires", () => {
		vi.useFakeTimers();
		const { terminal, received, queryCount } = setupTerminal();

		process.stdin.emit("data", "\x1b[?997;1n");
		vi.advanceTimersByTime(100);
		vi.advanceTimersByTime(1000);

		expect(queryCount()).toBe(2);
		process.stdin.emit("data", "x");
		expect(received).toContain("x");

		process.stdin.emit("data", "\x1b[?1;2c");
		vi.advanceTimersByTime(6000);
		expect(queryCount()).toBe(2);
		terminal.stop();
	});
});

describe("ProcessTerminal raw-Buffer stdin (issue #454)", () => {
	beforeEach(() => {
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdin, "setRawMode", { value: vi.fn(), configurable: true });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		restoreProperty(process.stdin, "isTTY", stdinIsTtyDescriptor);
		restoreProperty(process.stdout, "isTTY", stdoutIsTtyDescriptor);
		restoreProperty(process.stdin, "setRawMode", stdinSetRawModeDescriptor);
		restoreProperty(process, "platform", processPlatformDescriptor);
		restoreEnv("WSL_INTEROP", originalWslInterop);
		restoreEnv("WSL_DISTRO_NAME", originalWslDistroName);
	});

	function setupTerminal() {
		const received: string[] = [];
		vi.spyOn(process, "kill").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		const setEncodingSpy = vi.spyOn(process.stdin, "setEncoding").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);

		const terminal = new ProcessTerminal();
		terminal.start(
			data => received.push(data),
			() => {},
		);

		return { terminal, received, setEncodingSpy };
	}

	it("does not call setEncoding('utf8') on start", () => {
		const { terminal, setEncodingSpy } = setupTerminal();
		expect(setEncodingSpy).not.toHaveBeenCalled();
		terminal.stop();
	});

	it("delivers a Korean bracketed paste split mid-syllable from raw Buffers unchanged", () => {
		const { terminal, received } = setupTerminal();

		const content = "화면 기록";
		const full = Buffer.from(`\x1b[200~${content}\x1b[201~`, "utf8");
		const markerStart = Buffer.byteLength("\x1b[200~", "utf8");
		// Split inside the first Korean syllable and inside the end marker.
		process.stdin.emit("data", full.subarray(0, markerStart + 2));
		process.stdin.emit("data", full.subarray(markerStart + 2, full.length - 3));
		process.stdin.emit("data", full.subarray(full.length - 3));

		// Terminal re-wraps decoded paste content in bracketed markers.
		expect(received).toContain(`\x1b[200~${content}\x1b[201~`);
		expect(received.join("")).not.toContain("\uFFFD");

		terminal.stop();
	});

	it("decodes Buffer-emitted OSC 11 + DA1 protocol responses without leaking to input", () => {
		const { terminal, received } = setupTerminal();

		process.stdin.emit("data", Buffer.from("\x1b]11;rgb:0000/0000/0000\x07", "utf8"));
		process.stdin.emit("data", Buffer.from("\x1b[?1;2c", "utf8"));

		expect(terminal.appearance).toBe("dark");
		expect(received).toEqual([]);

		terminal.stop();
	});
});

describe("ProcessTerminal probe writes and cooked-mode tty", () => {
	const stdinIsRawDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isRaw");

	beforeEach(() => {
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		__setReassertRawTtyForTests(undefined);
		restoreProperty(process.stdin, "isTTY", stdinIsTtyDescriptor);
		restoreProperty(process.stdout, "isTTY", stdoutIsTtyDescriptor);
		restoreProperty(process.stdin, "isRaw", stdinIsRawDescriptor);
		restoreProperty(process.stdin, "setRawMode", stdinSetRawModeDescriptor);
		restoreProperty(process, "platform", processPlatformDescriptor);
		restoreEnv("WSL_INTEROP", originalWslInterop);
		restoreEnv("WSL_DISTRO_NAME", originalWslDistroName);
	});

	/**
	 * Models a real tty whose kernel mode can diverge from the stream's cached
	 * isRaw flag. `events` records every kernel mode transition and every probe
	 * write in order, so tests can see what mode the tty was in when a probe went out.
	 */
	function setupTerminal() {
		let cachedRaw = false;
		let kernelRaw = false;
		let runtimeRequestedRaw = false;
		const rawModeCalls: boolean[] = [];
		const writes: string[] = [];
		const events: string[] = [];
		const reassertRawTtyMock = vi.fn((fd: number) => {
			expect(fd).toBe(process.stdin.fd);
			if (kernelRaw) return false;
			kernelRaw = true;
			events.push("kernel:raw");
			return true;
		});
		__setReassertRawTtyForTests(reassertRawTtyMock);
		Object.defineProperty(process.stdin, "isRaw", {
			get: () => cachedRaw,
			set: value => (cachedRaw = value),
			configurable: true,
		});
		const setRawModeMock = vi.fn((value: boolean) => {
			rawModeCalls.push(value);
			// Match Node/Bun: the runtime no-ops repeated requests using internal
			// state that does not observe direct termios changes or isRaw assignment.
			if (runtimeRequestedRaw === value) return process.stdin;
			runtimeRequestedRaw = value;
			cachedRaw = value;
			kernelRaw = value;
			events.push(value ? "kernel:raw" : "kernel:cooked");
			return process.stdin;
		});
		Object.defineProperty(process.stdin, "setRawMode", {
			value: setRawModeMock,
			configurable: true,
		});
		vi.spyOn(process, "kill").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
			const data = typeof chunk === "string" ? chunk : chunk.toString();
			writes.push(data);
			if (data === "\x1b]11;?\x07") events.push("probe:osc11");
			return true;
		});

		const terminal = new ProcessTerminal();
		terminal.start(
			() => {},
			() => {},
		);

		const queryCount = () => writes.filter(w => w === "\x1b]11;?\x07").length;
		return {
			terminal,
			writes,
			events,
			queryCount,
			rawModeCalls,
			setRawModeMock,
			reassertRawTtyMock,
			isKernelRaw: () => kernelRaw,
			// A child changes termios directly: neither isRaw nor the runtime's
			// last requested mode observes it.
			setKernelCooked: () => {
				kernelRaw = false;
				events.push("kernel:cooked-by-child");
			},
		};
	}

	/** Completes the in-flight OSC 11 cycle so the next poll tick issues a new query. */
	function answerProbe(): void {
		process.stdin.emit("data", "\x1b]11;rgb:0000/0000/0000\x07");
		process.stdin.emit("data", "\x1b[?1;2c");
	}

	it("re-asserts raw mode when child termios changes leave isRaw stale", () => {
		vi.useFakeTimers();
		const { terminal, queryCount, setKernelCooked, isKernelRaw } = setupTerminal();
		const baseline = queryCount();
		expect(isKernelRaw()).toBe(true);

		// A foreground child changes the kernel termios directly. Node/Bun's
		// process.stdin.isRaw cache remains true, so consulting it cannot detect this.
		setKernelCooked();

		vi.advanceTimersByTime(2000);

		expect(queryCount()).toBe(baseline + 1);
		expect(isKernelRaw()).toBe(true);

		terminal.stop();
	});

	it("keeps re-asserting across repeated poll ticks", () => {
		vi.useFakeTimers();
		const { terminal, setKernelCooked, isKernelRaw } = setupTerminal();

		for (let tick = 0; tick < 3; tick++) {
			setKernelCooked();
			vi.advanceTimersByTime(2000);
			expect(isKernelRaw()).toBe(true);
			answerProbe();
		}

		terminal.stop();
	});

	it("never passes the tty through cooked mode around a probe", () => {
		vi.useFakeTimers();
		const { terminal, events, rawModeCalls, reassertRawTtyMock } = setupTerminal();
		const afterStart = rawModeCalls.length;
		answerProbe();
		const eventsBefore = events.length;
		reassertRawTtyMock.mockClear();

		// Healthy tty: the poll re-checks the live termios, changes nothing, and
		// never asks the runtime for cooked mode (#7373).
		vi.advanceTimersByTime(2000);

		expect(reassertRawTtyMock).toHaveBeenCalledTimes(1);
		expect(rawModeCalls.slice(afterStart)).toEqual([]);
		expect(events.slice(eventsBefore)).toEqual(["probe:osc11"]);

		terminal.stop();
	});

	it("restores raw mode before the probe is written after a child left the tty cooked", () => {
		vi.useFakeTimers();
		const { terminal, events, setKernelCooked } = setupTerminal();
		answerProbe();
		const eventsBefore = events.length;

		setKernelCooked();
		vi.advanceTimersByTime(2000);

		expect(events.slice(eventsBefore)).toEqual(["kernel:cooked-by-child", "kernel:raw", "probe:osc11"]);

		terminal.stop();
	});

	it("reads the resized Windows console before the first resumed paint", () => {
		vi.useFakeTimers();
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		const { terminal } = setupTerminal();
		terminal.stop();
		const windowSize = Object.getOwnPropertyDescriptor(process.stdout, "getWindowSize");
		const refresh = Object.getOwnPropertyDescriptor(process.stdout, "_refreshSize");
		let cached = [80, 24];
		try {
			Object.defineProperty(process.stdout, "getWindowSize", { configurable: true, value: () => cached });
			Object.defineProperty(process.stdout, "_refreshSize", {
				configurable: true,
				value: () => {
					cached = [40, 18];
				},
			});
			terminal.start(
				() => {},
				() => {},
			);
			expect([terminal.columns, terminal.rows]).toEqual([40, 18]);
		} finally {
			terminal.stop();
			restoreProperty(process.stdout, "getWindowSize", windowSize);
			restoreProperty(process.stdout, "_refreshSize", refresh);
		}
	});

	it("keeps cycling setRawMode on Windows, where console mode changes do not wait for a drain", () => {
		vi.useFakeTimers();
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		const { terminal, rawModeCalls, reassertRawTtyMock } = setupTerminal();
		const afterStart = rawModeCalls.length;
		answerProbe();

		vi.advanceTimersByTime(2000);

		expect(rawModeCalls.slice(afterStart)).toEqual([false, true]);
		expect(reassertRawTtyMock).not.toHaveBeenCalled();

		terminal.stop();
	});

	it("does not write a probe when raw-mode restoration fails", () => {
		vi.useFakeTimers();
		const { terminal, queryCount, reassertRawTtyMock } = setupTerminal();
		answerProbe();
		const baseline = queryCount();
		reassertRawTtyMock.mockClear();
		reassertRawTtyMock.mockImplementation(() => {
			throw new Error("reassertRawTty(0) failed: Inappropriate ioctl for device");
		});

		vi.advanceTimersByTime(2000);

		expect(reassertRawTtyMock).toHaveBeenCalledTimes(1);
		expect(queryCount()).toBe(baseline);

		terminal.stop();
	});
});
