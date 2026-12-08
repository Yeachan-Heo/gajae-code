import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type ptree, TempDir } from "@gajae-code/utils";
import { createLspWritethrough } from "../src/lsp";
import * as lspClient from "../src/lsp/client";
import { getActiveClients, isIdleCheckerActiveForTests, setIdleTimeout, shutdownAll } from "../src/lsp/client";
import * as lspConfig from "../src/lsp/config";
import DEFAULT_LSP_SERVERS from "../src/lsp/defaults.json" with { type: "json" };
import type { LspClient, ServerConfig } from "../src/lsp/types";

const TEST_SERVER: ServerConfig = {
	command: "test-lsp",
	fileTypes: ["ts"],
	rootMarkers: [],
};

function createClient(cwd: string): LspClient {
	return {
		name: "test-lsp",
		cwd,
		config: TEST_SERVER,
		proc: {} as ptree.ChildProcess<"pipe">,
		requestId: 0,
		diagnostics: new Map(),
		diagnosticsVersion: 0,
		openFiles: new Map(),
		pendingRequests: new Map(),
		messageBuffer: new Uint8Array(),
		isReading: false,
		lastActivity: Date.now(),
		writeQueue: Promise.resolve(),
		activeProgressTokens: new Set(),
		projectLoaded: Promise.resolve(),
		resolveProjectLoaded: () => {},
	};
}

describe("LSP lifecycle cleanup", () => {
	afterEach(async () => {
		await shutdownAll();
		vi.restoreAllMocks();
	});

	it("shutdownAll stops the idle checker when no clients remain", async () => {
		setIdleTimeout(60_000);
		expect(isIdleCheckerActiveForTests()).toBe(true);

		await shutdownAll();

		expect(getActiveClients()).toEqual([]);
		expect(isIdleCheckerActiveForTests()).toBe(false);
	});

	it("starts an LSP client lazily on the first LSP-backed write", async () => {
		const tempDir = TempDir.createSync("@gjc-lsp-lazy-write-");
		try {
			const filePath = path.join(tempDir.path(), "example.ts");
			const client = createClient(tempDir.path());
			const getClientSpy = vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
			vi.spyOn(lspClient, "syncContent").mockResolvedValue();
			vi.spyOn(lspClient, "notifySaved").mockResolvedValue();

			const writethrough = createLspWritethrough(tempDir.path(), {
				enableFormat: false,
				enableDiagnostics: true,
			});
			await writethrough(filePath, "export const value = 1;\n");

			expect(getClientSpy).toHaveBeenCalledWith(TEST_SERVER, tempDir.path());
			expect(await Bun.file(filePath).text()).toBe("export const value = 1;\n");
		} finally {
			tempDir.removeSync();
		}
	});
	it("gives rust-analyzer a longer startup warmup window than the generic LSP default", () => {
		expect(DEFAULT_LSP_SERVERS["rust-analyzer"].warmupTimeoutMs).toBeGreaterThan(5000);
	});

	it.each([
		["SIGTERM", 143],
		["SIGINT", 130],
	] as const)("delegates %s exit status and cleanup completion to shared postmortem", async (signal, expectedExitCode) => {
		if (process.platform === "win32") return;
		const tempDir = TempDir.createSync("@gjc-lsp-signal-exit-");
		try {
			const markerPath = path.join(tempDir.path(), "postmortem-ran.txt");
			const lspClientPath = path.resolve(import.meta.dir, "../src/lsp/client.ts");
			const readyLine = "READY\n";
			const script = `
					import * as fs from "node:fs";
					import { postmortem } from "@gajae-code/utils";
					import ${JSON.stringify(lspClientPath)};

					postmortem.register("test:signal-flush", async () => {
						await Bun.sleep(25);
						fs.writeFileSync(${JSON.stringify(markerPath)}, "flushed");
					});

					process.stdout.write(${JSON.stringify(readyLine)});
					setInterval(() => {}, 10_000);
				`;
			const child = Bun.spawn([process.execPath, "-e", script], {
				cwd: path.resolve(import.meta.dir, "../../.."),
				stdout: "pipe",
				stderr: "pipe",
			});
			const reader = child.stdout.getReader();
			const decoder = new TextDecoder();
			let stdout = "";
			while (!stdout.includes(readyLine)) {
				const { value, done } = await reader.read();
				if (done) break;
				stdout += decoder.decode(value, { stream: true });
			}
			reader.releaseLock();
			expect(stdout).toContain(readyLine);

			child.kill(signal);
			const exitCode = await child.exited;

			expect(exitCode).toBe(expectedExitCode);
			expect(fs.existsSync(markerPath)).toBe(true);
			expect(fs.readFileSync(markerPath, "utf8")).toBe("flushed");
		} finally {
			tempDir.removeSync();
		}
	});
});
