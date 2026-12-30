import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CONFINED_SESSION_VERSION, CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	readRetainedSessionMetadata,
	readSessionMetadata,
	SESSION_LIST_HEADER_MAX_BYTES,
	SESSION_LIST_PREFIX_BYTES,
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

	it("retained roster metadata reads only the validated header and ignores body and trailing patches", async () => {
		const directoryPath = await directory();
		const provenance = {
			version: 1 as const,
			relationId: "retained-relation",
			parentSessionId: "parent-session",
			rootSessionId: "parent-session",
			childSessionId: "retained-child",
			createdAt: 123,
			workspace: { cwd: "/original", worktreeRoot: null },
		};
		const records = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "retained-child",
				cwd: "/original",
				timestamp: "2026-01-02T03:04:05.000Z",
				title: "Header title",
				spawnProvenance: provenance,
			},
			{ type: "message", id: "large", message: { role: "assistant", content: "x".repeat(80_000) } },
			{ type: "header_patch", patch: { cwd: "/patched", title: "Patched title", starred: true } },
		];
		const file = path.join(directoryPath, "retained.jsonl");
		await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		const reader = new FileSessionReader();
		const prefixRequests: number[] = [];
		const storage = new Proxy(reader, {
			get(target, prop) {
				if (prop === "readTextPrefix")
					return (path: string, maxBytes: number) => {
						prefixRequests.push(maxBytes);
						return target.readTextPrefix(path, maxBytes);
					};
				if (prop === "readText" || prop === "readTextSync" || prop === "readSnapshotSync" || prop === "readRange")
					return () => {
						throw new Error(`retained metadata must not read full transcript via ${String(prop)}`);
					};
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as SessionStorageReader;
		const rows = await readRetainedSessionMetadata([file], storage);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: "retained-child",
			cwd: "/original",
			title: "Header title",
			starred: false,
			spawnProvenance: provenance,
			messageCount: 0,
			messageCountIsEstimate: true,
			firstMessage: "",
			allMessagesText: "",
		});
		expect(rows[0]!.created.toISOString()).toBe("2026-01-02T03:04:05.000Z");
		expect(prefixRequests.length).toBeGreaterThan(0);
		expect(prefixRequests.every(maxBytes => maxBytes <= SESSION_LIST_HEADER_MAX_BYTES)).toBe(true);
	});

	it("reads a retained header whose prefix is truncated mid multi-byte text within a few characters", async () => {
		const title = "가".repeat(1500);
		const header = JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "unicode-child",
			cwd: "/original",
			timestamp: "2026-01-02T03:04:05.000Z",
			title,
		});
		expect(Buffer.byteLength(header, "utf8")).toBeGreaterThan(SESSION_LIST_PREFIX_BYTES);
		expect(header.length).toBeLessThan(SESSION_LIST_PREFIX_BYTES);
		const file = path.join(await directory(), "unicode-prefix.jsonl");
		await Bun.write(file, `${header}\n`);
		const rows = await readRetainedSessionMetadata([file]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ id: "unicode-child", cwd: "/original", title });
	});

	it("omits retained headers with unsupported versions or invalid v6 filesystem scope", async () => {
		const directoryPath = await directory();
		const header = (extra: Record<string, unknown>) =>
			JSON.stringify({
				type: "session",
				cwd: "/original",
				timestamp: "2026-01-02T03:04:05.000Z",
				...extra,
			});
		const unsupported = path.join(directoryPath, "unsupported-version.jsonl");
		const unscoped = path.join(directoryPath, "v6-without-scope.jsonl");
		const confined = path.join(directoryPath, "v6-confined.jsonl");
		await Bun.write(unsupported, `${header({ version: CONFINED_SESSION_VERSION + 1, id: "too-new" })}\n`);
		await Bun.write(unscoped, `${header({ version: CONFINED_SESSION_VERSION, id: "v6-unscoped" })}\n`);
		await Bun.write(
			confined,
			`${header({ version: CONFINED_SESSION_VERSION, id: "v6-confined", filesystemScope: "cwd" })}\n`,
		);
		const rows = await readRetainedSessionMetadata([unsupported, unscoped, confined]);
		expect(rows.map(row => row.id)).toEqual(["v6-confined"]);
	});

	it("keeps duplicated unproven retained metadata header-only", async () => {
		const directoryPath = await directory();
		const first = path.join(directoryPath, "first.jsonl");
		const second = path.join(directoryPath, "second.jsonl");
		const header = (cwd: string) =>
			JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "duplicate-retained",
				cwd,
				timestamp: "2026-01-02T03:04:05.000Z",
			});
		const pad = JSON.stringify({ type: "custom", id: "pad", data: { text: "x".repeat(80_000) } });
		const patch = JSON.stringify({ type: "header_patch", patch: { cwd: "/effective-a" } });
		await Bun.write(first, `${[header("/stale-a"), pad, patch].join("\n")}\n`);
		await Bun.write(second, `${[header("/effective-b"), pad].join("\n")}\n`);
		const rows = await readRetainedSessionMetadata([first, second]);
		expect(rows).toHaveLength(2);
		expect(Object.fromEntries(rows.map(row => [row.path, row.cwd]))).toEqual({
			[first]: "/stale-a",
			[second]: "/effective-b",
		});
	});

	it("omits unreadable selected paths without creating their parent directory", async () => {
		const parent = path.join(await directory(), "missing-parent");
		expect(await readSessionMetadata([path.join(parent, "missing.jsonl")])).toEqual([]);
		await expect(fs.lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
	});
});
