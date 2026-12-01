/**
 * A managed append off Linux stages a full copy of the transcript and swaps it in with the native
 * exact replacement. When that replacement refuses before renaming anything (a destination another
 * writer keeps locked past the wait: `destination_busy`), the attempt must leave neither its staged
 * copy nor its cleanup receipt behind, or repeated contention fills the disk with transcript-sized
 * copies.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { SessionManager } from "../../src/session/session-manager";
import { makeAssistantMessage } from "./helpers";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Entries beside the transcript other than the transcript itself and its own directories. */
function leftovers(directory: string, transcript: string): string[] {
	return fs
		.readdirSync(directory)
		.filter(name => name !== path.basename(transcript) && name.startsWith("."))
		.filter(name => name.endsWith(".replacement") || name.startsWith(".gjc-replace-"));
}

// Linux appends in place through the retained authority and never stages a copy.
describe.skipIf(process.platform === "linux")("a busy managed replacement", () => {
	it("leaves no staged copy or receipt behind, however often it is retried", async () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-busy-cleanup-"));
		roots.push(root);
		const cwd = path.join(root, "work");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		const destination = SessionManager.managedDestination(cwd, agentDir);
		const manager = SessionManager.create(cwd, destination);
		manager.appendMessage({ role: "user", content: "x".repeat(64_000), timestamp: Date.now() });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const transcript = manager.getSessionFile()!;
		const directory = path.dirname(transcript);
		const before = fs.readFileSync(transcript);
		expect(leftovers(directory, transcript)).toEqual([]);
		// Every entry of the directory, whatever its name: a receipt retired under a quarantine name, a
		// staging copy, anything an attempt leaves.
		const listing = (): string[] => fs.readdirSync(directory).sort();
		const entries = listing();

		const original = native.exactReplacePath;
		const busy = vi
			.spyOn(native, "exactReplacePath")
			.mockImplementation((source, target, from, to) =>
				target === transcript ? { ok: false, code: "destination_busy" } : original(source, target, from, to),
			);
		for (let attempt = 0; attempt < 5; attempt++) {
			expect(() => manager.appendMessage(makeAssistantMessage())).toThrow("destination_busy");
			expect(listing()).toEqual(entries);
		}
		expect(busy.mock.calls.filter(([, target]) => target === transcript)).toHaveLength(5);
		expect(fs.readFileSync(transcript).equals(before)).toBe(true);

		// The refusals latched nothing: once the destination is free the next append lands.
		busy.mockRestore();
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		expect(fs.statSync(transcript).size).toBeGreaterThan(before.byteLength);
		expect(leftovers(directory, transcript)).toEqual([]);
		await manager.close();
	});

	// The receipt is how recovery finds a staging copy: when the copy cannot be removed, the receipt
	// must stay with it, never leave a transcript-sized copy that nothing points at.
	it("keeps the receipt when its staging copy cannot be removed", async () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-busy-cleanup-"));
		roots.push(root);
		const cwd = path.join(root, "work");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		manager.appendMessage({ role: "user", content: "x".repeat(64_000), timestamp: Date.now() });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const transcript = manager.getSessionFile()!;
		const directory = path.dirname(transcript);
		const before = fs.readFileSync(transcript);

		const original = native.exactReplacePath;
		vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) =>
			target === transcript ? { ok: false, code: "destination_busy" } : original(source, target, from, to),
		);
		const unlink = fs.unlinkSync;
		vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (String(file).endsWith(".replacement")) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
			return unlink(file);
		});
		expect(() => manager.appendMessage(makeAssistantMessage())).toThrow("destination_busy");
		vi.restoreAllMocks();

		const left = leftovers(directory, transcript);
		expect(left.filter(name => name.endsWith(".replacement"))).toHaveLength(1);
		expect(left.filter(name => name.startsWith(".gjc-replace-cleanup-"))).toHaveLength(1);
		expect(fs.readFileSync(transcript).equals(before)).toBe(true);
		await manager.close().catch(() => {});
	});
});
