import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";

import { Settings } from "@gajae-code/coding-agent/config/settings";
import * as evalIndex from "@gajae-code/coding-agent/eval";
import * as pyKernel from "@gajae-code/coding-agent/eval/py/kernel";
import { createReadonlySessionManager, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { EvalTool } from "@gajae-code/coding-agent/tools/eval";
import { wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";
import { withTimeout } from "@gajae-code/utils";

function makeSession(settings = Settings.isolated()): ToolSession {
	return {
		cwd: "/tmp/eval-test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
	};
}

const mockResult = {
	output: "ok",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	artifactId: undefined,
	totalLines: 1,
	totalBytes: 2,
	outputLines: 1,
	outputBytes: 2,
	displayOutputs: [],
};

const ENV_KEYS = ["GJC_PY", "PI_PY", "PI_JS"] as const;

function snapshotEnv(): Map<string, string | undefined> {
	return new Map(ENV_KEYS.map(key => [key, Bun.env[key]]));
}

function restoreEnv(snapshot: Map<string, string | undefined>): void {
	for (const key of ENV_KEYS) {
		const value = snapshot.get(key);
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
}

function clearEnv(): void {
	for (const key of ENV_KEYS) delete Bun.env[key];
}

describe("EvalTool language dispatch", () => {
	let previousEnv = new Map<string, string | undefined>();

	beforeEach(() => {
		previousEnv = snapshotEnv();
		clearEnv();
	});

	afterEach(() => {
		restoreEnv(previousEnv);
		vi.restoreAllMocks();
	});
	it("restores a pre-existing GJC_PY value after cleanup", () => {
		const suiteEnv = snapshotEnv();
		try {
			Bun.env.GJC_PY = "hostile-value";
			const testEnv = snapshotEnv();
			delete Bun.env.GJC_PY;
			restoreEnv(testEnv);
			expect(String(Bun.env.GJC_PY)).toBe("hostile-value");
		} finally {
			restoreEnv(suiteEnv);
		}
	});
	it('dispatches to the JS backend when cell.language === "js"', async () => {
		const jsExecuteSpy = vi.spyOn(evalIndex.jsBackend, "execute").mockResolvedValue(mockResult);
		const pythonExecuteSpy = vi.spyOn(evalIndex.pythonBackend, "execute");

		const tool = new EvalTool(makeSession());
		await tool.execute("call-js", {
			cells: [{ language: "js", code: "const x = 1;" }],
		});

		expect(jsExecuteSpy).toHaveBeenCalledTimes(1);
		expect(pythonExecuteSpy).not.toHaveBeenCalled();
	});

	it('dispatches to the Python backend when cell.language === "py"', async () => {
		vi.spyOn(pyKernel, "checkPythonKernelAvailability").mockResolvedValue({ ok: true });
		vi.spyOn(evalIndex.pythonBackend, "isAvailable").mockResolvedValue(true);
		const pythonExecuteSpy = vi.spyOn(evalIndex.pythonBackend, "execute").mockResolvedValue(mockResult);
		const jsExecuteSpy = vi.spyOn(evalIndex.jsBackend, "execute");

		const tool = new EvalTool(makeSession());
		await tool.execute("call-py", {
			cells: [{ language: "py", code: "print('hi')" }],
		});

		expect(pythonExecuteSpy).toHaveBeenCalledTimes(1);
		expect(jsExecuteSpy).not.toHaveBeenCalled();
	});

	it("interleaves backends across cells in a single call", async () => {
		vi.spyOn(pyKernel, "checkPythonKernelAvailability").mockResolvedValue({ ok: true });
		vi.spyOn(evalIndex.pythonBackend, "isAvailable").mockResolvedValue(true);
		const pythonExecuteSpy = vi.spyOn(evalIndex.pythonBackend, "execute").mockResolvedValue(mockResult);
		const jsExecuteSpy = vi.spyOn(evalIndex.jsBackend, "execute").mockResolvedValue(mockResult);

		const tool = new EvalTool(makeSession());
		await tool.execute("call-mixed", {
			cells: [
				{ language: "py", code: "x = 1" },
				{ language: "js", code: "const y = 2;" },
			],
		});

		expect(pythonExecuteSpy).toHaveBeenCalledTimes(1);
		expect(jsExecuteSpy).toHaveBeenCalledTimes(1);
	});

	it("rejects py cells when eval.py is disabled", async () => {
		const settings = Settings.isolated();
		settings.set("eval.py", false);
		const tool = new EvalTool(makeSession(settings));
		await expect(
			tool.execute("call-py-disabled", {
				cells: [{ language: "py", code: "print('hi')" }],
			}),
		).rejects.toThrow(/eval\.py = false/);
	});

	it("rejects py cells when GJC_PY selects JavaScript only", async () => {
		Bun.env.GJC_PY = "js";
		const tool = new EvalTool(makeSession());
		await expect(
			tool.execute("call-py-env-disabled", {
				cells: [{ language: "py", code: "print('hi')" }],
			}),
		).rejects.toThrow(/eval\.py = false/);
	});

	it("rejects js cells when eval.js is disabled", async () => {
		const settings = Settings.isolated();
		settings.set("eval.js", false);
		const tool = new EvalTool(makeSession(settings));
		await expect(
			tool.execute("call-js-disabled", {
				cells: [{ language: "js", code: "const x = 1;" }],
			}),
		).rejects.toThrow(/eval\.js = false/);
	});

	it("rejects js cells when GJC_PY selects Python only", async () => {
		Bun.env.GJC_PY = "py";
		const tool = new EvalTool(makeSession());
		await expect(
			tool.execute("call-js-env-disabled", {
				cells: [{ language: "js", code: "const x = 1;" }],
			}),
		).rejects.toThrow(/eval\.js = false/);
	});

	it("does not reacquire revoked output authority for an unchanged transcript", async () => {
		const session = makeSession();
		const writes: string[] = [];
		let generation = 0;
		session.captureArtifactPublication = () => {
			const captured = generation;
			return async content => {
				if (captured !== generation) throw new Error("publication revoked");
				writes.push(content);
				return "42";
			};
		};
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_, options) => {
			options.onChunk("z".repeat(100_000));
			generation++;
			return mockResult;
		});
		const result = await new EvalTool(session).execute("revoked", { cells: [{ language: "js", code: "run()" }] });
		expect(writes).toEqual([]);
		expect(result.details).toMatchObject({ meta: { truncation: { artifactFailureDiagnostic: expect.any(String) } } });
	});

	it.each(["availability", "allocation", "execution"] as const)("rejects an owner change during %s", async phase => {
		const session = makeSession(Settings.isolated({ "eval.py": true }));
		let generation = 0;
		let file = "original.jsonl";
		session.getSessionFile = () => file;
		session.getSessionIdentityGeneration = () => generation;
		vi.spyOn(evalIndex.pythonBackend, "isAvailable").mockImplementation(async () => {
			if (phase === "availability") file = "fork.jsonl";
			return true;
		});
		const execute = vi.spyOn(evalIndex.pythonBackend, "execute").mockImplementation(async () => {
			if (phase === "execution") generation++;
			return mockResult;
		});
		const allocations: string[] = [];
		session.allocateOutputArtifact = async () => {
			allocations.push(file);
			if (phase === "allocation") generation++;
			return {};
		};
		await expect(
			new EvalTool(session).execute("owner-change", {
				cells: [{ language: "py", code: "print('test')" }],
			}),
		).rejects.toThrow(/session owner changed/i);
		expect(allocations).toEqual(phase === "availability" ? [] : ["original.jsonl"]);
		expect(execute).toHaveBeenCalledTimes(phase === "execution" ? 1 : 0);
	});
});

describe("EvalTool path-only artifact saves", () => {
	function artifactSession(
		allocateOutputArtifact: (toolType: string) => Promise<{ id?: string; path?: string }>,
		settings = Settings.isolated(),
	): ToolSession {
		return {
			cwd: "/tmp/eval-test",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings,
			allocateOutputArtifact,
		} as ToolSession;
	}

	function stubLargeJsCell(): void {
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			const output = "x".repeat(60_000);
			options.onChunk(output);
			return { ...mockResult, output };
		});
	}

	function wrappedEval(session: ToolSession, context?: AgentToolContext) {
		const tool = wrapToolWithMetaNotice(new EvalTool(session));
		return tool.execute(
			"eval-artifact",
			{ cells: [{ language: "js", code: "run()" }] },
			undefined,
			undefined,
			context ??
				({
					settings: session.settings,
				} as AgentToolContext),
		);
	}

	function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
		return result.content
			.filter(block => block.type === "text")
			.map(block => block.text ?? "")
			.join("\n");
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("still saves and links a normal path-only eval artifact", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "eval-artifact-normal-"));
		const artifactPath = path.join(root, "0.eval.log");
		const allocateOutputArtifact = vi.fn(async () => ({ id: "0", path: artifactPath }));
		stubLargeJsCell();
		try {
			const result = await new EvalTool(artifactSession(allocateOutputArtifact)).execute("eval-normal", {
				cells: [{ language: "js", code: "run()" }],
			});
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(result.details?.meta?.truncation?.artifactId).toBe("0");
			expect(result.details?.meta?.truncation?.artifactFailureDiagnostic).toBeUndefined();
			expect(await Bun.file(artifactPath).text()).toBe("x".repeat(60_000));
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("bounds a path-only eval reservation that never settles", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "eval-artifact-stall-"));
		const artifactPath = path.join(root, "0.eval.log");
		const stalled = Promise.withResolvers<{ id?: string; path?: string }>();
		const allocateOutputArtifact = vi.fn(() => stalled.promise);
		stubLargeJsCell();
		const session = artifactSession(allocateOutputArtifact);
		const run = wrappedEval(session);
		try {
			const begin = Date.now();
			const result = await withTimeout(run, 3_000, "eval reservation blocked");
			expect(Date.now() - begin).toBeGreaterThanOrEqual(900);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(evalIndex.jsBackend.execute).toHaveBeenCalledTimes(1);
			const text = textOf(result);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
			expect(text).toContain(
				"Artifact storage failed: save timed out after 1000ms; no artifact reference is available",
			);
			expect(text).toContain("Showing");
			expect(text).not.toContain("artifact://");
			expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
		} finally {
			stalled.resolve({ id: "late", path: artifactPath });
			await run.catch(() => undefined);
			await Bun.sleep(1);
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("bounds unstreamed visible eval output when the path-only reservation never settles", async () => {
		const stalled = Promise.withResolvers<{ id?: string; path?: string }>();
		const allocateOutputArtifact = vi.fn(() => stalled.promise);
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async () => ({
			...mockResult,
			output: "y".repeat(60_000),
		}));
		const run = wrappedEval(artifactSession(allocateOutputArtifact));
		try {
			const result = await withTimeout(run, 3_000, "eval unstreamed reservation blocked");
			const text = textOf(result);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(evalIndex.jsBackend.execute).toHaveBeenCalledTimes(1);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
			expect(text).toContain(
				"Artifact storage failed: save timed out after 1000ms; no artifact reference is available",
			);
			expect(text).toContain("Showing");
			expect(text).not.toContain("artifact://");
		} finally {
			stalled.resolve();
			await run.catch(() => undefined);
		}
	});

	it("bounds display-only visible eval output when the path-only reservation never settles", async () => {
		const stalled = Promise.withResolvers<{ id?: string; path?: string }>();
		const allocateOutputArtifact = vi.fn(() => stalled.promise);
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async () => ({
			...mockResult,
			output: "",
			displayOutputs: [
				{ type: "json", data: { first: "a".repeat(7_000) } },
				{ type: "json", data: { second: "b".repeat(7_000) } },
			],
		}));
		const run = wrappedEval(artifactSession(allocateOutputArtifact));
		try {
			const result = await withTimeout(run, 3_000, "eval display-only reservation blocked");
			const text = textOf(result);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
			expect(text).toContain(
				"Artifact storage failed: save timed out after 1000ms; no artifact reference is available",
			);
			expect(text).toContain("Showing");
			expect(text).not.toContain("artifact://");
		} finally {
			stalled.resolve();
			await run.catch(() => undefined);
		}
	});

	it("does not retry a stalled path-only eval reservation through wrapper or pre-admission spill", async () => {
		const cases = [
			{ overrides: { "tools.artifactSpillThreshold": 10 }, outputBytes: 11 * 1024 },
			{
				overrides: { "tools.artifactSpillThreshold": 10, "tools.maxInlineResultBytes": 0 },
				outputBytes: 11 * 1024,
			},
			{
				overrides: { "tools.artifactSpillThreshold": 50, "tools.maxInlineResultBytes": 0 },
				outputBytes: 40 * 1024,
			},
		];
		for (const entry of cases) {
			const settings = Settings.isolated(entry.overrides);
			const manager = SessionManager.inMemory();
			const saved: Array<{ content: string; toolType: string }> = [];
			vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => async (content, toolType) => {
				saved.push({ content, toolType });
				return `wrapper-${saved.length}`;
			});
			const stalled = Promise.withResolvers<{ id?: string; path?: string }>();
			const allocateOutputArtifact = vi.fn(() => stalled.promise);
			vi.spyOn(evalIndex.jsBackend, "execute").mockResolvedValue({
				...mockResult,
				output: "w".repeat(entry.outputBytes),
			});
			const session = artifactSession(allocateOutputArtifact, settings);
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as AgentToolContext;
			const run = wrappedEval(session, context);
			try {
				const result = await withTimeout(run, 3_000, "eval wrapper spill reservation blocked");
				const text = textOf(result);
				expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
				expect(saved).toHaveLength(0);
				expect(text).toContain(
					"Artifact storage failed: save timed out after 1000ms; no artifact reference is available",
				);
				expect(text).not.toContain("Showing");
				expect(text).not.toContain("artifact://");
				expect(result.details?.meta?.truncation?.artifactFailureDiagnostic).toBe(
					"save timed out after 1000ms; no artifact reference is available",
				);
			} finally {
				stalled.resolve();
				await run.catch(() => undefined);
			}
		}
	});

	it("forwards a path-only eval allocation refusal without running cells", async () => {
		const refusal = new Error("artifact allocation refused");
		const allocateOutputArtifact = vi.fn(async () => {
			throw refusal;
		});
		stubLargeJsCell();
		await expect(wrappedEval(artifactSession(allocateOutputArtifact))).rejects.toBe(refusal);
		expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
		expect(evalIndex.jsBackend.execute).not.toHaveBeenCalled();
	});

	it("reports a failed path-only eval publication without private details", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "eval-artifact-publish-fail-"));
		const victim = path.join(root, "victim.log");
		const artifactPath = path.join(root, "0.eval.log");
		await fs.writeFile(victim, "SECRET-VICTIM", { mode: 0o600 });
		await fs.symlink(victim, artifactPath);
		const allocateOutputArtifact = vi.fn(async () => ({ id: "0", path: artifactPath }));
		stubLargeJsCell();
		try {
			const result = await wrappedEval(artifactSession(allocateOutputArtifact));
			const text = textOf(result);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(evalIndex.jsBackend.execute).toHaveBeenCalledTimes(1);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
			expect(text).toContain("Artifact storage failed: failed: artifact save rejected");
			expect(text).not.toContain("artifact://");
			expect(text).not.toContain("artifact_destination_symlink");
			expect(text).not.toContain("/private/session");
			expect(JSON.stringify(result)).not.toContain("/private/session");
			expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
			expect(await fs.readFile(victim, "utf8")).toBe("SECRET-VICTIM");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("bounds a path-only eval publication that never settles", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "eval-artifact-publish-stall-"));
		const artifactPath = path.join(root, "0.eval.log");
		const allocateOutputArtifact = vi.fn(async () => ({ id: "0", path: artifactPath }));
		stubLargeJsCell();
		const boundary = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		const originalLstat = fs.lstat.bind(fs);
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			if (!paused && String(args[0]) === artifactPath) {
				paused = true;
				boundary.resolve();
				await release.promise;
			}
			return originalLstat(...args);
		}) as typeof fs.lstat);
		const session = artifactSession(allocateOutputArtifact);
		const run = wrappedEval(session);
		try {
			const begin = Date.now();
			const result = await withTimeout(run, 3_000, "eval publication blocked");
			expect(Date.now() - begin).toBeGreaterThanOrEqual(900);
			await boundary.promise;
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			const text = textOf(result);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
			expect(text).toContain("Artifact storage failed:");
			expect(text).not.toContain("artifact://");
			expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
			const snapshot = JSON.stringify(result);
			release.resolve();
			await Bun.sleep(1);
			expect(JSON.stringify(result)).toBe(snapshot);
		} finally {
			release.resolve();
			lstatSpy.mockRestore();
			await run.catch(() => undefined);
			await Bun.sleep(1);
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("does not link a path-only eval save that finishes late after the session was switched", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "eval-artifact-late-"));
		const artifactPath = path.join(root, "0.eval.log");
		const allocateOutputArtifact = vi.fn(async () => ({ id: "0", path: artifactPath }));
		stubLargeJsCell();
		let ownerToken = Symbol("eval-owner-a");
		let sessionFile = path.join(root, "owner-a.jsonl");
		let sessionId = "eval-owner-a";
		let generation = 1;
		const session = {
			...artifactSession(allocateOutputArtifact),
			getArtifactOwnerToken: () => ownerToken,
			getSessionFile: () => sessionFile,
			getSessionId: () => sessionId,
			getSessionIdentityGeneration: () => generation,
		} as ToolSession;
		const boundary = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		const originalLstat = fs.lstat.bind(fs);
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			if (!paused && String(args[0]) === artifactPath) {
				paused = true;
				boundary.resolve();
				await release.promise;
			}
			return originalLstat(...args);
		}) as typeof fs.lstat);
		const run = wrappedEval(session);
		try {
			const result = await withTimeout(run, 3_000, "eval late publication blocked");
			await boundary.promise;
			const snapshot = JSON.stringify(result);
			expect(textOf(result)).not.toContain("artifact://");
			expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();

			ownerToken = Symbol("eval-owner-b");
			sessionFile = path.join(root, "owner-b.jsonl");
			sessionId = "eval-owner-b";
			generation += 1;
			release.resolve();
			await Bun.sleep(1);
			expect(JSON.stringify(result)).toBe(snapshot);
			await expect(fs.lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			release.resolve();
			lstatSpy.mockRestore();
			await run.catch(() => undefined);
			await Bun.sleep(1);
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
