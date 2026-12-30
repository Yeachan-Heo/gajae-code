import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import { Settings } from "@gajae-code/coding-agent/config/settings";
import * as evalIndex from "@gajae-code/coding-agent/eval";
import * as pyKernel from "@gajae-code/coding-agent/eval/py/kernel";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { EvalTool } from "@gajae-code/coding-agent/tools/eval";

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
