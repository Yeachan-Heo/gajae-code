import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactProtocolHandler } from "../src/internal-urls/artifact-protocol";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { ArtifactManager } from "../src/session/artifacts";
import { type ArtifactNamespaceBinding, createArtifactNamespace } from "../src/session/internal/artifact-namespace";
import {
	ManagedSessionDescendantStore,
	ManagedTreeMoveOutcomeError,
	managedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";
import type { ToolSession } from "../src/tools";
import { artifactReadContext } from "../src/tools/artifact-read-context";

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

function namespaceReadSession(
	manager: ArtifactManager,
	isArtifactManagerAuthorized?: (candidate: ArtifactManager) => boolean,
): ToolSession {
	return {
		cwd: manager.dir,
		hasUI: false,
		hasEditTool: false,
		getArtifactsDir: () => manager.dir,
		getAuthorizedArtifactsDirs: () => [],
		getArtifactManager: () => manager,
		...(isArtifactManagerAuthorized ? { isArtifactManagerAuthorized } : {}),
	} as unknown as ToolSession;
}

async function resolveNamespaceArtifact(session: ToolSession, url: string) {
	const authority = artifactReadContext(session);
	const resource = await new ArtifactProtocolHandler().resolve(parseInternalUrl(url), authority.context);
	return { authority, resource };
}

async function discardStaging(staged: ArtifactManager): Promise<void> {
	try {
		await staged.discardAttemptStaging();
	} catch (error) {
		if (!(error instanceof Error && error.message === "cleanup_pending")) throw error;
	}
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
		const originalClose = ManagedSessionDescendantStore.prototype.close;
		const closedCounts = new Map<ManagedSessionDescendantStore, number>();
		const closeSpy = vi.spyOn(ManagedSessionDescendantStore.prototype, "close").mockImplementation(function (
			this: ManagedSessionDescendantStore,
		) {
			closedCounts.set(this, (closedCounts.get(this) ?? 0) + 1);
			return originalClose.call(this);
		});
		let retainedPayload: ManagedSessionDescendantStore | undefined;
		let mutateAfterRetain = true;
		const retain = vi.spyOn(parent, "retainExistingSubtree").mockImplementation((relativePath, child) => {
			if (mutateAfterRetain) {
				mutateAfterRetain = false;
				fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
			}
			const retained = originalRetain(relativePath, child);
			if (relativePath.endsWith("payload")) retainedPayload = retained;
			return retained;
		});
		expect(() => ArtifactManager.openNamespaceManager(parent, binding)).toThrow("artifact_namespace_mismatch");
		retain.mockRestore();
		closeSpy.mockRestore();
		expect(retainedPayload).toBeDefined();
		expect(closedCounts.get(retainedPayload!)).toBe(1);
		expect(closedCounts.get(parent) ?? 0).toBe(0);
		expect(fs.readdirSync(payloadDirectory(binding))).toEqual([]);
		await Bun.write(marker, original);
		expect(() => parent.assertArtifactNamespaceOwner()).not.toThrow();

		const manager = openManager(parent, binding);
		expect(manager.allocateId()).toBe(0);
	});

	it("consumes a one-time publication right and reserves receipt deletion for rollback", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);

		const { id } = await manager.allocatePath("bash");
		manager.publishAllocatedSync(id, "bash", Buffer.from("first"));
		expect(await manager.removeNamedBestEffort(`${id}.bash.log`)).toBe(false);
		expect(fs.readFileSync(path.join(payload, `${id}.bash.log`), "utf8")).toBe("first");
		fs.unlinkSync(path.join(payload, `${id}.bash.log`));
		expect(() => manager.publishAllocatedSync(id, "bash", Buffer.from("second"))).toThrow(
			"artifact_publish_right_consumed",
		);

		const savedId = await manager.save("saved", "bash");
		expect(await manager.removeNamedBestEffort(`${savedId}.bash.log`)).toBe(false);
		fs.unlinkSync(path.join(payload, `${savedId}.bash.log`));
		expect(() => manager.publishAllocatedSync(savedId, "bash", Buffer.from("second"))).toThrow(
			"artifact_publish_right_consumed",
		);

		const staged = await manager.createAttemptStaging("publish-right");
		const stagedId = (await staged.allocatePath("read")).id;
		staged.publishAllocatedSync(stagedId, "read", Buffer.from("one"));
		fs.unlinkSync(path.join(staged.dir, `${stagedId}.read.log`));
		expect(() => staged.publishAllocatedSync(stagedId, "read", Buffer.from("two"))).toThrow(
			"artifact_publish_right_consumed",
		);
		const stagedSaved = await staged.save("staged-save", "bash");
		fs.unlinkSync(path.join(staged.dir, `${stagedSaved}.bash.log`));
		expect(() => staged.publishAllocatedSync(stagedSaved, "bash", Buffer.from("two"))).toThrow(
			"artifact_publish_right_consumed",
		);
		await discardStaging(staged);
	});

	it.serial("never lends publication or public deletion authority to internal reservations", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const staged = await manager.createAttemptStaging("internal");
		try {
			for (const owner of [manager, staged]) {
				const prototype = ManagedSessionDescendantStore.prototype;
				const publish = prototype.publishNoReplace;
				let observed = false;
				const hook = vi.spyOn(prototype, "publishNoReplace").mockImplementation(function (
					this: ManagedSessionDescendantStore,
					...args: Parameters<typeof publish>
				) {
					if (args[0] === "0.evicted.log") {
						expect(owner.getAllocatedIds()).toEqual(["0"]);
						expect(() => owner.publishAllocatedSync("0", "evicted", Buffer.from("foreign"))).toThrow(
							"artifact_publish_right_consumed",
						);
						observed = true;
					}
					return publish.apply(this, args);
				});
				const allocate = vi.spyOn(owner, "allocatePath");
				const result = await owner.publishExactText("internal");
				expect(allocate).not.toHaveBeenCalled();
				allocate.mockRestore();
				hook.mockRestore();
				expect(observed).toBe(true);
				if (result.outcome !== "saved") throw new Error("expected internal publication");
				expect(await Reflect.apply(owner.removeNamedBestEffort, owner, ["0.evicted.log", null])).toBe(false);
				expect(await owner.readRange("0")).toBe("internal");
				expect(await result.rollback()).toBe(true);
				let attempted = false;
				const id = await owner.save("original", "bash", {
					get maxBytes() {
						attempted = true;
						expect(() => owner.publishAllocatedSync("1", "read", Buffer.from("other"))).toThrow(
							"artifact_publish_right_consumed",
						);
						return 100;
					},
				});
				expect(attempted).toBe(true);
				expect(await owner.readRange(id)).toBe("original");
			}
		} finally {
			await discardStaging(staged);
		}
	});

	it("does not coerce names or consult caller identity getters in a namespace", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const staged = await manager.createAttemptStaging("coercion");
		try {
			for (const owner of [manager, staged]) {
				const prefix = ["worker"];
				const pending = Reflect.apply(owner.publishManagedOutputGeneration, owner, [
					"worker.json",
					prefix,
					Buffer.from("out"),
					Buffer.from("{}"),
				]);
				prefix[0] = "0";
				await expect(pending).rejects.toThrow("Unsafe managed output generation");
				expect(await owner.exists("0")).toBe(false);
				await owner.replaceNamed("note", "owned");
				let read = false;
				const content = Object.defineProperty([0], "0", {
					get() {
						read = true;
						fs.unlinkSync(path.join(parent.dir, "artifact-generation"));
						return 1;
					},
				});
				await expect(Reflect.apply(owner.replaceNamed, owner, ["note", content])).rejects.toThrow(
					"Unsafe named artifact",
				);
				expect(read).toBe(false);
				const bytes = Buffer.from("original");
				const writing = owner.replaceNamedBytes("bytes", bytes);
				bytes.fill(0);
				await writing;
				expect(await Bun.file(path.join(owner.dir, "bytes")).text()).toBe("original");
				const identity = {
					get dev() {
						read = true;
						throw new Error("foreign identity");
					},
				};
				expect(await Reflect.apply(owner.removeNamedBestEffort, owner, ["note", identity])).toBe(false);
				expect(read).toBe(false);
				expect(await Bun.file(path.join(owner.dir, "note")).text()).toBe("owned");
			}
		} finally {
			await discardStaging(staged);
		}
	});

	it("isolates the returned mapping from delayed callback mutations", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const staged = await manager.createAttemptStaging("map");
		await staged.save("published", "bash");
		const changed = Promise.withResolvers<void>();
		const mapping = await manager.commitAttemptStaging(staged, "map", {
			beforePublish(ids) {
				queueMicrotask(() =>
					queueMicrotask(() => {
						Map.prototype.set.call(ids, "0", "999");
						changed.resolve();
					}),
				);
			},
		});
		await changed.promise;
		expect(mapping.get("0")).toBe("0");
		expect(await manager.readRange("0")).toBe("published");
		expect(await manager.exists("999")).toBe(false);
		manager.finalizeLastAttemptCommit(staged);
	});

	it("reserves using private issuance history rather than caller-replaced accessors", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const staged = await manager.createAttemptStaging("history");
		await staged.save("first", "bash");
		await staged.save("second", "read");
		const access = vi.spyOn(staged, "getAllocatedIds").mockReturnValue(["0"]);
		const mapping = await manager.commitAttemptStaging(staged, "history");
		expect(access).not.toHaveBeenCalled();
		expect([...mapping]).toEqual([
			["0", "0"],
			["1", "1"],
		]);
		expect(await manager.readRange("1")).toBe("second");
		manager.finalizeLastAttemptCommit(staged);
		expect(manager.allocateId()).toBe(2);
	});

	it.serial("does not recreate a missing staging tree after issuance", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const proto = ManagedSessionDescendantStore.prototype;
		const move = proto.moveTreeAtomicNoReplaceAsync;
		const issued = path.join(manager.dir, ".staging", "issued");
		vi.spyOn(proto, "moveTreeAtomicNoReplaceAsync").mockImplementationOnce(async function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof move>
		) {
			const receipt = await move.apply(this, args);
			fs.renameSync(issued, `${issued}.moved`);
			return receipt;
		});
		await expect(manager.createAttemptStaging("issued")).rejects.toThrow();
		expect(fs.existsSync(issued)).toBe(false);
		expect(fs.existsSync(`${issued}.moved`)).toBe(true);
	});

	it("releases revoked children without deleting data and rejects nested staging", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const staged = await manager.createAttemptStaging("revoked");
		await expect(staged.createAttemptStaging("nested")).rejects.toThrow("artifact_nested_staging_unsupported");
		await staged.save("retained", "bash");
		fs.unlinkSync(path.join(parent.dir, "artifact-generation"));
		await expect(staged.discardAttemptStaging()).rejects.toThrow();
		staged.close();
		await expect(staged.save("later", "bash")).rejects.toThrow("artifact_attempt_retired");
		manager.close();
		expect(await Bun.file(path.join(staged.dir, "0.bash.log")).text()).toBe("retained");
	});

	it.serial("does not retire issuance evidence under a revoked generation", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const proto = ManagedSessionDescendantStore.prototype;
		const removal = vi.spyOn(proto, "removeTreeExpected");
		vi.spyOn(proto, "moveTreeAtomicNoReplaceAsync").mockImplementationOnce(async () => {
			fs.unlinkSync(path.join(parent.dir, "artifact-generation"));
			throw new ManagedTreeMoveOutcomeError("refused", true);
		});
		await expect(manager.createAttemptStaging("revoked")).rejects.toThrow("issuance and cleanup failed");
		expect(removal).not.toHaveBeenCalled();
		expect(fs.readdirSync(path.join(manager.dir, ".staging"))).toEqual([expect.stringMatching(/^\.issuing-/)]);
	});

	it("keeps the parent open throughout multi-file rollback", async () => {
		const parent = openStore();
		const manager = openManager(parent, await createArtifactNamespace(parent));
		const staged = await manager.createAttemptStaging("settle");
		await staged.save("one", "bash");
		await staged.save("two", "bash");
		await manager.commitAttemptStaging(staged, "settle");
		const undo = manager.rollbackLastAttemptCommit(staged);
		expect(() => manager.close()).toThrow("artifact_namespace_staging_active");
		await undo;
		expect(await manager.exists("0")).toBe(false);
		expect(await manager.exists("1")).toBe(false);
		manager.close();
	});

	it("blocks stale-generation public deletion and publishExactText rollback", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);
		const marker = path.join(parent.dir, "artifact-generation");
		const original = Buffer.from(await Bun.file(marker).bytes());

		await manager.replaceNamed("named.md", "named");
		await manager.save("saved", "bash");
		const outcome = await manager.publishExactText("evicted-body");
		if (outcome.outcome !== "saved") throw new Error(`expected saved outcome, got ${outcome.outcome}`);
		const evicted = path.join(payload, `${outcome.handle.artifactId}.evicted.log`);

		fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
		expect(await manager.removeNamedBestEffort("named.md")).toBe(false);
		expect(fs.readFileSync(path.join(payload, "named.md"), "utf8")).toBe("named");
		expect(await outcome.rollback()).toBe(false);
		expect(fs.readFileSync(evicted, "utf8")).toBe("evicted-body");

		fs.writeFileSync(marker, original);
		expect(await outcome.rollback()).toBe(true);
		expect(fs.existsSync(evicted)).toBe(false);
		expect(await manager.removeNamedBestEffort("named.md")).toBe(true);
	});

	it("rechecks the full binding before stale-generation rollback", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);
		const marker = path.join(parent.dir, "artifact-generation");
		const original = Buffer.from(await Bun.file(marker).bytes());

		const staged = await manager.createAttemptStaging("rollback-generation");
		await staged.save("body", "bash");
		const mapping = await manager.commitAttemptStaging(staged, "rollback-generation");
		const mapped = mapping.get("0");
		if (!mapped) throw new Error("missing mapped artifact id");
		const filename = `${mapped}.bash.log`;
		fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
		await expect(manager.rollbackLastAttemptCommit(staged)).rejects.toThrow("artifact_namespace_mismatch");
		expect(fs.readFileSync(path.join(payload, filename), "utf8")).toBe("body");

		fs.writeFileSync(marker, original);
		await manager.rollbackLastAttemptCommit(staged);
		expect(fs.existsSync(path.join(payload, filename))).toBe(false);
	});

	it("rechecks control binding after allocatePath and before synchronous publication", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);

		const { id } = await manager.allocatePath("bash");
		const control = path.join(parent.dir, "artifacts-v2", "control");
		const displaced = `${control}.original`;
		fs.renameSync(control, displaced);
		fs.mkdirSync(control, { mode: 0o700 });
		expect(() => manager.publishAllocatedSync(id, "bash", Buffer.from("blocked"))).toThrow();
		expect(fs.readdirSync(payload)).toEqual([]);
		fs.rmdirSync(control);
		fs.renameSync(displaced, control);
		manager.publishAllocatedSync(id, "bash", Buffer.from("published"));
		expect(await manager.readRange(id)).toBe("published");
	});

	it("rechecks the namespace after awaits in named and generation writes", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);
		const marker = path.join(parent.dir, "artifact-generation");
		const original = Buffer.from(await Bun.file(marker).bytes());
		const disrupt = (): void => fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
		const restore = (): void => fs.writeFileSync(marker, original);

		const replace = manager.replaceNamed("blocked.md", "blocked");
		disrupt();
		await expect(replace).rejects.toThrow("artifact_namespace_mismatch");
		expect(fs.existsSync(path.join(payload, "blocked.md"))).toBe(false);
		restore();

		const replaceBytes = manager.replaceNamedBytes("blocked-bytes.md", Buffer.from("blocked"));
		disrupt();
		await expect(replaceBytes).rejects.toThrow("artifact_namespace_mismatch");
		expect(fs.existsSync(path.join(payload, "blocked-bytes.md"))).toBe(false);
		restore();

		const named = manager.publishNamedNoReplace("blocked-named.md", Buffer.from("blocked"));
		disrupt();
		await expect(named).rejects.toThrow("artifact_namespace_mismatch");
		expect(fs.existsSync(path.join(payload, "blocked-named.md"))).toBe(false);
		restore();

		const generation = manager.publishManagedOutputGeneration(
			"selector.json",
			"worker",
			Buffer.from("payload"),
			Buffer.from("{}"),
		);
		disrupt();
		await expect(generation).rejects.toThrow("artifact_namespace_mismatch");
		expect(fs.readdirSync(payload)).toEqual([]);
		restore();

		const saving = manager.save("blocked-save", "bash");
		disrupt();
		await expect(saving).rejects.toThrow("artifact_namespace_mismatch");
		restore();

		const allocating = manager.allocatePath("bash");
		disrupt();
		await expect(allocating).rejects.toThrow("artifact_namespace_mismatch");
		restore();
		expect(fs.readdirSync(payload)).toEqual([]);
	});

	it("rechecks a mapping-only staging commit after beforePublish", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);
		const marker = path.join(parent.dir, "artifact-generation");
		const original = Buffer.from(await Bun.file(marker).bytes());

		const staged = await manager.createAttemptStaging("mapping-only");
		const allocated = await staged.allocatePath("read");
		expect(allocated.id).toBe("0");
		expect(fs.readdirSync(payload)).toEqual([".staging"]);
		await expect(
			manager.commitAttemptStaging(staged, "mapping-only", {
				beforePublish: () => {
					fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
				},
			}),
		).rejects.toThrow("artifact_namespace_mismatch");
		expect(fs.readdirSync(payload)).toEqual([".staging"]);
		fs.writeFileSync(marker, original);

		const control = path.join(parent.dir, "artifacts-v2", "control");
		const displaced = `${control}.original`;
		await expect(
			manager.commitAttemptStaging(staged, "mapping-only", {
				beforePublish: () => {
					fs.renameSync(control, displaced);
					fs.mkdirSync(control, { mode: 0o700 });
				},
			}),
		).rejects.toThrow();
		expect(fs.readdirSync(payload)).toEqual([".staging"]);
		fs.rmdirSync(control);
		fs.renameSync(displaced, control);
		await discardStaging(staged);
	});

	it("rejects reserved names in namespace staging before and during commit", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const payload = payloadDirectory(binding);
		const staged = await manager.createAttemptStaging("reserved-staging");

		for (const name of ["-0.bash.log", ".artifact-id"]) {
			await expect(staged.replaceNamed(name, "x")).rejects.toThrow("artifact_namespace_reserved_name");
			await expect(staged.replaceNamedBytes(name, Buffer.from("x"))).rejects.toThrow(
				"artifact_namespace_reserved_name",
			);
			await expect(staged.publishNamedNoReplace(name, Buffer.from("x"))).rejects.toThrow(
				"artifact_namespace_reserved_name",
			);
		}
		for (const name of ["-0.bash.log", ".artifact-id"]) {
			const file = path.join(staged.dir, name);
			fs.writeFileSync(file, "bypass", { mode: 0o600 });
			await expect(manager.commitAttemptStaging(staged, "reserved-staging")).rejects.toThrow(
				"artifact_namespace_reserved_name",
			);
			expect(fs.readdirSync(payload)).toEqual([".staging"]);
			expect(await Bun.file(file).text()).toBe("bypass");
			fs.unlinkSync(file);
		}
		await discardStaging(staged);
	});

	it("tracks staging lifetime and rechecks generation for child writes", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const marker = path.join(parent.dir, "artifact-generation");
		const original = Buffer.from(await Bun.file(marker).bytes());
		const staged = await manager.createAttemptStaging("lifetime");
		expect(staged.getManagedStore()).toBeUndefined();
		const id = await staged.save("candidate", "bash");

		fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
		await expect(staged.save("blocked", "bash")).rejects.toThrow("artifact_namespace_mismatch");
		await expect(staged.replaceNamed("blocked.md", "blocked")).rejects.toThrow("artifact_namespace_mismatch");
		expect(() => manager.close()).toThrow("artifact_namespace_staging_active");
		await expect(staged.discardAttemptStaging()).rejects.toThrow("artifact_namespace_mismatch");
		expect(fs.existsSync(staged.dir)).toBe(true);

		fs.writeFileSync(marker, original);
		expect(await staged.readRange(id)).toBe("candidate");
		await discardStaging(staged);
		manager.close();
		expect(() => manager.allocateId()).toThrow("artifact_namespace_closed");
	});

	it("refuses parent close while a staging issuance is pending", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const original = ManagedSessionDescendantStore.prototype.moveTreeAtomicNoReplaceAsync;
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let delayed = false;
		const move = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "moveTreeAtomicNoReplaceAsync")
			.mockImplementation(async function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof original>
			) {
				if (!delayed) {
					delayed = true;
					started.resolve();
					await gate.promise;
				}
				return original.apply(this, args);
			});
		const issuing = manager.createAttemptStaging("pending-issuance");
		try {
			await started.promise;
			expect(() => manager.close()).toThrow("artifact_namespace_staging_active");
			gate.resolve();
			const staged = await issuing;
			await discardStaging(staged);
			manager.close();
		} finally {
			gate.resolve();
			move.mockRestore();
		}
	});

	it("rechecks generation for delayed reads and stream pulls", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const marker = path.join(parent.dir, "artifact-generation");
		const original = Buffer.from(await Bun.file(marker).bytes());
		const id = await manager.save("payload", "read");
		const captured = await manager.captureManagedRead(id);
		if (!captured) throw new Error("missing captured artifact");
		await expect(
			manager.openReadStream(id, {
				get start() {
					fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
					return 0;
				},
			}),
		).rejects.toThrow("artifact_namespace_mismatch");
		fs.writeFileSync(marker, original);
		const stream = await manager.openReadStream(id);

		fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
		expect(() => captured.readRange()).toThrow("artifact_namespace_mismatch");
		const reader = stream.getReader();
		await expect(reader.read()).rejects.toThrow("artifact_namespace_mismatch");
		reader.releaseLock();
		fs.writeFileSync(marker, original);

		const pending = manager.readRange(id);
		fs.writeFileSync(marker, "00000000-0000-0000-0000-000000000000");
		await expect(pending).rejects.toThrow("artifact_namespace_mismatch");
		fs.writeFileSync(marker, original);
		expect(await manager.readRange(id)).toBe("payload");
	});

	it("requires explicit authorization for namespace URL reads, ranges, and untrusted SSH output", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const ordinaryId = await manager.save("abcREMOTEdef", "read");
		const sshId = await manager.save("abcREMOTEdef", "ssh");
		expect(manager.getManagedStore()).toBeUndefined();

		const missingAuthorization = namespaceReadSession(manager);
		await expect(
			resolveNamespaceArtifact(missingAuthorization, `artifact://${ordinaryId}?range=3-8`),
		).rejects.toThrow("Session artifact read is not authorized");

		const authorized = namespaceReadSession(manager, candidate => candidate === manager);
		const ordinary = await resolveNamespaceArtifact(authorized, `artifact://${ordinaryId}?range=3-8`);
		ordinary.authority.validate(ordinary.resource.sourcePath);
		expect(ordinary.resource.content).toBe("REMOTE");
		expect(ordinary.resource.untrusted).toBe(false);

		const ssh = await resolveNamespaceArtifact(authorized, `artifact://${sshId}?range=3-8`);
		ssh.authority.validate(ssh.resource.sourcePath);
		expect(ssh.resource.content).toBe("REMOTE");
		expect(ssh.resource.untrusted).toBe(true);
	});

	it("rejects final URL delivery after namespace close or issuance marker replacement", async () => {
		for (const revoked of ["close", "marker"] as const) {
			const parent = openStore();
			const binding = await createArtifactNamespace(parent);
			const manager = openManager(parent, binding);
			const id = await manager.save("payload", "read");
			const session = namespaceReadSession(manager, candidate => candidate === manager);
			const { authority, resource } = await resolveNamespaceArtifact(session, `artifact://${id}`);

			if (revoked === "close") manager.close();
			else fs.writeFileSync(path.join(parent.dir, "artifact-generation"), "00000000-0000-0000-0000-000000000000");

			expect(resource.content).toBe("payload");
			expect(() => authority.validate(resource.sourcePath)).toThrow(
				revoked === "close" ? "artifact_namespace_closed" : "artifact_namespace_mismatch",
			);
		}
	});

	it("rejects URL reads for an initially closed namespace instead of path fallback", async () => {
		const parent = openStore();
		const binding = await createArtifactNamespace(parent);
		const manager = openManager(parent, binding);
		const id = await manager.save("retained", "read");
		const payloadFile = path.join(payloadDirectory(binding), `${id}.read.log`);
		manager.close();
		expect(manager.getManagedStore()).toBeUndefined();
		expect(fs.readFileSync(payloadFile, "utf8")).toBe("retained");

		const session = namespaceReadSession(manager, candidate => candidate === manager);
		await expect(resolveNamespaceArtifact(session, `artifact://${id}`)).rejects.toThrow("artifact_namespace_closed");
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
