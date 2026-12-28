import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import { type ArtifactNamespaceBinding, createArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const managers: ArtifactManager[] = [];

function openStore(directory?: string): ManagedSessionDescendantStore {
	if (!directory) {
		directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-reservation-manager-"));
		roots.push(directory);
	}
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory), directory);
	stores.push(store);
	return store;
}

function openManager(parent: ManagedSessionDescendantStore, binding: ArtifactNamespaceBinding): ArtifactManager {
	const manager = ArtifactManager.openNamespaceManager(parent, binding);
	managers.push(manager);
	return manager;
}

function payloadDirectory(binding: ArtifactNamespaceBinding): string {
	return binding.payload.canonicalPath;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const manager of managers.splice(0).reverse()) manager.close();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("namespace-backed ArtifactManager", () => {
	it("reserves IDs through the validated counter without claims, scans, or exposed payload store", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);

		expect(manager.getManagedStore()).toBeUndefined();
		expect(manager.allocateId()).toBe(0);
		expect(await manager.allocatePath("bash")).toEqual({ id: "1" });
		expect(await manager.save("hello", "read")).toBe("2");
		expect(await manager.readRange("2")).toBe("hello");
		expect(await manager.exists("0")).toBe(false);
		expect(await manager.exists("1")).toBe(false);
		expect(fs.readdirSync(payload)).toEqual(["2.read.log"]);
		expect(fs.readdirSync(payload).some(name => name.startsWith(".artifact-id-"))).toBe(false);
	});

	it("keeps two managers on one namespace non-overlapping, including concurrent writes", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const first = openManager(parent, binding);
		const second = openManager(parent, binding);
		const payload = payloadDirectory(binding);

		const [firstId, secondId] = await Promise.all([
			first.save("from-first", "bash"),
			second.save("from-second", "read"),
		]);
		expect(new Set([firstId, secondId]).size).toBe(2);
		expect([firstId, secondId].sort()).toEqual(["0", "1"]);
		expect(await first.readRange(firstId!)).toBe("from-first");
		expect(await second.readRange(firstId!)).toBe("from-first");
		expect(second.allocateId()).toBe(2);
		expect((await first.allocatePath("bash")).id).toBe("3");
		expect(fs.readdirSync(payload).some(name => name.startsWith(".artifact-id-"))).toBe(false);
	});

	it("continues past reserved gaps and legacy-looking payload names after reopen and GC", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const first = openManager(parent, binding);
		const payload = payloadDirectory(binding);

		expect(first.allocateId()).toBe(0);
		expect(await first.save("one", "bash")).toBe("1");
		expect((await first.allocatePath("read")).id).toBe("2");
		first.close();

		for (const entry of fs.readdirSync(payload))
			fs.rmSync(path.join(payload, entry), { recursive: true, force: true });
		fs.writeFileSync(path.join(payload, "99.bash.log"), "legacy-looking", { mode: 0o600 });
		parent.close();

		const resumed = openManager(openStore(parent.dir), binding);
		expect(await resumed.save("two", "bash")).toBe("3");
		expect(await resumed.readRange("3")).toBe("two");
		expect(await resumed.exists("0")).toBe(false);
		expect(await resumed.exists("1")).toBe(false);
		expect(await resumed.exists("2")).toBe(false);
		expect(fs.readFileSync(path.join(payload, "99.bash.log"), "utf8")).toBe("legacy-looking");
	});

	it("does not retry or rewind when the namespace reservation fails", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);

		const replace = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpected")
			.mockImplementationOnce(() => {
				throw new Error("injected_counter_failure");
			});
		expect(() => manager.allocateId()).toThrow("injected_counter_failure");
		expect(replace).toHaveBeenCalledTimes(1);
		replace.mockRestore();
		expect(manager.allocateId()).toBe(0);
	});

	it("does not rewind after failed publication or staged rollback", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);

		const publish = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "publishNoReplace")
			.mockRejectedValueOnce(new Error("injected_failure"));
		await expect(manager.save("failed", "bash")).rejects.toThrow("injected_failure");
		publish.mockRestore();
		expect(await manager.save("next", "bash")).toBe("1");

		const staged = await manager.createAttemptStaging("candidate");
		await staged.save("candidate-body", "read");
		const mapping = await manager.commitAttemptStaging(staged, "candidate");
		expect(mapping.get("0")).toBe("2");
		expect(await manager.readRange("2")).toBe("candidate-body");

		await manager.rollbackLastAttemptCommit(staged);
		expect(await manager.exists("2")).toBe(false);
		expect(await manager.save("after-rollback", "bash")).toBe("3");
	});

	it("does not reserve for zero-ID staging and reserves one contiguous block for multi-ID staging", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);

		const empty = await manager.createAttemptStaging("empty");
		expect((await manager.commitAttemptStaging(empty, "empty")).size).toBe(0);

		const named = await manager.createAttemptStaging("named");
		await named.replaceNamed("worker.md", "worker");
		expect((await manager.commitAttemptStaging(named, "named")).size).toBe(0);
		expect(fs.readFileSync(path.join(payload, "worker.md"), "utf8")).toBe("worker");
		expect(manager.allocateId()).toBe(0);

		const multi = await manager.createAttemptStaging("multi");
		await multi.save("one", "bash");
		await multi.save("two", "read");
		const replace = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpected");
		const mapping = await manager.commitAttemptStaging(multi, "multi");
		expect(replace).toHaveBeenCalledTimes(1);
		replace.mockRestore();

		expect(mapping.get("0")).toBe("1");
		expect(mapping.get("1")).toBe("2");
		expect(await manager.readRange("1")).toBe("one");
		expect(await manager.readRange("2")).toBe("two");
		expect(await manager.exists("0")).toBe(false);
		expect(fs.readdirSync(payload).some(name => name.startsWith(".artifact-id-"))).toBe(false);
		expect(manager.allocateId()).toBe(3);
	});

	it("refuses named numeric or claim publications and shows one tool type per allocated ID", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);

		for (const filename of ["0.bash.log", "0", "-0.bash.log", ".artifact-id", ".artifact-id-0"]) {
			await expect(manager.publishNamedNoReplace(filename, Buffer.from("x"))).rejects.toThrow(
				"artifact_namespace_reserved_name",
			);
			await expect(manager.replaceNamed(filename, "x")).rejects.toThrow("artifact_namespace_reserved_name");
			await expect(manager.replaceNamedBytes(filename, Buffer.from("x"))).rejects.toThrow(
				"artifact_namespace_reserved_name",
			);
		}
		await expect(
			manager.publishManagedOutputGeneration("0.bash.log", "worker", new Uint8Array(), new Uint8Array()),
		).rejects.toThrow("artifact_namespace_reserved_name");
		await expect(
			manager.publishManagedOutputGeneration("worker.json", "0.output", new Uint8Array(), new Uint8Array()),
		).rejects.toThrow("artifact_namespace_reserved_name");
		expect(fs.readdirSync(payload)).toEqual([]);

		await manager.replaceNamed("worker.md", "worker");
		expect(fs.readFileSync(path.join(payload, "worker.md"), "utf8")).toBe("worker");
		expect(manager.allocateId()).toBe(0);

		const { id } = await manager.allocatePath("bash");
		expect(id).toBe("1");
		manager.publishAllocatedSync(id, "bash", Buffer.from("one"));
		expect(() => manager.publishAllocatedSync(id, "read", Buffer.from("two"))).toThrow(
			"artifact_id_tool_type_conflict",
		);
		expect(await manager.readRange(id)).toBe("one");

		const savedId = await manager.save("saved", "bash");
		expect(savedId).toBe("2");
		expect(() => manager.publishAllocatedSync(savedId, "read", Buffer.from("two"))).toThrow(
			"artifact_id_tool_type_conflict",
		);
		expect(await manager.readRange(savedId)).toBe("saved");
	});

	it("rejects operations after close and resumes from the committed counter", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const first = openManager(parent, binding);

		expect(await first.save("first", "bash")).toBe("0");
		first.close();
		first.close();
		expect(() => first.allocateId()).toThrow("artifact_namespace_closed");
		await expect(first.save("closed", "bash")).rejects.toThrow("artifact_namespace_closed");
		await expect(first.allocatePath("bash")).rejects.toThrow("artifact_namespace_closed");
		await expect(first.readRange("0")).rejects.toThrow("artifact_namespace_closed");
		expect(first.getManagedStore()).toBeUndefined();
		parent.close();

		const resumed = openManager(openStore(parent.dir), binding);
		expect(await resumed.readRange("0")).toBe("first");
		expect(resumed.allocateId()).toBe(1);
	});

	it("rejects owner and namespace generation replacement without consuming IDs", async () => {
		for (const relative of ["artifact-generation", path.join("artifacts-v2", "generation")]) {
			const parent = openStore();
			const binding = await createArtifactNamespace(parent);
			const manager = openManager(parent, binding);
			const marker = path.join(parent.dir, relative);
			const original = await Bun.file(marker).bytes();
			await Bun.write(marker, "00000000-0000-0000-0000-000000000000");
			const retain = vi.spyOn(parent, "retainExistingSubtree");

			await expect(manager.save("blocked", "bash")).rejects.toThrow("artifact_namespace_mismatch");
			await expect(manager.allocatePath("bash")).rejects.toThrow("artifact_namespace_mismatch");
			expect(() => manager.allocateId()).toThrow("artifact_namespace_mismatch");
			expect(retain).not.toHaveBeenCalled();
			await Bun.write(marker, original);
			expect(manager.allocateId()).toBe(0);
		}

		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		expect(await manager.save("original", "bash")).toBe("0");

		const payload = payloadDirectory(binding);
		const displacedPayload = `${payload}.original`;
		fs.renameSync(payload, displacedPayload);
		fs.mkdirSync(payload, { mode: 0o700 });
		await expect(manager.save("blocked-payload", "bash")).rejects.toThrow();
		expect(fs.readdirSync(payload)).toEqual([]);
		fs.rmdirSync(payload);
		fs.renameSync(displacedPayload, payload);
		expect(await manager.save("restored-payload", "bash")).toBe("1");

		const control = path.join(parent.dir, "artifacts-v2", "control");
		const displacedControl = `${control}.original`;
		fs.renameSync(control, displacedControl);
		fs.mkdirSync(control, { mode: 0o700 });
		await expect(manager.save("blocked-control", "bash")).rejects.toThrow();
		expect(fs.readdirSync(control)).toEqual([]);
		fs.rmdirSync(control);
		fs.renameSync(displacedControl, control);
		expect(await manager.save("restored-control", "bash")).toBe("2");
	});

	it("refuses unauthorized bindings and closes retained payload after a failed factory open", async () => {
		const parent = openStore();
		const other = openStore();
		const binding = await createArtifactNamespace(parent);
		expect(() => ArtifactManager.openNamespaceManager(other, binding)).toThrow("artifact_namespace_mismatch");
		expect(fs.readdirSync(other.dir)).toEqual([]);

		const marker = path.join(parent.dir, "artifact-generation");
		const original = Buffer.from(await Bun.file(marker).bytes());
		await Bun.write(marker, "00000000-0000-0000-0000-000000000000");
		const blockedRetain = vi.spyOn(parent, "retainExistingSubtree");
		expect(() => ArtifactManager.openNamespaceManager(parent, binding)).toThrow("artifact_namespace_mismatch");
		expect(blockedRetain).not.toHaveBeenCalled();
		blockedRetain.mockRestore();
		await Bun.write(marker, original);

		const originalRetain = parent.retainExistingSubtree.bind(parent);
		let mutateAfterRetain = true;
		const retain = vi.spyOn(parent, "retainExistingSubtree").mockImplementation((relativePath, child) => {
			if (mutateAfterRetain) {
				mutateAfterRetain = false;
				fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
			}
			return originalRetain(relativePath, child);
		});
		expect(() => ArtifactManager.openNamespaceManager(parent, binding)).toThrow("artifact_namespace_mismatch");
		retain.mockRestore();
		expect(fs.readdirSync(payloadDirectory(binding))).toEqual([]);
		await Bun.write(marker, original);

		const manager = openManager(parent, binding);
		expect(manager.allocateId()).toBe(0);
	});

	it("ignores namespace reservation options on the public constructor", async () => {
		const store = openStore();
		fs.writeFileSync(path.join(store.dir, "5.bash.log"), "existing", { mode: 0o600 });
		let reserveCalls = 0;
		const fake = {
			assertValid: () => {},
			reserve: () => {
				reserveCalls++;
				return 42;
			},
			close: () => {},
		};
		const options = { namespaceReservation: fake } as unknown as ConstructorParameters<typeof ArtifactManager>[1];
		const manager = new ArtifactManager(store, options);

		expect(manager.getManagedStore()).toBe(store);
		expect(await manager.save("new", "bash")).toBe("6");
		expect(reserveCalls).toBe(0);
		expect(fs.existsSync(path.join(store.dir, "42.bash.log"))).toBe(false);
	});
});
