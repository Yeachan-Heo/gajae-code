import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeOwnerOnlySecurityResult } from "@gajae-code/natives";
import * as native from "@gajae-code/natives";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import { ManagedSessionScopeTestHooks } from "../src/sdk/session-readonly/scope";
import { inspectLegacyArtifactMigration } from "../src/session/internal/artifact-migration-preflight";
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
const payloadName = "time_s";
const stores: ManagedSessionDescendantStore[] = [];

function openStore(): ManagedSessionDescendantStore {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-migration-"));
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

function lines(...records: unknown[]): string {
	return `${records.map(record => JSON.stringify(record)).join("\n")}\n`;
}

function seedTranscript(store: ManagedSessionDescendantStore, content: string): string {
	store.publishNoReplaceSync(name, Buffer.from(content));
	return path.join(store.dir, name);
}

function createPayload(store: ManagedSessionDescendantStore): string {
	const dir = path.join(store.dir, payloadName);
	fs.mkdirSync(dir, { mode: 0o700 });
	return dir;
}

function leaf(dir: string, leafName: string): string {
	const file = path.join(dir, leafName);
	const fd = fs.openSync(file, "wx", 0o600);
	fs.closeSync(fd);
	return file;
}

afterEach(() => {
	ManagedSessionScopeTestHooks.platform = undefined;
	ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) {
		store.close();
		fs.rmSync(store.dir, { recursive: true, force: true });
	}
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
	"legacy artifact migration preflight",
	() => {
		it("rejects unresolved path-backed replacement receipts in transcript and payload directories", async () => {
			const store = openStore();
			seedTranscript(store, lines(header));
			const payload = createPayload(store);
			const uuid = "00000000-0000-4000-8000-000000000000";
			const receiptEntries = [
				{ kind: "leaf", name: ".gjc-replace-cleanup-1-2.json" },
				{ kind: "leaf", name: ".gjc-replace-cleanup-1-2-receipt-3-4.json" },
				{ kind: "leaf", name: ".gjc-replace-receipt-pending-1-2-receipt-3-4.json" },
				{ kind: "leaf", name: ".gjc-replace-receipt-prepared-00000000-0000-4000-8000-000000000000.json" },
				{ kind: "link", name: ".gjc-replace-cleanup-malformed" },
				{ kind: "link", name: ".gjc-replace-receipt-pending-malformed" },
				{ kind: "leaf", name: "..gjc-replace-cleanup-1-2.json.interrupted.staging" },
				{ kind: "leaf", name: `..gjc-replace-receipt-pending.${uuid}.staging` },
				{ kind: "leaf", name: `..gjc-replace-receipt-pending-${uuid}.json.${uuid}.staging` },
			] as const;
			for (const dir of [store.dir, payload]) {
				for (const { kind, name: entryName } of receiptEntries) {
					const entry = path.join(dir, entryName);
					if (kind === "leaf") leaf(dir, entryName);
					else fs.symlinkSync("missing-receipt-target", entry);
					const original = fs.lstatSync(entry, { bigint: true });
					const storeBefore = fs.readdirSync(store.dir).sort();
					const payloadBefore = fs.readdirSync(payload).sort();

					await expect(inspectLegacyArtifactMigration(store, name, "s")).rejects.toThrow(
						"artifact_replacement_receipt_present",
					);
					expect(fs.readdirSync(store.dir).sort()).toEqual(storeBefore);
					expect(fs.readdirSync(payload).sort()).toEqual(payloadBefore);
					const after = fs.lstatSync(entry, { bigint: true });
					expect(after.ino).toBe(original.ino);
					expect(after.ctimeNs).toBe(original.ctimeNs);
					if (kind === "link") expect(fs.readlinkSync(entry)).toBe("missing-receipt-target");
					fs.unlinkSync(entry);
				}
			}
		});

		it("rejects a transcript-directory receipt when the payload directory is absent", async () => {
			const store = openStore();
			seedTranscript(store, lines(header));
			const receipt = ".gjc-replace-receipt-pending-1-2-receipt-3-4.json";
			leaf(store.dir, receipt);
			const before = fs.readdirSync(store.dir).sort();

			await expect(inspectLegacyArtifactMigration(store, name, "s")).rejects.toThrow(
				"artifact_replacement_receipt_present",
			);
			expect(fs.readdirSync(store.dir).sort()).toEqual(before);
			expect(fs.lstatSync(path.join(store.dir, receipt)).isFile()).toBe(true);
			expect(fs.lstatSync(path.join(store.dir, payloadName), { throwIfNoEntry: false })).toBeUndefined();
		});

		it("keeps the existing report when only names resemble replacement receipts", async () => {
			const store = openStore();
			seedTranscript(store, lines(header));
			const payload = createPayload(store);
			const baseline = await inspectLegacyArtifactMigration(store, name, "s");
			for (const entry of [
				".gjc-replace-cleanup",
				"..gjc-replace-cleanup",
				".gjc-replace-receipt-pending",
				"..gjc-replace-receipt-pending",
				".gjc-replace-receipt-pending.staging",
				"gjc-replace-cleanup-1-2.json",
			]) {
				leaf(store.dir, entry);
				leaf(payload, entry);
			}
			expect(await inspectLegacyArtifactMigration(store, name, "s")).toEqual(baseline);
		});

		it("reports a higher transcript reference over lower surviving artifact files without changing either input", async () => {
			const store = openStore();
			seedTranscript(store, lines(header, message));
			const payload = createPayload(store);
			for (const file of ["0.bash.log", ".artifact-id-0", "7.custom", ".artifact-id-11"]) leaf(payload, file);
			const storeBefore = fs.readdirSync(store.dir).sort();
			const payloadBefore = fs.readdirSync(payload).sort();

			expect(await inspectLegacyArtifactMigration(store, name, "s")).toEqual({
				transcript: { recordCount: 2, mentionCount: 1, highestMentionedId: 81 },
				artifacts: {
					distinctIdCount: 3,
					claimCount: 2,
					payloadCount: 2,
					missingClaimCount: 1,
					missingPayloadCount: 1,
					observedNextIdLowerBound: 12n,
				},
				allocation: "historical_bound_unproven",
			});
			expect(fs.readdirSync(store.dir).sort()).toEqual(storeBefore);
			expect(fs.readdirSync(payload).sort()).toEqual(payloadBefore);
		});

		it("reports a lower transcript reference alongside higher surviving artifact files", async () => {
			const store = openStore();
			seedTranscript(store, lines(header, { ...message, message: { role: "toolResult", artifactId: "2" } }));
			const payload = createPayload(store);
			leaf(payload, "1.log");
			leaf(payload, ".artifact-id-12");

			const result = await inspectLegacyArtifactMigration(store, name, "s");
			expect(result.transcript).toEqual({ recordCount: 2, mentionCount: 1, highestMentionedId: 2 });
			expect(result.artifacts).toEqual({
				distinctIdCount: 2,
				claimCount: 1,
				payloadCount: 1,
				missingClaimCount: 1,
				missingPayloadCount: 1,
				observedNextIdLowerBound: 13n,
			});
			expect(result.allocation).toBe("historical_bound_unproven");
		});

		it("reports an absent payload directory as null without creating it, and distinguishes an empty directory", async () => {
			const store = openStore();
			seedTranscript(store, lines(header));
			const payloadPath = path.join(store.dir, payloadName);
			const before = fs.readdirSync(store.dir).sort();

			expect(await inspectLegacyArtifactMigration(store, name, "s")).toEqual({
				transcript: { recordCount: 1, mentionCount: 0, highestMentionedId: null },
				artifacts: null,
				allocation: "historical_bound_unproven",
			});
			expect(fs.lstatSync(payloadPath, { throwIfNoEntry: false })).toBeUndefined();
			expect(fs.readdirSync(store.dir).sort()).toEqual(before);

			fs.mkdirSync(payloadPath, { mode: 0o700 });
			expect(await inspectLegacyArtifactMigration(store, name, "s")).toEqual({
				transcript: { recordCount: 1, mentionCount: 0, highestMentionedId: null },
				artifacts: {
					distinctIdCount: 0,
					claimCount: 0,
					payloadCount: 0,
					missingClaimCount: 0,
					missingPayloadCount: 0,
					observedNextIdLowerBound: 0n,
				},
				allocation: "historical_bound_unproven",
			});
			expect(fs.readdirSync(payloadPath)).toEqual([]);
		});

		it("rejects standalone exact namespace markers without changing them and accepts similar names", async () => {
			const store = openStore();
			seedTranscript(store, lines(header));
			const payload = createPayload(store);

			for (const [marker, directory] of [
				["artifact-checkpoint", false],
				["artifact-binding", false],
				["artifact-work", false],
				["artifact-generation", false],
				["artifacts-v2", true],
				["next-id", false],
				["artifact-issuance", false],
				["+0.shards", true],
			] as const) {
				const pathMarker = path.join(payload, marker);
				if (directory) fs.mkdirSync(pathMarker, { mode: 0o700 });
				else leaf(payload, marker);
				const before = fs.readdirSync(payload).sort();
				await expect(inspectLegacyArtifactMigration(store, name, "s")).rejects.toThrow(
					"artifact_namespace_present",
				);
				expect(fs.readdirSync(payload).sort()).toEqual(before);
				fs.rmSync(pathMarker, { recursive: directory });
			}

			for (const similar of [
				"artifact-generation.log",
				"artifacts-v2.log",
				"next-id.log",
				"artifact-issuance.log",
				"+0shards",
				"artifact-checkpoint.log",
				"artifact-binding.log",
				"artifact-work.log",
			])
				leaf(payload, similar);
			const before = fs.readdirSync(payload).sort();
			const result = await inspectLegacyArtifactMigration(store, name, "s");
			expect(result.allocation).toBe("historical_bound_unproven");
			expect(result.artifacts).toEqual({
				distinctIdCount: 0,
				claimCount: 0,
				payloadCount: 0,
				missingClaimCount: 0,
				missingPayloadCount: 0,
				observedNextIdLowerBound: 0n,
			});
			expect(fs.readdirSync(payload).sort()).toEqual(before);
		});

		it("rejects duplicate and ambiguous artifact evidence using the inventory contracts", async () => {
			const store = openStore();
			seedTranscript(store, lines(header));
			const payload = createPayload(store);
			for (const [files, error] of [
				[["1.log", "1.other"], "artifact_inventory_duplicate"],
				[["007.log"], "invalid_artifact_id"],
				[[".artifact-id-"], "invalid_artifact_id"],
			] as const) {
				for (const file of files) leaf(payload, file);
				const before = fs.readdirSync(payload).sort();
				await expect(inspectLegacyArtifactMigration(store, name, "s")).rejects.toThrow(error);
				expect(fs.readdirSync(payload).sort()).toEqual(before);
				for (const file of files) fs.unlinkSync(path.join(payload, file));
			}
		});

		it("binds transcript headers to the requested session and rejects ambiguous history", async () => {
			for (const content of [lines({ ...header, id: "other" }), lines(header, header)]) {
				const store = openStore();
				seedTranscript(store, content);
				await expect(inspectLegacyArtifactMigration(store, name, "s")).rejects.toThrow(
					"invalid_artifact_transcript",
				);
				expect(fs.lstatSync(path.join(store.dir, payloadName), { throwIfNoEntry: false })).toBeUndefined();
			}

			const store = openStore();
			seedTranscript(store, lines(header));
			for (const bad of [".hidden.jsonl", "../time_s.jsonl", "a/b.jsonl"]) {
				await expect(inspectLegacyArtifactMigration(store, bad, "s")).rejects.toThrow(
					"invalid_artifact_transcript",
				);
			}
			expect(fs.lstatSync(path.join(store.dir, payloadName), { throwIfNoEntry: false })).toBeUndefined();
		});

		it("rejects symlinked payload directories and leaves without following or removing them", async () => {
			const directoryStore = openStore();
			seedTranscript(directoryStore, lines(header));
			const realDirectory = path.join(directoryStore.dir, "real");
			fs.mkdirSync(realDirectory, { mode: 0o700 });
			leaf(realDirectory, "1.log");
			const payloadLink = path.join(directoryStore.dir, payloadName);
			fs.symlinkSync(realDirectory, payloadLink, "dir");
			await expect(inspectLegacyArtifactMigration(directoryStore, name, "s")).rejects.toThrow();
			expect(fs.lstatSync(payloadLink).isSymbolicLink()).toBe(true);
			expect(fs.readdirSync(realDirectory)).toEqual(["1.log"]);

			const leafStore = openStore();
			seedTranscript(leafStore, lines(header));
			const payload = createPayload(leafStore);
			const target = leaf(leafStore.dir, "outside");
			fs.symlinkSync(target, path.join(payload, "4.log"));
			await expect(inspectLegacyArtifactMigration(leafStore, name, "s")).rejects.toThrow();
			expect(fs.lstatSync(path.join(payload, "4.log")).isSymbolicLink()).toBe(true);
			expect(fs.readdirSync(payload)).toEqual(["4.log"]);
		});

		it("rejects owner-only permission mismatches without repairing files or directories", async () => {
			const transcriptStore = openStore();
			const transcript = seedTranscript(transcriptStore, lines(header));
			fs.chmodSync(transcript, 0o644);
			await expect(inspectLegacyArtifactMigration(transcriptStore, name, "s")).rejects.toThrow();
			expect(fs.statSync(transcript).mode & 0o777).toBe(0o644);
			expect(fs.lstatSync(path.join(transcriptStore.dir, payloadName), { throwIfNoEntry: false })).toBeUndefined();

			const directoryStore = openStore();
			seedTranscript(directoryStore, lines(header));
			const payload = createPayload(directoryStore);
			leaf(payload, "1.log");
			fs.chmodSync(payload, 0o755);
			await expect(inspectLegacyArtifactMigration(directoryStore, name, "s")).rejects.toThrow();
			expect(fs.statSync(payload).mode & 0o777).toBe(0o755);
			expect(fs.readdirSync(payload)).toEqual(["1.log"]);

			const leafStore = openStore();
			seedTranscript(leafStore, lines(header));
			const leafPayload = createPayload(leafStore);
			const file = leaf(leafPayload, "1.log");
			fs.chmodSync(file, 0o644);
			await expect(inspectLegacyArtifactMigration(leafStore, name, "s")).rejects.toThrow();
			expect(fs.statSync(file).mode & 0o777).toBe(0o644);
			expect(fs.readdirSync(leafPayload)).toEqual(["1.log"]);
		});

		it("normalizes a signed Windows device when checking the payload root", async () => {
			const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-migration-signed-"));
			const payloadPath = path.join(dir, payloadName);
			const rawLstat = fs.lstatSync.bind(fs);
			const rawFstat = fs.fstatSync.bind(fs);
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			ManagedSessionScopeTestHooks.platform = "win32";
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = rawLstat(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\${path.basename(String(pathname))}`,
					dev: "-1",
					ino: stat.ino.toString(),
				};
			};
			const signed = (stat: fs.BigIntStats): fs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as fs.BigIntStats;
			const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
				target: fs.PathLike,
				options?: fs.StatSyncOptions,
			) => {
				const stat = rawLstat(target, options) as fs.BigIntStats;
				if (typeof stat.dev !== "bigint") return stat;
				const resolved = path.resolve(String(target));
				return resolved === path.resolve(dir) || resolved.startsWith(`${path.resolve(dir)}${path.sep}`)
					? signed(stat)
					: stat;
			}) as typeof fs.lstatSync);
			const fstat = vi.spyOn(fs, "fstatSync").mockImplementation(((
				descriptor: number,
				options?: fs.StatSyncOptions,
			) => {
				const stat = rawFstat(descriptor, options) as fs.BigIntStats;
				return typeof stat.dev === "bigint" ? signed(stat) : stat;
			}) as typeof fs.fstatSync);
			const verifyExpected = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			const verify = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurity")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			try {
				const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
				stores.push(store);
				await Bun.write(path.join(dir, name), lines(header));
				fs.mkdirSync(payloadPath, { mode: 0o700 });
				const evidence = await inspectLegacyArtifactMigration(store, name, "s");
				expect(evidence.transcript.recordCount).toBe(1);
				expect(evidence.artifacts).toEqual({
					distinctIdCount: 0,
					claimCount: 0,
					payloadCount: 0,
					missingClaimCount: 0,
					missingPayloadCount: 0,
					observedNextIdLowerBound: 0n,
				});
			} finally {
				lstat.mockRestore();
				fstat.mockRestore();
				verifyExpected.mockRestore();
				verify.mockRestore();
				Object.defineProperty(process, "platform", platform!);
				ManagedSessionScopeTestHooks.platform = undefined;
				ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			}
		});
		it("accepts a Windows ReFS payload root with full captured identity", async () => {
			const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-migration-refs-"));
			const payloadPath = path.join(dir, payloadName);
			const rawLstat = fs.lstatSync.bind(fs);
			const rawFstat = fs.fstatSync.bind(fs);
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			ManagedSessionScopeTestHooks.platform = "win32";
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = rawLstat(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\${path.basename(String(pathname))}`,
					dev: "-1",
					ino: stat.ino.toString(),
					fileId: stat.ino.toString(16).padStart(32, "0").slice(-32),
					fileSystem: "ReFS",
				};
			};
			const signed = (stat: fs.BigIntStats): fs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as fs.BigIntStats;
			const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
				target: fs.PathLike,
				options?: fs.StatSyncOptions,
			) => {
				const stat = rawLstat(target, options) as fs.BigIntStats;
				if (typeof stat.dev !== "bigint") return stat;
				const resolved = path.resolve(String(target));
				return resolved === path.resolve(dir) || resolved.startsWith(`${path.resolve(dir)}${path.sep}`)
					? signed(stat)
					: stat;
			}) as typeof fs.lstatSync);
			const fstat = vi.spyOn(fs, "fstatSync").mockImplementation(((
				descriptor: number,
				options?: fs.StatSyncOptions,
			) => {
				const stat = rawFstat(descriptor, options) as fs.BigIntStats;
				return typeof stat.dev === "bigint" ? signed(stat) : stat;
			}) as typeof fs.fstatSync);
			const verifyExpected = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			const verify = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurity")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			try {
				const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
				stores.push(store);
				await Bun.write(path.join(dir, name), lines(header));
				fs.mkdirSync(payloadPath, { mode: 0o700 });
				const evidence = await inspectLegacyArtifactMigration(store, name, "s");
				expect(evidence.transcript.recordCount).toBe(1);
			} finally {
				lstat.mockRestore();
				fstat.mockRestore();
				verifyExpected.mockRestore();
				verify.mockRestore();
				Object.defineProperty(process, "platform", platform!);
				ManagedSessionScopeTestHooks.platform = undefined;
				ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
				for (const store of stores.splice(0)) store.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	},
);
