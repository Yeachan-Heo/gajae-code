import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadCapability } from "@gajae-code/coding-agent/discovery";
import { type MCPServer, mcpCapability } from "../../src/capability/mcp";
import {
	findExactMCPConfigPathSymlink,
	formatExactMCPConfigSymlinkWarning,
	loadMCPJsonFile,
} from "../../src/discovery/mcp-json";
import { loadAllMCPConfigs } from "../../src/runtime-mcp/config";

async function loadStandaloneMcpConfig(cwd: string): Promise<MCPServer[]> {
	const result = await loadCapability<MCPServer>(mcpCapability.id, {
		cwd,
		providers: ["mcp-json"],
	});
	return result.items;
}

function envPlaceholder(name: string): string {
	return `\${${name}}`;
}
function isSymlinkUnavailable(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "string") {
		return false;
	}
	return ["EACCES", "EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(error.code);
}

async function canCreateFileSymlink(): Promise<boolean> {
	const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-symlink-probe-"));
	const targetPath = path.join(probeDir, "target.json");
	const symlinkPath = path.join(probeDir, "link.json");
	try {
		await fs.writeFile(targetPath, "{}");
		await fs.symlink(targetPath, symlinkPath, "file");
		return true;
	} catch (error) {
		if (isSymlinkUnavailable(error)) return false;
		throw error;
	} finally {
		await fs.rm(probeDir, { recursive: true, force: true });
	}
}
async function canCreateDirectoryLink(): Promise<boolean> {
	const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-directory-link-probe-"));
	const targetPath = path.join(probeDir, "target");
	const linkPath = path.join(probeDir, "link");
	try {
		await fs.mkdir(targetPath);
		await fs.symlink(targetPath, linkPath, process.platform === "win32" ? "junction" : "dir");
		return true;
	} catch (error) {
		if (isSymlinkUnavailable(error)) return false;
		throw error;
	} finally {
		await fs.rm(probeDir, { recursive: true, force: true });
	}
}
function isHardLinkUnavailable(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "string") {
		return false;
	}
	return ["EACCES", "EINVAL", "EMLINK", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes(error.code);
}

async function canCreateHardLink(): Promise<boolean> {
	const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-hard-link-probe-"));
	const targetPath = path.join(probeDir, "target.json");
	const linkPath = path.join(probeDir, "link.json");
	try {
		await fs.writeFile(targetPath, "{}");
		await fs.link(targetPath, linkPath);
		return true;
	} catch (error) {
		if (isHardLinkUnavailable(error)) return false;
		throw error;
	} finally {
		await fs.rm(probeDir, { recursive: true, force: true });
	}
}

const exactConfigFileTest = test.skipIf(!(await canCreateFileSymlink()));
const exactConfigDirectoryTest = test.skipIf(!(await canCreateDirectoryLink()));
const exactConfigHardLinkTest = test.skipIf(!(await canCreateHardLink()));

function exactConfigText(name: string): string {
	return JSON.stringify({
		mcpServers: {
			[name]: {
				type: "stdio",
				command: "exact-mcp",
			},
		},
	});
}

interface ExactConfigDescriptorReader {
	readFile(): Promise<Buffer>;
	read(
		buffer: Buffer,
		offset: number,
		length: number,
		position: number | null,
	): Promise<{ bytesRead: number; buffer: Buffer }>;
}

interface BigIntStatReader {
	stat(options: { bigint: true }): Promise<BigIntStats>;
}

interface BigIntPathStatReader {
	lstat(file: string, options: { bigint: true }): Promise<BigIntStats>;
}

/**
 * Run `intercept` in place of the next `fs.open` of `configPath` only. Opens of any other file pass
 * through untouched: an unrelated descriptor opened first would otherwise consume the one-shot hook,
 * run the swap before the loader starts, and let the loader legitimately read the replacement.
 */
/**
 * Intercepts armed by the current test. A hook that never fires would let a fail-closed test pass
 * without its swap ever running, so `afterEach` requires every armed hook to have fired.
 */
const armedOpenIntercepts: Array<{ configPath: string; fired: () => boolean }> = [];

function interceptNextOpenOf(
	configPath: string,
	intercept: (open: () => Promise<fs.FileHandle>) => Promise<fs.FileHandle>,
): void {
	const openFile = fs.open;
	let armed = true;
	armedOpenIntercepts.push({ configPath, fired: () => !armed });
	vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		if (!armed || file !== configPath) return openFile(file, flags, mode);
		armed = false;
		return intercept(() => openFile(file, flags, mode));
	});
}

function interceptNextExactConfigOpen(configPath: string, afterOpen: (handle: fs.FileHandle) => Promise<void>): void {
	interceptNextOpenOf(configPath, async open => {
		const handle = await open();
		await afterOpen(handle);
		return handle;
	});
}

function interceptNextExactConfigOpenAttempt(configPath: string, beforeOpen: () => Promise<void>): void {
	interceptNextOpenOf(configPath, async open => {
		await beforeOpen();
		return open();
	});
}

function interceptNextExactConfigRead(configPath: string, afterRead: () => Promise<void>): void {
	interceptNextExactConfigOpen(configPath, async handle => {
		const reader = handle as unknown as ExactConfigDescriptorReader;
		const readFile = reader.readFile.bind(reader);
		vi.spyOn(reader, "readFile").mockImplementationOnce(async () => {
			const content = await readFile();
			await afterRead();
			return content;
		});
	});
}

describe("standalone mcp.json env expansion", () => {
	let tempDir = "";
	const originalEnv = {
		PI_OAUTH_TOKEN_URL: process.env.PI_OAUTH_TOKEN_URL,
		PI_OAUTH_CLIENT_ID: process.env.PI_OAUTH_CLIENT_ID,
		PI_OAUTH_CLIENT_SECRET: process.env.PI_OAUTH_CLIENT_SECRET,
		PI_OAUTH_REDIRECT_URI: process.env.PI_OAUTH_REDIRECT_URI,
		PI_OAUTH_CALLBACK_PATH: process.env.PI_OAUTH_CALLBACK_PATH,
		PI_MCP_HEADER: process.env.PI_MCP_HEADER,
		PI_MCP_URL: process.env.PI_MCP_URL,
		PI_MCP_ENV: process.env.PI_MCP_ENV,
	};

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-json-"));
		process.env.PI_OAUTH_TOKEN_URL = "https://provider.example/token";
		process.env.PI_OAUTH_CLIENT_ID = "oauth-client-id";
		process.env.PI_OAUTH_CLIENT_SECRET = "oauth-client-secret";
		process.env.PI_OAUTH_REDIRECT_URI = "https://public.example/oauth/callback";
		process.env.PI_OAUTH_CALLBACK_PATH = "/oauth/callback";
		process.env.PI_MCP_HEADER = "Bearer test-token";
		process.env.PI_MCP_URL = "https://mcp.example.com";
		process.env.PI_MCP_ENV = "env-value";
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
		for (const [key, value] of Object.entries(originalEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});

	test("leaves secret-named standalone fields literal and still expands ordinary names", async () => {
		const config = {
			mcpServers: {
				figma: {
					url: `${envPlaceholder("PI_MCP_URL")}/mcp`,
					headers: { Authorization: envPlaceholder("PI_MCP_HEADER") },
					env: { MCP_VALUE: envPlaceholder("PI_MCP_ENV") },
					auth: {
						type: "oauth",
						tokenUrl: envPlaceholder("PI_OAUTH_TOKEN_URL"),
						clientId: envPlaceholder("PI_OAUTH_CLIENT_ID"),
						clientSecret: envPlaceholder("PI_OAUTH_CLIENT_SECRET"),
					},
					oauth: {
						clientId: envPlaceholder("PI_OAUTH_CLIENT_ID"),
						clientSecret: envPlaceholder("PI_OAUTH_CLIENT_SECRET"),
						redirectUri: envPlaceholder("PI_OAUTH_REDIRECT_URI"),
						callbackPort: 4317,
						callbackPath: envPlaceholder("PI_OAUTH_CALLBACK_PATH"),
					},
				},
			},
		};
		await fs.writeFile(path.join(tempDir, "mcp.json"), JSON.stringify(config));

		const [server] = await loadStandaloneMcpConfig(tempDir);
		expect(server).toBeDefined();
		expect(server?.url).toBe(`${envPlaceholder("PI_MCP_URL")}/mcp`);
		expect(server?.url).not.toContain("mcp.example.com");
		expect(server?.headers).toEqual({ Authorization: "Bearer test-token" });
		expect(server?.env).toEqual({ MCP_VALUE: "env-value" });
		expect(server?.auth).toEqual({
			type: "oauth",
			tokenUrl: envPlaceholder("PI_OAUTH_TOKEN_URL"),
			clientId: envPlaceholder("PI_OAUTH_CLIENT_ID"),
			clientSecret: envPlaceholder("PI_OAUTH_CLIENT_SECRET"),
		});
		expect(server?.oauth).toEqual({
			clientId: envPlaceholder("PI_OAUTH_CLIENT_ID"),
			clientSecret: envPlaceholder("PI_OAUTH_CLIENT_SECRET"),
			redirectUri: envPlaceholder("PI_OAUTH_REDIRECT_URI"),
			callbackPort: 4317,
			callbackPath: envPlaceholder("PI_OAUTH_CALLBACK_PATH"),
		});
		expect(JSON.stringify(server)).not.toContain("oauth-client-secret");

		const exactPath = path.join(tempDir, "exact.json");
		await fs.writeFile(exactPath, JSON.stringify(config));
		const exact = await loadMCPJsonFile(exactPath, "project", { quiet: true, useCache: false });
		expect(exact.items[0]?.url).toBe("https://mcp.example.com/mcp");
		expect(exact.items[0]?.auth).toEqual({
			type: "oauth",
			tokenUrl: "https://provider.example/token",
			clientId: "oauth-client-id",
			clientSecret: "oauth-client-secret",
		});
	});

	test("leaves only the present secret-named oauth fields literal", async () => {
		await fs.writeFile(
			path.join(tempDir, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					slack: {
						url: "https://slack.example.com/mcp",
						headers: { Accept: envPlaceholder("PI_MCP_HEADER") },
						oauth: {
							redirectUri: envPlaceholder("PI_OAUTH_REDIRECT_URI"),
							callbackPath: envPlaceholder("PI_OAUTH_CALLBACK_PATH"),
						},
					},
				},
			}),
		);

		const [server] = await loadStandaloneMcpConfig(tempDir);
		expect(server).toBeDefined();
		expect(server?.headers).toEqual({ Accept: "Bearer test-token" });
		expect(server?.oauth).toEqual({
			redirectUri: envPlaceholder("PI_OAUTH_REDIRECT_URI"),
			callbackPath: envPlaceholder("PI_OAUTH_CALLBACK_PATH"),
		});
		expect(server?.auth).toBeUndefined();
		expect(JSON.stringify(server?.oauth)).not.toContain("public.example");
	});

	test("preserves noInheritEnv for explicit stdio runtime consumers", async () => {
		await fs.writeFile(
			path.join(tempDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					isolated: {
						type: "stdio",
						command: "isolated-mcp",
						noInheritEnv: true,
					},
				},
			}),
		);

		const [server] = await loadStandaloneMcpConfig(tempDir);
		expect(server).toBeDefined();
		expect(server?.noInheritEnv).toBe(true);
		const loaded = await loadAllMCPConfigs(tempDir, { filterExa: false });
		expect(loaded.configs.isolated).toMatchObject({ noInheritEnv: true });
	});
});
describe("explicit MCP JSON exact-file trust", () => {
	let tempDir = "";

	beforeEach(async () => {
		tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-exact-file-")));
	});

	afterEach(async () => {
		const unfiredIntercepts = armedOpenIntercepts
			.splice(0)
			.filter(intercept => !intercept.fired())
			.map(intercept => intercept.configPath);
		await fs.rm(tempDir, { recursive: true, force: true });
		vi.restoreAllMocks();
		expect(unfiredIntercepts).toEqual([]);
	});

	test("loads a regular exact config through the descriptor-bound reader", async () => {
		const configPath = path.join(tempDir, "exact.json");
		await fs.writeFile(configPath, exactConfigText("exact"));

		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result.items.map(server => server.name)).toEqual(["exact"]);
		expect(result.warnings).toEqual([]);
	});
	test("quiet isolated loading reads the authorized canonical path", async () => {
		const home = path.join(tempDir, "home");
		const realPath = path.join(home, "real.json");
		const linkedPath = path.join(home, "linked.json");
		await fs.mkdir(home, { recursive: true });
		await fs.writeFile(realPath, exactConfigText("canonical"));
		await fs.symlink(realPath, linkedPath, "file");

		const result = await loadMCPJsonFile(linkedPath, "project", {
			quiet: true,
			useCache: false,
			readOptions: { isolatedHome: true, home },
		});

		expect(result.items.map(server => server.name)).toEqual(["canonical"]);
		expect(result.warnings).toEqual([]);
	});
	test("reports unavailable exact config paths with the generic warning", async () => {
		const result = await loadMCPJsonFile(path.join(tempDir, "missing.json"), "project", {
			quiet: true,
			useCache: false,
		});

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("reports ENAMETOOLONG exact config paths with the generic warning", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const error = Object.assign(new Error("path too long"), { code: "ENAMETOOLONG" });
		vi.spyOn(fs, "lstat").mockRejectedValueOnce(error);

		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	for (const [reservedName, safeName] of [
		["__proto__", "__proto__-safe"],
		["prototype", "prototype-safe"],
		["constructor", "constructor-safe"],
	] as const) {
		test(`rejects ${reservedName} while loading the adjacent safe exact config server`, async () => {
			const configPath = path.join(tempDir, `${safeName}.json`);
			await fs.writeFile(
				configPath,
				JSON.stringify({
					mcpServers: {
						[reservedName]: {
							type: "stdio",
							command: "exact-mcp",
						},
						[safeName]: {
							type: "stdio",
							command: "exact-mcp",
						},
					},
				}),
			);

			const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

			expect(result.items.map(server => server.name)).toEqual([safeName]);
			expect(result.warnings).toEqual(["MCP configuration unavailable"]);
			expect(result.disabledServers).toEqual([]);
		});
	}

	exactConfigFileTest("rejects symbolic-link exact configs with the generic warning", async () => {
		const targetPath = path.join(tempDir, "target.json");
		const configPath = path.join(tempDir, "exact.json");
		await fs.writeFile(targetPath, exactConfigText("target"));
		await fs.symlink(targetPath, configPath, "file");

		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	exactConfigHardLinkTest("rejects multi-link exact configs with the generic warning", async () => {
		const targetPath = path.join(tempDir, "target.json");
		const configPath = path.join(tempDir, "exact.json");
		await fs.writeFile(targetPath, exactConfigText("target"));
		await fs.link(targetPath, configPath);
		expect((await fs.lstat(configPath, { bigint: true })).nlink).toBeGreaterThan(1n);

		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	exactConfigDirectoryTest("rejects symbolic-link/junction parent directories with the generic warning", async () => {
		const targetDirectory = path.join(tempDir, "target");
		const linkedDirectory = path.join(tempDir, "linked");
		await fs.mkdir(targetDirectory);
		await fs.writeFile(path.join(targetDirectory, "exact.json"), exactConfigText("target"));
		await fs.symlink(targetDirectory, linkedDirectory, process.platform === "win32" ? "junction" : "dir");

		const result = await loadMCPJsonFile(path.join(linkedDirectory, "exact.json"), "project", {
			quiet: true,
			useCache: false,
		});

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("fails closed when an exact config leaf is replaced between path validation and descriptor open", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const replacementPath = path.join(tempDir, "replacement.json");
		await fs.writeFile(configPath, exactConfigText("original"));
		await fs.writeFile(replacementPath, exactConfigText("replacement"));

		interceptNextExactConfigOpenAttempt(configPath, async () => {
			await fs.rename(replacementPath, configPath);
		});
		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("fails closed when an exact config ancestor is replaced between path validation and descriptor open", async () => {
		const activeDirectory = path.join(tempDir, "active");
		const replacementDirectory = path.join(tempDir, "replacement");
		const retiredDirectory = path.join(tempDir, "retired");
		await fs.mkdir(activeDirectory);
		await fs.mkdir(replacementDirectory);
		const configPath = path.join(activeDirectory, "exact.json");
		await fs.writeFile(configPath, exactConfigText("original"));
		await fs.writeFile(path.join(replacementDirectory, "exact.json"), exactConfigText("replacement"));

		interceptNextExactConfigOpenAttempt(configPath, async () => {
			await fs.rename(activeDirectory, retiredDirectory);
			await fs.rename(replacementDirectory, activeDirectory);
		});
		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("fails closed before reading when an opened exact config leaf is replaced", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const replacementPath = path.join(tempDir, "replacement.json");
		let readCalls = 0;
		await fs.writeFile(configPath, exactConfigText("original"));
		await fs.writeFile(replacementPath, exactConfigText("replacement"));

		interceptNextExactConfigOpen(configPath, async handle => {
			const reader = handle as unknown as ExactConfigDescriptorReader;
			const readFile = reader.readFile.bind(reader);
			vi.spyOn(reader, "readFile").mockImplementation(async () => {
				readCalls += 1;
				return readFile();
			});
			await fs.rename(replacementPath, configPath);
		});
		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(readCalls).toBe(0);
		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("fails closed before reading when an opened exact config ancestor is replaced", async () => {
		const activeDirectory = path.join(tempDir, "active");
		const replacementDirectory = path.join(tempDir, "replacement");
		const retiredDirectory = path.join(tempDir, "retired");
		let readCalls = 0;
		await fs.mkdir(activeDirectory);
		await fs.mkdir(replacementDirectory);
		const configPath = path.join(activeDirectory, "exact.json");
		await fs.writeFile(configPath, exactConfigText("original"));
		await fs.writeFile(path.join(replacementDirectory, "exact.json"), exactConfigText("replacement"));

		interceptNextExactConfigOpen(configPath, async handle => {
			const reader = handle as unknown as ExactConfigDescriptorReader;
			const readFile = reader.readFile.bind(reader);
			vi.spyOn(reader, "readFile").mockImplementation(async () => {
				readCalls += 1;
				return readFile();
			});
			await fs.rename(activeDirectory, retiredDirectory);
			await fs.rename(replacementDirectory, activeDirectory);
		});
		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(readCalls).toBe(0);
		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("rethrows unexpected exact config open failures", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const failure = new Error("unexpected exact config open failure");
		await fs.writeFile(configPath, exactConfigText("exact"));
		vi.spyOn(fs, "open").mockRejectedValueOnce(failure);

		await expect(loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false })).rejects.toBe(failure);
	});
	test("rethrows unexpected exact config lstat failures", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const failure = new Error("unexpected exact config lstat failure");
		vi.spyOn(fs, "lstat").mockRejectedValueOnce(failure);

		await expect(loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false })).rejects.toBe(failure);
	});
	test("rethrows unexpected descriptor read failures without masking them during cleanup", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const readFailure = new Error("unexpected exact config read failure");
		const closeFailure = new Error("unexpected exact config close failure");
		let closeOriginal: (() => Promise<void>) | undefined;
		let closeCalls = 0;
		await fs.writeFile(configPath, exactConfigText("exact"));

		interceptNextExactConfigOpen(configPath, async handle => {
			closeOriginal = handle.close.bind(handle);
			vi.spyOn(handle, "close").mockImplementation(async () => {
				closeCalls += 1;
				throw closeFailure;
			});
			const reader = handle as unknown as ExactConfigDescriptorReader;
			vi.spyOn(reader, "readFile").mockRejectedValueOnce(readFailure);
		});

		try {
			await expect(loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false })).rejects.toBe(
				readFailure,
			);
			expect(closeCalls).toBe(1);
		} finally {
			if (closeOriginal) await closeOriginal();
		}
	});
	test("rethrows unexpected descriptor revalidation failures after closing exactly once", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const failure = new Error("unexpected descriptor revalidation failure");
		let closeOriginal: (() => Promise<void>) | undefined;
		let descriptorClosed = false;
		let closeCalls = 0;
		await fs.writeFile(configPath, exactConfigText("exact"));

		interceptNextExactConfigOpen(configPath, async handle => {
			const close = handle.close.bind(handle);
			closeOriginal = close;
			vi.spyOn(handle, "close").mockImplementation(async () => {
				closeCalls += 1;
				await close();
				descriptorClosed = true;
			});
			const reader = handle as unknown as ExactConfigDescriptorReader;
			vi.spyOn(reader, "read").mockRejectedValueOnce(failure);
		});

		try {
			await expect(loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false })).rejects.toBe(failure);
			expect(closeCalls).toBe(1);
		} finally {
			if (!descriptorClosed && closeOriginal) await closeOriginal();
		}
	});
	test("rethrows unexpected descriptor stat failures after closing exactly once", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const failure = new Error("unexpected exact config stat failure");
		let closeOriginal: (() => Promise<void>) | undefined;
		let descriptorClosed = false;
		let closeCalls = 0;
		await fs.writeFile(configPath, exactConfigText("exact"));

		interceptNextExactConfigOpen(configPath, async handle => {
			const close = handle.close.bind(handle);
			closeOriginal = close;
			vi.spyOn(handle, "close").mockImplementation(async () => {
				closeCalls += 1;
				await close();
				descriptorClosed = true;
			});
			vi.spyOn(handle, "stat").mockRejectedValueOnce(failure);
		});

		try {
			await expect(loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false })).rejects.toBe(failure);
			expect(closeCalls).toBe(1);
		} finally {
			if (!descriptorClosed && closeOriginal) await closeOriginal();
		}
	});
	test("propagates an exact config close failure when no prior failure occurred", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const closeFailure = new Error("unexpected exact config close failure");
		let closeOriginal: (() => Promise<void>) | undefined;
		let closeCalls = 0;
		await fs.writeFile(configPath, exactConfigText("exact"));

		interceptNextExactConfigOpen(configPath, async handle => {
			closeOriginal = handle.close.bind(handle);
			vi.spyOn(handle, "close").mockImplementation(async () => {
				closeCalls += 1;
				throw closeFailure;
			});
		});

		try {
			await expect(loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false })).rejects.toBe(
				closeFailure,
			);
			expect(closeCalls).toBe(1);
		} finally {
			if (closeOriginal) await closeOriginal();
		}
	});
	test("fails closed on a same-size descriptor mutation when file metadata is restored", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const originalConfig = exactConfigText("original");
		const mutatedConfig = exactConfigText("changed!");
		const revalidationPositions: (number | null)[] = [];
		expect(Buffer.byteLength(mutatedConfig)).toBe(Buffer.byteLength(originalConfig));
		await fs.writeFile(configPath, originalConfig);
		const originalState = await fs.lstat(configPath, { bigint: true });
		let concealMutation = false;

		interceptNextExactConfigOpen(configPath, async handle => {
			const reader = handle as unknown as ExactConfigDescriptorReader;
			const statReader = handle as unknown as BigIntStatReader;
			const pathStatReader = fs as unknown as BigIntPathStatReader;
			const readFile = reader.readFile.bind(reader);
			const read = reader.read.bind(reader);
			const stat = statReader.stat.bind(statReader);
			const lstat = pathStatReader.lstat.bind(pathStatReader);
			vi.spyOn(reader, "read").mockImplementation(async (buffer, offset, length, position) => {
				revalidationPositions.push(position);
				return read(buffer, offset, length, position);
			});
			vi.spyOn(reader, "readFile").mockImplementationOnce(async () => {
				const content = await readFile();
				await fs.writeFile(configPath, mutatedConfig);
				await fs.utimes(configPath, originalState.atime, originalState.mtime);
				concealMutation = true;
				return content;
			});
			vi.spyOn(statReader, "stat").mockImplementation(async options =>
				concealMutation ? originalState : stat(options),
			);
			vi.spyOn(pathStatReader, "lstat").mockImplementation(async (file, options) => {
				const actualState = await lstat(file, options);
				return concealMutation && file === configPath ? originalState : actualState;
			});
		});

		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(revalidationPositions).toEqual([0]);
		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});

	test("fails closed when a descriptor-backed exact config is mutated or replaced after reading", async () => {
		const configPath = path.join(tempDir, "exact.json");
		const originalConfig = exactConfigText("original");
		const mutatedConfig = exactConfigText("changed!");
		expect(Buffer.byteLength(mutatedConfig)).toBe(Buffer.byteLength(originalConfig));
		await fs.writeFile(configPath, originalConfig);

		interceptNextExactConfigRead(configPath, async () => {
			await fs.writeFile(configPath, mutatedConfig);
		});
		const mutationResult = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });
		expect(mutationResult).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
		vi.restoreAllMocks();

		await fs.writeFile(configPath, originalConfig);
		const replacementPath = path.join(tempDir, "replacement.json");
		await fs.writeFile(replacementPath, originalConfig);

		interceptNextExactConfigRead(configPath, async () => {
			await fs.rename(replacementPath, configPath);
		});
		const replacementResult = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });
		expect(replacementResult).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("fails closed when an exact config ancestor is replaced after reading", async () => {
		const activeDirectory = path.join(tempDir, "active");
		const replacementDirectory = path.join(tempDir, "replacement");
		const retiredDirectory = path.join(tempDir, "retired");
		await fs.mkdir(activeDirectory);
		await fs.mkdir(replacementDirectory);
		const configPath = path.join(activeDirectory, "exact.json");
		await fs.writeFile(configPath, exactConfigText("original"));
		await fs.writeFile(path.join(replacementDirectory, "exact.json"), exactConfigText("replacement"));

		interceptNextExactConfigRead(configPath, async () => {
			await fs.rename(activeDirectory, retiredDirectory);
			await fs.rename(replacementDirectory, activeDirectory);
		});
		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
	test("fails closed when an ancestor directory is replaced while the descriptor leaf is retained", async () => {
		const activeDirectory = path.join(tempDir, "active");
		const replacementDirectory = path.join(tempDir, "replacement");
		const retiredDirectory = path.join(tempDir, "retired");
		const configPath = path.join(activeDirectory, "exact.json");
		await fs.mkdir(activeDirectory);
		await fs.mkdir(replacementDirectory);
		await fs.writeFile(configPath, exactConfigText("original"));
		const originalState = await fs.lstat(configPath, { bigint: true });
		let concealLeafMutation = false;

		interceptNextExactConfigOpen(configPath, async handle => {
			const reader = handle as unknown as ExactConfigDescriptorReader;
			const statReader = handle as unknown as BigIntStatReader;
			const pathStatReader = fs as unknown as BigIntPathStatReader;
			const readFile = reader.readFile.bind(reader);
			const stat = statReader.stat.bind(statReader);
			const lstat = pathStatReader.lstat.bind(pathStatReader);
			vi.spyOn(statReader, "stat").mockImplementation(async options =>
				concealLeafMutation ? originalState : stat(options),
			);
			vi.spyOn(pathStatReader, "lstat").mockImplementation(async (file, options) => {
				const actualState = await lstat(file, options);
				return concealLeafMutation && file === configPath ? originalState : actualState;
			});
			vi.spyOn(reader, "readFile").mockImplementationOnce(async () => {
				const content = await readFile();
				await fs.rename(configPath, path.join(replacementDirectory, "exact.json"));
				await fs.rename(activeDirectory, retiredDirectory);
				await fs.rename(replacementDirectory, activeDirectory);
				concealLeafMutation = true;
				return content;
			});
		});

		const result = await loadMCPJsonFile(configPath, "project", { quiet: true, useCache: false });

		expect(result).toEqual({
			items: [],
			warnings: ["MCP configuration unavailable"],
			disabledServers: [],
		});
	});
});

describe("findExactMCPConfigPathSymlink", () => {
	let tempDir = "";

	beforeEach(async () => {
		tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-path-link-")));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	test("returns undefined for a path with no linked component", async () => {
		const configPath = path.join(tempDir, "exact.json");
		await fs.writeFile(configPath, exactConfigText("exact"));

		expect(await findExactMCPConfigPathSymlink(configPath)).toBeUndefined();
	});

	exactConfigDirectoryTest("names the linked parent directory", async () => {
		const targetDirectory = path.join(tempDir, "target");
		const linkedDirectory = path.join(tempDir, "linked");
		await fs.mkdir(targetDirectory);
		await fs.writeFile(path.join(targetDirectory, "exact.json"), exactConfigText("target"));
		await fs.symlink(targetDirectory, linkedDirectory, process.platform === "win32" ? "junction" : "dir");

		expect(await findExactMCPConfigPathSymlink(path.join(linkedDirectory, "exact.json"))).toBe(linkedDirectory);
	});

	exactConfigFileTest("names a linked config file itself", async () => {
		const targetPath = path.join(tempDir, "target.json");
		const linkPath = path.join(tempDir, "exact.json");
		await fs.writeFile(targetPath, exactConfigText("target"));
		await fs.symlink(targetPath, linkPath, "file");

		expect(await findExactMCPConfigPathSymlink(linkPath)).toBe(linkPath);
	});

	exactConfigDirectoryTest("never follows the link it reports", async () => {
		const targetDirectory = path.join(tempDir, "target");
		const linkedDirectory = path.join(tempDir, "linked");
		await fs.mkdir(targetDirectory);
		await fs.writeFile(path.join(targetDirectory, "exact.json"), exactConfigText("target"));
		await fs.symlink(targetDirectory, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
		const lstat = vi.spyOn(fs, "lstat");
		const followers = [
			vi.spyOn(fs, "realpath"),
			vi.spyOn(fs, "stat"),
			vi.spyOn(fs, "readlink"),
			vi.spyOn(fs, "open"),
		];

		expect(await findExactMCPConfigPathSymlink(path.join(linkedDirectory, "exact.json"))).toBe(linkedDirectory);

		for (const follower of followers) expect(follower).not.toHaveBeenCalled();
		// The walk stops at the link: nothing at or below it is inspected.
		const inspected = lstat.mock.calls.map(call => String(call[0]));
		expect(inspected.at(-1)).toBe(linkedDirectory);
		expect(inspected.some(inspectedPath => inspectedPath.startsWith(`${linkedDirectory}${path.sep}`))).toBe(false);
	});

	test("returns undefined when a component does not exist", async () => {
		expect(await findExactMCPConfigPathSymlink(path.join(tempDir, "missing", "exact.json"))).toBeUndefined();
	});
});

describe("formatExactMCPConfigSymlinkWarning", () => {
	test("names the link without a resolved target", () => {
		expect(formatExactMCPConfigSymlinkWarning("/tmp")).toBe(
			"--mcp-config path goes through a symbolic link (/tmp), which exact-file MCP config rejects; pass the path with links resolved (for example from `realpath`)",
		);
	});

	test("strips terminal controls from the filesystem-derived link path", () => {
		const warning = formatExactMCPConfigSymlinkWarning("/tmp/evil\u001b]0;owned\u0007link\u001b[2J\nnext/\u202ename");

		expect(warning).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
		expect(warning).toContain("/tmp/evil");
		expect(warning).toContain("name)");
	});
});
