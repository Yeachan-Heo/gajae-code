/**
 * G004: the PTY runner owns its session and sink from t0, so the overlay is only
 * an observer view. Folding or dismissing that view must never kill, abort, or
 * re-execute the process, and output must stay continuous across the fold.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import {
	type BashInteractiveResult,
	type InteractivePtyControls,
	runInteractiveBashPty,
} from "@gajae-code/coding-agent/tools/bash-interactive";
import { getKeybindings, setKeybindings } from "@gajae-code/tui";
import { withTimeout } from "@gajae-code/utils";
import xterm from "@xterm/headless";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import { KeybindingsManager } from "../src/config/keybindings";

interface CapturedComponent {
	dispose?: () => void;
	handleInput?: (data: string) => void;
}

interface CapturedHost {
	component?: CapturedComponent;
	doneResults?: unknown[];
}

type TestUiOptions = {
	deferDispose?: boolean;
	/** Leave the host custom() promise pending even after `done` is called. */
	pendingCustom?: boolean;
	/** Resolve the host custom() promise immediately with this value instead of waiting for `done`. */
	resolveCustomWith?: unknown;
};

/** Fake overlay host that exposes the component and the `done` callback. */
function createTestUi(captured?: CapturedHost, options: TestUiOptions = {}): NonNullable<AgentToolContext["ui"]> {
	return {
		custom<T>(factory: unknown): Promise<T> {
			const result = Promise.withResolvers<T>();
			let component: CapturedComponent | undefined;
			const done = (value: T) => {
				if (!options.deferDispose) component?.dispose?.();
				captured?.doneResults?.push(value);
				if (!options.pendingCustom) result.resolve(value);
			};
			try {
				component = (
					factory as (
						tui: { terminal: { rows: number; columns: number }; requestRender: () => void },
						theme: Record<string, never>,
						keybindings: Record<string, never>,
						done: (result: T) => void,
					) => CapturedComponent
				)({ terminal: { rows: 40, columns: 120 }, requestRender: () => {} }, {}, {}, done);
				if (captured) captured.component = component;
				if (options.resolveCustomWith !== undefined) {
					result.resolve(options.resolveCustomWith as T);
				}
			} catch (error) {
				result.reject(error);
			}
			return result.promise;
		},
	} as unknown as NonNullable<AgentToolContext["ui"]>;
}

/** An overlay host whose view init always fails. */
function createFailingUi(): NonNullable<AgentToolContext["ui"]> {
	return {
		custom<T>(): Promise<T> {
			throw new Error("terminal view init failed");
		},
	} as unknown as NonNullable<AgentToolContext["ui"]>;
}

const FOLD_RESULT: BashInteractiveResult = {
	exitCode: undefined,
	cancelled: false,
	timedOut: false,
	output: "folded into a background job",
	outputBytes: 0,
	outputLines: 0,
	totalBytes: 0,
	totalLines: 0,
	truncated: false,
};

const PREMATURE_OVERLAY_RESULT: BashInteractiveResult = {
	...FOLD_RESULT,
	exitCode: 99,
	cancelled: true,
	timedOut: true,
	output: "premature overlay result",
};

async function tempDir(): Promise<string> {
	const dir = path.join(os.tmpdir(), `pty-fold-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	await fs.mkdir(dir, { recursive: true });
	return dir;
}

const waitFor = (predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> =>
	waitForCondition(predicate, timeoutMs, { intervalMs: 10 });

describe("interactive PTY fold ownership", () => {
	it("removes ambient coordinator markers while preserving explicit env overrides", async () => {
		const dir = await tempDir();
		const ambientMarker = "GJC_COORDINATOR_SESSION_STATE_FILE";
		const overrideMarker = "GJC_COORDINATOR_SESSION_ID";
		const previousAmbientMarker = process.env[ambientMarker];
		process.env[ambientMarker] = "ambient-pty-marker";
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			const result = await runInteractiveBashPty(createTestUi(), {
				command: `printf "%s\\n" "\${GJC_COORDINATOR_SESSION_STATE_FILE-unset}|\${GJC_COORDINATOR_SESSION_ID-unset}"`,
				cwd: dir,
				timeoutMs: 20_000,
				env: { [overrideMarker]: "explicit-pty-value" },
				unsetEnv: [ambientMarker, overrideMarker],
			});

			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("unset|explicit-pty-value");
			expect(result.output).not.toContain("ambient-pty-marker");
		} finally {
			resetSettingsForTest();
			if (previousAmbientMarker === undefined) delete process.env[ambientMarker];
			else process.env[ambientMarker] = previousAmbientMarker;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("settles the foreground on fold while the process keeps running to completion", async () => {
		const dir = await tempDir();
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			const artifactPath = path.join(dir, "folded.log");
			const controller = new AbortController();
			let controls: InteractivePtyControls | undefined;

			const result = await runInteractiveBashPty(createTestUi(), {
				command: "printf 'BEFORE-FOLD\\n'; sleep 0.6; printf 'AFTER-FOLD\\n'",
				cwd: dir,
				timeoutMs: 20_000,
				artifactPath,
				artifactId: "folded",
				signal: controller.signal,
				// Force every chunk to spill so the artifact proves continuity.
				spillThreshold: 1,
				onControls: next => {
					controls = next;
					next.detachObserver(FOLD_RESULT);
					next.detachForegroundCancellation();
					controller.abort();
				},
			});

			// Controls arrive before the overlay is awaited, and the fold settled the
			// foreground with the fold result rather than the command's own summary.
			expect(controls).toBeDefined();
			expect(result.output).toBe("folded into a background job");

			// The process was NOT killed by folding: its post-fold output still lands
			// in the artifact, so output/artifact state is continuous across the fold.
			await waitFor(async () => {
				try {
					return (await Bun.file(artifactPath).text()).includes("AFTER-FOLD");
				} catch {
					return false;
				}
			});
			const artifact = await Bun.file(artifactPath).text();
			expect(artifact).toContain("BEFORE-FOLD");
			expect(artifact).toContain("AFTER-FOLD");
		} finally {
			resetSettingsForTest();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("is idempotent: a second detach reports already-settled", async () => {
		const dir = await tempDir();
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			const outcomes: string[] = [];
			const result = await runInteractiveBashPty(createTestUi(), {
				command: "printf 'ONE\\n'; sleep 0.3",
				cwd: dir,
				timeoutMs: 20_000,
				onControls: controls => {
					outcomes.push(controls.detachObserver(FOLD_RESULT));
					outcomes.push(controls.detachObserver(FOLD_RESULT));
				},
			});
			expect(outcomes).toEqual(["resolved", "already-settled"]);
			expect(result.output).toBe("folded into a background job");
		} finally {
			resetSettingsForTest();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps running when the observer view is disposed mid-run", async () => {
		const dir = await tempDir();
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			const artifactPath = path.join(dir, "dismissed.log");
			const captured: { component?: CapturedComponent } = {};

			const runPromise = runInteractiveBashPty(createTestUi(captured), {
				command: "printf 'START\\n'; sleep 0.5; printf 'SURVIVED\\n'",
				cwd: dir,
				timeoutMs: 20_000,
				artifactPath,
				artifactId: "dismissed",
				spillThreshold: 1,
			});

			// Dismiss the overlay while the command is still running. Under the old
			// ownership this invoked session.kill() through the overlay handlers.
			await waitFor(() => captured.component !== undefined);
			captured.component?.dispose?.();

			const result = await runPromise;
			expect(result.exitCode).toBe(0);
			const artifact = await Bun.file(artifactPath).text();
			expect(artifact).toContain("START");
			expect(artifact).toContain("SURVIVED");
		} finally {
			resetSettingsForTest();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("still completes the run when overlay view init fails", async () => {
		const dir = await tempDir();
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			// The session is started before the overlay exists, so a failed view must
			// not orphan it: the run settles the foreground on its own.
			const result = await runInteractiveBashPty(createFailingUi(), {
				command: "printf 'NO-VIEW\\n'",
				cwd: dir,
				timeoutMs: 20_000,
			});
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("NO-VIEW");
		} finally {
			resetSettingsForTest();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("honors a rebound fold key while a disposed view leaves the PTY alive", async () => {
		const dir = await tempDir();
		const gate = path.join(dir, "release-fold");
		const captured: { component?: CapturedComponent } = {};
		const controller = new AbortController();
		let controls: InteractivePtyControls | undefined;
		let terminalSettled = false;
		let viewDisposed = false;
		let output = "";
		let foldRequests = 0;
		const detachOutcomes: string[] = [];
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			const foregroundPromise = runInteractiveBashPty(createTestUi(captured), {
				command:
					"printf 'KEY-BEFORE\\n'; while [ ! -f \"$FOLD_RELEASE_GATE\" ]; do sleep 0.01; done; printf 'KEY-AFTER\\n'",
				cwd: dir,
				env: { FOLD_RELEASE_GATE: gate },
				timeoutMs: 20_000,
				signal: controller.signal,
				onOutput: chunk => {
					output += chunk;
				},
				onControls: next => {
					controls = next;
					void next.terminalCompletion.then(() => {
						terminalSettled = true;
					});
				},
				onFoldKey: () => {
					if (!controls) throw new Error("Expected live PTY controls before keyboard folding");
					foldRequests++;
					detachOutcomes.push(controls.detachObserver(FOLD_RESULT));
					controls.detachForegroundCancellation();
					return true;
				},
			});
			await waitFor(
				() => output.includes("KEY-BEFORE") && captured.component !== undefined && controls !== undefined,
			);
			const component = captured.component;
			if (!controls || !component?.handleInput || !component.dispose) {
				throw new Error("Expected live PTY controls and a disposable input overlay");
			}
			const previous = getKeybindings();
			try {
				setKeybindings(KeybindingsManager.inMemory({ "app.tool.backgroundFold": "ctrl+g" }));
				component.handleInput("\x1bB");
				expect(foldRequests).toBe(0);
				component.handleInput("\x07");
				component.handleInput("\x07");
			} finally {
				setKeybindings(previous);
			}
			expect(foldRequests).toBe(1);
			expect(detachOutcomes).toEqual(["resolved"]);
			expect(await foregroundPromise).toEqual(FOLD_RESULT);
			viewDisposed = true;
			component.dispose();
			controller.abort();
			expect(terminalSettled).toBe(false);
			// Output after the fold requires this gate; no startup-duration assumption.
			await Bun.write(gate, "release");
			const outcome = await controls.terminalCompletion;
			expect(outcome.exitCode).toBe(0);
			expect(outcome.cancelled).toBe(false);
			expect(outcome.timedOut).toBe(false);
			expect(outcome.output).toContain("KEY-BEFORE");
			expect(outcome.output).toContain("KEY-AFTER");
		} finally {
			try {
				controller.abort();
				if (controls && !terminalSettled) controls.kill();
				await controls?.terminalCompletion;
			} finally {
				try {
					if (!viewDisposed) captured.component?.dispose?.();
				} finally {
					resetSettingsForTest();
					await fs.rm(dir, { recursive: true, force: true });
				}
			}
		}
	}, 30_000);

	it("keeps its original deadline after folding, surfacing the expiry as a real outcome", async () => {
		const dir = await tempDir();
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			let controls: InteractivePtyControls | undefined;

			// Fold immediately, then let the ORIGINAL deadline elapse. Folding must not
			// extend or suspend it, and the expiry must still produce a real outcome
			// that can be delivered rather than hanging forever.
			const foreground = await runInteractiveBashPty(createTestUi(), {
				command: "sleep 30",
				cwd: dir,
				timeoutMs: 700,
				onControls: next => {
					controls = next;
					next.detachObserver(FOLD_RESULT);
				},
			});
			expect(foreground.output).toBe("folded into a background job");
			if (!controls) throw new Error("expected live controls");

			const outcome = await controls.terminalCompletion;
			// The run ended on its own deadline, not by being killed at fold time.
			expect(outcome.timedOut || outcome.exitCode !== 0).toBe(true);
		} finally {
			resetSettingsForTest();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("stops forwarding input immediately after folding while the process keeps producing output", async () => {
		const dir = await tempDir();
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			const marker = path.join(dir, "folded-input.txt");
			const captured: { component?: CapturedComponent } = {};
			let controls: InteractivePtyControls | undefined;

			const foregroundPromise = runInteractiveBashPty(createTestUi(captured, { deferDispose: true }), {
				command: `if read -r -t 0.5 line; then printf '%s' "$line" > ${marker}; else printf 'NO-INPUT' > ${marker}; fi; printf 'OUTPUT-CONTINUED\\n'`,
				cwd: dir,
				timeoutMs: 20_000,
				onControls: next => {
					controls = next;
				},
			});

			await waitFor(() => captured.component?.handleInput !== undefined && controls !== undefined);
			if (!controls || !captured.component?.handleInput) throw new Error("expected live PTY controls and overlay");
			expect(controls.detachObserver(FOLD_RESULT)).toBe("resolved");
			captured.component.handleInput("MUST-NOT-REACH-PTY\r");
			captured.component.handleInput("\x1b");

			const foreground = await foregroundPromise;
			expect(foreground.output).toBe("folded into a background job");
			const outcome = await controls.terminalCompletion;
			expect(outcome.output).toContain("OUTPUT-CONTINUED");
			expect(await Bun.file(marker).text()).toBe("NO-INPUT");
			captured.component.dispose?.();
		} finally {
			resetSettingsForTest();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps Escape available after an xterm write throws while the command awaits input", async () => {
		const dir = await tempDir();
		const captured: CapturedHost = { doneResults: [] };
		let controls: InteractivePtyControls | undefined;
		const write = vi.spyOn(xterm.Terminal.prototype, "write").mockImplementation(() => {
			throw new Error("display failed");
		});
		try {
			await Settings.init({ inMemory: true, cwd: dir });
			const foreground = runInteractiveBashPty(createTestUi(captured), {
				command: "printf 'WAITING\\n'; read -r line",
				cwd: dir,
				timeoutMs: 15_000,
				onControls: next => {
					controls = next;
				},
			});
			await waitFor(() => write.mock.calls.length > 0);
			if (!controls || !captured.component?.handleInput) throw new Error("Expected a focused PTY");
			captured.component.handleInput("\x1b");
			const result = await withTimeout(foreground, 3_000, "Escape did not cancel the PTY");
			expect(result.cancelled).toBe(true);
			expect(result.timedOut).toBe(false);
			expect(result.output).toContain("WAITING");
			expect(await controls.terminalCompletion).toEqual(result);
		} finally {
			write.mockRestore();
			if (controls) {
				if (!captured.doneResults?.length) controls.kill();
				await controls.terminalCompletion;
			}
			resetSettingsForTest();
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 20_000);

	const livenessModes: Array<{
		id: string;
		name: string;
		options: TestUiOptions;
		pendingFlush?: boolean;
	}> = [
		{ id: "flush", name: "a stalled xterm write callback", options: {}, pendingFlush: true },
		{ id: "done", name: "a pending custom promise after done", options: { pendingCustom: true } },
		{ id: "early", name: "an early custom result", options: { resolveCustomWith: PREMATURE_OVERLAY_RESULT } },
	];

	for (const mode of livenessModes) {
		it(`returns the real exit outcome with ${mode.name}`, async () => {
			const dir = await tempDir();
			const gate = path.join(dir, `release-${mode.id}`);
			const captured: CapturedHost = { doneResults: [] };
			// Accept writes but never invoke a parser completion callback.
			const write = mode.pendingFlush
				? vi.spyOn(xterm.Terminal.prototype, "write").mockImplementation(() => {})
				: undefined;
			let controls: InteractivePtyControls | undefined;
			let foregroundSettled = false;
			let terminalSettled = false;
			let output = "";
			try {
				await Settings.init({ inMemory: true, cwd: dir });
				const runPromise = runInteractiveBashPty(createTestUi(captured, { deferDispose: true, ...mode.options }), {
					command:
						"printf 'PTY-BEFORE\\n'; while [ ! -f \"$PTY_EXIT_GATE\" ]; do sleep 0.01; done; printf 'PTY-AFTER\\n'; exit 7",
					cwd: dir,
					env: { PTY_EXIT_GATE: gate },
					timeoutMs: 20_000,
					onOutput: chunk => {
						output += chunk;
					},
					onControls: next => {
						controls = next;
						void next.terminalCompletion
							.finally(() => {
								terminalSettled = true;
							})
							.catch(() => undefined);
					},
				});
				void runPromise
					.finally(() => {
						foregroundSettled = true;
					})
					.catch(() => undefined);

				await waitFor(
					() => output.includes("PTY-BEFORE") && captured.component !== undefined && controls !== undefined,
				);
				if (!controls) throw new Error("Expected live PTY controls");
				if (write) expect(write).toHaveBeenCalled();

				// Lifecycle stays pinned to the real PTY: no overlay signal may settle it
				// while the command is still gated.
				expect(foregroundSettled).toBe(false);
				expect(terminalSettled).toBe(false);

				await Bun.write(gate, "release");

				const outcomes = await withTimeout(
					Promise.all([runPromise, controls.terminalCompletion]),
					10_000,
					`PTY did not settle with ${mode.name}`,
				);
				for (const outcome of outcomes) {
					expect(outcome.exitCode).toBe(7);
					expect(outcome.cancelled).toBe(false);
					expect(outcome.timedOut).toBe(false);
					expect(outcome.output).toContain("PTY-BEFORE");
					expect(outcome.output).toContain("PTY-AFTER");
					expect(outcome.output).not.toContain("premature overlay result");
				}
				expect(captured.doneResults).toEqual([outcomes[0]]);
				expect(captured.doneResults?.[0]).not.toBe(outcomes[0]);
			} finally {
				write?.mockRestore();
				try {
					if (controls && !terminalSettled) {
						controls.kill();
						await withTimeout(controls.terminalCompletion, 5_000, "PTY cleanup did not settle");
					}
				} finally {
					captured.component?.dispose?.();
					resetSettingsForTest();
					await fs.rm(dir, { recursive: true, force: true });
				}
			}
		}, 30_000);
	}
});
