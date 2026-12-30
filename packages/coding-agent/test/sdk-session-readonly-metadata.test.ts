import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	readSessionMetadata,
	SESSION_LIST_PREFIX_BYTES,
	SESSION_LIST_TRAILING_FALLBACK_MAX_BYTES,
	sessionListPrefixCoversFile,
} from "../src/sdk/session-readonly/metadata";
import { FileSessionReader, type SessionStorageReader } from "../src/sdk/session-readonly/storage";

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

async function directory(): Promise<string> {
	const value = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-readonly-metadata-"));
	directories.push(value);
	return value;
}

describe("readonly session metadata", () => {
	it("reads the existing prefix and trailing patch semantics without native persistence or recap enrichment", async () => {
		const file = path.join(await directory(), "history.jsonl");
		const records = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "readonly-history",
				cwd: "/original",
				timestamp: "2026-01-02T03:04:05.000Z",
				starredPatchVersion: 1,
			},
			{
				type: "message",
				id: "first",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "hello" },
						{ type: "text", text: "world" },
					],
				},
			},
			{ type: "message", id: "large", message: { role: "assistant", content: "x".repeat(80_000) } },
			{ type: "header_patch", patch: { cwd: "/moved", title: "Current title", starred: true } },
		];
		await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		const before = await fs.stat(file, { bigint: true });
		const rows = await readSessionMetadata([file]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			path: file,
			id: "readonly-history",
			cwd: "/moved",
			title: "Current title",
			starred: true,
			firstMessage: "hello world",
			allMessagesText: "hello world",
			messageCount: 2,
			messageCountIsEstimate: true,
			size: Number(before.size),
		});
		expect(rows[0]!.created.toISOString()).toBe("2026-01-02T03:04:05.000Z");
		expect(rows[0]!.modified.getTime()).toBe(Number(before.mtimeMs));
		expect(Object.hasOwn(rows[0]!, "recap")).toBe(false);
		const after = await fs.stat(file, { bigint: true });
		expect([after.dev, after.ino, after.size, after.mtimeNs]).toEqual([
			before.dev,
			before.ino,
			before.size,
			before.mtimeNs,
		]);
	});

	it("applies trailing header patches for a custom store without optional range reads", async () => {
		const file = path.join(await directory(), "no-range.jsonl");
		const records = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "no-range-history",
				cwd: "/original",
				timestamp: "2026-01-02T03:04:05.000Z",
				starredPatchVersion: 1,
			},
			{ type: "message", id: "large", message: { role: "assistant", content: "x".repeat(16_000) } },
			{ type: "header_patch", patch: { cwd: "/moved", title: "Later title", starred: true } },
		];
		await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		const base = new FileSessionReader();
		const store: SessionStorageReader = {
			existsSync: value => base.existsSync(value),
			readTextSync: value => base.readTextSync(value),
			statSync: value => base.statSync(value),
			exists: value => base.exists(value),
			readText: value => base.readText(value),
			readTextPrefix: (value, maxBytes) => base.readTextPrefix(value, maxBytes),
		};
		const rows = await readSessionMetadata([file], store);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ cwd: "/moved", title: "Later title", starred: true });
	});

	it("omits tail metadata without reading an oversized transcript in full when the store has no range reads", async () => {
		const file = path.join(await directory(), "oversized-no-range.jsonl");
		const records = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "oversized-no-range-history",
				cwd: "/original",
				timestamp: "2026-01-02T03:04:05.000Z",
				starredPatchVersion: 1,
			},
			{
				type: "message",
				id: "large",
				message: {
					role: "assistant",
					content: "x".repeat(SESSION_LIST_TRAILING_FALLBACK_MAX_BYTES + 1024),
				},
			},
			{ type: "header_patch", patch: { cwd: "/moved", title: "Tail title", starred: true } },
		];
		await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		const base = new FileSessionReader();
		let fullRead = false;
		const store: SessionStorageReader = {
			existsSync: value => base.existsSync(value),
			readTextSync: value => base.readTextSync(value),
			statSync: value => base.statSync(value),
			exists: value => base.exists(value),
			readText: value => {
				fullRead = true;
				return base.readText(value);
			},
			readTextPrefix: (value, maxBytes) => base.readTextPrefix(value, maxBytes),
		};
		const rows = await readSessionMetadata([file], store);
		expect(fullRead).toBe(false);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: "oversized-no-range-history",
			cwd: "/original",
			starred: false,
		});
		expect(rows[0]!.title).toBeUndefined();
	});

	it("applies trailing patches when a leading UTF-8 BOM shortens the decoded prefix", async () => {
		const file = path.join(await directory(), "bom-history.jsonl");
		const records = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "bom-history",
				cwd: "/original",
				timestamp: "2026-01-02T03:04:05.000Z",
				starredPatchVersion: 1,
			},
			{ type: "message", id: "large", message: { role: "assistant", content: "x".repeat(16_000) } },
			{ type: "header_patch", patch: { cwd: "/moved", title: "BOM title", starred: true } },
		];
		const body = Buffer.from(`${records.map(record => JSON.stringify(record)).join("\n")}\n`, "utf8");
		await fs.writeFile(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]));
		const rows = await readSessionMetadata([file]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ id: "bom-history", cwd: "/moved", title: "BOM title", starred: true });
	});

	it("applies trailing patches when a storage reader returns a short prefix", async () => {
		const file = path.join(await directory(), "short-prefix.jsonl");
		const records = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "short-prefix-history",
				cwd: "/original",
				timestamp: "2026-01-02T03:04:05.000Z",
				starredPatchVersion: 1,
			},
			{ type: "message", id: "large", message: { role: "assistant", content: "x".repeat(16_000) } },
			{ type: "header_patch", patch: { cwd: "/moved", title: "Short prefix title", starred: true } },
		];
		await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		const base = new FileSessionReader();
		const store: SessionStorageReader = {
			existsSync: value => base.existsSync(value),
			readTextSync: value => base.readTextSync(value),
			statSync: value => base.statSync(value),
			exists: value => base.exists(value),
			readText: value => base.readText(value),
			readTextPrefix: async value => {
				const prefix = await base.readTextPrefix(value, 4096);
				const lineEnd = prefix.indexOf("\n");
				return lineEnd === -1 ? prefix : prefix.slice(0, lineEnd + 1);
			},
		};
		const rows = await readSessionMetadata([file], store);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: "short-prefix-history",
			cwd: "/moved",
			title: "Short prefix title",
			starred: true,
		});
	});

	it("does not treat a short direct prefix read as proof of file coverage", () => {
		const shortDirect = { content: "half", bytesRead: 4 };
		expect(sessionListPrefixCoversFile(shortDirect, 100)).toBe(false);
		expect(sessionListPrefixCoversFile(shortDirect, undefined)).toBe(false);
		expect(sessionListPrefixCoversFile(shortDirect, 4097)).toBe(false);
		expect(sessionListPrefixCoversFile(shortDirect, 4)).toBe(true);
		// A storage reader exposes only decoded text, so its length must account for the file.
		expect(sessionListPrefixCoversFile({ content: "short" }, 100)).toBe(false);
		expect(sessionListPrefixCoversFile({ content: "x".repeat(4093) }, 4096)).toBe(true);
	});

	it("preserves validated spawn provenance from a valid header longer than the list prefix", async () => {
		const directoryPath = `/${"x".repeat(3000)}`;
		const provenance = {
			version: 1 as const,
			relationId: "oversized-relation",
			parentSessionId: "oversized-parent",
			rootSessionId: "oversized-parent",
			childSessionId: "oversized-child",
			createdAt: 123,
			workspace: {
				cwd: directoryPath,
				worktreeRoot: directoryPath,
				worktree: { path: directoryPath, name: "long-worktree", branch: "long-worktree" },
			},
		};
		const header = JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "oversized-child",
			timestamp: "2026-01-02T03:04:05.000Z",
			cwd: directoryPath,
			spawnProvenance: provenance,
		});
		expect(Buffer.byteLength(header) > SESSION_LIST_PREFIX_BYTES).toBe(true);
		const file = path.join(await directory(), "oversized.jsonl");
		await Bun.write(file, `${header}\n`);
		const rows = await readSessionMetadata([file]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: "oversized-child",
			cwd: directoryPath,
			spawnProvenance: provenance,
		});
	});

	it("omits unreadable selected paths without creating their parent directory", async () => {
		const parent = path.join(await directory(), "missing-parent");
		expect(await readSessionMetadata([path.join(parent, "missing.jsonl")])).toEqual([]);
		await expect(fs.lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
	});
});
