import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { ArtifactManager } from "../src/session/artifacts";
import {
	ManagedSessionDescendantStore,
	prepareManagedDirectoryRoot,
	publishManagedFileNoReplace,
} from "../src/session/internal/managed-session-storage";
import { expectedDirectoryRoot } from "./helpers/managed-directory-root";

interface ArtifactFixture {
	readonly root: string;
	readonly store: ManagedSessionDescendantStore;
	readonly manager: ArtifactManager;
}

const fixtureRoots: string[] = [];
const fixtureStores: ManagedSessionDescendantStore[] = [];

afterEach(() => {
	for (const store of fixtureStores.splice(0).reverse()) store.close();
	for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function makeArtifactFixture(): ArtifactFixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "exact-artifact-cleanup-"));
	fixtureRoots.push(root);
	const securityPolicy = process.platform === "win32" ? "windows-existing-verify-first" : "default";
	const rootAuthority = prepareManagedDirectoryRoot(root, securityPolicy);
	const store = new ManagedSessionDescendantStore(
		rootAuthority,
		root,
		undefined,
		securityPolicy,
		root,
		expectedDirectoryRoot(root),
	);
	fixtureStores.push(store);
	return { root, store, manager: new ArtifactManager(store) };
}

describe("exact managed artifact cleanup", () => {
	it("preserves the winner of an exact-text collision after ID allocation", async () => {
		const { root } = makeArtifactFixture();
		const manager = new ArtifactManager(path.join(root, "explicit"));
		const allocate = manager.allocatePath.bind(manager);
		let target = "";
		using _hook = vi.spyOn(manager, "allocatePath").mockImplementationOnce(async toolType => {
			const allocation = await allocate(toolType);
			if (!allocation.path) throw new Error("Expected a path-backed allocation");
			target = allocation.path;
			await Bun.write(target, "winner");
			return allocation;
		});
		expect(await manager.publishExactText("candidate")).toEqual({
			outcome: "failed",
			diagnostic: "destination_conflict",
		});
		expect(await Bun.file(target).text()).toBe("winner");
	});

	for (const replace of [false, true]) {
		const action = replace ? "preserves a same-byte replacement" : "removes the original";
		it(`exact-text verification failure ${action}`, async () => {
			const { root, manager, store } = makeArtifactFixture();
			let target = "";
			using _hook = vi.spyOn(store, "readExpected").mockImplementationOnce(filename => {
				target = path.join(root, filename);
				if (replace) {
					fs.renameSync(target, `${target}.original`);
					fs.copyFileSync(`${target}.original`, target);
				}
				return null;
			});
			expect(await manager.publishExactText("candidate")).toEqual({
				outcome: "failed",
				diagnostic: "artifact publication verification failed",
			});
			expect(target).toBe(path.join(root, "0.evicted.log"));
			if (replace) expect(await Bun.file(target).text()).toBe("candidate");
			else expect(fs.existsSync(target)).toBe(false);
		});
	}

	it.skipIf(process.platform === "win32")("refuses an extra source link before a receipted rename", async () => {
		const { root } = makeArtifactFixture();
		const destination = path.join(root, "destination.md");
		const alias = path.join(root, "alias");
		const rename = native.renameNoReplacePathAsync;
		let source = "";
		using _hook = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
			source = args[0];
			fs.linkSync(source, alias);
			return rename(...args);
		});
		const receipt = vi.fn();
		await expect(
			publishManagedFileNoReplace(destination, Buffer.from("payload"), undefined, undefined, "default", receipt),
		).rejects.toThrow("identity_mismatch");
		expect(receipt).not.toHaveBeenCalled();
		expect(fs.existsSync(destination)).toBe(false);
		expect(fs.statSync(source).ino).toBe(fs.statSync(alias).ino);
		expect(await Bun.file(alias).text()).toBe("payload");
	});

	for (const state of ["committed", "unknown"] as const) {
		it(`reports an unreceipted ${state} rename and compensates only prior receipts`, async () => {
			const { root } = makeArtifactFixture();
			const manager = new ArtifactManager(path.join(root, "explicit"));
			const attempt = await manager.createAttemptStaging("terminal");
			await attempt.replaceNamed("one.md", "one");
			await attempt.replaceNamed("two.md", "two");
			const rename = native.renameNoReplacePathAsync;
			const targets: string[] = [];
			const alias = path.join(root, "alias");
			const fault = new Error("native result lost");
			const remove = vi.spyOn(manager, "removeNamedBestEffort");
			const hook = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
				targets.push(args[1]);
				if (targets.length === 1) return rename(...args);
				if (state === "committed" && process.platform !== "win32") {
					// Simulate an alias appearing *after* the native source check. Exercise
					// the real commit and terminal identity failure without a second preflight.
					expect(args[3]?.nlink).toBe(1n);
					fs.linkSync(args[0], alias);
					return rename(args[0], args[1], args[2]);
				}
				const result = await rename(...args);
				if (state === "unknown") throw fault;
				// Windows can lose the terminal identity even when rename succeeded.
				return { ...result, identity: undefined };
			});
			try {
				const failure = await manager.commitAttemptStaging(attempt, "terminal").catch((error: unknown) => error);
				expect(targets).toHaveLength(2);
				const [first, current] = targets as [string, string];
				if (!(failure instanceof Error)) throw new Error("Expected publication failure");
				expect(failure.message).toContain(`${path.basename(current)}: ${state}`);
				expect(failure.message).toContain("reconciliation required");
				expect(failure.message).not.toContain(root);
				if (state === "unknown") expect(failure.cause).toBe(fault);
				else if (process.platform === "win32")
					expect(failure.cause).toMatchObject({ message: "managed_publish_identity_unavailable" });
				else
					expect(failure.cause).toMatchObject({ classification: "identity_mismatch", stagingCleanupSafe: false });
				expect(remove.mock.calls.map(([name]) => name)).toEqual([path.basename(first)]);
				expect(fs.existsSync(first)).toBe(false);
				expect(fs.existsSync(current)).toBe(true);
				if (state === "committed" && process.platform !== "win32")
					expect(fs.statSync(current).ino).toBe(fs.statSync(alias).ino);
			} finally {
				hook.mockRestore();
				remove.mockRestore();
			}
		});
	}

	for (const code of ["invalid_request", "atomic_unavailable"]) {
		it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
			`uses only the post-unlink generation for staged rollback on ${code}`,
			async () => {
				const { root } = makeArtifactFixture();
				const manager = new ArtifactManager(path.join(root, "explicit"));
				const attempt = await manager.createAttemptStaging("terminal");
				await attempt.replaceNamed("one.md", "one");
				await attempt.replaceNamed("two.md", "two");
				const publish = native.renameNoReplacePathAsync;
				const link = vi.spyOn(native, "linkNoReplacePathAsync");
				const receipt = vi.spyOn(native, "publishLinkedFileNoReplaceAsync");
				const targets: string[] = [];
				const hook = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
					targets.push(args[1]);
					if (targets.length === 1) return publish(...args);
					return {
						ok: false,
						code,
						reason: code,
						primitive: "renameat2_noreplace",
						mutationState: "not_committed",
						durabilityState: "not_attempted",
						phase: code === "invalid_request" ? "preflight" : "rename",
						diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
					};
				});
				try {
					await manager.commitAttemptStaging(attempt, "terminal");
					expect(targets).toHaveLength(2);
					expect(receipt).toHaveBeenCalledTimes(1);
					expect(link).not.toHaveBeenCalled();
					expect(fs.existsSync(receipt.mock.calls[0][0])).toBe(false);
					expect(fs.statSync(targets[1]).nlink).toBe(1);
					await manager.rollbackLastAttemptCommit(attempt);
					for (const target of targets) expect(fs.existsSync(target)).toBe(false);
					const ordinary = path.join(manager.dir, "ordinary.md");
					await publishManagedFileNoReplace(ordinary, Buffer.from("ordinary"));
					expect(link).not.toHaveBeenCalled();
					expect(receipt).toHaveBeenCalledTimes(2);
					expect(await Bun.file(ordinary).text()).toBe("ordinary");
					expect(fs.statSync(ordinary).nlink).toBe(1);
				} finally {
					hook.mockRestore();
					link.mockRestore();
					receipt.mockRestore();
				}
			},
		);
	}
	it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
		"compensates a linked file on a later collision without exchange or deleting the winner",
		async () => {
			const { root } = makeArtifactFixture();
			const manager = new ArtifactManager(path.join(root, "explicit"));
			const attempt = await manager.createAttemptStaging("terminal");
			await attempt.replaceNamed("one.md", "one");
			await attempt.replaceNamed("two.md", "two");
			const targets: string[] = [];
			const rename = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (_, target) => {
				targets.push(target);
				if (targets.length === 2) await Bun.write(target, "winner");
				return {
					ok: false,
					code: "invalid_request",
					reason: "invalid_request",
					primitive: "renameat2_noreplace",
					mutationState: "not_committed",
					durabilityState: "not_attempted",
					phase: "preflight",
					diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
				};
			});
			const unlink = native.exactUnlink;
			const remove = vi.spyOn(native, "exactUnlink").mockImplementation((name, expected) => {
				if (!expected.retirePublication) throw new Error("exchange unsupported");
				return unlink(name, expected);
			});
			try {
				await expect(manager.commitAttemptStaging(attempt, "terminal")).rejects.toThrow("destination_conflict");
				expect(targets).toHaveLength(2);
				expect(fs.existsSync(targets[0])).toBe(false);
				expect(await Bun.file(targets[1]).text()).toBe("winner");
				expect(
					remove.mock.calls.some(([name, expected]) => name.endsWith(".staging") && expected.retirePublication),
				).toBe(true);
				expect(
					fs
						.readdirSync(manager.dir, { withFileTypes: true })
						.filter(
							entry =>
								(entry.name.endsWith(".staging") && !(entry.isDirectory() && entry.name === ".staging")) ||
								entry.name.startsWith(".gjc-remove-"),
						),
				).toEqual([]);
			} finally {
				remove.mockRestore();
				rename.mockRestore();
			}
		},
	);
	for (const fault of ["lost", "stale", "missing"] as const) {
		it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
			`preserves an unproven link publication: ${fault}`,
			async () => {
				const { root } = makeArtifactFixture();
				const manager = new ArtifactManager(path.join(root, "explicit"));
				const attempt = await manager.createAttemptStaging("terminal");
				await attempt.replaceNamed("one.md", "one");
				const target = path.join(manager.dir, "one.md");
				const publish = native.publishLinkedFileNoReplaceAsync;
				const rename = vi.spyOn(native, "renameNoReplacePathAsync").mockResolvedValueOnce({
					ok: false,
					code: "invalid_request",
					reason: "invalid_request",
					primitive: "renameatx_np_excl",
					mutationState: "not_committed",
					durabilityState: "not_attempted",
					phase: "preflight",
					diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
				});
				const linked = vi
					.spyOn(native, "publishLinkedFileNoReplaceAsync")
					.mockImplementationOnce(async (...args) => {
						const result = await publish(...args);
						if (!result.ok) throw new Error(`unexpected link failure: ${result.code}`);
						if (fault === "lost") throw new Error("lost link reply");
						if (fault === "missing") return { ...result, identity: undefined };
						fs.copyFileSync(target, `${target}.new`);
						fs.renameSync(`${target}.new`, target);
						return result;
					});
				try {
					const result = manager.commitAttemptStaging(attempt, "terminal");
					await expect(result).rejects.toThrow(
						fault === "stale" ? "rollback" : `one.md: ${fault === "lost" ? "unknown" : "committed"}`,
					);
					expect(linked).toHaveBeenCalledTimes(1);
					expect(await Bun.file(target).text()).toBe("one");
				} finally {
					rename.mockRestore();
					linked.mockRestore();
				}
			},
		);
	}
	it.skipIf(process.platform !== "linux")(
		"preserves a rewritten retained staging file after a collision",
		async () => {
			const { manager, root } = makeArtifactFixture();
			await manager.publishNamedNoReplace("collision.md", Buffer.from("winner"));
			const rename = native.RecoveryFsRoot.prototype.renameManagedFileNoReplace;
			let source = "";
			const hook = vi
				.spyOn(native.RecoveryFsRoot.prototype, "renameManagedFileNoReplace")
				.mockImplementation(function (this: native.RecoveryFsRoot, ...args) {
					const outcome = rename.apply(this, args);
					if (!outcome.ok && args[1] === "collision.md") {
						source = path.join(root, args[0]);
						const before = fs.statSync(source, { bigint: true });
						fs.writeFileSync(source, "racer");
						expect(fs.statSync(source, { bigint: true }).ino).toBe(before.ino);
					}
					return outcome;
				});
			try {
				await expect(manager.publishNamedNoReplace("collision.md", Buffer.from("loser"))).rejects.toThrow(
					"managed_publish_reconcile_failed",
				);
				expect(await Bun.file(source).text()).toBe("racer");
				expect(await Bun.file(path.join(root, "collision.md")).text()).toBe("winner");
			} finally {
				hook.mockRestore();
			}
		},
	);

	it.skipIf(process.platform !== "linux")("never refreshes a retained receipt after native publication", async () => {
		const { manager, root } = makeArtifactFixture();
		const attempt = await manager.createAttemptStaging("terminal");
		fixtureStores.push(attempt.getManagedStore()!);
		await attempt.save("candidate", "tool");
		const target = path.join(root, "0.tool.log");
		const rename = native.RecoveryFsRoot.prototype.renameManagedFileNoReplace;
		let changed = false;
		const hook = vi.spyOn(native.RecoveryFsRoot.prototype, "renameManagedFileNoReplace").mockImplementation(function (
			this: native.RecoveryFsRoot,
			...args
		) {
			const result = rename.apply(this, args);
			if (result.ok && args[1] === "0.tool.log") {
				Bun.sleepSync(10);
				fs.linkSync(target, `${target}.alias`);
				fs.unlinkSync(`${target}.alias`);
				changed = fs.statSync(target, { bigint: true }).ctimeNs.toString() !== result.identity!.ctimeNs;
			}
			return result;
		});
		try {
			await manager.commitAttemptStaging(attempt, "terminal");
			expect(changed).toBe(true);
			await expect(manager.rollbackLastAttemptCommit(attempt)).rejects.toThrow("0.tool.log");
			expect(await Bun.file(target).text()).toBe("candidate");
		} finally {
			hook.mockRestore();
		}
	});

	it.skipIf(process.platform === "win32")(
		"rejects a path generation changed between rename and receipt delivery",
		async () => {
			const { root } = makeArtifactFixture();
			const manager = new ArtifactManager(path.join(root, "explicit"));
			const attempt = await manager.createAttemptStaging("terminal");
			await attempt.save("candidate", "tool");
			const rename = native.renameNoReplacePathAsync;
			const target = path.join(manager.dir, "0.tool.log");
			const hook = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
				const result = await rename(...args);
				if (result.ok && args[1] === target) {
					await Bun.sleep(10);
					fs.linkSync(target, `${target}.alias`);
					fs.unlinkSync(`${target}.alias`);
					expect(fs.statSync(target, { bigint: true }).ctimeNs.toString()).not.toBe(result.identity!.ctimeNs);
				}
				return result;
			});
			try {
				const failure = await manager.commitAttemptStaging(attempt, "terminal").catch((error: unknown) => error);
				if (!(failure instanceof AggregateError))
					throw new Error("Expected publication and rollback failures", { cause: failure });
				expect(failure.errors.map(error => error.message)).toEqual([
					"managed_publish_identity_mismatch",
					"Failed to roll back published artifacts: 0.tool.log",
				]);
				await manager.rollbackLastAttemptCommit(attempt);
				expect(await Bun.file(target).text()).toBe("candidate");
			} finally {
				hook.mockRestore();
			}
		},
	);

	it("removes only the requested named artifact and preserves concurrent native-looking residue", async () => {
		const fixture = makeArtifactFixture();
		const filename = "7.bash.log";
		const artifactPath = path.join(fixture.root, filename);
		const foreignPlaceholder = path.join(fixture.root, ".gjc-exact-unlink-placeholder-foreign");
		const foreignQuarantine = path.join(fixture.root, `${filename}.foreign.removing`);
		await fixture.manager.publishNamedNoReplace(filename, Buffer.from("owned artifact", "utf8"));

		const removeExpected = fixture.store.removeExpected.bind(fixture.store);
		const removalSpy = vi.spyOn(fixture.store, "removeExpected").mockImplementation((relativePath, expected) => {
			removeExpected(relativePath, expected);
			fs.writeFileSync(foreignPlaceholder, "foreign placeholder bytes", { flag: "wx" });
			fs.mkdirSync(foreignQuarantine);
			fs.writeFileSync(path.join(foreignQuarantine, "payload"), "foreign quarantine bytes", { flag: "wx" });
		});
		try {
			expect(await fixture.manager.removeNamedBestEffort(filename)).toBe(true);
			expect(removalSpy).toHaveBeenCalledTimes(1);
			expect(fs.existsSync(artifactPath)).toBe(false);
			expect(fs.readFileSync(foreignPlaceholder, "utf8")).toBe("foreign placeholder bytes");
			expect(fs.readFileSync(path.join(foreignQuarantine, "payload"), "utf8")).toBe("foreign quarantine bytes");
		} finally {
			removalSpy.mockRestore();
		}
	});

	it("reports a raced named-file replacement as unremoved and preserves its bytes", async () => {
		const fixture = makeArtifactFixture();
		const filename = "8.bash.log";
		const artifactPath = path.join(fixture.root, filename);
		const displacedArtifact = path.join(fixture.root, "owned-artifact-displaced");
		await fixture.manager.publishNamedNoReplace(filename, Buffer.from("owned artifact", "utf8"));

		const removeExpected = fixture.store.removeExpected.bind(fixture.store);
		const removalSpy = vi.spyOn(fixture.store, "removeExpected").mockImplementation((relativePath, expected) => {
			fs.renameSync(artifactPath, displacedArtifact);
			fs.writeFileSync(artifactPath, "foreign replacement", { flag: "wx" });
			removeExpected(relativePath, expected);
		});
		try {
			expect(await fixture.manager.removeNamedBestEffort(filename)).toBe(false);
			expect(removalSpy).toHaveBeenCalledTimes(1);
			expect(fs.readFileSync(artifactPath, "utf8")).toBe("foreign replacement");
			expect(fs.readFileSync(displacedArtifact, "utf8")).toBe("owned artifact");
		} finally {
			removalSpy.mockRestore();
		}
	});

	it.skipIf(process.platform !== "linux")(
		"quiesces its owned child, then propagates native quarantine evidence without sweeping parent siblings",
		async () => {
			const fixture = makeArtifactFixture();
			const attemptId = "cleanup-attempt";
			const staging = await fixture.manager.createAttemptStaging(attemptId);
			const stagingStore = staging.getManagedStore();
			if (!stagingStore) throw new Error("managed_attempt_store_missing");
			const stagingRelativePath = path.posix.join(".staging", attemptId);
			const foreignPlaceholder = path.join(fixture.root, ".staging", ".gjc-remove-foreign");
			const foreignQuarantine = path.join(fixture.root, ".staging", `${attemptId}.foreign.removing`);
			fixtureStores.push(stagingStore);
			await staging.publishNamedNoReplace("1.bash.log", Buffer.from("owned staged artifact", "utf8"));

			const nativeResults: native.RecoveryFsRetainedCleanupResult[] = [];
			const realNativeRemove = native.RecoveryFsRoot.prototype.removeManagedTree;
			const nativeRemoveSpy = vi
				.spyOn(native.RecoveryFsRoot.prototype, "removeManagedTree")
				.mockImplementation(function (this: native.RecoveryFsRoot, relativePath, expected) {
					const result = realNativeRemove.call(this, relativePath, expected);
					nativeResults.push(result);
					return result;
				});
			const removeTreeExpected = fixture.store.removeTreeExpected.bind(fixture.store);
			const removalSpy = vi
				.spyOn(fixture.store, "removeTreeExpected")
				.mockImplementation((relativePath, expected) => {
					// Native tree retirement detaches the exact captured tree to retained
					// quarantine and reports cleanup_pending; it does not physically reclaim
					// that payload. The siblings belong to a concurrent parent publisher.
					let childAuthorityClosed = false;
					try {
						stagingStore.assertBound();
					} catch {
						childAuthorityClosed = true;
					}
					expect(childAuthorityClosed).toBe(true);
					fs.writeFileSync(foreignPlaceholder, "foreign placeholder bytes", { flag: "wx" });
					fs.mkdirSync(foreignQuarantine);
					fs.writeFileSync(path.join(foreignQuarantine, "payload"), "foreign quarantine bytes", { flag: "wx" });
					removeTreeExpected(relativePath, expected);
				});
			try {
				await expect(staging.discardAttemptStaging()).rejects.toThrow("cleanup_pending");
				expect(removalSpy).toHaveBeenCalledTimes(1);
				expect(removalSpy).toHaveBeenCalledWith(stagingRelativePath, expect.anything());
				expect(nativeRemoveSpy).toHaveBeenCalledTimes(1);
				const nativeResult = nativeResults[0];
				if (!nativeResult?.recoveryPath || !nativeResult.treeSnapshot)
					throw new Error("native_quarantine_evidence_missing");
				expect(nativeResult).toMatchObject({ ok: false, code: "cleanup_pending" });
				expect(nativeResult.treeSnapshot.rootDev).toBe(stagingStore.subtreeRootAuthority.dev.toString());
				expect(nativeResult.treeSnapshot.rootIno).toBe(stagingStore.subtreeRootAuthority.ino.toString());
				expect(fs.existsSync(staging.dir)).toBe(false);
				expect(fs.readFileSync(path.join(fixture.root, nativeResult.recoveryPath, "1.bash.log"), "utf8")).toBe(
					"owned staged artifact",
				);
				expect(fs.readFileSync(foreignPlaceholder, "utf8")).toBe("foreign placeholder bytes");
				expect(fs.readFileSync(path.join(foreignQuarantine, "payload"), "utf8")).toBe("foreign quarantine bytes");
			} finally {
				removalSpy.mockRestore();
				nativeRemoveSpy.mockRestore();
			}
		},
	);

	it.skipIf(process.platform !== "linux")(
		"propagates the same native quarantine outcome with a separate writable child still retained",
		async () => {
			const fixture = makeArtifactFixture();
			const attemptId = "live-child-attempt";
			const stagingRelativePath = path.posix.join(".staging", attemptId);
			const staging = await fixture.manager.createAttemptStaging(attemptId);
			const stagingStore = staging.getManagedStore();
			if (!stagingStore) throw new Error("managed_attempt_store_missing");
			fixtureStores.push(stagingStore);
			await staging.publishNamedNoReplace("3.bash.log", Buffer.from("owned staged artifact", "utf8"));

			// This separate store owns its own retained writable child authority. Keeping
			// it open confirms the operation does not depend on closing every observer;
			// native cleanup_pending is the documented quarantine disposition, not proof
			// of an FD refusal.
			const independentLiveStore = fixture.store.deriveSubtree(stagingRelativePath);
			fixtureStores.push(independentLiveStore);
			const independentClose = independentLiveStore.close.bind(independentLiveStore);
			const independentCloseSpy = vi
				.spyOn(independentLiveStore, "close")
				.mockImplementation(() => independentClose());
			const stagingClose = stagingStore.close.bind(stagingStore);
			const stagingCloseSpy = vi.spyOn(stagingStore, "close").mockImplementation(() => stagingClose());
			const nativeResults: native.RecoveryFsRetainedCleanupResult[] = [];
			const realNativeRemove = native.RecoveryFsRoot.prototype.removeManagedTree;
			const nativeRemoveSpy = vi
				.spyOn(native.RecoveryFsRoot.prototype, "removeManagedTree")
				.mockImplementation(function (this: native.RecoveryFsRoot, relativePath, expected) {
					const result = realNativeRemove.call(this, relativePath, expected);
					nativeResults.push(result);
					return result;
				});
			const removeTreeExpected = fixture.store.removeTreeExpected.bind(fixture.store);
			const removalSpy = vi
				.spyOn(fixture.store, "removeTreeExpected")
				.mockImplementation((relativePath, expected) => {
					let attemptAuthorityClosed = false;
					try {
						stagingStore.assertBound();
					} catch {
						attemptAuthorityClosed = true;
					}
					expect(attemptAuthorityClosed).toBe(true);
					const liveStoreStillBound = (() => {
						try {
							independentLiveStore.assertBound();
							return true;
						} catch {
							return false;
						}
					})();
					expect(liveStoreStillBound).toBe(true);
					removeTreeExpected(relativePath, expected);
				});
			try {
				await expect(staging.discardAttemptStaging()).rejects.toThrow("cleanup_pending");
				expect(removalSpy).toHaveBeenCalledTimes(1);
				expect(stagingCloseSpy).toHaveBeenCalled();
				expect(independentCloseSpy).not.toHaveBeenCalled();
				const nativeResult = nativeResults[0];
				if (!nativeResult?.recoveryPath || !nativeResult.treeSnapshot)
					throw new Error("native_quarantine_evidence_missing");
				expect(nativeResult).toMatchObject({ ok: false, code: "cleanup_pending" });
				expect(fs.readFileSync(path.join(fixture.root, nativeResult.recoveryPath, "3.bash.log"), "utf8")).toBe(
					"owned staged artifact",
				);
			} finally {
				removalSpy.mockRestore();
				nativeRemoveSpy.mockRestore();
				stagingCloseSpy.mockRestore();
				independentCloseSpy.mockRestore();
				independentLiveStore.close();
			}
		},
	);

	it("does not adopt a replacement at the issued attempt-root name", async () => {
		const fixture = makeArtifactFixture();
		const attemptId = "reused-attempt";
		const staging = await fixture.manager.createAttemptStaging(attemptId);
		const stagingStore = staging.getManagedStore();
		if (!stagingStore) throw new Error("managed_attempt_store_missing");
		const stagingRelativePath = path.posix.join(".staging", attemptId);
		const displacedRoot = path.join(fixture.root, ".staging", `${attemptId}.owned`);
		const replacementPayload = path.join(staging.dir, "foreign-sentinel");
		fixtureStores.push(stagingStore);
		const filename = `${await staging.save("owned staged artifact", "bash")}.bash.log`;
		const closeStore = stagingStore.close.bind(stagingStore);
		const closeSpy = vi.spyOn(stagingStore, "close").mockImplementation(() => closeStore());

		const captureTree = fixture.store.captureTree.bind(fixture.store);
		let replaced = false;
		const captureSpy = vi.spyOn(fixture.store, "captureTree").mockImplementation(relativePath => {
			if (relativePath === stagingRelativePath && !replaced) {
				fs.renameSync(staging.dir, displacedRoot);
				fs.mkdirSync(staging.dir, { mode: 0o700 });
				fs.writeFileSync(replacementPayload, "foreign replacement root", { flag: "wx", mode: 0o600 });
				replaced = true;
			}
			return captureTree(relativePath);
		});
		try {
			await expect(fixture.manager.commitAttemptStaging(staging, attemptId)).rejects.toThrow(
				"artifact_staging_root_changed",
			);
			expect(captureSpy.mock.calls.map(([relativePath]) => relativePath)).toContain(stagingRelativePath);
			expect(replaced).toBe(true);
			expect(closeSpy).toHaveBeenCalled();
			expect(() => stagingStore.assertBound()).toThrow();
			expect(fs.readFileSync(replacementPayload, "utf8")).toBe("foreign replacement root");
			expect(fs.readFileSync(path.join(displacedRoot, filename), "utf8")).toBe("owned staged artifact");
			expect(fs.existsSync(path.join(fixture.root, filename))).toBe(false);
			expect(await fixture.manager.save("rollback kept the failed ID claimed", "bash")).toBe("1");
		} finally {
			captureSpy.mockRestore();
			closeSpy.mockRestore();
			stagingStore.close();
		}
	});

	it("does not treat a borrowed managed root as an attempt-owned retirement target", async () => {
		const fixture = makeArtifactFixture();
		await fixture.manager.publishNamedNoReplace("parent.log", Buffer.from("parent artifact", "utf8"));

		await fixture.manager.discardAttemptStaging();

		expect(fs.readFileSync(path.join(fixture.root, "parent.log"), "utf8")).toBe("parent artifact");
	});

	it.skipIf(process.platform !== "linux")(
		"keeps published artifacts and their rollback reservation after native attempt-tree quarantine",
		async () => {
			const fixture = makeArtifactFixture();
			await fixture.manager.save("preexisting parent artifact", "tool");
			const attemptId = "commit-quarantined-attempt";
			const staging = await fixture.manager.createAttemptStaging(attemptId);
			const stagedId = await staging.save("published candidate artifact", "tool");

			const nativeResults: native.RecoveryFsRetainedCleanupResult[] = [];
			const realNativeRemove = native.RecoveryFsRoot.prototype.removeManagedTree;
			const nativeRemoveSpy = vi
				.spyOn(native.RecoveryFsRoot.prototype, "removeManagedTree")
				.mockImplementation(function (this: native.RecoveryFsRoot, relativePath, expected) {
					const result = realNativeRemove.call(this, relativePath, expected);
					nativeResults.push(result);
					return result;
				});
			try {
				const mapping = await fixture.manager.commitAttemptStaging(staging, attemptId);
				expect(mapping.get(stagedId)).toBe("1");
				expect(await Bun.file(path.join(fixture.root, "1.tool.log")).text()).toBe("published candidate artifact");
				expect(nativeRemoveSpy).toHaveBeenCalledTimes(1);
				const nativeResult = nativeResults[0];
				if (!nativeResult?.recoveryPath || !nativeResult.treeSnapshot)
					throw new Error("native_quarantine_evidence_missing");
				expect(nativeResult).toMatchObject({ ok: false, code: "cleanup_pending" });
				expect(
					await Bun.file(path.join(fixture.root, nativeResult.recoveryPath, `${stagedId}.tool.log`)).text(),
				).toBe("published candidate artifact");
				expect(fs.existsSync(staging.dir)).toBe(false);

				// A real reservation must remain so explicit rollback removes exactly
				// the parent publication instead of treating this commit as unreserved.
				await fixture.manager.rollbackLastAttemptCommit(staging);
				expect(await fixture.manager.exists("1")).toBe(false);
				expect(await Bun.file(path.join(fixture.root, "0.tool.log")).text()).toBe("preexisting parent artifact");
			} finally {
				nativeRemoveSpy.mockRestore();
			}
		},
	);

	it("does not classify a publication error named cleanup_pending as staging cleanup success", async () => {
		const fixture = makeArtifactFixture();
		const attemptId = "publication-pending-error";
		const staging = await fixture.manager.createAttemptStaging(attemptId);
		const stagingStore = staging.getManagedStore();
		if (!stagingStore) throw new Error("managed_attempt_store_missing");
		fixtureStores.push(stagingStore);
		await staging.save("must not publish", "tool");

		const publish = fixture.store.publishNoReplace.bind(fixture.store);
		const publishSpy = vi.spyOn(fixture.store, "publishNoReplace").mockImplementation(async (name, bytes) => {
			if (name.startsWith(".artifact-id-")) return publish(name, bytes);
			throw new Error("cleanup_pending");
		});
		try {
			await expect(fixture.manager.commitAttemptStaging(staging, attemptId)).rejects.toThrow("cleanup_pending");
			expect(publishSpy.mock.calls.map(([name]) => name)).toEqual([".artifact-id-0", "0.tool.log"]);
			publishSpy.mockRestore();
			expect(await fixture.manager.save("publication error remained a failure", "tool")).toBe("1");
			expect(await fixture.manager.exists("0")).toBe(false);
			expect(await fixture.manager.exists("1")).toBe(true);
		} finally {
			publishSpy.mockRestore();
		}
	});
});
