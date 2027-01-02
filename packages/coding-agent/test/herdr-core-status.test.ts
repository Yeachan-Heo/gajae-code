import { describe, expect, it } from "bun:test";
import {
	createHerdrCoreStatusReporter,
	encodeHerdrCoreStatus,
	type HerdrCoreStatus,
	installHerdrCoreStatusReporter,
	isHerdrCoreTerminal,
	isOsc7501StatusTerminal,
	isOsc7501Suppressed,
	isTernOsc7501Terminal,
	writeFullySync,
} from "../src/utils/herdr-core-status";
import type { HerdrSessionEvent } from "../src/utils/herdr-pane";

/** Emitter standing in for AgentSession.subscribe. */
function eventSource() {
	let listener: ((event: HerdrSessionEvent) => void) | null = null;
	return {
		subscribe(next: (event: HerdrSessionEvent) => void) {
			listener = next;
			return () => {
				listener = null;
			};
		},
		emit(event: HerdrSessionEvent) {
			listener?.(event);
		},
		get attached() {
			return listener !== null;
		},
	};
}

function reports(...states: HerdrCoreStatus[]): string[] {
	return states.map(encodeHerdrCoreStatus);
}

describe("encodeHerdrCoreStatus", () => {
	it("writes the OSC 7501 grammar herdr-core parses", () => {
		expect(encodeHerdrCoreStatus("working")).toBe("\x1b]7501;state=working:app=gjc\x1b\\");
		expect(encodeHerdrCoreStatus("blocked")).toBe("\x1b]7501;state=blocked:kind=question:app=gjc\x1b\\");
		expect(encodeHerdrCoreStatus("done")).toBe("\x1b]7501;state=done:app=gjc\x1b\\");
		expect(encodeHerdrCoreStatus("clear")).toBe("\x1b]7501;state=clear:app=gjc\x1b\\");
	});
});

describe("isHerdrCoreTerminal", () => {
	it("requires an hc terminal id and a TTY", () => {
		expect(isHerdrCoreTerminal({ env: { HC_TERMINAL_ID: "t7" }, isTTY: () => true })).toBe(true);
		expect(isHerdrCoreTerminal({ env: {}, isTTY: () => true })).toBe(false);
		expect(isHerdrCoreTerminal({ env: { HC_TERMINAL_ID: "  " }, isTTY: () => true })).toBe(false);
		// A nested `gjc -p` inherits the id but its stdout is a captured pipe.
		expect(isHerdrCoreTerminal({ env: { HC_TERMINAL_ID: "t7" }, isTTY: () => false })).toBe(false);
	});
});

describe("isTernOsc7501Terminal and isOsc7501StatusTerminal", () => {
	it("matches TERM_PROGRAM=tern case-insensitively on a direct TTY", () => {
		expect(isTernOsc7501Terminal({ env: { TERM_PROGRAM: "tern" }, isTTY: () => true })).toBe(true);
		expect(isTernOsc7501Terminal({ env: { TERM_PROGRAM: "Tern" }, isTTY: () => true })).toBe(true);
		expect(isTernOsc7501Terminal({ env: { TERM_PROGRAM: "tern" }, isTTY: () => false })).toBe(false);
		expect(isTernOsc7501Terminal({ env: { TERM_PROGRAM: "kitty" }, isTTY: () => true })).toBe(false);
	});

	it("suppresses Tern OSC 7501 inside multiplexers where raw OSC does not pass through", () => {
		for (const muxEnv of [
			{ TMUX: "/tmp/tmux-1000/default,123,0" },
			{ TMUX_PANE: "%1" },
			{ STY: "1234.pts-0.host" },
			{ ZELLIJ: "1" },
			{ TERM: "tmux-256color" },
			{ TERM: "screen-256color" },
		]) {
			expect(
				isTernOsc7501Terminal({
					env: { TERM_PROGRAM: "tern", ...muxEnv },
					isTTY: () => true,
				}),
			).toBe(false);
		}
	});

	it("honors GJC_OSC7501 and PI_OSC7501 opt-out for both herdr-core and Tern", () => {
		for (const disabled of ["0", "false", "OFF", " off "]) {
			expect(isOsc7501Suppressed({ GJC_OSC7501: disabled })).toBe(true);
			expect(isOsc7501Suppressed({ PI_OSC7501: disabled })).toBe(true);
			expect(
				isOsc7501StatusTerminal({
					env: { TERM_PROGRAM: "tern", GJC_OSC7501: disabled },
					isTTY: () => true,
				}),
			).toBe(false);
			expect(
				isOsc7501StatusTerminal({
					env: { HC_TERMINAL_ID: "t7", GJC_OSC7501: disabled },
					isTTY: () => true,
				}),
			).toBe(false);
		}
		expect(isOsc7501StatusTerminal({ env: { TERM_PROGRAM: "tern" }, isTTY: () => true })).toBe(true);
		expect(isOsc7501StatusTerminal({ env: { HC_TERMINAL_ID: "t7" }, isTTY: () => true })).toBe(true);
	});
});

describe("createHerdrCoreStatusReporter", () => {
	it("reports idle at startup and each lifecycle change once", () => {
		const source = eventSource();
		const writes: string[] = [];
		const reporter = createHerdrCoreStatusReporter(source.subscribe, { write: data => writes.push(data) });

		source.emit({ type: "agent_start" });
		source.emit({ type: "tool_execution_start", toolName: "read" });
		source.emit({ type: "tool_execution_start", toolName: "ask" });
		source.emit({ type: "tool_execution_start", toolName: "ask" });
		source.emit({ type: "tool_execution_end", toolName: "ask" });
		expect(reporter.state).toBe("blocked");
		source.emit({ type: "tool_execution_end", toolName: "ask" });
		source.emit({ type: "agent_end" });
		source.emit({ type: "agent_end" });

		expect(writes).toEqual(reports("idle", "working", "blocked", "working", "idle"));
	});

	it("retracts the report synchronously on release and stops listening", () => {
		const source = eventSource();
		const writes: string[] = [];
		const syncWrites: string[] = [];
		const reporter = createHerdrCoreStatusReporter(source.subscribe, {
			write: data => writes.push(data),
			writeSync: data => syncWrites.push(data),
		});
		source.emit({ type: "agent_start" });

		reporter.release();
		reporter.release();
		source.emit({ type: "agent_end" });

		expect(source.attached).toBe(false);
		expect(reporter.state).toBe("clear");
		expect(writes).toEqual(reports("idle", "working"));
		// A buffered stdout write is dropped at process exit, so the retraction is synchronous.
		expect(syncWrites).toEqual(reports("clear"));
	});

	for (const completionState of ["idle", "done"] as const) {
		it(`stays working until background jobs end, then reports ${completionState}`, () => {
			const source = eventSource();
			const writes: string[] = [];
			let running = 0;
			let notify: (() => void) | null = null;
			const setRunning = (count: number) => {
				running = count;
				notify?.();
			};
			const reporter = createHerdrCoreStatusReporter(source.subscribe, {
				completionState,
				write: data => writes.push(data),
				writeSync: data => writes.push(data),
				background: {
					running: () => running,
					onChange: cb => {
						notify = cb;
						return () => {
							notify = null;
						};
					},
				},
			});

			source.emit({ type: "agent_start" });
			setRunning(2);
			source.emit({ type: "agent_end" });
			setRunning(1);
			expect(writes).toEqual(reports("idle", "working"));
			setRunning(0);
			expect(writes).toEqual(reports("idle", "working", completionState));

			// An open ask outranks background work.
			source.emit({ type: "agent_start" });
			source.emit({ type: "tool_execution_start", toolName: "ask" });
			setRunning(1);
			expect(reporter.state).toBe("blocked");

			reporter.release();
			expect(notify).toBeNull();
			expect(reporter.state).toBe("clear");
		});
	}

	it("keeps tracking state when the terminal write fails", () => {
		const source = eventSource();
		const reporter = createHerdrCoreStatusReporter(source.subscribe, {
			write: () => {
				throw new Error("EIO");
			},
		});
		source.emit({ type: "agent_start" });
		expect(reporter.state).toBe("working");
	});
});

describe("installHerdrCoreStatusReporter", () => {
	it("does nothing outside an hc terminal", () => {
		const source = eventSource();
		const writes: string[] = [];
		const reporter = installHerdrCoreStatusReporter(source.subscribe, {
			interactive: true,
			env: { HERDR_ENV: "1", HERDR_PANE_ID: "pane-1" },
			isTTY: () => true,
			write: data => writes.push(data),
		});
		expect(reporter).toBeNull();
		expect(source.attached).toBe(false);
		expect(writes).toEqual([]);
	});

	it("stays off stdout in non-interactive runs, whose stdout is the output stream", () => {
		// `--mode json` / `-p` on a PTY inside an hc terminal: an OSC report between
		// JSONL records would break the consumer parsing that stream.
		const source = eventSource();
		const writes: string[] = [];
		const reporter = installHerdrCoreStatusReporter(source.subscribe, {
			interactive: false,
			env: { HC_TERMINAL_ID: "t7" },
			isTTY: () => true,
			write: data => writes.push(data),
			writeSync: data => writes.push(data),
		});
		source.emit({ type: "agent_start" });
		expect(reporter).toBeNull();
		expect(source.attached).toBe(false);
		expect(writes).toEqual([]);
	});

	it("reports inside an hc terminal and registers its release for process exit", () => {
		const source = eventSource();
		const writes: string[] = [];
		const reporter = installHerdrCoreStatusReporter(source.subscribe, {
			interactive: true,
			env: { HC_TERMINAL_ID: "t7" },
			isTTY: () => true,
			write: data => writes.push(data),
			writeSync: data => writes.push(data),
		});
		if (!reporter) throw new Error("expected a reporter inside an hc terminal");
		try {
			expect(writes).toEqual(reports("idle"));
			const [onExit] = process.listeners("exit").filter(listener => listener === reporter.release);
			expect(onExit).toBe(reporter.release);
			reporter.release();
			expect(writes).toEqual(reports("idle", "clear"));
		} finally {
			process.removeListener("exit", reporter.release);
		}
	});

	it("reports done on turn completion inside a direct Tern terminal and emits blocked/clear lifecycle transitions", () => {
		const source = eventSource();
		const writes: string[] = [];
		const syncWrites: string[] = [];
		const reporter = installHerdrCoreStatusReporter(source.subscribe, {
			interactive: true,
			env: { TERM_PROGRAM: "tern" },
			isTTY: () => true,
			write: data => writes.push(data),
			writeSync: data => syncWrites.push(data),
		});
		if (!reporter) throw new Error("expected a reporter inside a Tern terminal");
		try {
			source.emit({ type: "agent_start" });
			source.emit({ type: "tool_execution_start", toolName: "ask" });
			source.emit({ type: "tool_execution_end", toolName: "ask" });
			source.emit({ type: "agent_end" });
			reporter.release();
			// Tern shows `done` (result ready) rather than resting `idle` after a turn.
			expect(writes).toEqual(reports("idle", "working", "blocked", "working", "done"));
			expect(syncWrites).toEqual(reports("clear"));
		} finally {
			process.removeListener("exit", reporter.release);
		}
	});

	it("does not duplicate events when herdr-core and Tern detection overlap", () => {
		const source = eventSource();
		const writes: string[] = [];
		const reporter = installHerdrCoreStatusReporter(source.subscribe, {
			interactive: true,
			env: { HC_TERMINAL_ID: "t7", TERM_PROGRAM: "tern" },
			isTTY: () => true,
			write: data => writes.push(data),
			writeSync: data => writes.push(data),
		});
		if (!reporter) throw new Error("expected one reporter when detections overlap");
		try {
			source.emit({ type: "agent_start" });
			source.emit({ type: "agent_start" });
			source.emit({ type: "agent_end" });
			reporter.release();
			// herdr-core precedence: one reporter, one report per transition, idle completion.
			expect(writes).toEqual(reports("idle", "working", "idle", "clear"));
		} finally {
			process.removeListener("exit", reporter.release);
		}
	});

	it("preserves herdr-core lifecycle for a non-Tern TERM_PROGRAM", () => {
		const source = eventSource();
		const writes: string[] = [];
		const reporter = installHerdrCoreStatusReporter(source.subscribe, {
			interactive: true,
			env: { HC_TERMINAL_ID: "t7", TERM_PROGRAM: "kitty" },
			isTTY: () => true,
			write: data => writes.push(data),
			writeSync: data => writes.push(data),
		});
		if (!reporter) throw new Error("expected a reporter inside an hc terminal");
		try {
			source.emit({ type: "agent_start" });
			source.emit({ type: "tool_execution_start", toolName: "ask" });
			source.emit({ type: "tool_execution_end", toolName: "ask" });
			source.emit({ type: "agent_end" });
			reporter.release();
			expect(writes).toEqual(reports("idle", "working", "blocked", "working", "idle", "clear"));
		} finally {
			process.removeListener("exit", reporter.release);
		}
	});

	it("writes nothing to ACP stdio, whose stdout is the protocol channel", () => {
		// `gjc acp` under a Tern terminal: the ACP branch never installs the reporter,
		// and a non-interactive run cannot put OSC bytes on the JSON-RPC stream even
		// when stdout happens to be a TTY.
		const source = eventSource();
		const writes: string[] = [];
		const reporter = installHerdrCoreStatusReporter(source.subscribe, {
			interactive: false,
			env: { TERM_PROGRAM: "tern" },
			isTTY: () => true,
			write: data => writes.push(data),
			writeSync: data => writes.push(data),
		});
		expect(reporter).toBeNull();
		expect(source.attached).toBe(false);
		expect(writes).toEqual([]);
	});

	it("stays disabled in non-interactive, non-TTY, multiplexed, or opted-out Tern sessions", () => {
		const source = eventSource();
		const writes: string[] = [];
		const cases = [
			{ interactive: false, env: { TERM_PROGRAM: "tern" }, isTTY: () => true },
			{ interactive: true, env: { TERM_PROGRAM: "tern" }, isTTY: () => false },
			{
				interactive: true,
				env: { TERM_PROGRAM: "tern", TMUX: "/tmp/tmux-1000/default,1,0" },
				isTTY: () => true,
			},
			{ interactive: true, env: { TERM_PROGRAM: "tern", GJC_OSC7501: "0" }, isTTY: () => true },
		];
		for (const options of cases) {
			expect(
				installHerdrCoreStatusReporter(source.subscribe, { ...options, write: d => writes.push(d) }),
			).toBeNull();
		}
		expect(source.attached).toBe(false);
		expect(writes).toEqual([]);
	});
});

describe("writeFullySync", () => {
	function terminal(script: Array<number | string>) {
		const received: number[] = [];
		const stalls: number[] = [];
		const writeChunk = (bytes: Uint8Array, offset: number): number => {
			const step = script.shift() ?? bytes.length - offset;
			if (typeof step === "string") throw Object.assign(new Error(step), { code: step });
			const count = Math.min(step, bytes.length - offset);
			received.push(...bytes.subarray(offset, offset + count));
			return count;
		};
		return { writeChunk, stall: (ms: number) => stalls.push(ms), received, stalls };
	}
	const clear = encodeHerdrCoreStatus("clear");

	it("finishes a sequence the terminal accepts in short writes", () => {
		const t = terminal([3, 5, 1]);
		writeFullySync(clear, t.writeChunk, t.stall);
		expect(Buffer.from(t.received).toString()).toBe(clear);
		expect(t.stalls).toEqual([]);
	});

	it("waits out EAGAIN, EINTR and zero-byte writes, then completes", () => {
		const t = terminal([4, "EAGAIN", 0, "EINTR"]);
		writeFullySync(clear, t.writeChunk, t.stall);
		expect(Buffer.from(t.received).toString()).toBe(clear);
		expect(t.stalls).toHaveLength(3);
	});

	it("gives up on a terminal that stops accepting bytes instead of hanging the exit", () => {
		const t = terminal([4, ...Array<number>(60).fill(0)]);
		expect(() => writeFullySync(clear, t.writeChunk, t.stall)).toThrow(
			`terminal accepted 4 of ${clear.length} bytes`,
		);
		expect(t.stalls).toHaveLength(50);
	});

	it("does not retry a write error that is not transient", () => {
		const t = terminal(["EBADF"]);
		expect(() => writeFullySync(clear, t.writeChunk, t.stall)).toThrow("EBADF");
		expect(t.stalls).toEqual([]);
	});
});
