import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFINED_SESSION_VERSION, CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	fingerprintArtifactTranscript,
	inventoryArtifactTranscript,
} from "../src/session/internal/artifact-transcript-inventory";
import { BOUNDED_FIRST_OPEN_MAX_LINE_BYTES } from "../src/session/internal/bounded-transcript";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const header = { type: "session", id: "s", version: CURRENT_SESSION_VERSION, cwd: "/work", timestamp: "2026-06-01" };
const message = {
	type: "message",
	id: "999",
	parentId: null,
	timestamp: header.timestamp,
	message: { role: "toolResult", artifactId: "81" },
};
const name = "time_s.jsonl";
const stores: ManagedSessionDescendantStore[] = [];
function lines(...records: unknown[]): string {
	return `${records.map(record => JSON.stringify(record)).join("\n")}\n`;
}
function fixture(content: string | Buffer): ManagedSessionDescendantStore {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-history-"));
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	store.publishNoReplaceSync(name, Buffer.from(content));
	return store;
}
afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) {
		store.close();
		fs.rmSync(store.dir, { recursive: true, force: true });
	}
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
	"offline transcript artifact mentions",
	() => {
		it("retains superseded records, raw patches and inactive branches without resolving content", async () => {
			const patch = {
				type: "entry_patch",
				entryId: message.id,
				patch: { message: { role: "toolResult", details: { artifactIds: [12, "16"] } } },
			};
			const sibling = {
				...message,
				id: "other",
				message: { role: "assistant", text: "Read artifact://4:raw or agent://998 and 12345" },
			};
			const store = fixture(
				lines(header, message, patch, sibling, { type: "header_patch", patch: { title: "new" } }),
			);
			const before = fs.readdirSync(store.dir);
			expect(await inventoryArtifactTranscript(store, name, "s")).toEqual({
				recordCount: 5,
				mentionCount: 4,
				highestMentionedId: 81,
			});
			expect(fs.readdirSync(store.dir)).toEqual(before);
		});

		it("counts padded decimal mentions without confusing other namespaces or non-decimal fields", async () => {
			const details = { artifactIds: ["000", "001", "1e3", " 4", "0xFF", "-2", ""] };
			const text = "artifact://001:raw artifact://00042 agent://099";
			const store = fixture(lines(header, { ...message, message: { role: "toolResult", details, text } }));
			expect(await inventoryArtifactTranscript(store, name, "s")).toEqual({
				recordCount: 2,
				mentionCount: 4,
				highestMentionedId: 42,
			});
		});

		it("handles UTF-8 split across bounded reads and counts repeated URI mentions", async () => {
			const confined = { ...header, version: CONFINED_SESSION_VERSION, filesystemScope: "cwd" };
			const prefix = lines(confined, { ...message, message: { role: "user", text: "MARKER" } }).split("MARKER")[0];
			const text = `${"a".repeat(65535 - Buffer.byteLength(prefix))}界 artifact://0 Artifact://0`;
			const store = fixture(lines(confined, { ...message, message: { role: "user", text } }));
			const read = vi.spyOn(store, "readRangeExpectedSync");
			expect(await inventoryArtifactTranscript(store, name, "s")).toEqual({
				recordCount: 2,
				mentionCount: 2,
				highestMentionedId: 0,
			});
			expect(read.mock.calls.map(([, offset, length]) => [offset, length])).toEqual([
				[0, 65536],
				[65536, fs.statSync(path.join(store.dir, name)).size - 65536],
				[0, 0],
			]);
		});

		it("binds the raw bytes of all chunks without interpreting prose as issuance", async () => {
			const text = `${"x".repeat(150000)} artifact://9007199254740992`;
			const raw = lines(header, { ...message, message: { role: "user", text } }).replaceAll("\n", "  \r\n");
			const store = fixture(raw);
			const expected = store.readExpected(name)!.identity;
			expect(await fingerprintArtifactTranscript(store, name, "s")).toEqual(expected);
			await expect(fingerprintArtifactTranscript(fixture(raw.trimEnd()), name, "s")).rejects.toThrow("unterminated");
		});

		it("refuses partial or malformed history even after valid references", async () => {
			const good = lines(header, message);
			for (const payload of [
				good.trimEnd(),
				`${good}{\n`,
				`${good}\n`,
				good + lines(header),
				good + lines({ ...message, type: "future" }),
				good + lines({ type: "entry_patch", entryId: "999", patch: { other: true } }),
				good + lines({ ...message, message: { role: "user", artifactId: "9007199254740992" } }),
				good + lines({ ...message, message: { role: "user", text: "artifact://009007199254740992" } }),
				Buffer.concat([Buffer.from(good), Buffer.from([0xff, 10])]),
			]) {
				await expect(inventoryArtifactTranscript(fixture(payload), name, "s")).rejects.toThrow(
					/invalid_artifact|unterminated/,
				);
			}
			await expect(
				inventoryArtifactTranscript(
					fixture(`${good + "a".repeat(BOUNDED_FIRST_OPEN_MAX_LINE_BYTES)}\n`),
					name,
					"s",
				),
			).rejects.toThrow("oversized_line");
		});

		it("binds the session and version to a direct, safe, owner-only file", async () => {
			for (const invalid of [
				{ ...header, id: "other" },
				{ ...header, version: CONFINED_SESSION_VERSION },
				{ ...header, filesystemScope: "bogus" },
				message,
			]) {
				await expect(inventoryArtifactTranscript(fixture(lines(invalid)), name, "s")).rejects.toThrow(
					"invalid_artifact_transcript",
				);
			}
			const store = fixture(lines(header));
			expect((await inventoryArtifactTranscript(store, name, "s")).highestMentionedId).toBeNull();
			for (const bad of [".hidden.jsonl", "other.jsonl", "../time_s.jsonl", "a/b.jsonl", "a\\b.jsonl"]) {
				await expect(inventoryArtifactTranscript(store, bad, "s")).rejects.toThrow("invalid_artifact_transcript");
			}
			const file = path.join(store.dir, name);
			fs.linkSync(file, path.join(store.dir, "copy"));
			await expect(inventoryArtifactTranscript(store, name, "s")).rejects.toThrow();
			fs.unlinkSync(path.join(store.dir, "copy"));
			fs.chmodSync(file, 0o644);
			await expect(inventoryArtifactTranscript(store, name, "s")).rejects.toThrow();
			expect(fs.statSync(file).mode & 0o777).toBe(0o644);
		});

		it("rejects same-byte replacement even after the final chunk", async () => {
			const store = fixture(lines(header, message));
			const file = path.join(store.dir, name);
			const read = store.readRangeExpectedSync.bind(store);
			vi.spyOn(store, "readRangeExpectedSync").mockImplementationOnce((...args) => {
				const chunk = read(...args);
				fs.copyFileSync(file, `${file}.other`);
				fs.renameSync(`${file}.other`, file);
				return chunk;
			});
			await expect(inventoryArtifactTranscript(store, name, "s")).rejects.toThrow(
				"managed_range_generation_mismatch",
			);
		});

		it("yields and honors cancellation between chunks without returning a prefix", async () => {
			const store = fixture(
				lines(header, message, { ...message, id: "next", message: { role: "user", text: "x".repeat(150000) } }),
			);
			const controller = new AbortController();
			const read = vi.spyOn(store, "readRangeExpectedSync");
			const pending = inventoryArtifactTranscript(store, name, "s", controller.signal);
			controller.abort(new Error("stop inventory"));
			await expect(pending).rejects.toThrow("stop inventory");
			expect(read).toHaveBeenCalledTimes(1);
		});
	},
);
