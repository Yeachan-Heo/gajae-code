import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import { SessionManager } from "../src/session/session-manager";

const tempDirs: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = fs.mkdtempSync(path.join(import.meta.dirname, ".tmp-disk-full-recovery-"));
	tempDirs.push(root);
	return root;
}

function managedSession(): SessionManager {
	const root = tempRoot();
	const cwd = path.join(root, "workspace");
	fs.mkdirSync(cwd, { recursive: true });
	const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
	if (destination.kind !== "managed") throw new Error("Expected managed destination");
	return SessionManager.create(cwd, destination);
}

function fileSession(): SessionManager {
	const root = tempRoot();
	return SessionManager.create(root, path.join(root, "sessions"));
}

function diskFullError(code: "ENOSPC" | "EDQUOT"): NodeJS.ErrnoException {
	const error = new Error(`${code}: no space left on device, write`) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

async function onDisk(manager: SessionManager): Promise<string> {
	manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
	await manager.ensureOnDisk();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected session file");
	return sessionFile;
}

function persistedContents(sessionFile: string): string[] {
	return fs
		.readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line) as { message?: { content?: unknown } })
		.flatMap(record => (typeof record.message?.content === "string" ? [record.message.content] : []));
}

describe("SessionManager disk-full recovery", () => {
	for (const code of ["ENOSPC", "EDQUOT"] as const) {
		it(`persists again on a managed transcript once ${code} clears`, async () => {
			const manager = managedSession();
			try {
				const sessionFile = await onDisk(manager);
				const appendSpy = vi
					.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
					.mockImplementation(() => {
						throw diskFullError(code);
					});
				// The refused append is rolled back and still reported to its caller.
				expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow(code);

				// Space is freed. A latched error would refuse every write from here on and be
				// rethrown later from an unrelated async path as a fatal unhandled rejection.
				appendSpy.mockRestore();
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
				await manager.flush();
				expect(persistedContents(sessionFile)).toEqual(["before", "after-free"]);
			} finally {
				await manager.close();
			}
		});
	}

	it("rewrites a line a full disk tore, once space clears", async () => {
		const manager = fileSession();
		try {
			const sessionFile = await onDisk(manager);
			const realWriteSync = fs.writeSync;
			const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				buffer: string | NodeJS.ArrayBufferView,
				...rest: unknown[]
			) => {
				const bytes =
					typeof buffer === "string"
						? Buffer.from(buffer)
						: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
				if (!bytes.includes("while-full"))
					return (realWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
				// The kernel accepts part of the line, then the device fills up.
				realWriteSync(fd, bytes.subarray(0, 7));
				throw diskFullError("ENOSPC");
			}) as typeof fs.writeSync);
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
			writeSpy.mockRestore();
			expect(() => persistedContents(sessionFile)).toThrow();

			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			// Every line parses again: the owed full rewrite replaced the torn tail.
			expect(persistedContents(sessionFile)).toEqual(["before", "after-free"]);
		} finally {
			await manager.close();
		}
	});
});
