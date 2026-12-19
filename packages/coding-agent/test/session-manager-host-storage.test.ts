/**
 * An SDK host can own session-transcript storage by passing its own
 * `SessionStorage` to `SessionManager.create` / `SessionManager.open`
 * (for example to seal transcripts at rest). These tests pin that contract:
 * every transcript write goes through the supplied store, none reaches the
 * real filesystem, and a reopened session reads back through the same store.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai/models";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { MemorySessionStorage, type SessionStorageWriter } from "@gajae-code/coding-agent/session/session-storage";

class HostStorage extends MemorySessionStorage {
	readonly writtenPaths = new Set<string>();
	readonly readPaths = new Set<string>();

	override writeTextSync(filePath: string, content: string): void {
		this.writtenPaths.add(filePath);
		super.writeTextSync(filePath, content);
	}

	override async writeText(filePath: string, content: string): Promise<void> {
		this.writtenPaths.add(filePath);
		await super.writeText(filePath, content);
	}

	override openWriter(
		filePath: string,
		options?: { flags?: "a" | "w"; onError?: (error: Error) => void },
	): SessionStorageWriter {
		this.writtenPaths.add(filePath);
		return super.openWriter(filePath, options);
	}

	override readTextSync(filePath: string): string {
		this.readPaths.add(filePath);
		return super.readTextSync(filePath);
	}

	override readSnapshotSync(filePath: string) {
		this.readPaths.add(filePath);
		return super.readSnapshotSync(filePath);
	}
}

function assistantMessage(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

describe("SessionManager with a host-supplied storage", () => {
	it("sends every transcript write to the supplied store and serves reads from it", async () => {
		const sessionsDir = path.join(os.tmpdir(), `gjc-host-storage-${process.pid}-${Date.now()}`);
		const storage = new HostStorage();
		const manager = SessionManager.create("/cwd", sessionsDir, storage);
		manager.appendMessage({ role: "user", content: "hello host", timestamp: Date.now() });
		manager.appendMessage(assistantMessage("hello back"));
		manager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
		await manager.flush();
		await manager.close();

		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		expect(storage.writtenPaths.has(sessionFile)).toBe(true);
		const stored = storage.readTextSync(sessionFile);
		expect(stored).toContain("hello host");
		expect(stored).toContain("hello back");
		expect(stored).toContain("second turn");
		// The real filesystem never sees the transcript.
		expect(fs.existsSync(sessionFile)).toBe(false);
		expect(fs.existsSync(sessionsDir)).toBe(false);

		storage.readPaths.clear();
		const reopened = await SessionManager.open(sessionFile, sessionsDir, storage);
		const texts = reopened
			.getEntries()
			.flatMap(entry => (entry.type === "message" ? [JSON.stringify(entry.message)] : []))
			.join("\n");
		expect(texts).toContain("hello host");
		expect(texts).toContain("hello back");
		expect(texts).toContain("second turn");
		expect(storage.readPaths.has(sessionFile)).toBe(true);
		await reopened.close();
	});
});
