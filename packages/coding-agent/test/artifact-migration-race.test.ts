import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import { inspectLegacyArtifactMigration } from "../src/session/internal/artifact-migration-preflight";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const name = "time_s.jsonl";
const payloadName = "time_s";
const header = { type: "session", id: "s", version: CURRENT_SESSION_VERSION, cwd: "/work", timestamp: "2026-06-01" };
const stores: ManagedSessionDescendantStore[] = [];

function openStore(): ManagedSessionDescendantStore {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-migration-race-"));
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

function seedTranscript(store: ManagedSessionDescendantStore): string {
	store.publishNoReplaceSync(name, Buffer.from(`${JSON.stringify(header)}\n`));
	return path.join(store.dir, name);
}

function writeLeaf(dir: string, leaf: string): void {
	const fd = fs.openSync(path.join(dir, leaf), "wx", 0o600);
	fs.closeSync(fd);
}

function createPayload(store: ManagedSessionDescendantStore, count = 0): string {
	const dir = path.join(store.dir, payloadName);
	fs.mkdirSync(dir, { mode: 0o700 });
	for (let i = 0; i < count; i++) writeLeaf(dir, `${i}.log`);
	return dir;
}

function replaceSameBytes(file: string): void {
	const replacement = `${file}.replacement`;
	fs.copyFileSync(file, replacement);
	fs.chmodSync(replacement, 0o600);
	fs.renameSync(replacement, file);
}

function replacePayloadDirectory(dir: string): void {
	const former = `${dir}.former`;
	fs.renameSync(dir, former);
	fs.mkdirSync(dir, { mode: 0o700 });
	writeLeaf(dir, "1.log");
	fs.rmSync(former, { recursive: true, force: true });
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) {
		store.close();
		fs.rmSync(store.dir, { recursive: true, force: true });
	}
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
	"legacy artifact migration races",
	() => {
		it("rejects a payload directory created after the absence binding", async () => {
			const store = openStore();
			seedTranscript(store);
			const pending = inspectLegacyArtifactMigration(store, name, "s");
			createPayload(store, 1);
			await expect(pending).rejects.toThrow("artifact_inventory_changed");
		});

		it("rejects replacement of an existing payload directory", async () => {
			const store = openStore();
			seedTranscript(store);
			const dir = createPayload(store, 1);
			const pending = inspectLegacyArtifactMigration(store, name, "s");
			replacePayloadDirectory(dir);
			await expect(pending).rejects.toThrow(
				/Managed descendant root binding changed|artifact_inventory_changed|Managed subtree authority changed/,
			);
		});

		it("rejects a late receipt in the shared directory after inspecting its names", async () => {
			const store = openStore();
			seedTranscript(store);
			createPayload(store, 1);
			const receipt = ".gjc-replace-cleanup-1-2.json";
			const read = store.readRangeExpectedSync.bind(store);
			vi.spyOn(store, "readRangeExpectedSync").mockImplementationOnce((...args) => {
				const range = read(...args);
				writeLeaf(store.dir, receipt);
				fs.utimesSync(store.dir, 1, 1);
				return range;
			});
			await expect(inspectLegacyArtifactMigration(store, name, "s")).rejects.toThrow("artifact_inventory_changed");
			expect(fs.lstatSync(path.join(store.dir, receipt)).size).toBe(0);
		});

		it("rejects same-byte transcript replacement during a multi-batch payload scan", async () => {
			const store = openStore();
			const transcript = seedTranscript(store);
			const dir = createPayload(store, 70);
			const directory = fs.opendirSync(dir);
			const read = directory.readSync.bind(directory);
			let scanned = 0;
			vi.spyOn(directory, "readSync").mockImplementation(() => {
				const entry = read();
				if (entry && ++scanned === 65) replaceSameBytes(transcript);
				return entry;
			});
			const scope = fs.opendirSync(store.dir);
			vi.spyOn(fs, "opendirSync").mockReturnValueOnce(scope).mockReturnValueOnce(directory);
			await expect(inspectLegacyArtifactMigration(store, name, "s")).rejects.toThrow(
				"managed_range_generation_mismatch",
			);
		});

		it("propagates cancellation before inspection and after a yielded payload batch", async () => {
			const store = openStore();
			seedTranscript(store);
			const dir = createPayload(store, 70);
			const preAborted = new AbortController();
			preAborted.abort(new Error("cancelled before inspection"));
			await expect(inspectLegacyArtifactMigration(store, name, "s", preAborted.signal)).rejects.toThrow(
				"cancelled before inspection",
			);

			const controller = new AbortController();
			const directory = fs.opendirSync(dir);
			const read = directory.readSync.bind(directory);
			let scanned = 0;
			vi.spyOn(directory, "readSync").mockImplementation(() => {
				const entry = read();
				if (entry && ++scanned === 65) controller.abort(new Error("withdrawn during payload scan"));
				return entry;
			});
			const scope = fs.opendirSync(store.dir);
			vi.spyOn(fs, "opendirSync").mockReturnValueOnce(scope).mockReturnValueOnce(directory);
			await expect(inspectLegacyArtifactMigration(store, name, "s", controller.signal)).rejects.toThrow(
				"withdrawn during payload scan",
			);
		});
	},
);
