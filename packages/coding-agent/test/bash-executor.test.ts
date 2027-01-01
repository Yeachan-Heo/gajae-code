import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as childProcess from "node:child_process";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { getRuntimeResourceCounts } from "@gajae-code/coding-agent/debug/runtime-gauges";
import {
	type BashExecutorOptions,
	type BashResult,
	buildMinimizerOptions,
	disposeAllShellSessions,
	executeBash,
	getShellSessionCount,
	normalizeMinimizedSaveResultForTests,
	setShellFactoryForTests,
} from "@gajae-code/coding-agent/exec/bash-executor";
import {
	authenticateOwnershipRecord,
	extendOwnedDarwinAncestry,
	parseOwnershipRecord,
	retainOwnedProcess,
} from "@gajae-code/coding-agent/exec/bash-shell-guardian";
import { selectReleasedPids } from "@gajae-code/coding-agent/exec/bash-shell-release";
import {
	createUtf8LineDecoder,
	parseAuthenticatedWorkerResponse,
} from "@gajae-code/coding-agent/exec/bash-shell-supervisor";
import { IsolatedShell } from "@gajae-code/coding-agent/exec/isolated-shell";
import {
	DEFAULT_MAX_BYTES,
	MatchSourceBudget,
	ORIGINAL_ARTIFACT_UNAVAILABLE,
	OutputSink,
	runWithOutputRedaction,
} from "@gajae-code/coding-agent/session/streaming-output";
import * as confineSandbox from "@gajae-code/coding-agent/tools/confine-sandbox";
import { formatArtifactReference } from "@gajae-code/coding-agent/tools/output-meta";
import * as shellSnapshot from "@gajae-code/coding-agent/utils/shell-snapshot";
import type { Shell } from "@gajae-code/natives";
import * as piNatives from "@gajae-code/natives";
import { $ } from "bun";
import { safeRmSync } from "../../../scripts/safe-cleanup";
import { parseLinuxProcState } from "../src/gjc-runtime/linux-proc";
import { readBrokerDiscovery } from "../src/sdk/broker/discovery";
import { ensureBroker } from "../src/sdk/broker/ensure";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import { resolveSdkInternalSpawnCommand } from "../src/sdk/broker/runtime";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { SdkClient } from "../src/sdk/client";

const BACKGROUND_COMPLETION_RACE_MS = 750;
// Direct executor callers retain the shared 20 KiB head alongside the 50 KiB tail.
const ARTIFACT_HEAD_BYTES_DEFAULT = 20 * 1024;
const KILL_MARKER_DELAY_SECONDS = "0.4";
const KILL_MARKER_ASSERTION_WAIT_MS = 900;

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bash-exec-"));
}

describe("executeBash", () => {
	it("caps minimizer captures to the supported protocol boundary", () => {
		const base = { enabled: true, settingsPath: "", settingsHash: undefined, only: [], except: [] };
		expect(buildMinimizerOptions({ ...base, maxCaptureBytes: Number.MAX_SAFE_INTEGER })?.maxCaptureBytes).toBe(
			4 * 1024 * 1024,
		);
		expect(buildMinimizerOptions({ ...base, maxCaptureBytes: 0 })?.maxCaptureBytes).toBe(1024);
	});

	it("never admits the guardian itself as an owned cleanup target", () => {
		const owned = new Map<string, { pid: number; incarnation: string }>();
		expect(retainOwnedProcess(owned, { pid: 41, incarnation: "guardian" }, 41)).toBe(false);
		expect(owned.size).toBe(0);
		expect(retainOwnedProcess(owned, { pid: 42, incarnation: "child" }, 41)).toBe(true);
		expect(owned.get("42:child")).toEqual({ pid: 42, incarnation: "child" });
	});

	it("rejects null and malformed ownership ledger records", () => {
		expect(parseOwnershipRecord("null")).toBeUndefined();
		expect(parseOwnershipRecord("[]")).toBeUndefined();
		expect(parseOwnershipRecord('{"pid":42,"incarnation":"linux:1"}')).toBeUndefined();
		expect(parseOwnershipRecord('{"pid":42,"incarnation":"linux:1","signature":"00"}')).toEqual({
			pid: 42,
			incarnation: "linux:1",
			signature: "00",
		});
	});

	it("extends Darwin ancestry after the recorded root has disappeared", () => {
		const known = new Set([100n]);
		const candidates = new Map([
			[42, { uniqueId: 200n, parentUniqueId: 100n }],
			[43, { uniqueId: 300n, parentUniqueId: 200n }],
		]);
		expect(extendOwnedDarwinAncestry(known, candidates)).toEqual([42, 43]);
		expect(known).toEqual(new Set([100n, 200n, 300n]));
	});

	it("accepts Darwin records with unique id when signature matches", () => {
		// Test that records with darwinUniqueId are correctly validated
		// (This is unchanged behavior but we verify it still works)
		const token = "abc123def456";
		const uniqueId = "999";
		const signature = createHmac("sha256", token).update(`42:test-incarnation:${uniqueId}`).digest("hex");
		const record = JSON.stringify({
			pid: 42,
			incarnation: "test-incarnation",
			darwinUniqueId: uniqueId,
			signature,
		});
		// Should not throw or return undefined for signature validation
		// (Process.fromPid result depends on runtime state)
		const parsed = parseOwnershipRecord(record);
		expect(parsed?.darwinUniqueId).toBe(uniqueId);
	});

	it("accepts Darwin records without unique id (incarnation-only signature)", () => {
		// Test that records with empty/null darwinUniqueId are accepted with correct signature
		// This is the new behavior for fast-exiting entitled children
		const token = "xyz789abc123";
		const signature = createHmac("sha256", token)
			.update(`42:test-incarnation:`) // Empty unique id
			.digest("hex");
		const record = JSON.stringify({
			pid: 42,
			incarnation: "test-incarnation",
			darwinUniqueId: null, // null represents empty/missing unique id
			signature,
		});
		// Verify the record is parsed correctly
		const parsed = parseOwnershipRecord(record);
		expect(parsed).toBeDefined();
		expect(parsed?.darwinUniqueId).toBeNull();
		// Verify it doesn't get rejected just because darwinUniqueId is missing
		expect(parsed?.signature).toBe(signature);
	});

	it("rejects ownership records with bad signature", () => {
		const token = "correct-token";
		const wrongToken = "wrong-token";
		const uniqueId = "999";
		// Create a signature with the correct token
		const correctSignature = createHmac("sha256", token).update(`42:test-incarnation:${uniqueId}`).digest("hex");
		// But present a record with the wrong token
		const record = JSON.stringify({
			pid: 42,
			incarnation: "test-incarnation",
			darwinUniqueId: uniqueId,
			signature: correctSignature,
		});
		const result = authenticateOwnershipRecord(record, wrongToken);
		expect(result).toBeUndefined();
	});

	it("computes identity-level fixpoint with absent intermediate parents and unrelated processes", () => {
		// Scenario: root process 100 is known, has child 200 (not in listing).
		// Grandchild 300 whose parentUniqueId is 200 (intermediate missing) must not be selected.
		// Process 400 with unrelated ancestry must not be selected.
		// Process 500 with grandchild 600 via chain 100->500->600 must be selected.
		const known = new Set([100n]);
		const candidates = new Map([
			// Direct child of known root
			[42, { uniqueId: 500n, parentUniqueId: 100n }],
			// Grandchild of root (parent 500 is in candidates, will be added first)
			[43, { uniqueId: 600n, parentUniqueId: 500n }],
			// Child of unknown parent (not in candidates, ancestry chain broken)
			[44, { uniqueId: 300n, parentUniqueId: 200n }],
			// Completely unrelated process
			[45, { uniqueId: 700n, parentUniqueId: 999n }],
		]);
		const result = extendOwnedDarwinAncestry(known, candidates);
		expect(result).toEqual([42, 43]);
		expect(known).toEqual(new Set([100n, 500n, 600n]));
	});

	it("spares only members of a session a live released process is still in", () => {
		const SHELL_SESSION = 100;
		// pid -> [session, incarnation]; a missing pid is gone.
		const live = new Map<number, [number, string]>([
			[700, [700, "daemon"]], // released, leads its own session
			[701, [700, "worker"]], // started later in that session
			[702, [SHELL_SESSION, "job"]], // released, but still in the shell's session
			[800, [800, "reused"]], // a later run reused a released pid for a new session
			[801, [800, "leak"]],
			[901, [900, "orphan"]], // its session's released leader has exited
		]);
		const probe = {
			sessionIdOf: (pid: number) => live.get(pid)?.[0] ?? -1,
			incarnationOf: (pid: number) => live.get(pid)?.[1],
		};
		const candidates = [...live].map(([pid, [, incarnation]]) => ({ pid, incarnation }));
		const released = [
			{ pid: 700, incarnation: "daemon" },
			{ pid: 702, incarnation: "job" },
			{ pid: 800, incarnation: "original" },
			{ pid: 900, incarnation: "leader" },
		];
		expect(selectReleasedPids(candidates, released, SHELL_SESSION, probe)).toEqual(new Set([700, 701]));
		// A candidate whose pid now names another incarnation is not spared.
		expect(selectReleasedPids([{ pid: 701, incarnation: "previous" }], released, SHELL_SESSION, probe)).toEqual(
			new Set(),
		);
	});
	let tempDir: string;

	beforeEach(async () => {
		tempDir = makeTempDir();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
	});

	afterEach(() => {
		setShellFactoryForTests(undefined);
		resetSettingsForTest();
		vi.restoreAllMocks();
		if (fs.existsSync(tempDir)) {
			safeRmSync(tempDir, { recursive: true });
		}
	});

	it("preserves an explicit capped minimizer artifact below the default cap", () => {
		const result = normalizeMinimizedSaveResultForTests(
			{ status: "saved", artifactId: "lower-cap", complete: false, omittedBytes: 7 },
			"short original",
		);

		expect(result).toEqual({
			status: "saved",
			artifactId: "lower-cap",
			complete: false,
			omittedBytes: 7,
		});
	});

	it("invokes a minimized save callback with the executor options as its receiver", async () => {
		const originalText = "original capture\n";
		const minimizedText = "minimized output\n";
		setShellFactoryForTests(() => ({
			run: async () => ({
				exitCode: 7,
				cancelled: false,
				timedOut: false,
				minimized: {
					filter: "probe",
					text: minimizedText,
					originalText,
					inputBytes: Buffer.byteLength(originalText),
					outputBytes: Buffer.byteLength(minimizedText),
				},
			}),
			abort: async () => undefined,
			close: async () => undefined,
		}));

		let observedThis: unknown;
		let observedOriginal: string | undefined;
		let observedInfo: unknown;
		const options: BashExecutorOptions = {
			cwd: tempDir,
			timeout: 5_000,
			oneShot: true,
			disableShellSnapshot: true,
			onMinimizedSave(original, info) {
				observedThis = this;
				observedOriginal = original;
				observedInfo = info;
				return Promise.resolve({ status: "saved", artifactId: "minimized-receiver", complete: true } as const);
			},
		};

		const result = await executeBash("unused", options);

		expect(observedThis).toBe(options);
		expect(observedOriginal).toBe(originalText);
		expect(observedInfo).toEqual({
			filter: "probe",
			inputBytes: Buffer.byteLength(originalText),
			outputBytes: Buffer.byteLength(minimizedText),
		});
		expect(result.exitCode).toBe(7);
		expect(result.cancelled).toBe(false);
		expect(result.artifactFailureDiagnostic).toBeUndefined();
		expect(result.output).toContain(minimizedText);
		expect(result.output).toContain("[raw output: artifact://minimized-receiver]");
	});

	it("preserves the original exit and bounded diagnostic when minimized save rejects with a null-prototype object", async () => {
		setShellFactoryForTests(() => ({
			run: async () => ({
				exitCode: 7,
				cancelled: false,
				timedOut: false,
				minimized: {
					filter: "probe",
					text: "minimized\n",
					originalText: "original\n",
					inputBytes: 9,
					outputBytes: 10,
				},
			}),
			abort: async () => undefined,
			close: async () => undefined,
		}));

		const result = await executeBash("unused", {
			cwd: tempDir,
			timeout: 5_000,
			oneShot: true,
			disableShellSnapshot: true,
			onMinimizedSave: async () => {
				throw Object.create(null);
			},
		});

		expect(result.exitCode).toBe(7);
		expect(result.cancelled).toBe(false);
		expect(result.artifactFailureDiagnostic).toBe("failed: artifact save rejected");
		expect(result.output).toContain("minimized\n");
		expect(result.output).toContain("Bash output artifact save failed: artifact save rejected");
		expect(result.output).not.toContain("artifact://");
		expect(result.artifactFailureNoticeText).toBe("Bash output artifact save failed: artifact save rejected");
	});

	it("does not leak a long sensitive rejection message while preserving exit and failure diagnostic", async () => {
		const sensitive = `sk-live-${`secret-value-`.repeat(48)}PRIVATE`;
		setShellFactoryForTests(() => ({
			run: async () => ({
				exitCode: 9,
				cancelled: false,
				timedOut: false,
				minimized: {
					filter: "probe",
					text: "minimized\n",
					originalText: "original\n",
					inputBytes: 9,
					outputBytes: 10,
				},
			}),
			abort: async () => undefined,
			close: async () => undefined,
		}));

		const result = await executeBash("unused", {
			cwd: tempDir,
			timeout: 5_000,
			oneShot: true,
			disableShellSnapshot: true,
			onMinimizedSave: async () => {
				throw new Error(sensitive);
			},
		});

		expect(result.exitCode).toBe(9);
		expect(result.cancelled).toBe(false);
		expect(result.artifactFailureDiagnostic).toBe("failed: artifact save rejected");
		expect(Buffer.byteLength(result.artifactFailureDiagnostic ?? "")).toBeLessThanOrEqual(256);
		expect(result.output).toContain("minimized\n");
		expect(result.output).toContain("Bash output artifact save failed: artifact save rejected");
		expect(result.output).not.toContain("sk-live-");
		expect(JSON.stringify(result)).not.toContain("sk-live-");
		expect(result.output).not.toContain("artifact://");
	});

	it("does not retry a delayed minimized save through the terminal artifact publisher", async () => {
		const originalText = "raw capture line\n".repeat(128);
		const minimizedText = "minimized output line\n".repeat(128);
		setShellFactoryForTests(() => ({
			run: async (_options: unknown, onChunk?: (error: Error | null, chunk: string) => void) => {
				onChunk?.(null, originalText);
				return {
					exitCode: 7,
					cancelled: false,
					timedOut: false,
					minimized: {
						filter: "probe",
						text: minimizedText,
						originalText,
						inputBytes: Buffer.byteLength(originalText),
						outputBytes: Buffer.byteLength(minimizedText),
					},
				};
			},
			abort: async () => undefined,
			close: async () => undefined,
		}));

		const pendingSave = Promise.withResolvers<void>();
		let saveCalls = 0;
		let observedOriginal: string | undefined;
		let publishCalls = 0;
		try {
			const result = await executeBash("unused", {
				cwd: tempDir,
				timeout: 5_000,
				oneShot: true,
				disableShellSnapshot: true,
				spillThreshold: 1024,
				headBytes: 0,
				artifactPublisher: async () => {
					publishCalls += 1;
					return { status: "published", artifactId: "retried-minimized-original" };
				},
				onMinimizedSave: async (original: string) => {
					saveCalls += 1;
					observedOriginal = original;
					await pendingSave.promise;
					return { status: "saved", artifactId: "late-minimized-save", complete: true } as const;
				},
			});

			expect(saveCalls).toBe(1);
			expect(observedOriginal).toBe(originalText);
			expect(publishCalls).toBe(0);
			expect(result.exitCode).toBe(7);
			expect(result.cancelled).toBe(false);
			expect(result.artifactId).toBeUndefined();
			expect(result.artifactFailureDiagnostic).toBe("failed: artifact save timed out after 1000ms");
			expect(result.output).toContain("minimized output line");
			expect(result.output).toContain("Bash output artifact save failed: artifact save timed out after 1000ms");
			expect(result.output).not.toContain("artifact://");
			expect(result.output).not.toContain("retried-minimized-original");

			pendingSave.resolve();
			await Bun.sleep(0);
			expect(saveCalls).toBe(1);
			expect(publishCalls).toBe(0);
			expect(result.artifactId).toBeUndefined();
			expect(result.output).not.toContain("artifact://");
		} finally {
			pendingSave.resolve();
		}
	}, 10_000);

	const secret = "secret-credential-at-byte-limit";
	for (const scenario of [
		{
			name: "sensitive failure",
			saved: { status: "failed", diagnostic: "x".repeat(256 - secret.length) + secret } as const,
			footer: "",
		},
		{
			name: "complete",
			saved: { status: "saved", artifactId: "minimized-complete", complete: true, omittedBytes: undefined } as const,
			footer: "[raw output: artifact://minimized-complete]",
		},
		{
			name: "partial",
			saved: { status: "saved", artifactId: "minimized-partial", complete: false, omittedBytes: 321 } as const,
			footer: `[raw output: ${formatArtifactReference("minimized-partial", 321)}]`,
		},
		{
			name: "unavailable",
			saved: { status: "unavailable" } as const,
			footer: "",
		},
	] as const) {
		it(`does not republish raw output after a ${scenario.name} minimized save`, async () => {
			const originalText = "raw capture line\n".repeat(128);
			const minimizedText = "minimized output line\n".repeat(128);
			setShellFactoryForTests(() => ({
				run: async (_options: unknown, onChunk?: (error: Error | null, chunk: string) => void) => {
					onChunk?.(null, originalText);
					return {
						exitCode: 7,
						cancelled: false,
						timedOut: false,
						minimized: {
							filter: "probe",
							text: minimizedText,
							originalText,
							inputBytes: Buffer.byteLength(originalText),
							outputBytes: Buffer.byteLength(minimizedText),
						},
					};
				},
				abort: async () => undefined,
				close: async () => undefined,
			}));

			let saveCalls = 0;
			let publishCalls = 0;
			let observedOriginal: string | undefined;
			const result = await runWithOutputRedaction([secret], () =>
				executeBash("unused", {
					cwd: tempDir,
					timeout: 5_000,
					oneShot: true,
					disableShellSnapshot: true,
					spillThreshold: 1024,
					headBytes: 0,
					artifactPublisher: async () => {
						publishCalls += 1;
						return { status: "published", artifactId: "terminal-republish" };
					},
					onMinimizedSave: async (original: string) => {
						saveCalls += 1;
						observedOriginal = original;
						return scenario.saved;
					},
				}),
			);

			expect(saveCalls).toBe(1);
			expect(observedOriginal).toBe(originalText);
			expect(publishCalls).toBe(0);
			expect(result.exitCode).toBe(7);
			expect(result.cancelled).toBe(false);
			expect(result.truncated).toBe(true);
			expect(result.output).toContain("minimized output line");
			expect(result.output).not.toContain("terminal-republish");
			expect(JSON.stringify(result)).not.toContain("terminal-republish");
			if (scenario.saved.status === "saved") {
				expect(result.artifactId).toBe(scenario.saved.artifactId);
				expect(result.artifactTruncatedBytes).toBe(scenario.saved.omittedBytes);
				expect(result.artifactFailureDiagnostic).toBeUndefined();
				expect(result.output).toContain(scenario.footer);
			} else if (scenario.saved.status === "failed") {
				expect(result.artifactFailureDiagnostic).toBe("failed: artifact save rejected");
				expect(result.output).toContain("Bash output artifact save failed: artifact save rejected");
				expect(JSON.stringify(result)).not.toContain("secret-credential");
			} else {
				expect(result.artifactId).toBeUndefined();
				expect(result.artifactTruncatedBytes).toBeUndefined();
				expect(result.artifactFailureDiagnostic).toBe(`unavailable: ${ORIGINAL_ARTIFACT_UNAVAILABLE}`);
				expect(result.output).toContain(`Bash output artifact unavailable: ${ORIGINAL_ARTIFACT_UNAVAILABLE}`);
				expect(result.output).not.toContain("artifact://");
				expect(JSON.stringify(result)).not.toContain("artifact://");
			}
		});
	}

	it("keeps the terminal publisher fallback when only a minimized artifact publisher exists", async () => {
		const originalText = "raw fallback line\n".repeat(128);
		const minimizedText = "minimized fallback line\n".repeat(128);
		setShellFactoryForTests(() => ({
			run: async (_options: unknown, onChunk?: (error: Error | null, chunk: string) => void) => {
				onChunk?.(null, originalText);
				return {
					exitCode: 7,
					cancelled: false,
					timedOut: false,
					minimized: {
						filter: "probe",
						text: minimizedText,
						originalText,
						inputBytes: Buffer.byteLength(originalText),
						outputBytes: Buffer.byteLength(minimizedText),
					},
				};
			},
			abort: async () => undefined,
			close: async () => undefined,
		}));

		let publishCalls = 0;
		let publishedContent: string | undefined;
		const result = await executeBash("unused", {
			cwd: tempDir,
			timeout: 5_000,
			oneShot: true,
			disableShellSnapshot: true,
			spillThreshold: 1024,
			headBytes: 0,
			artifactPublisher: async content => {
				publishCalls += 1;
				publishedContent = content;
				return { status: "published", artifactId: "terminal-fallback" };
			},
		});

		expect(publishCalls).toBe(1);
		expect(publishedContent).toBe(originalText);
		expect(result.exitCode).toBe(7);
		expect(result.cancelled).toBe(false);
		expect(result.truncated).toBe(true);
		expect(result.artifactId).toBe("terminal-fallback");
		expect(result.artifactFailureDiagnostic).toBeUndefined();
		expect(result.output).toContain("minimized fallback line");
		expect(result.output).not.toContain("Bash output artifact unavailable");
	});

	it("returns non-zero exit codes without cancellation", async () => {
		const result = await executeBash("exit 7", { cwd: tempDir, timeout: 5000 });
		expect(result.exitCode).toBe(7);
		expect(result.cancelled).toBe(false);
	});

	it("does not deadlock when a compound pipeline stage writes over a pipe buffer", async () => {
		if (process.platform === "win32") return;

		const result = await executeBash("{ head -c 70000 /dev/zero | tr '\\0' A; echo; } | grep ZZZ || true", {
			cwd: tempDir,
			timeout: 4000,
		});
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
	}, 10_000);

	it("does not deadlock when a for-loop pipeline stage writes over a pipe buffer", async () => {
		if (process.platform === "win32") return;

		const result = await executeBash("for i in $(seq 1 20000); do echo line$i; done | grep ZZZ || true", {
			cwd: tempDir,
			timeout: 4000,
		});
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
	}, 10_000);

	it("does not deadlock when a compound pipeline stage writes over 64 KiB", async () => {
		if (process.platform === "win32") return;

		const result = await executeBash(
			"i=0; while [ $i -lt 20000 ]; do echo line$i; i=$((i + 1)); done | grep ZZZ || true",
			{ cwd: tempDir, timeout: 4000 },
		);
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
	}, 10_000);

	it("preserves byte counts through a compound pipeline stage", async () => {
		if (process.platform === "win32") return;

		const result = await executeBash("{ head -c 200000 /dev/zero | tr '\\0' A; echo; } | wc -c", {
			cwd: tempDir,
			timeout: 4000,
		});
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("200001");
	}, 10_000);

	it("preserves PIPESTATUS and pipefail across a compound pipeline", async () => {
		if (process.platform === "win32") return;

		const result = await executeBash(
			`set -o pipefail; { false; } | true; status=$? statuses=("\${PIPESTATUS[@]}"); printf '%s %s %s\\n' "$status" "\${statuses[0]}" "\${statuses[1]}"`,
			{ cwd: tempDir, timeout: 4000 },
		);
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("1 1 0");
	}, 10_000);

	it("does not deadlock with multiple blocking compound readers", async () => {
		if (process.platform === "win32") return;

		const trigger = path.join(tempDir, "trigger");
		childProcess.execFileSync("mkfifo", [trigger]);
		const stages = Array.from({ length: 32 }, (_, i) => `{ : > stage-${i}; read v; printf '%s\\n' "$v"; }`);
		const started = new Set<string>();
		let released = false;
		const watcher = fs.watch(tempDir, (_event, filename) => {
			if (filename?.startsWith("stage-")) {
				started.add(filename);
				if (!released && started.size === stages.length) {
					released = true;
					fs.writeFileSync(trigger, "x\n");
				}
			}
		});
		let result: BashResult;
		try {
			result = await executeBash(
				`shopt -u lastpipe; { read v < trigger; printf '%s\\n' "$v"; } | ${stages.join(" | ")}`,
				{ cwd: tempDir, timeout: 5000 },
			);
		} finally {
			watcher.close();
		}
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("x");
	}, 10_000);

	it("joins started compound stages after a later launch error", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker");
		const result = await executeBash("{ sleep 1; printf late > marker; } | { :; } <&99", {
			cwd: tempDir,
			timeout: 5000,
		});
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBeDefined();
		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(marker, "utf8")).toBe("late");
	}, 10_000);

	it("joins remaining compound stages after a stage wait error", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker");
		const sessionKey = "pipeline-wait-error";
		const result = await executeBash("{ { :; } <&99; } | { sleep 1; printf late > marker; }", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey,
		});
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBeDefined();
		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(marker, "utf8")).toBe("late");

		const reused = await executeBash("printf reuse-ok", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey,
		});
		expect(reused).toMatchObject({ exitCode: 0, cancelled: false });
		expect(reused.output).toBe("reuse-ok");
	}, 10_000);

	it("preserves parent compound and lastpipe mutations across a compound pipeline", async () => {
		if (process.platform === "win32") return;

		const result = await executeBash(
			"{ value=before; }; { value=changed; printf payload; } | cat >/dev/null; printf 'parent:%s\\n' \"$value\"; shopt -s lastpipe; printf 'line\\n' | { read value; }; printf 'lastpipe:%s\\n' \"$value\"",
			{ cwd: tempDir, timeout: 4000 },
		);
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("parent:before\nlastpipe:line");
	}, 10_000);

	it("preserves simple pipeline behavior alongside compound pipelines", async () => {
		const result = await executeBash("printf 'simple pipeline\\n' | cat", { cwd: tempDir, timeout: 4000 });
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("simple pipeline");
	}, 10_000);

	it("starts the command timeout after isolated shell readiness", async () => {
		if (process.platform === "win32") return;
		setShellFactoryForTests(() => ({
			ready: async () => await Bun.sleep(1_200),
			run: async () => ({ exitCode: 0, cancelled: false, timedOut: false }),
			abort: async () => undefined,
			close: async () => undefined,
		}));

		const startedAt = Date.now();
		const result = await executeBash("printf ready", {
			cwd: tempDir,
			timeout: 1_000,
			sessionKey: "slow-shell-readiness",
			oneShot: true,
		});
		expect(result).toMatchObject({ exitCode: 0, cancelled: false });
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_100);
	});

	it("cancels promptly while isolated shell readiness is stalled", async () => {
		if (process.platform === "win32") return;
		const closeSpy = vi.fn(async () => undefined);
		const readyEntered = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		setShellFactoryForTests(() => ({
			ready: () => {
				readyEntered.resolve();
				return ready.promise;
			},
			run: async () => ({ exitCode: 0, cancelled: false, timedOut: false }),
			abort: async () => undefined,
			close: closeSpy,
		}));

		const controller = new AbortController();
		const promise = executeBash("printf never", {
			cwd: tempDir,
			timeout: 1_000,
			signal: controller.signal,
			sessionKey: "stalled-shell-readiness",
			oneShot: true,
		});
		await readyEntered.promise;
		controller.abort();
		const result = await promise;
		expect(result.cancelled).toBe(true);
		expect(closeSpy).toHaveBeenCalledTimes(1);
	});

	it("owns a starting persistent shell during concurrent disposal", async () => {
		if (process.platform === "win32") return;
		await disposeAllShellSessions();
		const ready = Promise.withResolvers<void>();
		const readyEntered = Promise.withResolvers<void>();
		const closeSpy = vi.fn(async () => undefined);
		const runSpy = vi.fn(async () => ({ exitCode: 0, cancelled: false, timedOut: false }));
		setShellFactoryForTests(() => ({
			ready: async () => {
				readyEntered.resolve();
				await ready.promise;
			},
			run: runSpy,
			abort: async () => undefined,
			close: closeSpy,
		}));

		const execution = executeBash("printf never", {
			cwd: tempDir,
			timeout: 1_000,
			sessionKey: "dispose-during-startup",
		});
		await Promise.race([readyEntered.promise, execution]);
		expect(getShellSessionCount()).toBe(1);

		await disposeAllShellSessions();
		expect(getShellSessionCount()).toBe(0);
		expect(closeSpy).toHaveBeenCalledTimes(1);
		ready.resolve();
		await expect(execution).rejects.toThrow("disposed during startup");
		expect(runSpy).not.toHaveBeenCalled();
		expect(getShellSessionCount()).toBe(0);
	});

	it("coalesces concurrent creation for the same persistent session key", async () => {
		await disposeAllShellSessions();
		const ready = Promise.withResolvers<void>();
		let created = 0;
		let persisted = "";
		setShellFactoryForTests(() => {
			created++;
			return {
				ready: async () => await ready.promise,
				run: async ({ command }: { command: string }) => {
					if (command.startsWith("export ")) persisted = command.slice("export ".length);
					return { exitCode: 0, cancelled: false, timedOut: false, output: persisted };
				},
				abort: async () => undefined,
				close: async () => undefined,
			};
		});

		const first = executeBash("export shared", {
			cwd: tempDir,
			disableShellSnapshot: true,
			sessionKey: "coalesced-startup",
		});
		const second = executeBash("printf shared", {
			cwd: tempDir,
			disableShellSnapshot: true,
			sessionKey: "coalesced-startup",
		});
		await Bun.sleep(25);
		expect(created).toBe(1);
		ready.resolve();
		await Promise.all([first, second]);
		expect(created).toBe(1);
		expect(getShellSessionCount()).toBe(1);
	});

	it("does not create a queued same-key shell after concurrent disposal", async () => {
		const ready = Promise.withResolvers<void>();
		const closeSpy = vi.fn(async () => ready.resolve());
		let created = 0;
		setShellFactoryForTests(() => {
			created++;
			return {
				ready: async () => await ready.promise,
				run: async () => ({ exitCode: 0, cancelled: false, timedOut: false }),
				abort: async () => undefined,
				close: closeSpy,
			};
		});

		const first = executeBash("printf first", {
			cwd: tempDir,
			disableShellSnapshot: true,
			sessionKey: "queued-disposal",
		}).catch(error => error);
		const second = executeBash("printf second", {
			cwd: tempDir,
			disableShellSnapshot: true,
			sessionKey: "queued-disposal",
		}).catch(error => error);
		for (let attempt = 0; attempt < 40 && created === 0; attempt++) await Bun.sleep(5);
		expect(created).toBe(1);
		const disposal = disposeAllShellSessions();
		ready.resolve();
		await disposal;
		const [firstError, secondError] = await Promise.all([first, second]);
		expect(firstError).toBeInstanceOf(Error);
		expect(secondError).toBeInstanceOf(Error);
		expect((firstError as Error).message).toContain("disposed during startup");
		expect((secondError as Error).message).toContain("disposed during startup");
		expect(created).toBe(1);
		expect(closeSpy).toHaveBeenCalled();
		expect(getShellSessionCount()).toBe(0);
	});

	it("contains shell self-signals in a sacrificial child and restores the persistent session", async () => {
		if (process.platform === "win32") return;

		const fixture = path.join(import.meta.dir, "fixtures", "bash-self-signal-repro.ts");
		const child = Bun.spawn([process.execPath, fixture], {
			cwd: path.resolve(import.meta.dir, "../../.."),
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = new Response(child.stdout).text();
		const stderr = new Response(child.stderr).text();
		const completion = await Promise.race([
			child.exited.then(exitCode => ({ kind: "exit" as const, exitCode })),
			Bun.sleep(20_000).then(() => ({ kind: "timeout" as const })),
		]);
		if (completion.kind === "timeout") child.kill("SIGKILL");
		expect(completion.kind).toBe("exit");
		if (completion.kind !== "exit") return;
		const diagnostic = await stderr;
		expect(completion.exitCode, diagnostic).toBe(0);

		const report = JSON.parse(await stdout) as {
			hostPid: number;
			identity: BashResult;
			substitutionIdentity: BashResult;
			timeoutIdentity: BashResult;
			persistent: BashResult;
			builtinTrap: BashResult;
			builtinTrapFinalized: boolean;
			builtinTrapRecovery: BashResult;
			externalTrap: BashResult;
			externalTrapFinalized: boolean;
			externalTrapRecovery: BashResult;
			processGroupTerm: BashResult;
			processGroupTermFinalized: boolean;
			processGroupTermRecovery: BashResult;
			uncatchableKill: BashResult;
			uncatchableKillFinalized: boolean;
			uncatchableKillRecovery: BashResult;
			userSignal: BashResult;
			userSignalFinalized: boolean;
			userSignalRecovery: BashResult;
			descendantSignal: BashResult;
			descendantPid: number;
			descendantGone: boolean;
			alarmSignal: BashResult;
			alarmPid: number;
			alarmGone: boolean;
			parentAlive: boolean;
		};
		const [shellPid, bashPid] = report.identity.output.split("|").map(Number);
		expect(shellPid).toBeGreaterThan(0);
		expect(bashPid).toBe(shellPid);
		expect(shellPid).not.toBe(report.hostPid);
		for (const nested of [report.substitutionIdentity, report.timeoutIdentity]) {
			const [workerPid, childSid, childPgid] = nested.output.trim().split("|").map(Number);
			expect(workerPid).toBe(shellPid);
			expect(childSid).toBe(childPgid);
			expect(childSid).not.toBe(report.hostPid);
			expect(childSid).not.toBe(workerPid);
		}
		expect(report.persistent?.output).toBe("preserved");
		for (const name of ["builtinTrap", "externalTrap"] as const) {
			expect(report[name]).toMatchObject({ exitCode: 133, signal: "SIGTRAP", cancelled: false });
			expect(report[`${name}Finalized`]).toBe(true);
			expect(report[`${name}Recovery`]?.output).toBe("recovered");
		}
		expect(report.processGroupTerm).toMatchObject({ exitCode: 143, signal: "SIGTERM", cancelled: false });
		expect(report.processGroupTermFinalized).toBe(true);
		expect(report.processGroupTermRecovery?.output).toBe("recovered");
		expect(report.uncatchableKill).toMatchObject({ exitCode: 137, signal: "SIGKILL", cancelled: false });
		expect(report.uncatchableKillFinalized).toBe(true);
		expect(report.uncatchableKillRecovery?.output).toBe("recovered");
		expect(report.userSignal).toMatchObject({
			exitCode: 128 + os.constants.signals.SIGUSR1,
			signal: "SIGUSR1",
			cancelled: false,
		});
		expect(report.userSignalFinalized).toBe(true);
		expect(report.userSignalRecovery.output).toBe("recovered");
		expect(report.descendantSignal).toMatchObject({ exitCode: 137, signal: "SIGKILL", cancelled: false });
		expect(report.descendantPid).toBeGreaterThan(0);
		expect(report.descendantGone).toBe(true);
		expect(report.alarmSignal).toMatchObject({ exitCode: 142, signal: "SIGALRM", cancelled: false });
		expect(report.alarmPid).toBeGreaterThan(0);
		expect(report.alarmGone).toBe(true);
		expect(report.parentAlive).toBe(true);
	}, 30_000);

	it("evicts an idle worker that dies before the next same-key command", async () => {
		if (process.platform === "win32") return;
		const sessionKey = "idle-worker-death";
		const identity = await executeBash('printf "%s" "$$"', { cwd: tempDir, timeout: 5_000, sessionKey });
		const workerPid = Number.parseInt(identity.output, 10);
		expect(workerPid).toBeGreaterThan(0);
		process.kill(workerPid, "SIGKILL");
		await Bun.sleep(100);

		const recovered = await executeBash("printf recovered", { cwd: tempDir, timeout: 5_000, sessionKey });
		expect(recovered.output).toBe("recovered");
	});

	it("force-retires a stopped runtime and recovers the same session key", async () => {
		if (process.platform === "win32") return;
		const sessionKey = "stopped-runtime-retirement";
		const startedAt = Date.now();
		const stopped = await executeBash("kill -STOP $$", { cwd: tempDir, timeout: 1_000, sessionKey });
		expect(stopped.cancelled).toBe(true);
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		const recovered = await executeBash("printf recovered", { cwd: tempDir, timeout: 5_000, sessionKey });
		expect(recovered.output).toBe("recovered");
	});

	it("re-admits a queued same-key command after its predecessor self-signals", async () => {
		if (process.platform === "win32") return;
		const sessionKey = "queued-terminal-recovery";
		const killed = executeBash("sleep 0.2; kill -KILL $$", { cwd: tempDir, timeout: 5_000, sessionKey });
		await Bun.sleep(50);
		const recovered = executeBash("printf recovered", { cwd: tempDir, timeout: 5_000, sessionKey });
		await expect(killed).resolves.toMatchObject({ exitCode: 137, signal: "SIGKILL", cancelled: false });
		await expect(recovered).resolves.toMatchObject({ exitCode: 0, output: "recovered", cancelled: false });
	});

	it("force-closes a stopped one-shot runtime", async () => {
		if (process.platform === "win32") return;
		const startedAt = Date.now();
		const result = await executeBash("kill -STOP $$", { cwd: tempDir, oneShot: true, timeout: 1_000 });
		expect(result).toMatchObject({ exitCode: undefined, cancelled: true });
		expect(Date.now() - startedAt).toBeLessThan(5_000);
	});

	it("lets the guardian exit on its own after a graceful close", async () => {
		if (process.platform === "win32") return;
		const spawn = vi.spyOn(childProcess, "spawn");
		const shell = new IsolatedShell();
		const guardian = spawn.mock.results[0]?.value as childProcess.ChildProcess;
		const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
		guardian.once("exit", (code, signal) => exited.resolve({ code, signal }));
		try {
			const result = await shell.run({ command: "true", cwd: tempDir, timeoutMs: 5_000 });
			expect(result.exitCode).toBe(0);
		} finally {
			await shell.close();
		}
		// close() SIGKILLs a guardian that outlives its grace period.
		expect(await exited.promise).toEqual({ code: 0, signal: null });
	});

	it("force-kills the owned group when the guardian is stopped", async () => {
		if (process.platform === "win32") return;
		const shell = new IsolatedShell();
		await shell.ready();
		const supervisorPid = shell.supervisorPid();
		expect(supervisorPid).toBeNumber();
		const guardianPid = piNatives.Process.fromPid(supervisorPid!)?.ppid;
		expect(guardianPid).toBeNumber();
		process.kill(guardianPid!, "SIGSTOP");
		const startedAt = Date.now();
		await shell.close();
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		let supervisorAlive = true;
		for (let attempt = 0; attempt < 100 && supervisorAlive; attempt++) {
			try {
				process.kill(supervisorPid!, 0);
				await Bun.sleep(20);
			} catch {
				supervisorAlive = false;
			}
		}
		expect(supervisorAlive).toBe(false);
	});

	it("maps isolated PPID to the runtime boundary rather than its supervisor", async () => {
		if (process.platform === "win32") return;
		const sessionKey = "ppid-boundary-retirement";
		const killed = await executeBash("kill -KILL $PPID", { cwd: tempDir, timeout: 5_000, sessionKey });
		expect(killed).toMatchObject({ exitCode: 137, signal: "SIGKILL", cancelled: false });
		const recovered = await executeBash("printf recovered", { cwd: tempDir, timeout: 5_000, sessionKey });
		expect(recovered.output).toBe("recovered");
	});

	it("drains the supervisor signal result before terminal fallback", async () => {
		if (process.platform === "win32") return;
		for (let attempt = 0; attempt < 5; attempt++) {
			const result = await executeBash("kill -TRAP $$", {
				cwd: tempDir,
				timeout: 5_000,
				sessionKey: `signal-drain-${attempt}`,
			});
			expect(result).toMatchObject({ exitCode: 133, signal: "SIGTRAP", cancelled: false });
		}
	}, 30_000);

	it("rejects shell-forged unauthenticated control records", async () => {
		if (process.platform !== "linux") return;
		const forged = await executeBash(
			`printf '%s\\n' '{"type":"result","id":1,"result":{"exitCode":0,"cancelled":false,"timedOut":false}}' > /proc/$PPID/fd/1; printf genuine`,
			{ cwd: tempDir, timeout: 5_000, sessionKey: "forged-control-record" },
		);
		expect(forged).toMatchObject({ exitCode: 0, cancelled: false });
		expect(forged.output).toContain("genuine");
	});

	it("rejects control records without the exact private token", () => {
		const forged = JSON.stringify({ type: "result", token: "forged", id: 1, result: { exitCode: 0 } });
		const valid = JSON.stringify({ type: "ready", token: "private" });
		expect(parseAuthenticatedWorkerResponse(forged, "private")).toBeUndefined();
		expect(parseAuthenticatedWorkerResponse(valid, "private")).toEqual({ type: "ready", token: "private" });
	});

	it("decodes protocol lines across split multibyte UTF-8 chunks", () => {
		const lines: string[] = [];
		const decoder = createUtf8LineDecoder(line => lines.push(line));
		const encoded = new TextEncoder().encode('한글-output\n{"type":"ready"}\n');
		decoder.push(encoded.subarray(0, 1));
		decoder.push(encoded.subarray(1, 2));
		decoder.push(encoded.subarray(2, 5));
		decoder.push(encoded.subarray(5));
		decoder.end();
		expect(lines).toEqual(["한글-output", '{"type":"ready"}']);
	});

	it("bounds unterminated unauthenticated protocol bytes", () => {
		let overflowed = 0;
		const decoder = createUtf8LineDecoder(() => undefined, {
			maxBufferedBytes: 8,
			onOverflow: () => overflowed++,
		});
		decoder.push(new TextEncoder().encode("12345678"));
		decoder.push(new TextEncoder().encode("9"));
		decoder.push(new TextEncoder().encode("ignored"));
		expect(overflowed).toBe(1);
	});

	it("accepts worst-case escaped supported final protocol records", () => {
		let receivedBytes = 0;
		let overflowed = 0;
		const decoder = createUtf8LineDecoder(
			line => {
				receivedBytes = Buffer.byteLength(line);
			},
			{ onOverflow: () => overflowed++ },
		);
		const captured = "\0".repeat(4 * 1024 * 1024);
		const line = JSON.stringify({ text: captured, originalText: captured });
		decoder.push(new TextEncoder().encode(`${line}\n`));
		decoder.end();
		expect(overflowed).toBe(0);
		expect(receivedBytes).toBe(Buffer.byteLength(line));
	});

	it("does not expose ownership ledger secrets to shell commands or their supervisor parent", async () => {
		if (process.platform !== "linux") return;
		// Simple-command pipelines keep this independent of environment size: a brace
		// group as a non-final pipeline stage runs in-process and deadlocks once it
		// writes more than one pipe buffer (64 KiB), which large CI environments exceed.
		const result = await executeBash(
			"env | grep 'GJC_SHELL_OWNERSHIP_LEDGER_'; tr '\\0' '\\n' < /proc/$PPID/environ | grep 'GJC_SHELL_OWNERSHIP_LEDGER_'; true",
			{ cwd: tempDir, timeout: 5_000, sessionKey: "ownership-secret-scrub" },
		);
		expect(result).toMatchObject({ exitCode: 0, output: "" });
	});

	it("reaps an escaped child after its recorded root exits before group death", async () => {
		if (process.platform === "win32") return;
		const shell = new IsolatedShell();
		const pidFile = path.join(tempDir, "vanished-root-setsid.pid");
		try {
			const result = await shell.run({
				command: `python3 -c 'import os,time; pid=os.fork(); (os.setsid(), open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid())), time.sleep(30)) if pid == 0 else None'; while [ ! -s "${pidFile}" ]; do sleep 0.01; done; kill -KILL 0`,
				cwd: tempDir,
				timeoutMs: 10_000,
			});
			expect(result.signal).toBe("SIGKILL");
			const descendantPid = Number.parseInt(await Bun.file(pidFile).text(), 10);
			let alive = true;
			for (let attempt = 0; attempt < 100 && alive; attempt++) {
				try {
					process.kill(descendantPid, 0);
					await Bun.sleep(20);
				} catch {
					alive = false;
				}
			}
			expect(alive).toBe(false);
		} finally {
			await shell.close();
		}
	});

	it("reaps a reparented grandchild when the embedded timeout builtin expires", async () => {
		if (process.platform === "win32") return;
		const pidFile = path.join(tempDir, "timeout-grandchild.pid");
		const sessionKey = "contained-timeout-grandchild";
		// Resolve launcher shims before the 100 ms child deadline; pyenv startup
		// can exceed that deadline before the descendant fixture even starts.
		const python = (await $`python3 -c "import sys; print(sys.executable)"`.quiet().text()).trim();
		expect(path.isAbsolute(python)).toBe(true);
		const command = `timeout 0.1 ${$.escape(python)} -c 'import os,signal,time; pid=os.fork(); (open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid())), signal.signal(signal.SIGTERM, signal.SIG_IGN), time.sleep(30)) if pid == 0 else time.sleep(30)'`;
		const startedAt = Date.now();
		const result = await executeBash(command, { cwd: tempDir, timeout: 5_000, sessionKey });
		expect(result).toMatchObject({ exitCode: 124, cancelled: false });
		expect(Date.now() - startedAt).toBeLessThan(3_000);
		const grandchildPid = Number.parseInt(await Bun.file(pidFile).text(), 10);
		expect(grandchildPid).toBeGreaterThan(0);
		let gone = false;
		for (let attempt = 0; attempt < 40; attempt++) {
			try {
				process.kill(grandchildPid, 0);
				await Bun.sleep(25);
			} catch {
				gone = true;
				break;
			}
		}
		expect(gone).toBe(true);
		const recovered = await executeBash("printf recovered", { cwd: tempDir, timeout: 5_000, sessionKey });
		expect(recovered.output).toBe("recovered");
	}, 30_000);

	it("evicts a worker that fails during initialization", async () => {
		if (process.platform === "win32") return;
		let creations = 0;
		setShellFactoryForTests(options => {
			creations++;
			return creations === 1
				? new IsolatedShell(options, { workerArgv: [process.execPath, "-e", "process.exit(23)"] })
				: new IsolatedShell(options);
		});
		await expect(
			executeBash("printf first", { cwd: tempDir, timeout: 5_000, sessionKey: "init-failure" }),
		).rejects.toThrow("exit code 23");

		const recovered = await executeBash("printf recovered", {
			cwd: tempDir,
			timeout: 5_000,
			sessionKey: "init-failure",
		});
		expect(recovered.output).toBe("recovered");
	});

	it("bounds close while a worker is stalled before readiness", async () => {
		if (process.platform === "win32") return;
		const shell = new IsolatedShell(undefined, {
			workerArgv: [process.execPath, "-e", "process.stdin.resume(); setInterval(() => {}, 1000)"],
		});
		const startedAt = Date.now();
		await shell.close();
		expect(Date.now() - startedAt).toBeLessThan(2_000);
	});

	it.each([
		"run",
		"abort",
		"close",
		"close-before-ready",
	] as const)("retires an unsent isolated %s request before terminal cleanup", async operation => {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			exitCode: null,
			signalCode: null,
			kill: vi.fn((): boolean => {
				queueMicrotask(() => child.emit("close", 0, null));
				return true;
			}),
		});
		// A live child whose input has closed deterministically exercises the
		// gap between request registration and successful protocol dispatch.
		vi.spyOn(childProcess, "spawn").mockReturnValue(child as unknown as childProcess.ChildProcessWithoutNullStreams);
		let token: string | undefined;
		stdin.once("data", chunk => {
			token = JSON.parse(String(chunk)).token;
		});
		const onTerminal = vi.fn();
		const shell = new IsolatedShell(undefined, { onTerminal });
		const controller = new AbortController();
		const removeListener = vi.spyOn(controller.signal, "removeEventListener");
		try {
			const closing = operation === "close-before-ready" ? shell.close() : undefined;
			stdin.end();
			expect(stdin.writable).toBe(false);
			stdout.write(`${JSON.stringify({ type: "ready", token })}\n`);
			await shell.ready();
			if (operation === "run") {
				await expect(shell.run({ command: "echo unsent", signal: controller.signal })).rejects.toThrow(
					"Isolated shell worker input is closed.",
				);
				expect(shell.isRunSignalActive(controller.signal)).toBe(false);
				expect(shell.wasRunSignalDispatched(controller.signal)).toBe(false);
				expect(removeListener).toHaveBeenCalledTimes(1);
				const abort = vi.spyOn(shell, "abort");
				controller.abort();
				expect(abort).not.toHaveBeenCalled();
			} else if (operation === "abort") {
				await expect(shell.abort()).rejects.toThrow("Isolated shell worker input is closed.");
			}
			await (closing ?? shell.close());
			// Let Bun's ordinary unhandled-rejection check run. Before the fix,
			// close rejected the abandoned deferred even though its caller had
			// already observed the send error (also for close's own request).
			await Bun.sleep(0);
			expect(shell.isTerminal()).toBe(true);
			expect(onTerminal).toHaveBeenCalledTimes(1);
			expect(child.kill).toHaveBeenCalledTimes(1);
		} finally {
			await shell.close();
			stdin.destroy();
			stdout.destroy();
			stderr.destroy();
		}
	});

	it("observes an abort rejection while the run is still settling", async () => {
		const started = Promise.withResolvers<void>();
		const run = Promise.withResolvers<{ exitCode: number; cancelled: boolean; timedOut: boolean }>();
		const abortError = new Error("abort acknowledgement failed");
		const abort = vi.fn(async () => {
			throw abortError;
		});
		setShellFactoryForTests(() => ({
			run: () => {
				started.resolve();
				return run.promise;
			},
			abort,
			close: async () => undefined,
		}));
		const controller = new AbortController();
		const execution = executeBash("unused", {
			cwd: tempDir,
			oneShot: true,
			timeout: null,
			disableShellSnapshot: true,
			signal: controller.signal,
		});
		try {
			await started.promise;
			controller.abort();
			// Cross a real event-loop boundary with the run deliberately pending.
			// Delaying the abort observer until run cleanup reports an unhandled error.
			await Bun.sleep(0);
			expect(abort).toHaveBeenCalledTimes(1);
		} finally {
			run.resolve({ exitCode: 0, cancelled: true, timedOut: false });
			const result = await execution;
			expect(result.cancelled).toBe(true);
		}
	});

	it.each([
		"pending",
		"settled",
	] as const)("observes an isolated abort rejected by close with the run %s", async runState => {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			exitCode: null as number | null,
			signalCode: null,
			kill: vi.fn(() => true),
		});
		vi.spyOn(childProcess, "spawn").mockReturnValue(child as unknown as childProcess.ChildProcessWithoutNullStreams);
		const dispatched = Promise.withResolvers<{ token: string; id: number }>();
		const abortDispatched = Promise.withResolvers<void>();
		const requests: string[] = [];
		stdin.on("data", chunk => {
			const request = JSON.parse(String(chunk));
			requests.push(request.type);
			if (request.type === "init") {
				queueMicrotask(() => stdout.write(`${JSON.stringify({ type: "ready", token: request.token })}\n`));
			} else if (request.type === "run") {
				dispatched.resolve(request);
			} else if (request.type === "abort") {
				// Leave the acknowledgement pending until worker teardown rejects it.
				abortDispatched.resolve();
			} else if (request.type === "close") {
				child.exitCode = 0;
				child.emit("close", 0, null);
			}
		});
		let shell: IsolatedShell | undefined;
		setShellFactoryForTests(options => {
			shell = new IsolatedShell(options);
			return shell;
		});
		const controller = new AbortController();
		const execution = executeBash("echo monitor-line", {
			cwd: tempDir,
			oneShot: true,
			timeout: null,
			disableShellSnapshot: true,
			signal: controller.signal,
			onRawChunk: () => controller.abort(),
		});
		try {
			const { token, id } = await dispatched.promise;
			const chunk = { type: "chunk", token, id, chunk: "monitor-line\n" };
			const result = { type: "result", token, id, result: { exitCode: 0, cancelled: false, timedOut: false } };
			// Match Monitor's synchronous first-line cancellation. In the settled
			// case the result arrives in the same read, before cancellation resumes.
			stdout.write(`${JSON.stringify(chunk)}\n${runState === "settled" ? `${JSON.stringify(result)}\n` : ""}`);
			await abortDispatched.promise;
			if (runState === "pending") await shell!.close();
			const resultValue = await execution;
			await Bun.sleep(0);
			expect(resultValue.cancelled).toBe(true);
			expect(requests).toEqual(["init", "run", "abort", "close"]);
			expect(shell!.isTerminal()).toBe(true);
		} finally {
			await shell?.close();
			stdin.destroy();
			stdout.destroy();
			stderr.destroy();
		}
	});

	it("does not execute or globally abort a cancelled queued isolated run", async () => {
		if (process.platform === "win32") return;
		const shell = new IsolatedShell();
		const sideEffect = path.join(tempDir, "cancelled-queued-run");
		try {
			const active = shell.run({ command: "sleep 0.4; printf active", cwd: tempDir, timeoutMs: 5_000 });
			const controller = new AbortController();
			const queued = shell.run({
				command: `printf queued > '${sideEffect}'`,
				cwd: tempDir,
				signal: controller.signal,
				timeoutMs: 5_000,
			});
			controller.abort();
			expect(await active).toMatchObject({ exitCode: 0, cancelled: false });
			expect(await queued).toMatchObject({ cancelled: true });
			expect(fs.existsSync(sideEffect)).toBe(false);
		} finally {
			await shell.close();
		}
	});

	// The `--smoke-test` probe starts a long run, then bails out if its readiness
	// marker never appears. That failure path must not leave the worker or the
	// abandoned run behind, so pin the abort-then-close teardown it relies on:
	// the run settles promptly, the supervisor is gone, and the command's own
	// side effect never lands.
	it("cuts and settles an in-flight isolated run when the smoke path abandons it", async () => {
		if (process.platform === "win32") return;
		const shell = new IsolatedShell();
		const marker = path.join(tempDir, "abandoned-probe-side-effect");
		const abandoned = shell.run({ command: `sleep 30; printf late > '${marker}'`, cwd: tempDir, timeoutMs: 60_000 });
		// Attach the observer before teardown: retiring the worker settles the
		// pending run, and a handler attached afterwards would see it unhandled.
		const settled = abandoned.then(
			() => "settled" as const,
			() => "settled" as const,
		);
		await shell.ready();
		const supervisorPid = shell.supervisorPid();

		const startedAt = Date.now();
		await shell.abort();
		await shell.close();
		expect(await settled).toBe("settled");
		// Bounded: teardown must not wait out the command's own 30s sleep.
		expect(Date.now() - startedAt).toBeLessThan(10_000);

		if (supervisorPid !== undefined) {
			let supervisorGone = false;
			for (let attempt = 0; attempt < 400; attempt++) {
				try {
					process.kill(supervisorPid, 0);
					await Bun.sleep(25);
				} catch {
					supervisorGone = true;
					break;
				}
			}
			expect(supervisorGone).toBe(true);
		}
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("does not cancel the active executeBash call when a queued same-key call is aborted", async () => {
		if (process.platform === "win32") return;
		const sessionKey = "queued-executor-cancellation";
		const sideEffect = path.join(tempDir, "cancelled-queued-executor");
		const activeReady = path.join(tempDir, "active-executor-ready");
		const active = executeBash(`touch '${activeReady}'; sleep 1; printf active`, {
			cwd: tempDir,
			sessionKey,
			timeout: 5_000,
		});
		for (let attempt = 0; attempt < 100 && !fs.existsSync(activeReady); attempt++) await Bun.sleep(10);
		const controller = new AbortController();
		const queued = executeBash(`printf queued > '${sideEffect}'`, {
			cwd: tempDir,
			sessionKey,
			signal: controller.signal,
			timeout: 5_000,
		});
		await Bun.sleep(50);
		const abortedAt = Date.now();
		controller.abort();
		expect(await queued).toMatchObject({ cancelled: true });
		expect(Date.now() - abortedAt).toBeLessThan(500);
		expect(await active).toMatchObject({ output: "active", cancelled: false });
		expect(fs.existsSync(sideEffect)).toBe(false);
	});

	it("does not cancel the active executeBash call when a queued same-key call times out", async () => {
		if (process.platform === "win32") return;
		const sessionKey = "queued-executor-timeout";
		const sideEffect = path.join(tempDir, "timed-out-queued-executor");
		const activeReady = path.join(tempDir, "active-timeout-ready");
		const active = executeBash(`touch '${activeReady}'; sleep 2; printf active`, {
			cwd: tempDir,
			sessionKey,
			timeout: 5_000,
		});
		for (let attempt = 0; attempt < 100 && !fs.existsSync(activeReady); attempt++) await Bun.sleep(10);
		const queued = executeBash(`printf queued > '${sideEffect}'`, {
			cwd: tempDir,
			sessionKey,
			timeout: 1_000,
		});
		const timeoutStartedAt = Date.now();
		expect(await queued).toMatchObject({ cancelled: true });
		expect(Date.now() - timeoutStartedAt).toBeLessThan(1_500);
		expect(await active).toMatchObject({ output: "active", cancelled: false });
		expect(fs.existsSync(sideEffect)).toBe(false);
	});

	it("reaps the owned process group when the supervisor exits first", async () => {
		if (process.platform === "win32") return;
		const shell = new IsolatedShell();
		const pidFile = path.join(tempDir, "supervisor-first-child.pid");
		try {
			const running = shell.run({
				command: `/bin/sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 30' & while [ ! -s "${pidFile}" ]; do sleep 0.01; done; sleep 30`,
				cwd: tempDir,
				timeoutMs: 35_000,
			});
			for (let attempt = 0; attempt < 100 && !fs.existsSync(pidFile); attempt++) await Bun.sleep(20);
			const descendantPid = Number.parseInt(await Bun.file(pidFile).text(), 10);
			const supervisorPid = shell.supervisorPid();
			expect(supervisorPid).toBeGreaterThan(0);
			process.kill(supervisorPid!, "SIGKILL");
			expect(await running).toMatchObject({
				exitCode: 128 + os.constants.signals.SIGKILL,
				signal: "SIGKILL",
				cancelled: false,
			});
			let alive = true;
			for (let attempt = 0; attempt < 100 && alive; attempt++) {
				try {
					process.kill(descendantPid, 0);
					await Bun.sleep(20);
				} catch {
					alive = false;
				}
			}
			expect(alive).toBe(false);
		} finally {
			await shell.close();
		}
	});

	it("reaps a new-session descendant when the runtime dies first", async () => {
		if (process.platform !== "linux") return;
		const shell = new IsolatedShell();
		const pidFile = path.join(tempDir, "runtime-first-setsid.pid");
		try {
			const result = await shell.run({
				command: `setsid /bin/sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 30' & while [ ! -s "${pidFile}" ]; do sleep 0.01; done; kill -KILL $$`,
				cwd: tempDir,
				timeoutMs: 10_000,
			});
			expect(result).toMatchObject({
				exitCode: 128 + os.constants.signals.SIGKILL,
				signal: "SIGKILL",
				cancelled: false,
			});
			const descendantPid = Number.parseInt(await Bun.file(pidFile).text(), 10);
			let alive = true;
			for (let attempt = 0; attempt < 100 && alive; attempt++) {
				try {
					process.kill(descendantPid, 0);
					await Bun.sleep(20);
				} catch {
					alive = false;
				}
			}
			expect(alive).toBe(false);
		} finally {
			await shell.close();
		}
	});

	it("reaps a new-session descendant when an uncatchable group signal kills the owned boundary", async () => {
		if (process.platform === "win32") return;
		const shell = new IsolatedShell();
		const pidFile = path.join(tempDir, "group-kill-setsid.pid");
		try {
			const result = await shell.run({
				command: `python3 -c 'import os,signal,time; pid=os.fork(); os._exit(0) if pid else None; os.setsid(); os.closerange(3, 256); signal.signal(signal.SIGTERM, signal.SIG_IGN); open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid())); time.sleep(30)' & while [ ! -s "${pidFile}" ]; do sleep 0.01; done; kill -KILL 0`,
				cwd: tempDir,
				timeoutMs: 10_000,
			});
			expect(result).toMatchObject({
				exitCode: 128 + os.constants.signals.SIGKILL,
				signal: "SIGKILL",
				cancelled: false,
			});
			const descendantPid = Number.parseInt(await Bun.file(pidFile).text(), 10);
			let alive = true;
			for (let attempt = 0; attempt < 100 && alive; attempt++) {
				try {
					process.kill(descendantPid, 0);
					await Bun.sleep(20);
				} catch {
					alive = false;
				}
			}
			expect(alive).toBe(false);
		} finally {
			await shell.close();
		}
	});

	// A normally completed run releases every session it detached into, so the broker
	// identity rule only decides anything for a run that is cancelled (#7998's
	// cancelled watcher job). Sparing requires the genuine broker launch, so this starts
	// a real broker through ensureBroker inside the guarded command.
	it("spares the published SDK broker and its session hosts but reaps other detached descendants of a cancelled run (#7998)", async () => {
		if (process.platform !== "darwin") return;
		const agentDir = path.join(tempDir, "agent");
		const strayFile = path.join(tempDir, "stray.pid");
		const readyFile = path.join(tempDir, "ready");
		const ensurePath = path.join(import.meta.dir, "../src/sdk/broker/ensure.ts");
		const starter = `import { ensureBroker } from ${JSON.stringify(ensurePath)}; await ensureBroker({ agentDir: ${JSON.stringify(agentDir)} });`;
		const stray = `import os,time\nif os.fork(): os._exit(0)\nos.setsid()\nos.closerange(3, 256)\nopen(${JSON.stringify(strayFile)}, "w").write(str(os.getpid()))\ntime.sleep(60)\n`;
		const command = [
			`python3 -c ${$.escape(stray)} </dev/null >/dev/null 2>&1 &`,
			`${$.escape(process.execPath)} --no-env-file -e ${$.escape(starter)} </dev/null >/dev/null 2>&1 &`,
			`while [ ! -s ${$.escape(readyFile)} ]; do sleep 0.01; done`,
			"sleep 30",
		].join("\n");
		const shell = new IsolatedShell();
		const controller = new AbortController();
		let client: SdkClient | undefined;
		let brokerIdentity: { pid: number; incarnation: string } | undefined;
		let hostIdentity: { pid: number; incarnation: string } | undefined;
		let sessionId: string | undefined;
		try {
			const run = shell.run({ command, cwd: tempDir, timeoutMs: 50_000, signal: controller.signal });
			let discovery = await readBrokerDiscovery(agentDir);
			for (let attempt = 0; attempt < 1_000 && !discovery; attempt++) {
				await Bun.sleep(20);
				discovery = await readBrokerDiscovery(agentDir);
			}
			if (!discovery) throw new Error("The guarded command did not publish a broker.");
			brokerIdentity = { pid: discovery.pid, incarnation: discovery.incarnation };
			const brokerCommand = resolveSdkInternalSpawnCommand("broker-internal");
			expect(piNatives.Process.fromPid(discovery.pid)?.args()).toEqual([
				brokerCommand.file,
				...brokerCommand.args,
				"--agent-dir",
				agentDir,
			]);
			client = await SdkClient.connect(discovery.url, discovery.token, { timeoutMs: 25_000, reconnectAttempts: 0 });
			const created = (await client.global(
				"session.create",
				{ cwd: tempDir, readinessTimeoutMs: 20_000 },
				{ idempotencyKey: "guardian-session-create" },
			)) as { result: { sessionId: string } };
			sessionId = created.result.sessionId;
			const index = await new SessionIndex(agentDir).open();
			const host = index.listSessionIdentities().find(row => row.sessionId === sessionId && row.live);
			if (!host?.processIncarnation)
				throw new Error("The genuine session host did not publish its process identity.");
			hostIdentity = { pid: host.pid, incarnation: host.processIncarnation };
			expect(piNatives.Process.fromPid(host.pid)?.ppid).toBe(discovery.pid);
			for (let attempt = 0; attempt < 1_000 && !fs.existsSync(strayFile); attempt++) await Bun.sleep(20);
			const strayPid = Number.parseInt(fs.readFileSync(strayFile, "utf8"), 10);
			expect(Number.isSafeInteger(strayPid)).toBe(true);
			await Bun.write(readyFile, "1");
			await Bun.sleep(50);
			controller.abort();
			expect(await run).toMatchObject({ cancelled: true });
			await shell.close();
			for (let attempt = 0; attempt < 100 && processIncarnation(strayPid); attempt++) await Bun.sleep(20);
			expect(processIncarnation(strayPid)).toBeUndefined();
			expect(processIncarnation(discovery.pid)).toBe(discovery.incarnation);
			expect(processIncarnation(host.pid)).toBe(host.processIncarnation);
			expect(await client.global("broker.status")).toMatchObject({ ok: true });
		} finally {
			await shell.close();
			if (client && sessionId) {
				await client
					.global("session.close", { sessionId }, { idempotencyKey: "guardian-session-close" })
					.catch(() => {});
			}
			await client?.close();
			for (const identity of [hostIdentity, brokerIdentity]) {
				if (!identity) continue;
				const reference = piNatives.Process.fromPid(identity.pid);
				if (reference?.incarnation === identity.incarnation) reference.killTree(9);
			}
		}
	}, 60_000);

	it("spares a verified foreign-install broker that a client reuses across a cancelled run", async () => {
		if (process.platform !== "darwin") return;
		const agentDir = path.join(tempDir, "agent");
		const packageRoot = path.join(import.meta.dir, "..");
		const foreignInstall = path.join(tempDir, "foreign-install");
		fs.symlinkSync(packageRoot, foreignInstall, "dir");
		const foreignSource = path.join(foreignInstall, "src");
		const foreignCli = path.join(foreignSource, "cli.ts");
		const foreignConfig = path.join(foreignSource, "sdk", "broker", "internal-source.bunfig.toml");
		const foreignBrokerDir = path.join(foreignSource, "sdk", "broker");
		const bunExecutable = fs.realpathSync(process.execPath);
		const starterFile = path.join(tempDir, "start-foreign-broker.mjs");
		await Bun.write(
			starterFile,
			[
				`import { spawn } from "node:child_process";`,
				`const env = { ...process.env };`,
				`for (const name of Object.keys(env)) {`,
				`  if (/^(?:GJC_SESSION_|GJC_COORDINATOR_|GJC_MANAGED_OWNER_|GJC_TMUX_OWNER_|GJC_MASTER_|GJC_STATE_ROOT$|TMUX$|BUN_OPTIONS$)/.test(name)) delete env[name];`,
				`}`,
				`const child = spawn(${JSON.stringify(bunExecutable)}, [`,
				`  "--no-env-file",`,
				`  ${JSON.stringify(`--config=${foreignConfig}`)},`,
				`  ${JSON.stringify(foreignCli)},`,
				`  "sdk", "broker-internal", "--agent-dir", ${JSON.stringify(agentDir)},`,
				`], { detached: true, stdio: "ignore", env, cwd: ${JSON.stringify(foreignBrokerDir)} });`,
				`child.unref();`,
			].join("\n"),
		);
		const command = `${$.escape(bunExecutable)} ${$.escape(starterFile)} </dev/null >/dev/null 2>&1 &\nsleep 30`;
		const shell = new IsolatedShell();
		const controller = new AbortController();
		let client: SdkClient | undefined;
		let brokerIdentity: { pid: number; incarnation: string } | undefined;
		let hostIdentity: { pid: number; incarnation: string } | undefined;
		let sessionId: string | undefined;
		try {
			const run = shell.run({ command, cwd: tempDir, timeoutMs: 50_000, signal: controller.signal });
			let discovery = await readBrokerDiscovery(agentDir);
			for (let attempt = 0; attempt < 1_000 && !discovery; attempt++) {
				await Bun.sleep(20);
				discovery = await readBrokerDiscovery(agentDir);
			}
			if (!discovery) throw new Error("The guarded command did not publish the foreign broker.");
			brokerIdentity = { pid: discovery.pid, incarnation: discovery.incarnation };
			const foreignArgs = piNatives.Process.fromPid(discovery.pid)?.args();
			expect(foreignArgs?.[0]).toBe(bunExecutable);
			expect(foreignArgs?.[2]).toBe(`--config=${foreignConfig}`);
			expect(foreignArgs?.[3]).toBe(foreignCli);
			// A local client's ensureBroker must reuse this same-version foreign broker.
			const reused = await ensureBroker({ agentDir });
			expect(reused.ownerId).toBe(discovery.ownerId);
			expect(reused.pid).toBe(discovery.pid);
			client = await SdkClient.connect(reused.url, reused.token, { timeoutMs: 25_000, reconnectAttempts: 0 });
			const created = (await client.global(
				"session.create",
				{ cwd: tempDir, readinessTimeoutMs: 20_000 },
				{ idempotencyKey: "guardian-foreign-session-create" },
			)) as { result: { sessionId: string } };
			sessionId = created.result.sessionId;
			const index = await new SessionIndex(agentDir).open();
			const host = index.listSessionIdentities().find(row => row.sessionId === sessionId && row.live);
			if (!host?.processIncarnation)
				throw new Error("The foreign broker's session host did not publish its process identity.");
			hostIdentity = { pid: host.pid, incarnation: host.processIncarnation };
			await Bun.sleep(50);
			controller.abort();
			expect(await run).toMatchObject({ cancelled: true });
			await shell.close();
			expect(processIncarnation(discovery.pid)).toBe(discovery.incarnation);
			expect(processIncarnation(host.pid)).toBe(host.processIncarnation);
			expect(await client.global("broker.status")).toMatchObject({ ok: true });
		} finally {
			await shell.close();
			if (client && sessionId) {
				await client
					.global("session.close", { sessionId }, { idempotencyKey: "guardian-foreign-session-close" })
					.catch(() => {});
			}
			await client?.close();
			for (const identity of [hostIdentity, brokerIdentity]) {
				if (!identity) continue;
				const reference = piNatives.Process.fromPid(identity.pid);
				if (reference?.incarnation === identity.incarnation) reference.killTree(9);
			}
		}
	}, 60_000);

	it("reaps a broker-shaped descendant of a cancelled run that is not the published broker (#7998)", async () => {
		if (process.platform !== "darwin") return;
		const agentDir = path.join(tempDir, "agent");
		const brokerFile = path.join(tempDir, "impostor.pid");
		fs.mkdirSync(path.join(agentDir, "sdk"), { recursive: true });
		// Discovery names a different (live) process: this shell's test runner.
		fs.writeFileSync(
			path.join(agentDir, "sdk", "broker.json"),
			JSON.stringify({
				version: 1,
				protocolVersion: 3,
				packageGeneration: "test",
				host: "127.0.0.1",
				port: 45_678,
				url: "ws://127.0.0.1:45678",
				token: "test-token",
				pid: process.pid,
				incarnation: processIncarnation(process.pid),
				heartbeatAt: Date.now(),
			}),
		);
		const code = `import os,time\nif os.fork(): os._exit(0)\nos.setsid()\nos.closerange(3, 256)\nopen(${JSON.stringify(brokerFile)}, "w").write(str(os.getpid()))\ntime.sleep(60)\n`;
		const shell = new IsolatedShell();
		const controller = new AbortController();
		let impostorPid: number | undefined;
		try {
			const run = shell.run({
				command: `python3 -c ${$.escape(code)} sdk broker-internal --agent-dir ${$.escape(agentDir)} </dev/null >/dev/null 2>&1 &\nwhile [ ! -s ${$.escape(brokerFile)} ]; do sleep 0.01; done\nsleep 30`,
				cwd: tempDir,
				timeoutMs: 10_000,
				signal: controller.signal,
			});
			// Bounded: a shell that settles first (the child failed before publishing) fails
			// the test now instead of leaving it pending.
			let settled = false;
			void run.finally(() => {
				settled = true;
			});
			const deadline = Date.now() + 5_000;
			while (!fs.existsSync(brokerFile) || fs.statSync(brokerFile).size === 0) {
				if (settled)
					throw new Error(`shell settled before the impostor published its pid: ${JSON.stringify(await run)}`);
				if (Date.now() > deadline) throw new Error("impostor did not publish its pid within 5s");
				await Bun.sleep(10);
			}
			controller.abort();
			expect(await run).toMatchObject({ cancelled: true });
			impostorPid = Number.parseInt(fs.readFileSync(brokerFile, "utf8"), 10);
			await shell.close();
			let alive = true;
			for (let attempt = 0; attempt < 100 && alive; attempt++) {
				try {
					process.kill(impostorPid, 0);
					await Bun.sleep(20);
				} catch {
					alive = false;
				}
			}
			expect(alive).toBe(false);
		} finally {
			await shell.close();
			if (impostorPid) {
				try {
					process.kill(impostorPid, "SIGKILL");
				} catch {}
			}
		}
	});

	it("scrubs inherited managed transcript paths from shell sessions", async () => {
		const previousSessionFile = process.env.GJC_SESSION_FILE;
		const previousOwnerPath = process.env.GJC_MANAGED_OWNER_TRANSCRIPT_PATH;
		process.env.GJC_SESSION_FILE = "/managed/session.jsonl";
		process.env.GJC_MANAGED_OWNER_TRANSCRIPT_PATH = "/managed/owner.jsonl";
		try {
			await disposeAllShellSessions();
			const result = await executeBash(
				'printf "%s|%s" "$(printenv GJC_SESSION_FILE || printf unset)" "$(printenv GJC_MANAGED_OWNER_TRANSCRIPT_PATH || printf unset)"',
				{
					cwd: tempDir,
					timeout: 5000,
					sessionKey: "managed-env-scrub",
				},
			);
			expect(result.output).toBe("unset|unset");
		} finally {
			if (previousSessionFile === undefined) delete process.env.GJC_SESSION_FILE;
			else process.env.GJC_SESSION_FILE = previousSessionFile;
			if (previousOwnerPath === undefined) delete process.env.GJC_MANAGED_OWNER_TRANSCRIPT_PATH;
			else process.env.GJC_MANAGED_OWNER_TRANSCRIPT_PATH = previousOwnerPath;
			await disposeAllShellSessions();
		}
	});

	it("unsets all managed-owner env vars to allow nested admission to return fresh (issue #6139)", async () => {
		const previousRun = process.env.GJC_MANAGED_OWNER_RUN_ID;
		const previousIncarnation = process.env.GJC_MANAGED_OWNER_INCARNATION;
		const previousToken = process.env.GJC_MANAGED_OWNER_CHILD_TOKEN;
		const previousStateDir = process.env.GJC_TMUX_OWNER_STATE_DIR;
		const previousGeneration = process.env.GJC_TMUX_OWNER_GENERATION;
		const previousPredecessorToken = process.env.GJC_MANAGED_OWNER_PREDECESSOR_TOKEN;
		const previousRedactCmd = process.env.GJC_MANAGED_OWNER_REDACT_COMMAND;

		// Set managed-owner env vars to simulate nested environment
		process.env.GJC_MANAGED_OWNER_RUN_ID = "test-run-id";
		process.env.GJC_MANAGED_OWNER_INCARNATION = "test-incarnation";
		process.env.GJC_MANAGED_OWNER_CHILD_TOKEN = "test-token";
		process.env.GJC_TMUX_OWNER_STATE_DIR = "/test/state";
		process.env.GJC_TMUX_OWNER_GENERATION = "test-gen";
		process.env.GJC_MANAGED_OWNER_PREDECESSOR_TOKEN = "test-pred-token";
		process.env.GJC_MANAGED_OWNER_REDACT_COMMAND = "1";

		try {
			await disposeAllShellSessions();
			// Explicitly unset managed-owner vars like the bash tool does
			const unsetEnv = [
				"GJC_MANAGED_OWNER_CHILD_TOKEN",
				"GJC_COORDINATOR_SESSION_ID",
				"GJC_TMUX_OWNER_GENERATION",
				"GJC_TMUX_OWNER_STATE_DIR",
				"GJC_MANAGED_OWNER_RUN_ID",
				"GJC_MANAGED_OWNER_INCARNATION",
				"GJC_MANAGED_OWNER_REDACT_COMMAND",
				"GJC_MANAGED_OWNER_PREDECESSOR_TOKEN",
				"GJC_MANAGED_OWNER_PREDECESSOR_GENERATION",
				"GJC_MANAGED_OWNER_PREDECESSOR_RUN_ID",
				"GJC_MANAGED_OWNER_PREDECESSOR_INCARNATION",
			];
			const result = await executeBash(
				'printf "%s|%s|%s|%s|%s|%s|%s" "$(printenv GJC_MANAGED_OWNER_RUN_ID || printf unset)" "$(printenv GJC_MANAGED_OWNER_INCARNATION || printf unset)" "$(printenv GJC_MANAGED_OWNER_CHILD_TOKEN || printf unset)" "$(printenv GJC_TMUX_OWNER_STATE_DIR || printf unset)" "$(printenv GJC_TMUX_OWNER_GENERATION || printf unset)" "$(printenv GJC_MANAGED_OWNER_PREDECESSOR_TOKEN || printf unset)" "$(printenv GJC_MANAGED_OWNER_REDACT_COMMAND || printf unset)"',
				{
					cwd: tempDir,
					timeout: 5000,
					sessionKey: "managed-owner-unset-test",
					unsetEnv,
				},
			);
			expect(result.output).toBe("unset|unset|unset|unset|unset|unset|unset");
		} finally {
			// Restore previous env
			if (previousRun === undefined) delete process.env.GJC_MANAGED_OWNER_RUN_ID;
			else process.env.GJC_MANAGED_OWNER_RUN_ID = previousRun;
			if (previousIncarnation === undefined) delete process.env.GJC_MANAGED_OWNER_INCARNATION;
			else process.env.GJC_MANAGED_OWNER_INCARNATION = previousIncarnation;
			if (previousToken === undefined) delete process.env.GJC_MANAGED_OWNER_CHILD_TOKEN;
			else process.env.GJC_MANAGED_OWNER_CHILD_TOKEN = previousToken;
			if (previousStateDir === undefined) delete process.env.GJC_TMUX_OWNER_STATE_DIR;
			else process.env.GJC_TMUX_OWNER_STATE_DIR = previousStateDir;
			if (previousGeneration === undefined) delete process.env.GJC_TMUX_OWNER_GENERATION;
			else process.env.GJC_TMUX_OWNER_GENERATION = previousGeneration;
			if (previousPredecessorToken === undefined) delete process.env.GJC_MANAGED_OWNER_PREDECESSOR_TOKEN;
			else process.env.GJC_MANAGED_OWNER_PREDECESSOR_TOKEN = previousPredecessorToken;
			if (previousRedactCmd === undefined) delete process.env.GJC_MANAGED_OWNER_REDACT_COMMAND;
			else process.env.GJC_MANAGED_OWNER_REDACT_COMMAND = previousRedactCmd;
			await disposeAllShellSessions();
		}
	});

	it("retains then fully disposes persistent shell sessions (MEM-7)", async () => {
		await disposeAllShellSessions();
		expect(getShellSessionCount()).toBe(0);
		await executeBash("echo hi", { cwd: tempDir, timeout: 5000, sessionKey: "leak-test" });
		expect(getShellSessionCount()).toBeGreaterThanOrEqual(1);
		// Disposal must await native aborts (not fire-and-forget) so shutdown
		// cleanup does not return before resources are released.
		const pending = disposeAllShellSessions();
		expect(pending).toBeInstanceOf(Promise);
		await pending;
		expect(getShellSessionCount()).toBe(0);
	});

	it("owns and disposes one-shot native shells", async () => {
		await disposeAllShellSessions();
		setShellFactoryForTests(options => new piNatives.Shell(options));
		const closeSpy = vi.spyOn(piNatives.Shell.prototype, "close");
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort");
		try {
			const result = await executeBash("echo one-shot", { cwd: tempDir, timeout: 5000, oneShot: true });

			expect(result.output.trim()).toBe("one-shot");
			expect(getShellSessionCount()).toBe(0);
			expect(closeSpy).toHaveBeenCalledTimes(1);
			expect(abortSpy).not.toHaveBeenCalled();
		} finally {
			setShellFactoryForTests(undefined);
		}
	});

	it("reports the bash shell-session owner count via runtime resource gauges", async () => {
		await disposeAllShellSessions();
		expect(getRuntimeResourceCounts()["bash.shellSessions"]).toBe(0);
		await executeBash("echo hi", { cwd: tempDir, timeout: 5000, sessionKey: "gauge-test" });
		expect(getRuntimeResourceCounts()["bash.shellSessions"]).toBeGreaterThanOrEqual(1);
		await disposeAllShellSessions();
		expect(getRuntimeResourceCounts()["bash.shellSessions"]).toBe(0);
	});

	it("honors cwd", async () => {
		const result = await executeBash("pwd", { cwd: tempDir, timeout: 5000 });
		expect(result.output.trim()).toBe(fs.realpathSync(tempDir));
	});

	it("canonicalizes symlinked cwd before execution", async () => {
		if (process.platform === "win32") {
			return;
		}

		const realDir = path.join(tempDir, "real");
		const linkDir = path.join(tempDir, "link");
		fs.mkdirSync(realDir);
		fs.symlinkSync(realDir, linkDir, "dir");

		const result = await executeBash("pwd", { cwd: linkDir, timeout: 5000 });
		expect(result.output.trim()).toBe(fs.realpathSync(linkDir));
	});

	it("passes env vars", async () => {
		const result = await executeBash("echo $PI_TEST_ENV", {
			cwd: tempDir,
			timeout: 5000,
			env: { PI_TEST_ENV: "hello" },
		});
		expect(result.output.trim()).toBe("hello");
	});

	it("applies non-interactive environment defaults", async () => {
		const result = await executeBash('echo "$GIT_TERMINAL_PROMPT:$PI_TEST_ENV"', {
			cwd: tempDir,
			timeout: 5000,
			env: { PI_TEST_ENV: "hello" },
		});
		expect(result.output.trim()).toBe("0:hello");
	});

	it("can ignore configured shell prefixes", async () => {
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash",
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				HOME: Bun.env.HOME ?? tempDir,
			},
			prefix: "false &&",
		});

		const blocked = await executeBash("echo prefixed", { cwd: tempDir, timeout: 5000 });
		expect(blocked.exitCode).not.toBe(0);

		const ignored = await executeBash("echo unprefixed", {
			cwd: tempDir,
			timeout: 5000,
			ignoreShellPrefix: true,
		});
		expect(ignored.output.trim()).toBe("unprefixed");
	});

	it("invokes onChunk with command output", async () => {
		let seenChunk: string | null = null;
		const result = await executeBash("echo hello", {
			cwd: tempDir,
			timeout: 5000,
			onChunk: chunk => {
				if (seenChunk === null) {
					seenChunk = chunk;
				}
			},
		});
		expect(result.output.trim()).toBe("hello");
		expect(seenChunk).not.toBeNull();
		expect(seenChunk ?? "").toContain("hello");
	});

	it("returns even if command spawns a background job", async () => {
		if (process.platform === "win32") {
			return;
		}
		const runPromise = executeBash("{ sleep 2; } & echo fg", {
			cwd: tempDir,
			timeout: 5000,
		});
		const timed = await Promise.race([
			runPromise.then(result => ({ type: "result" as const, result })),
			Bun.sleep(BACKGROUND_COMPLETION_RACE_MS).then(() => ({ type: "timeout" as const })),
		]);
		expect(timed.type).toBe("result");
		if (timed.type === "result") {
			expect(timed.result.output).toContain("fg");
		}
	});

	it("returns a real PID for background external commands", async () => {
		if (process.platform === "win32") {
			return;
		}

		const result = await executeBash('python3 -c "import time; time.sleep(10)" & echo $!', {
			cwd: tempDir,
			timeout: 5000,
		});
		const pid = Number.parseInt(result.output.trim(), 10);
		expect(Number.isInteger(pid)).toBe(true);
		expect(pid).toBeGreaterThan(0);
		expect(() => process.kill(pid, 0)).not.toThrow();
		expect(() => process.kill(pid, "SIGKILL")).not.toThrow();
	});

	describe("sessions a command detaches into", () => {
		// Mirrors `git commit` -> `git gc --auto` -> detached repack: the middle process
		// works for DETACH_DELAY_SECONDS (longer than the guardian's 100ms ownership
		// scan, so it is always tracked), then forks a `setsid()` daemon and exits.
		const DETACH_DELAY_SECONDS = "0.3";
		const DAEMONIZE_SCRIPT = [
			"import os, sys, time",
			"pid_file, delay = sys.argv[1], float(sys.argv[2])",
			"if os.fork() == 0:",
			"    time.sleep(delay)",
			"    if os.fork() == 0:",
			"        os.setsid()",
			"        open(pid_file + '.tmp', 'w').write(str(os.getpid()))",
			"        os.rename(pid_file + '.tmp', pid_file)",
			"        time.sleep(30)",
			"        os._exit(0)",
			"    while not os.path.exists(pid_file):",
			"        time.sleep(0.01)",
			"    os._exit(0)",
			"os.wait()",
		].join("\n");
		const LATE_DETACH_SCRIPT = [
			"import os, sys, time",
			"if os.fork() == 0:",
			"    time.sleep(0.3)",
			"    os.setsid()",
			"    open(sys.argv[1] + '.tmp', 'w').write(str(os.getpid()))",
			"    os.rename(sys.argv[1] + '.tmp', sys.argv[1])",
			"    time.sleep(30)",
			"    os._exit(0)",
		].join("\n");
		const MIXED_SESSION_SCRIPT = [
			"import os, sys, time",
			"r, w = os.pipe()",
			"child = os.fork()",
			"if child == 0:",
			"    os.setsid()",
			"    os.write(w, b'1')",
			"    time.sleep(30)",
			"    os._exit(0)",
			"os.read(r, 1)",
			"open(sys.argv[1] + '.tmp', 'w').write(f'{os.getpid()} {child}')",
			"os.rename(sys.argv[1] + '.tmp', sys.argv[1])",
			"time.sleep(30)",
		].join("\n");
		const daemonized: number[] = [];

		const daemonizeCommand = (pidFile: string): string => {
			const script = path.join(tempDir, "daemonize.py");
			fs.writeFileSync(script, DAEMONIZE_SCRIPT);
			return `python3 ${JSON.stringify(script)} ${JSON.stringify(pidFile)} ${DETACH_DELAY_SECONDS}`;
		};
		const readDaemonPid = (pidFile: string): number => {
			const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8"), 10);
			daemonized.push(pid);
			return pid;
		};
		// A killed daemon can linger as a zombie until its reaper collects it; that is dead.
		const isAlive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
			} catch {
				return false;
			}
			if (process.platform !== "linux") return true;
			try {
				return parseLinuxProcState(fs.readFileSync(`/proc/${pid}/stat`, "utf8")) !== "Z";
			} catch {
				return false;
			}
		};
		const waitForExit = async (pid: number): Promise<boolean> => {
			for (let attempt = 0; attempt < 150 && isAlive(pid); attempt++) await Bun.sleep(20);
			return !isAlive(pid);
		};

		afterEach(() => {
			for (const pid of daemonized.splice(0)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		});

		it("keeps a session a normally completed one-shot command detached into", async () => {
			if (process.platform === "win32") return;
			const pidFile = path.join(tempDir, "one-shot-daemon.pid");
			const result = await executeBash(daemonizeCommand(pidFile), { cwd: tempDir, timeout: 10_000, oneShot: true });
			expect(result).toMatchObject({ exitCode: 0, cancelled: false });
			const daemon = readDaemonPid(pidFile);
			// executeBash awaits the one-shot shell's close, so its cleanup has already run.
			await Bun.sleep(300);
			expect(isAlive(daemon)).toBe(true);
		}, 20_000);

		it("keeps a released session through persistent shell disposal", async () => {
			if (process.platform === "win32") return;
			const pidFile = path.join(tempDir, "persistent-daemon.pid");
			const result = await executeBash(daemonizeCommand(pidFile), {
				cwd: tempDir,
				timeout: 10_000,
				sessionKey: "released-session-dispose",
			});
			expect(result).toMatchObject({ exitCode: 0, cancelled: false });
			const daemon = readDaemonPid(pidFile);
			await disposeAllShellSessions();
			await Bun.sleep(300);
			expect(isAlive(daemon)).toBe(true);
		}, 20_000);

		it("keeps a released session when a later command kills the shell runtime", async () => {
			if (process.platform === "win32") return;
			const pidFile = path.join(tempDir, "runtime-death-daemon.pid");
			const shell = new IsolatedShell();
			try {
				expect(
					await shell.run({ command: daemonizeCommand(pidFile), cwd: tempDir, timeoutMs: 10_000 }),
				).toMatchObject({
					exitCode: 0,
					cancelled: false,
				});
				const daemon = readDaemonPid(pidFile);
				// The runtime dying makes the supervisor reap everything it adopted.
				const killed = await shell.run({ command: "kill -KILL $$", cwd: tempDir, timeoutMs: 10_000 });
				expect(killed.signal).toBe("SIGKILL");
				await shell.close();
				await Bun.sleep(300);
				expect(isAlive(daemon)).toBe(true);
			} finally {
				await shell.close();
			}
		}, 20_000);

		it("keeps a descendant that detaches after its command completed, before the shell closes", async () => {
			if (process.platform === "win32") return;
			const pidFile = path.join(tempDir, "late-detach-daemon.pid");
			// The command returns at once; its child is still in the shell's session when the
			// run completes and only calls setsid() afterwards.
			const script = path.join(tempDir, "late-detach.py");
			fs.writeFileSync(script, LATE_DETACH_SCRIPT);
			const shell = new IsolatedShell();
			try {
				const command = `python3 ${JSON.stringify(script)} ${JSON.stringify(pidFile)}`;
				expect(await shell.run({ command, cwd: tempDir, timeoutMs: 10_000 })).toMatchObject({
					exitCode: 0,
					cancelled: false,
				});
				for (let attempt = 0; attempt < 150 && !fs.existsSync(pidFile); attempt++) await Bun.sleep(20);
				const daemon = readDaemonPid(pidFile);
				await shell.close();
				await Bun.sleep(300);
				expect(isAlive(daemon)).toBe(true);
			} finally {
				await shell.close();
			}
		}, 20_000);

		it("keeps a released daemon whose parent stayed in the shell session", async () => {
			if (process.platform === "win32") return;
			const pidFile = path.join(tempDir, "mixed-session.pid");
			const script = path.join(tempDir, "mixed-session.py");
			fs.writeFileSync(script, MIXED_SESSION_SCRIPT);
			const shell = new IsolatedShell();
			try {
				// The parent is a background job that stays in the shell's session; only its
				// child detached. Reaping the parent must not reach the released child.
				const command = `python3 ${JSON.stringify(script)} ${JSON.stringify(pidFile)} & while [ ! -s ${JSON.stringify(pidFile)} ]; do sleep 0.01; done`;
				expect(await shell.run({ command, cwd: tempDir, timeoutMs: 10_000 })).toMatchObject({
					exitCode: 0,
					cancelled: false,
				});
				const [parent, daemon] = fs.readFileSync(pidFile, "utf8").split(" ").map(Number);
				daemonized.push(parent!, daemon!);
				// The runtime dying leaves the parent alive for the supervisor to adopt and reap.
				const killed = await shell.run({ command: "kill -KILL $$", cwd: tempDir, timeoutMs: 10_000 });
				expect(killed.signal).toBe("SIGKILL");
				await shell.close();
				expect(await waitForExit(parent!)).toBe(true);
				expect(isAlive(daemon!)).toBe(true);
			} finally {
				await shell.close();
			}
		}, 20_000);

		it("reaps a detached session when the command times out", async () => {
			if (process.platform === "win32") return;
			const pidFile = path.join(tempDir, "timeout-daemon.pid");
			const result = await executeBash(`${daemonizeCommand(pidFile)}; sleep 30`, {
				cwd: tempDir,
				timeout: 2_000,
				oneShot: true,
			});
			expect(result.cancelled).toBe(true);
			expect(await waitForExit(readDaemonPid(pidFile))).toBe(true);
		}, 20_000);

		it("reaps a background job that stayed in the shell session", async () => {
			if (process.platform === "win32") return;
			const result = await executeBash('python3 -c "import time; time.sleep(30)" & echo $!', {
				cwd: tempDir,
				timeout: 5_000,
				oneShot: true,
			});
			const job = Number.parseInt(result.output.trim(), 10);
			daemonized.push(job);
			expect(job).toBeGreaterThan(0);
			expect(await waitForExit(job)).toBe(true);
		}, 20_000);
	});

	it("times out commands", async () => {
		if (process.platform === "win32") {
			return;
		}
		const sessionKey = "native-timeout-retirement";
		await executeBash("export PI_TIMEOUT_RETIRED=alive", { cwd: tempDir, timeout: 5_000, sessionKey });
		const result = await executeBash("sleep 10", { cwd: tempDir, timeout: 50, sessionKey });
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("timed out");
		const recovered = await executeBash('printf "%s" "$' + '{PI_TIMEOUT_RETIRED:-unset}"', {
			cwd: tempDir,
			timeout: 5_000,
			sessionKey,
		});
		expect(recovered.output).toBe("unset");
	});

	it("times out before follow-up output", async () => {
		if (process.platform === "win32") {
			return;
		}
		const result = await executeBash("sleep 10; echo done", { cwd: tempDir, timeout: 50 });
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("timed out");
		expect(result.output).not.toContain("done");
	});

	it("aborts commands", async () => {
		if (process.platform === "win32") {
			return;
		}
		const controller = new AbortController();
		const promise = executeBash("sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
		});
		await Bun.sleep(50);
		controller.abort();
		const result = await promise;
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("Command cancelled");
	});

	it("returns promptly and quarantines the session key when native abort cleanup stalls", async () => {
		if (process.platform === "win32") {
			return;
		}

		await disposeAllShellSessions();
		setShellFactoryForTests(options => new piNatives.Shell(options));
		const originalRun = piNatives.Shell.prototype.run;
		const runStarted = Promise.withResolvers<void>();
		let runCalls = 0;
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			runCalls++;
			if (runCalls === 1) {
				onChunk?.(null, "started\n");
				runStarted.resolve();
				return new Promise(() => {});
			}
			return originalRun.call(this, options, onChunk);
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const controller = new AbortController();
		const promise = executeBash("sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
			sessionKey: "hung-native-abort",
		});
		await runStarted.promise;
		controller.abort();

		const raced = await Promise.race([
			promise.then(result => ({ type: "result" as const, result })),
			Bun.sleep(750).then(() => ({ type: "timeout" as const })),
		]);

		expect(raced.type).toBe("result");
		if (raced.type === "result") {
			expect(raced.result.cancelled).toBe(true);
			expect(raced.result.output).toContain("Command cancelled");
		}
		expect(abortSpy).toHaveBeenCalled();

		const next = await executeBash("echo next", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "hung-native-abort",
		});
		expect(next.output.trim()).toBe("next");
		expect(runCalls).toBe(2);
		setShellFactoryForTests(undefined);
	});

	it("restores persistent sessions after native abort cleanup settles", async () => {
		if (process.platform === "win32") {
			return;
		}

		const nativeResult = Promise.withResolvers<{ exitCode: undefined; cancelled: true; timedOut: false }>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "started\n");
			return nativeResult.promise;
		});
		vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const controller = new AbortController();
		const promise = executeBash("sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
			sessionKey: "settled-native-abort",
		});
		await Bun.sleep(50);
		controller.abort();
		await promise;

		nativeResult.resolve({ exitCode: undefined, cancelled: true, timedOut: false });
		await Bun.sleep(0);
		vi.restoreAllMocks();

		await executeBash("export PI_AFTER_ABORT=still_persistent", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "settled-native-abort",
		});
		const next = await executeBash("printf '%s\n' \"$PI_AFTER_ABORT\"", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "settled-native-abort",
		});
		expect(next.output.trim()).toBe("still_persistent");
	});

	it("returns at the JavaScript timeout when native timeout cleanup stalls", async () => {
		if (process.platform === "win32") {
			return;
		}

		await disposeAllShellSessions();
		setShellFactoryForTests(options => new piNatives.Shell(options));
		const runStarted = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "started\n");
			runStarted.resolve();
			return new Promise(() => {});
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();

		const promise = executeBash("sleep 10", {
			cwd: tempDir,
			timeout: 1000,
			sessionKey: "hung-native-timeout",
		});
		await runStarted.promise;
		const raced = await Promise.race([
			promise.then(result => ({ type: "result" as const, result })),
			Bun.sleep(1500).then(() => ({ type: "timeout" as const })),
		]);

		expect(raced.type).toBe("result");
		if (raced.type === "result") {
			expect(raced.result.cancelled).toBe(true);
			expect(raced.result.output).toContain("Command timed out after 1 seconds");
		}
		expect(abortSpy).toHaveBeenCalled();
		setShellFactoryForTests(undefined);
	});

	it("aborts before follow-up output", async () => {
		if (process.platform === "win32") {
			return;
		}
		const controller = new AbortController();
		const promise = executeBash("sleep 10; echo done", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
		});
		await Bun.sleep(100);
		controller.abort();
		const result = await promise;
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("Command cancelled");
		expect(result.output).not.toContain("done");
	});

	it("resets persistent session state after abort", async () => {
		if (process.platform === "win32") {
			return;
		}

		const sessionKey = "reset-on-abort";
		await executeBash("export PI_RESET_VAR=alive", { cwd: tempDir, timeout: 5000, sessionKey });
		const beforeAbort = await executeBash("echo $PI_RESET_VAR", { cwd: tempDir, timeout: 5000, sessionKey });
		expect(beforeAbort.output.trim()).toBe("alive");

		const controller = new AbortController();
		const abortPromise = executeBash("sleep 10", {
			cwd: tempDir,
			timeout: 5000,
			signal: controller.signal,
			sessionKey,
		});
		await Bun.sleep(50);
		controller.abort();
		const aborted = await abortPromise;
		expect(aborted.cancelled).toBe(true);

		// biome-ignore lint/suspicious/noTemplateCurlyInString: this is a bash variable expansion
		const afterAbort = await executeBash("echo ${PI_RESET_VAR:-unset}", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey,
		});
		expect(afterAbort.output.trim()).toBe("unset");
	});
	it("streams output chunks", async () => {
		const chunks: string[] = [];
		const result = await executeBash("i=1; while [ $i -le 20 ]; do echo line$i; i=$((i+1)); done", {
			cwd: tempDir,
			timeout: 5000,
			onChunk: chunk => {
				expect(chunk.length).toBeGreaterThan(0);
				chunks.push(chunk);
			},
		});
		// At least one chunk should have been delivered to onChunk
		expect(chunks.length).toBeGreaterThan(0);
		const combined = chunks.join("");
		expect(combined).toContain("line1");
		// Final result always has the complete output regardless of chunk throttle
		expect(result.output).toContain("line1");
		expect(result.output).toContain("line20");
	});

	it("streams large output without exhausting memory", async () => {
		if (process.platform === "win32") {
			return;
		}
		let sawChunk = false;
		const result = await executeBash("awk 'BEGIN { for (i = 0; i < 100000; i++) printf \"a\" }'", {
			cwd: tempDir,
			timeout: 5000,
			onChunk: () => {
				sawChunk = true;
			},
		});
		expect(sawChunk).toBe(true);
		expect(result.totalBytes).toBe(100000);
		expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(result.output).toContain("a");
	});

	it("preserves the shared direct-executor head and tail windows", async () => {
		if (process.platform === "win32") return;
		const startSentinel = "DIRECT-EXECUTOR-START";
		const endSentinel = "DIRECT-EXECUTOR-END";
		const result = await executeBash(
			`printf '%s\\n' '${startSentinel}'; seq 1 20000; printf '%s\\n' '${endSentinel}'`,
			{ cwd: tempDir, timeout: 5_000 },
		);

		const sharedWindowBudget = DEFAULT_MAX_BYTES + ARTIFACT_HEAD_BYTES_DEFAULT;
		expect(result.truncated).toBe(true);
		expect(result.outputBytes).toBeLessThanOrEqual(sharedWindowBudget + 1024);
		expect(result.output.startsWith(`${startSentinel}\n`)).toBe(true);
		expect(result.output.endsWith(`${endSentinel}\n`)).toBe(true);
		expect(result.output).toContain("elided");
	});

	it("bounds a slow terminal artifact publisher without a late link or rerun", async () => {
		if (process.platform === "win32") return;
		const startSentinel = "SLOW-PUBLISH-START";
		const endSentinel = "SLOW-PUBLISH-TAIL";
		const runMarker = path.join(tempDir, "terminal-publish-runs.txt");
		const runMarkerEscaped = runMarker.replace(/'/g, "'\\''");
		const publish = Promise.withResolvers<{ status: "published"; artifactId: string }>();
		let publishCalls = 0;
		const settlePublisher = () => publish.resolve({ status: "published", artifactId: "late-publish-artifact" });

		try {
			const result = await executeBash(
				`printf 'RUN\\n' >> '${runMarkerEscaped}'; printf '%s\\n' '${startSentinel}'; seq 1 12000; printf '%s\\n' '${endSentinel}'; exit 7`,
				{
					cwd: tempDir,
					timeout: 5_000,
					spillThreshold: 128,
					headBytes: 128,
					artifactPublisher: () => {
						publishCalls++;
						return publish.promise;
					},
				},
			);
			expect(publishCalls).toBe(1);
			expect(result.exitCode).toBe(7);
			expect(result.cancelled).toBe(false);
			expect(result.truncated).toBe(true);
			expect(result.totalBytes).toBeGreaterThan(50_000);
			expect(result.output).toContain(startSentinel);
			expect(result.output).toContain(endSentinel);
			expect(result.output).not.toContain("artifact://");
			expect(result.artifactId).toBeUndefined();
			expect(result.artifactFailureDiagnostic).toBe("failed: terminal publication timed out after 1000ms");

			settlePublisher();
			await Bun.sleep(0);
			expect(publishCalls).toBe(1);
			expect(result.artifactId).toBeUndefined();
			expect(result.output).not.toContain("artifact://");
			expect(result.output).not.toContain("late-publish-artifact");
			expect(await Bun.file(runMarker).text()).toBe("RUN\n");
		} finally {
			settlePublisher();
		}
	}, 10_000);

	it("preserves the original exit and bounded diagnostic when direct terminal publication rejects with a null-prototype object", async () => {
		if (process.platform === "win32") return;
		let publishCalls = 0;
		const result = await executeBash(
			`printf 'TERMINAL-REJECT-START\\n'; seq 1 200; printf 'TERMINAL-REJECT-END\\n'; exit 7`,
			{
				cwd: tempDir,
				timeout: 5_000,
				disableShellSnapshot: true,
				spillThreshold: 128,
				headBytes: 0,
				artifactPublisher: async () => {
					publishCalls += 1;
					throw Object.create(null);
				},
			},
		);

		expect(publishCalls).toBe(1);
		expect(result.exitCode).toBe(7);
		expect(result.cancelled).toBe(false);
		expect(result.truncated).toBe(true);
		expect(result.artifactId).toBeUndefined();
		expect(result.artifactFailureDiagnostic).toBe("failed: terminal publication rejected");
		expect(result.output).not.toContain("artifact://");
	}, 10_000);

	it("handles multi-million line output without freeze or OOM", async () => {
		if (process.platform === "win32") return;

		// 5 million lines ~= 40MB of output. Before the 64KB read buffer and
		// direct-push fixes, this would freeze or OOM the process.
		const lineCount = 5_000_000;
		let chunkCount = 0;
		const start = Date.now();
		const result = await executeBash(`seq 1 ${lineCount}`, {
			cwd: tempDir,
			timeout: 30_000,
			onChunk: () => {
				chunkCount++;
			},
		});
		const elapsed = Date.now() - start;

		// Should complete, not hang or OOM
		expect(result.exitCode).toBe(0);
		expect(result.cancelled).toBe(false);

		// Native execution may cap pathological streams before JavaScript sees every
		// generated line. Keep the regression contract strong enough to prove we
		// streamed a large bounded capture, not just a tiny non-empty placeholder.
		expect(result.totalLines).toBeGreaterThan(100_000);
		expect(result.totalBytes).toBeGreaterThan(DEFAULT_MAX_BYTES * 100);
		expect(result.truncated).toBe(true);

		// Direct executor output remains bounded by the shared head+tail window.
		expect(result.outputBytes).toBeLessThan(result.totalBytes);
		expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES + ARTIFACT_HEAD_BYTES_DEFAULT + 1024);

		// The visible numeric tail should stay near the end of the generated sequence.
		const tailValues = result.output
			.split("\n")
			.slice(-1000)
			.map(line => Number(line.trim()))
			.filter(Number.isFinite);
		expect(tailValues.some(value => value >= result.totalLines - 500 && value <= result.totalLines)).toBe(true);

		// With 64KB read buffer, ~40MB should produce ~600 chunks, not 5M.
		// Allow generous headroom but ensure it's orders of magnitude below lineCount.
		expect(chunkCount).toBeLessThan(lineCount / 100);

		// Should complete in reasonable time (not frozen). On a modern machine
		// seq 1 5000000 itself takes ~0.5s; with JS overhead allow 20s.
		expect(elapsed).toBeLessThan(20_000);
	}, 35_000);

	it("sources snapshot env vars across session commands", async () => {
		if (process.platform === "win32") {
			return;
		}
		const bashPath = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
		if (!fs.existsSync(bashPath)) {
			return;
		}
		const snapshotPath = path.join(tempDir, "snapshot.sh");
		fs.writeFileSync(snapshotPath, "export PI_SNAPSHOT_TEST=from_snapshot\n");
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: bashPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				HOME: Bun.env.HOME ?? tempDir,
			},
			prefix: undefined,
		});
		vi.spyOn(shellSnapshot, "getOrCreateSnapshot").mockResolvedValue(snapshotPath);
		const sessionKey = "snapshot-test";
		await executeBash("true", { cwd: tempDir, timeout: 5000, sessionKey });
		const result = await executeBash("echo $PI_SNAPSHOT_TEST", { cwd: tempDir, timeout: 5000, sessionKey });
		expect(result.output.trim()).toBe("from_snapshot");
	});

	it("can disable shell snapshots", async () => {
		if (process.platform === "win32") {
			return;
		}
		const bashPath = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
		if (!fs.existsSync(bashPath)) {
			return;
		}
		const snapshotPath = path.join(tempDir, "disabled-snapshot.sh");
		fs.writeFileSync(snapshotPath, "export PI_DISABLED_SNAPSHOT_TEST=from_snapshot\n");
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: bashPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				HOME: Bun.env.HOME ?? tempDir,
			},
			prefix: undefined,
		});
		vi.spyOn(shellSnapshot, "getOrCreateSnapshot").mockResolvedValue(snapshotPath);

		const result = await executeBash("printenv PI_DISABLED_SNAPSHOT_TEST || printf unset", {
			cwd: tempDir,
			timeout: 5000,
			disableShellSnapshot: true,
			sessionKey: "disabled-snapshot-test",
		});
		expect(result.output.trim()).toBe("unset");
	});

	it("never creates a shell snapshot for a sandboxed confined call", async () => {
		if (process.platform === "win32") return;
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir },
			prefix: undefined,
		});
		const snapshotSpy = vi
			.spyOn(shellSnapshot, "getOrCreateSnapshot")
			.mockResolvedValue(path.join(tempDir, "snapshot.sh"));
		const sandboxSpy = vi.spyOn(confineSandbox, "sandboxedShellCommand").mockReturnValue("printf sandboxed");
		const snapshotPaths: Array<string | undefined> = [];
		setShellFactoryForTests(options => {
			snapshotPaths.push(options?.snapshotPath);
			return {
				run: async () => ({ exitCode: 0, cancelled: false, timedOut: false }),
				abort: async () => undefined,
				close: async () => undefined,
			};
		});

		const result = await executeBash("printf original", {
			cwd: tempDir,
			timeout: 5000,
			sandboxRoot: tempDir,
			oneShot: true,
		});
		expect(result.exitCode).toBe(0);
		expect(sandboxSpy).toHaveBeenCalledWith("printf original", tempDir, expect.any(Object), undefined);
		expect(snapshotSpy).not.toHaveBeenCalled();
		expect(snapshotPaths).toEqual([undefined]);
	});

	it("releases the match-source budget when shell startup or a run rejects", async () => {
		if (process.platform === "win32") return;
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir },
			prefix: undefined,
		});
		const budget = new MatchSourceBudget(8 * 1024);
		const outputView = { match: "EARLY|END", maxBytes: 1024 };
		const options = {
			cwd: tempDir,
			timeout: 5000,
			disableShellSnapshot: true,
			outputView,
			matchSourceBudget: budget,
		};

		setShellFactoryForTests(async () => {
			throw new Error("shell startup failed");
		});
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(executeBash("echo hi", options)).rejects.toThrow("shell startup failed");
		}

		setShellFactoryForTests(() => ({
			run: async () => {
				throw new Error("shell run failed");
			},
			abort: async () => undefined,
			close: async () => undefined,
		}));
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(executeBash("echo hi", options)).rejects.toThrow("shell run failed");
		}

		const sink = new OutputSink({ view: outputView, matchSourceBudget: budget });
		sink.push(`EARLY\nnext:${"x".repeat(9000)}\nEND\n`);
		const summary = await sink.dump();
		expect(summary.output).toContain("1 matching line in the last 8.0KB of output");
		expect(summary.output).not.toContain("EARLY");
	});

	it("forwards confineNetworkMode to the sandbox command builder", async () => {
		if (process.platform === "win32") return;
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir },
			prefix: undefined,
		});
		const sandboxSpy = vi.spyOn(confineSandbox, "sandboxedShellCommand").mockReturnValue("printf sandboxed");
		setShellFactoryForTests(() => ({
			run: async () => ({ exitCode: 0, cancelled: false, timedOut: false }),
			abort: async () => undefined,
			close: async () => undefined,
		}));

		await executeBash("printf original", {
			cwd: tempDir,
			timeout: 5000,
			sandboxRoot: tempDir,
			confineNetworkMode: "internet",
			oneShot: true,
		});
		expect(sandboxSpy).toHaveBeenCalledWith("printf original", tempDir, expect.any(Object), "internet");
	});

	it("validates sandbox availability before any unconfined shell startup work", async () => {
		if (process.platform === "win32") return;
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir },
			prefix: undefined,
		});
		const snapshotSpy = vi.spyOn(shellSnapshot, "getOrCreateSnapshot");
		const sandboxError = new Error("confined sandbox unavailable");
		vi.spyOn(confineSandbox, "sandboxedShellCommand").mockImplementation(() => {
			throw sandboxError;
		});
		const shellFactory = vi.fn();
		setShellFactoryForTests(shellFactory as never);

		await expect(executeBash("printf original", { cwd: tempDir, timeout: 5000, sandboxRoot: tempDir })).rejects.toBe(
			sandboxError,
		);
		expect(snapshotSpy).not.toHaveBeenCalled();
		expect(shellFactory).not.toHaveBeenCalled();
	});

	it("sources large bash functions without base64 eval wrappers", async () => {
		if (process.platform === "win32") {
			return;
		}
		const realBashPath = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
		if (!fs.existsSync(realBashPath)) {
			return;
		}

		const bashPath = path.join(tempDir, "test-bash");
		fs.symlinkSync(realBashPath, bashPath);
		const largeBody = Array.from({ length: 200 }, (_, index) => `    echo "snapshot ${index}"`).join("\n");
		fs.writeFileSync(path.join(tempDir, ".bashrc"), `pi_snapshot_large_function ()\n{\n${largeBody}\n}\n`);

		vi.spyOn(os, "homedir").mockReturnValue(tempDir);
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: bashPath,
			args: ["-l", "-c"],
			env: {
				PATH: Bun.env.PATH ?? "",
				HOME: tempDir,
			},
			prefix: undefined,
		});

		const snapshotPath = await shellSnapshot.getOrCreateSnapshot(bashPath, {
			PATH: Bun.env.PATH ?? "",
			HOME: tempDir,
		});
		expect(snapshotPath).not.toBeNull();
		const snapshot = fs.readFileSync(snapshotPath!, "utf8");
		expect(snapshot).toContain("pi_snapshot_large_function");
		expect(snapshot).not.toContain("base64 -d");

		const result = await executeBash("printf 'snapshot_ok\\n'", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: "large-function-snapshot",
		});
		expect(result.cancelled).toBe(false);
		expect(result.output.trim()).toBe("snapshot_ok");
	});

	it("does not allow exec to replace the host", async () => {
		const result = await executeBash("exec echo hi", { cwd: tempDir, timeout: 5000 });
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).not.toBeUndefined();
		if (!result.output.includes("hi")) {
			expect(result.output.toLowerCase()).toContain("exec");
		}
	});

	it("completes even when background job keeps stdout pipe open", async () => {
		if (process.platform === "win32") return;

		const runPromise = executeBash("{ sleep 2; echo late; } & echo immediate", {
			cwd: tempDir,
			timeout: 5000,
		});
		const timed = await Promise.race([
			runPromise.then(result => ({ type: "result" as const, result })),
			Bun.sleep(BACKGROUND_COMPLETION_RACE_MS).then(() => ({ type: "timeout" as const })),
		]);

		expect(timed.type).toBe("result");
		if (timed.type === "result") {
			expect(timed.result.cancelled).toBe(false);
			expect(timed.result.exitCode).toBe(0);
			expect(timed.result.output).toContain("immediate");
		}
	});
	it("kills spawned process on timeout (not just orphans it)", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker.txt");
		const markerEscaped = marker.replace(/'/g, "'\\''");

		// Command creates marker after a short delay, but we timeout before then.
		const result = await executeBash(`sleep ${KILL_MARKER_DELAY_SECONDS} && echo done > '${markerEscaped}'`, {
			cwd: tempDir,
			timeout: 100,
		});

		expect(result.cancelled).toBe(true);

		// Wait longer than the command would have needed to create the marker.
		await Bun.sleep(KILL_MARKER_ASSERTION_WAIT_MS);

		// If process was killed (not orphaned), marker should NOT exist
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("kills background jobs on timeout", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker-bg.txt");
		const markerEscaped = marker.replace(/'/g, "'\\''");

		const result = await executeBash(
			`{ sleep ${KILL_MARKER_DELAY_SECONDS}; echo done > '${markerEscaped}'; } & sleep 10`,
			{
				cwd: tempDir,
				timeout: 100,
			},
		);

		expect(result.cancelled).toBe(true);

		await Bun.sleep(KILL_MARKER_ASSERTION_WAIT_MS);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("kills background jobs on abort", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker-bg-abort.txt");
		const markerEscaped = marker.replace(/'/g, "'\\''");
		const controller = new AbortController();

		const promise = executeBash(
			`{ sleep ${KILL_MARKER_DELAY_SECONDS}; echo done > '${markerEscaped}'; } & sleep 10`,
			{
				cwd: tempDir,
				timeout: 10000,
				signal: controller.signal,
			},
		);

		await Bun.sleep(100);
		controller.abort();
		const result = await promise;

		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("Command cancelled");

		await Bun.sleep(KILL_MARKER_ASSERTION_WAIT_MS);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("kills spawned process on abort (not just orphans it)", async () => {
		if (process.platform === "win32") return;

		const marker = path.join(tempDir, "marker.txt");
		const markerEscaped = marker.replace(/'/g, "'\\''");
		const controller = new AbortController();

		// Command creates marker after a short delay.
		const promise = executeBash(`sleep ${KILL_MARKER_DELAY_SECONDS} && echo done > '${markerEscaped}'`, {
			cwd: tempDir,
			timeout: 10000,
			signal: controller.signal,
		});

		// Abort before the command can create the marker.
		await Bun.sleep(100);
		controller.abort();
		const result = await promise;

		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("Command cancelled");

		// Wait longer than the command would have needed to create the marker.
		await Bun.sleep(KILL_MARKER_ASSERTION_WAIT_MS);

		// If process was killed (not orphaned), marker should NOT exist
		expect(fs.existsSync(marker)).toBe(false);
	});
});
