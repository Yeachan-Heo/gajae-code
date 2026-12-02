import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { asConfigDirectoryError, ConfigDirectoryError } from "../../src/config/machine-identity";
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
		// GJC_CONFIG_DIR is only a directory name under home, so it must not be offered as the fix.
		expect(message).toContain("GJC_CONFIG_DIR only renames");
		expect(message).not.toContain("/home/someone");
	});
});

// chmod does not make a directory read-only on Windows, and root ignores the mode bits.
const supported = process.platform !== "win32" && process.getuid?.() !== 0;

describe.if(supported)("discoverAuthStorage with an unwritable home", () => {
	let tempHome: string;

	beforeEach(async () => {
		tempHome = path.join(tmpdir(), `gjc-test-${randomUUID()}`);
		await fs.mkdir(tempHome, { mode: 0o700 });
	});

	afterEach(async () => {
		await fs.chmod(tempHome, 0o700).catch(() => undefined);
		await fs.rm(tempHome, { recursive: true, force: true });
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
