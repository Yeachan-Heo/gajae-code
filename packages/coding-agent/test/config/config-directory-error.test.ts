import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { asConfigDatabaseError, asConfigDirectoryError, ConfigDirectoryError } from "../../src/config/machine-identity";
import { discoverAuthStorage } from "../../src/sdk/session";

function errnoError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: operation failed, mkdir '/home/someone/.gjc'`), {
		code,
		syscall: "mkdir",
	});
}

describe("asConfigDirectoryError", () => {
	for (const code of ["EPERM", "EACCES", "EROFS"]) {
		it(`wraps ${code} in a ConfigDirectoryError`, () => {
			const original = errnoError(code);
			const wrapped = asConfigDirectoryError(original, "/home/someone/.gjc/agent");
			expect(wrapped).toBeInstanceOf(ConfigDirectoryError);
			expect(wrapped?.errno).toBe(code);
			expect(wrapped?.cause).toBe(original);
		});
	}

	it("leaves non-permission errors to the caller", () => {
		expect(asConfigDirectoryError(errnoError("ENOENT"), "/x")).toBeUndefined();
		expect(asConfigDirectoryError(new Error("boom"), "/x")).toBeUndefined();
		expect(asConfigDirectoryError("not an error", "/x")).toBeUndefined();
	});

	it("returns an existing ConfigDirectoryError unchanged", () => {
		const existing = new ConfigDirectoryError("/x", "EPERM", errnoError("EPERM"));
		expect(asConfigDirectoryError(existing, "/y")).toBe(existing);
	});

	it("gives an operator message that is path-free and names a remedy that works", () => {
		const message = asConfigDirectoryError(errnoError("EPERM"), "/home/someone/.gjc/agent")?.operatorMessage ?? "";
		expect(message).toContain("Permission denied");
		expect(message).toContain("home directory");
		expect(message).toContain("GJC_CODING_AGENT_DIR");
		expect(message).toContain("XDG_DATA_HOME");
		// GJC_CONFIG_DIR is only a directory name under home, so it must not be offered as the fix.
		expect(message).toContain("GJC_CONFIG_DIR only renames");
		expect(message).not.toContain("/home/someone");
	});
});

// chmod does not make a directory read-only on Windows, and root ignores the mode bits.
const supported = process.platform !== "win32" && process.getuid?.() !== 0;

describe.if(supported)("startup with an unwritable home", () => {
	let tempHome: string;

	beforeEach(async () => {
		tempHome = path.join(tmpdir(), `gjc-test-${randomUUID()}`);
		await fs.mkdir(tempHome, { mode: 0o700 });
	});

	afterEach(async () => {
		await fs.chmod(tempHome, 0o700).catch(() => undefined);
		await fs.rm(tempHome, { recursive: true, force: true });
	});

	it("reports worktree reservation denial and records the coordinator failure", async () => {
		const agentDir = path.join(tempHome, "locked", "agent");
		await fs.mkdir(path.dirname(agentDir), { mode: 0o500 });
		const stateFile = path.join(tempHome, "state.json");
		const result = Bun.spawnSync(
			[process.execPath, path.resolve(import.meta.dir, "../../src/cli.ts"), "--worktree", "denied"],
			{
				env: {
					PATH: process.env.PATH,
					HOME: tempHome,
					GJC_CODING_AGENT_DIR: agentDir,
					GJC_COORDINATOR_SESSION_STATE_FILE: stateFile,
				},
			},
		);
		expect(result.exitCode).toBe(1);
		const stderr = result.stderr.toString();
		expect(stderr).toContain("GJC_CODING_AGENT_DIR");
		expect(stderr).toContain("Permission denied");
		expect(stderr).not.toContain(tempHome);
		expect(await Bun.file(stateFile).json()).toMatchObject({ state: "errored", event: "launch_error" });
	});

	it("throws a ConfigDirectoryError instead of a raw EACCES", async () => {
		await fs.chmod(tempHome, 0o500);
		const agentDir = path.join(tempHome, ".gjc", "agent");

		const error = await discoverAuthStorage(agentDir).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(ConfigDirectoryError);
		expect((error as ConfigDirectoryError).errno).toBe("EACCES");
		expect((error as ConfigDirectoryError).operatorMessage).not.toContain(tempHome);
	});
});

// Existing agent dir and database: SQLite reports the denial itself (SQLITE_READONLY /
// SQLITE_CANTOPEN), so the errno-only wrapper is not enough (#8201 review).
describe("discoverAuthStorage with an existing, unwritable database", () => {
	const nonRoot = process.getuid?.() !== 0;
	let tempHome: string;
	let agentDir: string;
	let dbPath: string;

	beforeEach(async () => {
		tempHome = path.join(tmpdir(), `gjc-test-${randomUUID()}`);
		agentDir = path.join(tempHome, ".gjc", "agent");
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		(await discoverAuthStorage(agentDir)).close();
		dbPath = (await fs.readdir(agentDir)).map(name => path.join(agentDir, name)).find(p => p.endsWith(".db")) ?? "";
		expect(dbPath).not.toBe("");
	});

	afterEach(async () => {
		await fs.chmod(agentDir, 0o700).catch(() => undefined);
		await fs.chmod(dbPath, 0o600).catch(() => undefined);
		await fs.rm(tempHome, { recursive: true, force: true });
	});

	// On Windows chmod 0o444 sets the read-only attribute, which SQLite reports as SQLITE_READONLY.
	it.if(nonRoot)("wraps a read-only database file in a ConfigDirectoryError", async () => {
		await fs.chmod(dbPath, 0o444);

		const error = await discoverAuthStorage(agentDir).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(ConfigDirectoryError);
		expect((error as ConfigDirectoryError).errno).toBe("SQLITE_READONLY");
		expect((error as ConfigDirectoryError).operatorMessage).toContain("Read-only database");
		expect((error as ConfigDirectoryError).operatorMessage).not.toContain(tempHome);
	});

	it.if(process.platform !== "win32" && nonRoot)(
		"wraps a read-only agent directory in a ConfigDirectoryError",
		async () => {
			await fs.chmod(agentDir, 0o500);

			const error = await discoverAuthStorage(agentDir).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(ConfigDirectoryError);
			expect((error as ConfigDirectoryError).cause).toMatchObject({ code: expect.stringMatching(/^SQLITE_/) });
		},
	);
});

describe("asConfigDatabaseError", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = path.join(tmpdir(), `gjc-test-${randomUUID()}`);
		await fs.mkdir(tempDir, { recursive: true });
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("leaves a SQLite error alone when the directory and database are writable", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		await fs.writeFile(dbPath, "");
		const sqliteError = Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });

		expect(await asConfigDatabaseError(sqliteError, dbPath)).toBeUndefined();
		expect(await fs.readdir(tempDir)).toEqual(["agent.db"]);
	});

	it("wraps SQLITE_READONLY without probing", async () => {
		const readonly = Object.assign(new Error("attempt to write a readonly database"), { code: "SQLITE_READONLY" });
		const wrapped = await asConfigDatabaseError(readonly, path.join(tempDir, "agent.db"));
		expect(wrapped).toBeInstanceOf(ConfigDirectoryError);
		expect(wrapped?.cause).toBe(readonly);
	});

	it.each([
		"SQLITE_READONLY_RECOVERY",
		"SQLITE_READONLY_ROLLBACK",
	])("reports %s without exposing the data directory", async code => {
		const recovery = errnoError(code);
		const wrapped = await asConfigDatabaseError(recovery, path.join(tempDir, "agent.db"));
		expect(wrapped?.cause).toBe(recovery);
		expect(wrapped?.operatorMessage).toContain("Read-only database");
		expect(wrapped?.operatorMessage).not.toContain(tempDir);
	});

	it("leaves other SQLite codes alone", async () => {
		const corrupt = Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" });
		expect(await asConfigDatabaseError(corrupt, path.join(tempDir, "agent.db"))).toBeUndefined();
	});

	it("still wraps a permission errno", async () => {
		expect(await asConfigDatabaseError(errnoError("EACCES"), path.join(tempDir, "agent.db"))).toBeInstanceOf(
			ConfigDirectoryError,
		);
	});
});
