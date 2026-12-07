import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerOwnedDeletionRoot } from "../../../scripts/safe-cleanup";
import { runModelPresetsCommand } from "../src/cli/model-presets-cli";

const directories: string[] = [];
const disposers: Array<() => void> = [];

async function createAgentDir(prefix: string): Promise<string> {
	const directory = path.join(os.tmpdir(), `${prefix}${crypto.randomUUID()}`);
	disposers.push(registerOwnedDeletionRoot(directory));
	await fs.mkdir(path.join(directory, "model-presets"), { recursive: true });
	directories.push(directory);
	return directory;
}

type Captured = { stdout: string[]; stderr: string[] };

function captureProcess(): Captured {
	const captured: Captured = { stdout: [], stderr: [] };
	const original = {
		stdout: process.stdout.write,
		stderr: process.stderr.write,
		exitCode: process.exitCode,
	};
	process.stdout.write = ((chunk: unknown) => {
		captured.stdout.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown) => {
		captured.stderr.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	disposers.push(() => {
		process.stdout.write = original.stdout;
		process.stderr.write = original.stderr;
		process.exitCode = original.exitCode;
	});
	return captured;
}

beforeEach(() => {
	process.exitCode = 0;
});

afterEach(async () => {
	for (const dispose of disposers.splice(0).reverse()) dispose();
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe("model-presets CLI failure reporting", () => {
	test("rejects a non-numeric revision as a usage error instead of an uncaught exception", async () => {
		const agentDir = await createAgentDir("gjc-presets-cli-");
		const captured = captureProcess();

		await expect(runModelPresetsCommand({ action: "pin", revision: "abc", agentDir })).resolves.toBeUndefined();

		expect(captured.stderr.join("")).toBe("pin requires a positive accepted revision.\n");
		expect(captured.stdout).toEqual([]);
		expect(process.exitCode).toBe(2);
	});

	test("reports a failed refresh of an unreadable cache as one stderr line rather than throwing", async () => {
		const agentDir = await createAgentDir("gjc-presets-cli-");
		const statePath = path.join(agentDir, "model-presets", "state.json");
		await Bun.write(statePath, "not-json{");
		await Bun.write(path.join(agentDir, "model-presets", "state.backup.json"), "not-json{");
		// Refresh quarantines unreadable state and refetches; keep the refetch offline so it fails.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
			throw new TypeError("network unreachable");
		}) as unknown as typeof fetch);
		disposers.push(() => fetchSpy.mockRestore());
		const captured = captureProcess();

		await expect(runModelPresetsCommand({ action: "refresh", agentDir })).resolves.toBeUndefined();

		const message = captured.stderr.join("");
		expect(message.startsWith("Registry ")).toBe(true);
		expect(message.endsWith("\n")).toBe(true);
		expect(message.trimEnd().split("\n")).toHaveLength(1);
		expect(captured.stdout).toEqual([]);
		expect(process.exitCode).toBe(1);
	});

	test("reports an unaccepted rollback revision instead of throwing a stack trace", async () => {
		const agentDir = await createAgentDir("gjc-presets-cli-");
		const captured = captureProcess();

		await expect(runModelPresetsCommand({ action: "rollback", revision: "9", agentDir })).resolves.toBeUndefined();

		expect(captured.stderr.join("")).toBe("Registry revision 9 is not in accepted history.\n");
		expect(process.exitCode).toBe(1);
	});

	test("keeps the JSON surface machine-readable on failure", async () => {
		const agentDir = await createAgentDir("gjc-presets-cli-");
		const captured = captureProcess();

		await runModelPresetsCommand({ action: "pin", revision: "0", json: true, agentDir });

		expect(captured.stderr).toEqual([]);
		expect(JSON.parse(captured.stdout.join(""))).toEqual({
			ok: false,
			error: "pin requires a positive accepted revision.",
		});
		expect(process.exitCode).toBe(2);
	});

	test("still prints status for a corrupt cache without failing the command", async () => {
		const agentDir = await createAgentDir("gjc-presets-cli-");
		await Bun.write(path.join(agentDir, "model-presets", "state.json"), "not-json{");
		const captured = captureProcess();

		await runModelPresetsCommand({ action: "status", json: true, agentDir });

		expect(JSON.parse(captured.stdout.join(""))).toMatchObject({ cacheHealth: "corrupt" });
		expect(captured.stderr).toEqual([]);
		expect(process.exitCode).toBe(0);
	});
});
