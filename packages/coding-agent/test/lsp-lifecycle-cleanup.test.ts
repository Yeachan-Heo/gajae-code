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

	it.each([
		["SIGTERM", 143],
		["SIGINT", 130],
	] as const)(
		"aborts client startup before spawning the LSP server when %s arrives during lspmux preflight",
		async (signal, expectedExitCode) => {
			if (process.platform === "win32") return;
			const workspaceDir = TempDir.createSync("@gjc-lsp-preflight-ws-");
			const binDir = TempDir.createSync("@gjc-lsp-preflight-bin-");
			const probePidPath = path.join(binDir.path(), "probe.pid");
			const probePidTmpPath = path.join(binDir.path(), "probe.pid.tmp");
			const serverSpawnedPath = path.join(binDir.path(), "server-spawned.pid");
			const killPidIfAlive = (pidFile: string) => {
				if (!fs.existsSync(pidFile)) return;
				const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
				if (!Number.isInteger(pid) || pid <= 0) return;
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			};
			try {
				fs.mkdirSync(path.join(workspaceDir.path(), ".git"));
				const fakeLspmuxPath = path.join(binDir.path(), "lspmux");
				const fakeServerPath = path.join(binDir.path(), "rust-analyzer");
				fs.writeFileSync(
					fakeLspmuxPath,
					`#!/bin/sh\nif [ "$1" = "status" ]; then\n  printf '%s\\n' "$$" > ${JSON.stringify(probePidTmpPath)}\n  mv ${JSON.stringify(probePidTmpPath)} ${JSON.stringify(probePidPath)}\n  exec sleep 30\nfi\nexit 1\n`,
					{ mode: 0o755 },
				);
				fs.writeFileSync(
					fakeServerPath,
					`#!/bin/sh\nprintf '%s\\n' "$$" > ${JSON.stringify(serverSpawnedPath)}\nexec sleep 30\n`,
					{ mode: 0o755 },
				);

				const lspClientPath = path.resolve(import.meta.dir, "../src/lsp/client.ts");
				const script = `
					import { postmortem } from "@gajae-code/utils";
					import { getOrCreateClient } from ${JSON.stringify(lspClientPath)};

					postmortem.register("test:peer-cleanup", async () => {
						await Bun.sleep(50);
					});

					void getOrCreateClient(
						{
							command: "rust-analyzer",
							resolvedCommand: ${JSON.stringify(fakeServerPath)},
							fileTypes: ["rs"],
							rootMarkers: [],
						},
						${JSON.stringify(workspaceDir.path())},
					).catch(() => {});

					setInterval(() => {}, 10_000);
				`;

				const childEnv: Record<string, string | undefined> = {
					...process.env,
					PATH: `${binDir.path()}${path.delimiter}${process.env.PATH ?? ""}`,
				};
				delete childEnv.GJC_DISABLE_LSPMUX;
				delete childEnv.PI_DISABLE_LSPMUX;

				const child = Bun.spawn([process.execPath, "-e", script], {
					cwd: path.resolve(import.meta.dir, "../../.."),
					env: childEnv,
					stdout: "pipe",
					stderr: "pipe",
				});
				let childExited = false;
				try {
					const deadline = Date.now() + 5_000;
					while (!fs.existsSync(probePidPath) && Date.now() < deadline) {
						await Bun.sleep(10);
					}
					expect(fs.existsSync(probePidPath)).toBe(true);
					const probePid = Number(fs.readFileSync(probePidPath, "utf8").trim());
					expect(Number.isInteger(probePid) && probePid > 0).toBe(true);

					child.kill(signal);
					const exitCode = await child.exited;
					childExited = true;

					expect(exitCode).toBe(expectedExitCode);
					expect(fs.existsSync(serverSpawnedPath)).toBe(false);
					expect(() => process.kill(probePid, 0)).toThrow();
				} finally {
					if (!childExited) {
						try {
							child.kill("SIGKILL");
						} catch {
							// Already exited.
						}
						await Promise.race([child.exited, Bun.sleep(2_000)]);
					}
				}
			} finally {
				killPidIfAlive(probePidPath);
				killPidIfAlive(serverSpawnedPath);
				workspaceDir.removeSync();
				binDir.removeSync();
			}
		},
		15_000,
	);

	it.skipIf(process.platform === "win32")(
		"completes LSP protocol shutdown before owned-process cleanup sends SIGTERM on an LSP-first process",
		async () => {
			const workspaceDir = TempDir.createSync("@pi-lsp-shutdown-order-");
			const eventLogPath = path.join(workspaceDir.path(), "events.log");
			const readyPath = path.join(workspaceDir.path(), "ready");
			const fakeServerPath = path.join(workspaceDir.path(), "fake-lsp.mjs");

			// Minimal LSP server that responds to initialize/shutdown and logs whether
			// LSP shutdown or SIGTERM arrives first.
			fs.writeFileSync(
				fakeServerPath,
				`#!${process.execPath}
import * as fs from "node:fs";
const logPath = ${JSON.stringify(eventLogPath)};
const append = line => fs.appendFileSync(logPath, line + "\\n");
process.on("SIGTERM", () => {
	append("sigterm");
	process.exit(143);
});
let buf = Buffer.alloc(0);
const send = msg => {
	const body = Buffer.from(JSON.stringify(msg), "utf8");
	process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`);
	process.stdout.write(body);
};
process.stdin.on("data", chunk => {
	buf = Buffer.concat([buf, chunk]);
	while (true) {
		const sep = buf.indexOf("\\r\\n\\r\\n");
		if (sep === -1) break;
		const header = buf.subarray(0, sep).toString("utf8");
		const m = /Content-Length:\\s*(\\d+)/i.exec(header);
		if (!m) break;
		const len = Number(m[1]);
		if (buf.length < sep + 4 + len) break;
		const payload = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
		buf = buf.subarray(sep + 4 + len);
		if (payload.method === "initialize") {
			send({ jsonrpc: "2.0", id: payload.id, result: { capabilities: {} } });
		} else if (payload.method === "shutdown") {
			append("lsp-shutdown");
			send({ jsonrpc: "2.0", id: payload.id, result: null });
		} else if (payload.method === "exit") {
			append("lsp-exit");
			process.exit(0);
		}
	}
});
`,
				{ mode: 0o755 },
			);

			const script = `
				import * as fs from "node:fs";
				import { getOrCreateClient } from "./packages/coding-agent/src/lsp/client";

				await getOrCreateClient(
					{
						command: "fake-lsp",
						resolvedCommand: ${JSON.stringify(fakeServerPath)},
						fileTypes: ["ts"],
						rootMarkers: [],
					},
					${JSON.stringify(workspaceDir.path())},
				);
				fs.writeFileSync(${JSON.stringify(readyPath)}, "ready");
				setInterval(() => {}, 10_000);
			`;

			const child = Bun.spawn([process.execPath, "-e", script], {
				cwd: path.resolve(import.meta.dir, "../../.."),
				env: process.env,
				stdout: "pipe",
				stderr: "pipe",
			});
			let childExited = false;
			try {
				const deadline = Date.now() + 8_000;
				while (!fs.existsSync(readyPath) && Date.now() < deadline) {
					await Bun.sleep(20);
				}
				expect(fs.existsSync(readyPath)).toBe(true);

				child.kill("SIGTERM");
				const exitCode = await child.exited;
				childExited = true;

				expect(exitCode).toBe(143);
				const events = fs.readFileSync(eventLogPath, "utf8").trim().split("\n").filter(Boolean);
				expect(events[0]).toBe("lsp-shutdown");
			} finally {
				if (!childExited) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Already exited.
					}
					await Promise.race([child.exited, Bun.sleep(2_000)]);
				}
				workspaceDir.removeSync();
			}
		},
		15_000,
	);

	const withCleanupDeadline = it.each(["default", "300"]);
	withCleanupDeadline(
		"force-kills a stalled LSP server before the postmortem cleanup deadline (%s)",
		async deadlineMs => {
			if (process.platform === "win32") return;
			const workspaceDir = TempDir.createSync("@pi-lsp-stalled-shutdown-");
			const readyPath = path.join(workspaceDir.path(), "ready");
			const serverPidPath = path.join(workspaceDir.path(), "server.pid");
			const fakeServerPath = path.join(workspaceDir.path(), "stalled-lsp.mjs");

			// Answers initialize, then ignores the LSP shutdown request and SIGTERM.
			fs.writeFileSync(
				fakeServerPath,
				`#!${process.execPath}
import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(serverPidPath)}, String(process.pid));
process.on("SIGTERM", () => {});
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
	buf = Buffer.concat([buf, chunk]);
	while (true) {
		const sep = buf.indexOf("\\r\\n\\r\\n");
		if (sep === -1) break;
		const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));
		if (!m) break;
		const len = Number(m[1]);
		if (buf.length < sep + 4 + len) break;
		const payload = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
		buf = buf.subarray(sep + 4 + len);
		if (payload.method === "initialize") {
			const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: { capabilities: {} } }));
			process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`);
			process.stdout.write(body);
		}
	}
});
setInterval(() => {}, 10_000);
`,
				{ mode: 0o755 },
			);

			const script = `
				import * as fs from "node:fs";
				import { getOrCreateClient } from "./packages/coding-agent/src/lsp/client";

				await getOrCreateClient(
					{
						command: "stalled-lsp",
						resolvedCommand: ${JSON.stringify(fakeServerPath)},
						fileTypes: ["ts"],
						rootMarkers: [],
					},
					${JSON.stringify(workspaceDir.path())},
				);
				fs.writeFileSync(${JSON.stringify(readyPath)}, "ready");
				setInterval(() => {}, 10_000);
			`;

			const childEnv: Record<string, string | undefined> = { ...process.env };
			if (deadlineMs === "default") delete childEnv.GJC_CLEANUP_DEADLINE_MS;
			else childEnv.GJC_CLEANUP_DEADLINE_MS = deadlineMs;
			const child = Bun.spawn([process.execPath, "-e", script], {
				cwd: path.resolve(import.meta.dir, "../../.."),
				env: childEnv,
				stdout: "pipe",
				stderr: "pipe",
			});
			let childExited = false;
			let serverPid: number | undefined;
			try {
				const deadline = Date.now() + 8_000;
				while (!fs.existsSync(readyPath) && Date.now() < deadline) {
					await Bun.sleep(20);
				}
				expect(fs.existsSync(readyPath)).toBe(true);
				serverPid = Number(fs.readFileSync(serverPidPath, "utf8").trim());
				expect(Number.isInteger(serverPid) && serverPid > 0).toBe(true);

				child.kill("SIGTERM");
				const exitCode = await child.exited;
				childExited = true;
				expect(exitCode).toBe(143);

				// SIGKILL went out before the host exited; allow init to reap the orphan.
				const pid = serverPid;
				const isAlive = (): boolean => {
					try {
						process.kill(pid, 0);
						return true;
					} catch {
						return false;
					}
				};
				const reapDeadline = Date.now() + 1_000;
				while (isAlive() && Date.now() < reapDeadline) {
					await Bun.sleep(20);
				}
				expect(isAlive()).toBe(false);
			} finally {
				if (!childExited) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Already exited.
					}
					await Promise.race([child.exited, Bun.sleep(2_000)]);
				}
				if (serverPid) {
					try {
						process.kill(-serverPid, "SIGKILL");
					} catch {}
					try {
						process.kill(serverPid, "SIGKILL");
					} catch {}
				}
				workspaceDir.removeSync();
			}
		},
		20_000,
	);
});
