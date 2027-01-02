import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MANAGED_ARTIFACT_MAX_FILE_BYTES } from "../src/sdk/session-readonly/inspection";
import { ManagedSessionScopeTestHooks } from "../src/sdk/session-readonly/scope";
import { observedArtifactId } from "../src/session/artifact-filename";
import { inventoryArtifactIds } from "../src/session/internal/artifact-id-inventory";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const stores: ManagedSessionDescendantStore[] = [];

function openStore(): ManagedSessionDescendantStore {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-inventory-"));
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

function leaf(store: ManagedSessionDescendantStore, name: string, size = 0): string {
	const file = path.join(store.dir, name);
	const fd = fs.openSync(file, "wx", 0o600);
	try {
		if (size) fs.ftruncateSync(fd, size);
	} finally {
		fs.closeSync(fd);
	}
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

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("offline artifact inventory", () => {
	it("reports only surviving evidence without provisioning an empty store", async () => {
		const store = openStore();
		expect((await inventoryArtifactIds(store)).observedNextIdLowerBound).toBe(0n);
		expect(fs.readdirSync(store.dir)).toEqual([]);
		for (const name of ["0.bash.log", ".artifact-id-0", "7.custom", ".artifact-id-11"]) leaf(store, name);
		fs.symlinkSync("missing", path.join(store.dir, "999.bash.meta.json"));
		fs.mkdirSync(path.join(store.dir, "nested"));
		leaf(store, "nested/999.log");
		const capture = vi.spyOn(store, "captureArtifactDescriptor");
		expect(await inventoryArtifactIds(store)).toEqual({
			distinctIdCount: 3,
			claimCount: 2,
			payloadCount: 2,
			missingClaimCount: 1,
			missingPayloadCount: 1,
			observedNextIdLowerBound: 12n,
		});
		expect(capture).toHaveBeenCalledTimes(4);
	});

	it("accepts a sign-extended Windows device id for an unchanged directory", async () => {
		const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-inventory-signed-device-"));
		const root = managedDirectoryRoot(dir);
		const store = {
			dir,
			subtreeRootAuthority: { ...root, dev: 0xffffffffn },
			verifyRootSecurity() {},
			captureArtifactDescriptor: () => null,
		} as unknown as ManagedSessionDescendantStore;
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const lstatSync = fs.lstatSync.bind(fs);
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
				const stat = lstatSync(target, options) as fs.BigIntStats;
				if (typeof stat.dev !== "bigint" || path.resolve(String(target)) !== path.resolve(dir)) return stat;
				return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as fs.BigIntStats;
			}) as typeof fs.lstatSync);
			expect(await inventoryArtifactIds(store)).toMatchObject({ distinctIdCount: 0, observedNextIdLowerBound: 0n });
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("uses the managed-storage platform hook for directory device canonicalization", async () => {
		const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-inventory-hook-platform-"));
		const lstatSync = fs.lstatSync.bind(fs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = lstatSync(pathname, { bigint: true }) as fs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: String(pathname),
				dev: "-1",
				ino: stat.ino.toString(),
			};
		};
		vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
			const stat = lstatSync(target, options) as fs.BigIntStats;
			if (typeof stat.dev !== "bigint" || path.resolve(String(target)) !== path.resolve(dir)) return stat;
			return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as fs.BigIntStats;
		}) as typeof fs.lstatSync);
		try {
			const root = managedDirectoryRoot(dir);
			expect(root.dev).toBe(0xffffffffn);
			const store = {
				dir,
				subtreeRootAuthority: root,
				verifyRootSecurity() {},
				captureArtifactDescriptor: () => null,
			} as unknown as ManagedSessionDescendantStore;
			expect(await inventoryArtifactIds(store)).toMatchObject({ distinctIdCount: 0, observedNextIdLowerBound: 0n });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("counts an oversized sparse payload and reports exhaustion exactly", async () => {
		const store = openStore();
		leaf(store, `${Number.MAX_SAFE_INTEGER}.tool.log`, MANAGED_ARTIFACT_MAX_FILE_BYTES + 1);
		expect((await inventoryArtifactIds(store)).observedNextIdLowerBound).toBe(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
	});

	it("keeps legacy allocation hints permissive while rejecting ambiguous inventory names", async () => {
		expect(observedArtifactId("007.log")).toBe(7);
		expect(observedArtifactId(".artifact-id-007")).toBe(7);
		const store = openStore();
		for (const name of ["007.log", ".artifact-id-007", ".artifact-id-", ".artifact-id-1.tmp", "-1.log", "12"]) {
			const file = leaf(store, name);
			await expect(inventoryArtifactIds(store)).rejects.toThrow("invalid_artifact_id");
			fs.unlinkSync(file);
		}
		for (const name of ["9007199254740992.log", ".artifact-id-9007199254740992"]) {
			const file = leaf(store, name);
			await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_id_out_of_range");
			fs.unlinkSync(file);
		}
		leaf(store, "1.log");
		leaf(store, "1.other");
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_duplicate");
	});

	it("refuses exact namespace markers without changing them and accepts lookalikes", async () => {
		const store = openStore();
		for (const marker of [
			"artifact-generation",
			"artifacts-v2",
			"next-id",
			"artifact-issuance",
			"+0.shards",
			"artifact-checkpoint",
			"artifact-binding",
			"artifact-work",
		] as const) {
			const file = leaf(store, marker);
			const before = fs.readdirSync(store.dir).sort();
			await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_namespace_present");
			expect(fs.readdirSync(store.dir).sort()).toEqual(before);
			fs.unlinkSync(file);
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
			leaf(store, similar);
		const before = fs.readdirSync(store.dir).sort();
		expect(await inventoryArtifactIds(store)).toEqual({
			distinctIdCount: 0,
			claimCount: 0,
			payloadCount: 0,
			missingClaimCount: 0,
			missingPayloadCount: 0,
			observedNextIdLowerBound: 0n,
		});
		expect(fs.readdirSync(store.dir).sort()).toEqual(before);
	});

	it.skipIf(process.platform !== "linux")("rejects undecodable unrelated names", async () => {
		const store = openStore();
		const file = Buffer.concat([Buffer.from(`${store.dir}/other`), Buffer.from([0xff])]);
		fs.closeSync(fs.openSync(file, "wx", 0o600));
		try {
			await expect(inventoryArtifactIds(store)).rejects.toThrow();
		} finally {
			fs.unlinkSync(file);
		}
	});

	it("accepts named claims matching the payload name and rejects any other claim content", async () => {
		const store = openStore();
		leaf(store, "0.bash.log");
		const claim = leaf(store, ".artifact-id-0");
		fs.writeFileSync(claim, "0.bash.log");
		expect(await inventoryArtifactIds(store)).toEqual({
			distinctIdCount: 1,
			claimCount: 1,
			payloadCount: 1,
			missingClaimCount: 0,
			missingPayloadCount: 0,
			observedNextIdLowerBound: 1n,
		});
		fs.writeFileSync(claim, "0.read.log");
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_invalid_claim");
		fs.writeFileSync(claim, "1.bash.log");
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_invalid_claim");
		fs.unlinkSync(claim);
		leaf(store, ".artifact-id-1");
		fs.writeFileSync(path.join(store.dir, ".artifact-id-1"), "1.read.log");
		expect(await inventoryArtifactIds(store)).toMatchObject({
			distinctIdCount: 2,
			claimCount: 1,
			payloadCount: 1,
			missingClaimCount: 1,
			missingPayloadCount: 1,
		});
		fs.rmSync(path.join(store.dir, ".artifact-id-1"));
		const mismatched = leaf(store, ".artifact-id-0");
		fs.writeFileSync(mismatched, "0.other.log");
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_invalid_claim");
		fs.unlinkSync(mismatched);
	});

	it("refuses invalid nonempty claims and unsafe files of either kind", async () => {
		const store = openStore();
		const claim = leaf(store, ".artifact-id-0", 1);
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_invalid_claim");
		fs.unlinkSync(claim);
		const target = leaf(store, "other");
		for (const name of [".artifact-id-4", "4.log"]) {
			const file = path.join(store.dir, name);
			fs.symlinkSync(target, file);
			await expect(inventoryArtifactIds(store)).rejects.toThrow();
			fs.unlinkSync(file);
			fs.linkSync(target, file);
			await expect(inventoryArtifactIds(store)).rejects.toThrow();
			fs.unlinkSync(file);
			fs.chmodSync(leaf(store, name), 0o644);
			await expect(inventoryArtifactIds(store)).rejects.toThrow();
			fs.unlinkSync(file);
		}
		fs.chmodSync(store.dir, 0o755);
		await expect(inventoryArtifactIds(store)).rejects.toThrow();
	});

	it("fails on a missing leaf or a change during the final partial batch", async () => {
		const store = openStore();
		const file = leaf(store, "1.log");
		const capture = store.captureArtifactDescriptor.bind(store);
		const spy = vi.spyOn(store, "captureArtifactDescriptor");
		spy.mockImplementationOnce(name => {
			const stat = capture(name);
			fs.utimesSync(store.dir, 1, 1);
			return stat;
		});
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_changed");
		spy.mockImplementationOnce(name => {
			fs.unlinkSync(file);
			return capture(name);
		});
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_changed");
		fs.rmdirSync(store.dir);
		await expect(inventoryArtifactIds(store)).rejects.toThrow();
	});

	it("closes the stream and propagates enumeration errors after a partial result", async () => {
		const store = openStore();
		leaf(store, "1.log");
		const directory = fs.opendirSync(store.dir);
		const read = directory.readSync.bind(directory);
		vi.spyOn(directory, "readSync")
			.mockImplementationOnce(read)
			.mockImplementationOnce(() => {
				throw new Error("enumeration failed");
			});
		const close = vi.spyOn(directory, "closeSync");
		vi.spyOn(fs, "opendirSync").mockReturnValueOnce(directory);
		await expect(inventoryArtifactIds(store)).rejects.toThrow("enumeration failed");
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("yields even for unrelated names and fails on cancellation or directory mutation", async () => {
		const store = openStore();
		for (let i = 0; i < 130; i++) leaf(store, `other-${i}`);
		const controller = new AbortController();
		setImmediate(() => controller.abort(new Error("cancelled")));
		await expect(inventoryArtifactIds(store, controller.signal)).rejects.toThrow("cancelled");
		await expect(inventoryArtifactIds(store, controller.signal)).rejects.toThrow("cancelled");
		setImmediate(() => fs.utimesSync(store.dir, 1, 1));
		await expect(inventoryArtifactIds(store)).rejects.toThrow("artifact_inventory_changed");
	});
});
