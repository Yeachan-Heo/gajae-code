import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ArtifactNamespace,
	type ArtifactNamespaceBinding,
	createArtifactNamespace,
	openArtifactNamespace,
} from "../src/session/internal/artifact-namespace";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const namespaces: ArtifactNamespace[] = [];

function openStore(directory?: string): ManagedSessionDescendantStore {
	if (!directory) {
		directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-namespace-"));
		roots.push(directory);
	}
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory), directory);
	stores.push(store);
	return store;
}

function openNamespace(parent: ManagedSessionDescendantStore, binding: ArtifactNamespaceBinding): ArtifactNamespace {
	const namespace = openArtifactNamespace(parent, binding);
	namespaces.push(namespace);
	return namespace;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const namespace of namespaces.splice(0).reverse()) namespace.close();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("retained artifact namespace", () => {
	it("starts at zero, continues across reopen, and refuses reservations after close", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const first = openNamespace(parent, binding);
		expect(first.reserve(3)).toBe(0);
		expect(first.reserve(2)).toBe(3);
		first.close();
		expect(() => first.reserve(1)).toThrow();
		parent.close();
		const resumed = openNamespace(openStore(parent.dir), binding);
		expect(resumed.reserve(4)).toBe(5);
		resumed.close();
		expect(() => resumed.reserve(1)).toThrow();
	});

	it("refuses existing generations and competing issuance without adopting or resetting them", async () => {
		const occupied = openStore();
		const empty = path.join(occupied.dir, "artifacts-v2");
		fs.mkdirSync(empty, { mode: 0o700 });
		await expect(createArtifactNamespace(occupied)).rejects.toThrow();
		expect(fs.readdirSync(empty)).toEqual([]);

		const parent = openStore();
		const results = await Promise.allSettled([createArtifactNamespace(parent), createArtifactNamespace(parent)]);
		const issued = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
		expect(issued).toHaveLength(1);
		expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
		const binding = issued[0]!;
		const first = openNamespace(parent, binding);
		expect(first.reserve(1)).toBe(0);
		first.close();
		await expect(createArtifactNamespace(parent)).rejects.toThrow();
		const resumed = openNamespace(parent, binding);
		expect(resumed.reserve(1)).toBe(1);
	});

	it("refuses a surviving issuance fence before recovery or temporary publication", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		fs.renameSync(binding.root.canonicalPath, path.join(parent.dir, "displaced"));
		const publish = vi.spyOn(parent, "publishNoReplaceSync");
		const receipt = path.join(parent.dir, ".gjc-replace-receipt-pending-1");
		for (const malformed of [false, true]) {
			if (malformed) await Bun.write(receipt, "invalid receipt", { mode: 0o600 });
			const before = fs.readdirSync(parent.dir).sort();
			await expect(createArtifactNamespace(parent)).rejects.toThrow("destination_conflict");
			expect(fs.readdirSync(parent.dir).sort()).toEqual(before);
			expect(publish).not.toHaveBeenCalled();
			expect(await Bun.file(path.join(parent.dir, "artifact-generation")).text()).toBe(binding.generation);
		}
		expect(await Bun.file(receipt).text()).toBe("invalid receipt");
	});

	it("never publishes the private tree into a replacement owner", async () => {
		const parent = openStore();
		const original = `${parent.dir}.original`;
		roots.push(original);
		const move = parent.moveTreeAtomicNoReplaceAsync.bind(parent);
		vi.spyOn(parent, "moveTreeAtomicNoReplaceAsync").mockImplementationOnce((...args) => {
			fs.renameSync(parent.dir, original);
			fs.mkdirSync(parent.dir, { mode: 0o700 });
			return move(...args);
		});
		await expect(createArtifactNamespace(parent)).rejects.toThrow();
		expect(fs.readdirSync(parent.dir)).toEqual([]);
		expect(fs.readdirSync(original)).toContain("artifact-generation");
	});

	it("refuses an inherited recovery domain before issuance or reopening", async () => {
		const outer = openStore();
		const inherited = outer.deriveSubtree("isolated");
		stores.push(inherited);
		await expect(createArtifactNamespace(inherited)).rejects.toThrow("artifact_namespace_requires_retained_owner");
		expect(fs.readdirSync(inherited.dir)).toEqual([]);
		const direct = openStore(inherited.dir);
		const binding = await createArtifactNamespace(direct);
		expect(() => openNamespace(inherited, binding)).toThrow("artifact_namespace_requires_retained_owner");
		expect(openNamespace(direct, binding).reserve(1)).toBe(0);
	});

	it("refuses bindings from another parent without creating a namespace", async () => {
		const left = openStore();
		const leftBinding = await createArtifactNamespace(left);
		const right = openStore();
		const rightBinding = await createArtifactNamespace(right);
		expect(() => openArtifactNamespace(left, rightBinding)).toThrow();
		expect(() => openArtifactNamespace(right, leftBinding)).toThrow();
		const fresh = openStore();
		expect(() => openArtifactNamespace(fresh, leftBinding)).toThrow();
		expect(fs.existsSync(path.join(fresh.dir, "artifacts-v2"))).toBe(false);
		const resumed = openNamespace(left, leftBinding);
		expect(resumed.reserve(1)).toBe(0);
	});

	it("rejects a valid counter from another generation without changing it", async () => {
		const left = openStore();
		const right = openStore();
		const binding = await createArtifactNamespace(left);
		await createArtifactNamespace(right);
		const active = openNamespace(left, binding);
		expect(active.reserve(7)).toBe(0);
		const idle = openNamespace(left, binding);
		const target = path.join(left.dir, "artifacts-v2/control/next-id");
		const other = path.join(right.dir, "artifacts-v2/control/next-id");
		const foreign = await Bun.file(other).bytes();
		fs.renameSync(target, `${target}.saved`);
		fs.renameSync(other, target);
		const retain = vi.spyOn(left, "retainExistingSubtree");
		const recovery = path.join(left.dir, ".gjc-recovery");
		const snapshot = () =>
			fs
				.readdirSync(recovery)
				.sort()
				.map(name => {
					const stat = fs.lstatSync(path.join(recovery, name), { bigint: true });
					return [name, stat.ino, stat.ctimeNs, stat.size];
				});
		const before = snapshot();
		expect(() => idle.reserve(0)).toThrow("invalid_artifact_id_count");
		expect(() => idle.reserve(1)).toThrow("artifact_id_control_corrupt");
		expect(snapshot()).toEqual(before);
		expect(() => active.reserve(1)).toThrow();
		expect(() => openNamespace(left, binding)).toThrow();
		expect(retain).not.toHaveBeenCalled();
		expect(await Bun.file(target).bytes()).toEqual(foreign);
		fs.renameSync(target, other);
		fs.renameSync(`${target}.saved`, target);
		expect(active.reserve(1)).toBe(7);
	});

	it("refuses an oversized first reservation without acquiring recovery and keeps the last ID usable", async () => {
		const first = openStore();
		const peer = openStore(first.dir);
		const binding = await createArtifactNamespace(first);
		expect(openNamespace(first, binding).reserve(Number.MAX_SAFE_INTEGER)).toBe(0);
		const resumed = openNamespace(peer, binding);
		const retain = vi.spyOn(peer, "retainExistingSubtree");
		const recovery = path.join(first.dir, ".gjc-recovery");
		const before = fs.readdirSync(recovery).sort();
		expect(() => resumed.reserve(2)).toThrow("artifact_id_exhausted");
		expect(retain).not.toHaveBeenCalled();
		expect(fs.readdirSync(recovery).sort()).toEqual(before);
		expect(resumed.reserve(1)).toBe(Number.MAX_SAFE_INTEGER);
		expect(() => resumed.reserve(1)).toThrow("artifact_id_exhausted");
	});

	it("refuses replaced payload or control directories and resumes only after restoration", async () => {
		for (const name of ["payload", "control"]) {
			const parent = openStore();
			const binding = await createArtifactNamespace(parent);
			const target = path.join(parent.dir, "artifacts-v2", name);
			const original = `${target}.original`;
			fs.renameSync(target, original);
			fs.mkdirSync(target, { mode: 0o700 });
			expect(() => openArtifactNamespace(parent, binding)).toThrow();
			fs.rmdirSync(target);
			fs.renameSync(original, target);
			const resumed = openNamespace(parent, binding);
			expect(resumed.reserve(1)).toBe(0);
			resumed.close();
		}
	});

	it("refuses a binding after its generation directory is replaced", async () => {
		const parent = openStore();
		const oldBinding = await createArtifactNamespace(parent);
		const target = path.join(parent.dir, "artifacts-v2");
		fs.renameSync(target, `${target}.saved`);
		fs.mkdirSync(target, { mode: 0o700 });
		expect(() => openArtifactNamespace(parent, oldBinding)).toThrow();
		expect(fs.readdirSync(target)).toEqual([]);
		fs.rmdirSync(target);
		fs.renameSync(`${target}.saved`, target);
		expect(openNamespace(parent, oldBinding).reserve(1)).toBe(0);
	});

	it("does not consume a range if the owner generation changes while the namespace is open", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const namespace = openNamespace(parent, binding);
		const marker = path.join(parent.dir, "artifact-generation");
		const original = await Bun.file(marker).bytes();
		await Bun.write(marker, "00000000-0000-0000-0000-000000000000");
		const retain = vi.spyOn(parent, "retainExistingSubtree");
		expect(() => openNamespace(parent, binding)).toThrow("artifact_namespace_mismatch");
		expect(retain).not.toHaveBeenCalled();
		expect(() => namespace.reserve(2)).toThrow("artifact_namespace_mismatch");
		await Bun.write(marker, original);
		expect(namespace.reserve(1)).toBe(0);
	});

	it("refuses missing or damaged namespace members on resume without repair", async () => {
		for (const relative of ["artifacts-v2", "artifacts-v2/payload", "artifacts-v2/control/next-id"]) {
			const parent = openStore();
			const binding = await createArtifactNamespace(parent);
			const target = path.join(parent.dir, relative);
			fs.rmSync(target, { recursive: true, force: true });
			const retain = vi.spyOn(parent, "retainExistingSubtree");
			expect(() => openArtifactNamespace(parent, binding)).toThrow();
			expect(retain).not.toHaveBeenCalled();
			expect(fs.existsSync(target)).toBe(false);
		}
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const first = openNamespace(parent, binding);
		expect(first.reserve(1)).toBe(0);
		first.close();
		const counter = path.join(parent.dir, "artifacts-v2", "control", "next-id");
		const damaged = Buffer.from(await Bun.file(counter).arrayBuffer());
		damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 0xff, damaged.length - 1);
		await Bun.write(counter, damaged);
		parent.close();
		const reopened = openStore(parent.dir);
		const retain = vi.spyOn(reopened, "retainExistingSubtree");
		expect(() => openArtifactNamespace(reopened, binding)).toThrow();
		expect(retain).not.toHaveBeenCalled();
		expect(Buffer.from(await Bun.file(counter).arrayBuffer())).toEqual(damaged);
	});

	it("does not reuse reserved ranges after GC removes every payload entry", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const first = openNamespace(parent, binding);
		expect(first.reserve(3)).toBe(0);
		const payload = path.join(parent.dir, "artifacts-v2", "payload");
		await Bun.write(path.join(payload, "0.bash.log"), "payload");
		first.close();
		for (const entry of fs.readdirSync(payload))
			fs.rmSync(path.join(payload, entry), { recursive: true, force: true });
		expect(fs.readdirSync(payload)).toEqual([]);
		const resumed = openNamespace(openStore(parent.dir), binding);
		expect(resumed.reserve(2)).toBe(3);
	});

	it.serial("skips unrelated receipt recovery only for issued counter exchanges", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const namespace = openNamespace(parent, binding);
		const control = path.resolve(binding.control.canonicalPath);
		const receipt = path.join(control, ".gjc-replace-cleanup-unrelated");
		await Bun.write(receipt, "peer", { mode: 0o600 });
		const before = fs.statSync(receipt, { bigint: true });
		const open = vi.spyOn(fs, "opendirSync");
		const list = vi.spyOn(fs, "readdirSync");
		const reap = vi.spyOn(fsp, "readdir");
		const controlScans = () =>
			[...open.mock.calls, ...list.mock.calls, ...reap.mock.calls]
				.map(([target]) => path.resolve(String(target)))
				.filter(target => target === control || target.startsWith(`${control}${path.sep}`));
		expect(namespace.reserve(1)).toBe(0);
		expect(controlScans()).toEqual([]);
		expect(namespace.reserve(1)).toBe(1);
		expect(controlScans()).toEqual([]);
		expect(fs.statSync(receipt, { bigint: true }).ino).toBe(before.ino);
		expect(await Bun.file(receipt).text()).toBe("peer");

		const retained = parent.retainExistingSubtree("artifacts-v2/control", binding.control);
		stores.push(retained);
		expect(() => retained.publishNoReplaceSync("probe", Buffer.from("probe"))).toThrow(
			"managed_replace_cleanup_receipt_invalid",
		);
		expect(open).toHaveBeenCalledWith(control);
		expect(reap).not.toHaveBeenCalledWith(control);
		expect(await Bun.file(path.join(control, "probe")).exists()).toBe(false);
		const current = retained.readExpectedBounded("next-id", 128);
		if (!current) throw new Error("Missing reserved counter");
		expect(() => retained.replaceExpected("next-id", current.bytes, current, "artifact-id-control")).toThrow(
			"managed_replace_cleanup_receipt_invalid",
		);
		expect(namespace.reserve(1)).toBe(2);
	});

	it("refuses insecure permissions and a read-only parent without repair, then resumes normally", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const readOnlyRoot = managedDirectoryRoot(parent.dir);
		const reader = new ManagedSessionDescendantStore(
			readOnlyRoot,
			parent.dir,
			undefined,
			undefined,
			undefined,
			readOnlyRoot,
			"read-only",
		);
		stores.push(reader);
		expect(() => openArtifactNamespace(reader, binding)).toThrow();
		let expected = 0;
		const first = openNamespace(parent, binding);
		expect(first.reserve(1)).toBe(expected++);
		first.close();
		for (const [relative, insecure] of [
			["", 0o755],
			["artifacts-v2", 0o755],
			["artifacts-v2/payload", 0o755],
			["artifacts-v2/control", 0o755],
			["artifact-generation", 0o666],
			["artifacts-v2/generation", 0o666],
			["artifacts-v2/control/next-id", 0o644],
		] as const) {
			const target = relative ? path.join(parent.dir, relative) : parent.dir;
			const original = fs.statSync(target).mode & 0o777;
			const active = openNamespace(parent, binding);
			fs.chmodSync(target, insecure);
			expect(() => active.reserve(1)).toThrow();
			active.close();
			expect(() => openArtifactNamespace(parent, binding)).toThrow();
			expect(fs.statSync(target).mode & 0o777).toBe(insecure);
			fs.chmodSync(target, original);
			const resumed = openNamespace(parent, binding);
			expect(resumed.reserve(1)).toBe(expected++);
			resumed.close();
		}
	});
});

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("path-backed artifact namespace", () => {
	it("refuses issuance before leaving an owner fence on an unpinned backend", async () => {
		const previous = ManagedSessionStorageTestHooks.forcePathBacked;
		try {
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			const parent = openStore();
			await expect(createArtifactNamespace(parent)).rejects.toThrow("artifact_namespace_requires_retained_owner");
			expect(fs.readdirSync(parent.dir)).toEqual([]);
		} finally {
			if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
			else ManagedSessionStorageTestHooks.forcePathBacked = previous;
		}
	});
});
