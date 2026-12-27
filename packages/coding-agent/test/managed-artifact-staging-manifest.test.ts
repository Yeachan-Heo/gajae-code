import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { ArtifactManager } from "../src/session/artifacts";
import {
	ManagedSessionDescendantStore,
	prepareManagedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";
import { SessionManager, SessionManagerTestHooks } from "../src/session/session-manager";
import { SESSION_STAGING_DIRNAME } from "../src/session/session-staging-paths";
import { MemorySessionStorage } from "../src/session/session-storage";
import { expectedDirectoryRoot } from "./helpers/managed-directory-root";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

afterEach(async () => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(managed: boolean) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "artifact-manifest-")));
	roots.push(root);
	const policy = process.platform === "win32" ? "windows-existing-verify-first" : "default";
	const store = managed
		? new ManagedSessionDescendantStore(
				prepareManagedDirectoryRoot(root, policy),
				root,
				undefined,
				policy,
				root,
				expectedDirectoryRoot(root),
			)
		: undefined;
	if (store) stores.push(store);
	const parent = new ArtifactManager(store ?? root);
	const attemptId = "candidate";
	async function attempt() {
		const staged = await parent.createAttemptStaging(attemptId);
		const child = staged.getManagedStore();
		if (child) stores.push(child);
		return staged;
	}
	return { parent, attempt, attemptId, root };
}

for (const managed of [false, true]) {
	async function openCandidate(parent: ArtifactManager, root: string, attemptId: string) {
		const final = path.join(root, "final.jsonl");
		const store = parent.getManagedStore();
		return store
			? SessionManager.stagedNestedManaged(
					final,
					SessionManager.nestedManagedDestination(store, root),
					store,
					undefined,
					attemptId,
					undefined,
					root,
					parent,
				)
			: SessionManager.openStaged(final, undefined, attemptId, undefined, root, parent);
	}

	it(`rejects memory storage before creating staging files (managed=${managed})`, async () => {
		const { parent, root, attemptId } = await fixture(managed);
		const storage = new MemorySessionStorage();
		const final = path.join(root, "final.jsonl");
		const store = parent.getManagedStore();
		// Retaining the managed destination can initialize its recovery directory on Linux.
		const destination = store && SessionManager.nestedManagedDestination(store, root);
		const open = (id: string) =>
			store && destination
				? SessionManager.openStagedNestedManaged(final, destination, store, storage, id)
				: SessionManager.openStaged(final, storage, id);
		const before = await fs.readdir(root);
		await expect(open("../unsafe")).rejects.toThrow("Unsafe artifact attempt id");
		await expect(open(attemptId)).rejects.toThrow("Staged sessions require FileSessionStorage");
		expect(await fs.readdir(root)).toEqual(before);
	});

	it(`refuses a concurrent transcript at exclusive creation (managed=${managed})`, async () => {
		const { parent, root } = await fixture(managed);
		const attempt = "exclusive";
		const transcript = path.join(root, SESSION_STAGING_DIRNAME, `${attempt}.jsonl`);
		const previous = SessionManagerTestHooks.beforeStrictMissingCheck;
		SessionManagerTestHooks.beforeStrictMissingCheck = file => {
			if (file === transcript) fsSync.writeFileSync(file, "other writer\n", { flag: "wx", mode: 0o600 });
		};
		try {
			await expect(openCandidate(parent, root, attempt)).rejects.toThrow(/destination_conflict|already_exists/);
			expect(await fs.readFile(transcript, "utf8")).toBe("other writer\n");
			expect(fsSync.existsSync(path.join(root, SESSION_STAGING_DIRNAME, attempt))).toBe(false);
		} finally {
			SessionManagerTestHooks.beforeStrictMissingCheck = previous;
		}
	});

	it(`preserves an identical replacement during attempt discard (managed=${managed})`, async () => {
		const { parent, root } = await fixture(managed);
		const candidate = await openCandidate(parent, root, "replacement");
		const file = candidate.getSessionFile()!;
		const original = await fs.readFile(file);
		const attempt = candidate.getArtifactManager()!;
		const discard = attempt.discardAttemptStaging.bind(attempt);
		const hook = vi.spyOn(attempt, "discardAttemptStaging").mockImplementation(async () => {
			await fs.rename(file, `${file}.original`);
			await fs.writeFile(file, original, { flag: "wx", mode: 0o600 });
			await discard();
		});
		try {
			const failure = await candidate.discardStaged().catch(error => error);
			expect(failure).toBeInstanceOf(AggregateError);
			expect(failure.errors.map((error: Error) => error.message)).toContain("staged_session_identity_changed");
			expect(await fs.readFile(file)).toEqual(original);
		} finally {
			hook.mockRestore();
			await candidate.close();
		}
	});

	for (const issue of [false, true]) {
		it(`keeps a late transcript (managed=${managed}, issued=${issue})`, async () => {
			const { parent, root } = await fixture(managed);
			const attemptId = "late-transcript";
			const transcript = path.join(root, SESSION_STAGING_DIRNAME, `${attemptId}.jsonl`);
			const create = parent.createAttemptStaging.bind(parent);
			let issuedRoot: string | undefined;
			const spy = vi.spyOn(parent, "createAttemptStaging").mockImplementation(async id => {
				const attempt = issue ? await create(id) : undefined;
				const child = attempt?.getManagedStore();
				if (child) stores.push(child);
				issuedRoot = attempt?.dir;
				await fs.writeFile(transcript, "other writer\n", { flag: "wx", mode: 0o600 });
				if (!attempt) throw new Error("issuance refused");
				return attempt;
			});
			try {
				const opening = openCandidate(parent, root, attemptId);
				const refusal = issue ? "Staged session attempt already exists" : "issuance refused";
				await expect(opening).rejects.toThrow(refusal);
				expect(await fs.readFile(transcript, "utf8")).toBe("other writer\n");
				if (issue) {
					expect(issuedRoot).toBe(path.join(root, SESSION_STAGING_DIRNAME, attemptId));
					expect(fsSync.existsSync(issuedRoot!)).toBe(false);
				}
			} finally {
				spy.mockRestore();
			}
		});
	}
}

it.skipIf(process.platform === "win32")(
	"never follows a path-backed attempt link at lookup or after opening a stream",
	async () => {
		const { root, attempt } = await fixture(false);
		const staged = await attempt();
		expect(await staged.exists("0")).toBe(false);
		const id = await staged.save("candidate", "bash");
		const file = path.join(staged.dir, `${id}.bash.log`);
		const foreign = path.join(root, "foreign");
		await fs.writeFile(foreign, "unrelated", { mode: 0o600 });
		expect(await staged.readRange(id)).toBe("candidate");
		const stream = await staged.openReadStream(id);
		await fs.unlink(file);
		await fs.symlink(foreign, file);
		await expect(new Response(stream).text()).rejects.toThrow();
		await expect(staged.getPath(id)).rejects.toThrow("unsafe_staged_artifact");
		await expect(staged.readRange(id)).rejects.toThrow("unsafe_staged_artifact");
		await expect(staged.openReadStream(id)).rejects.toThrow("unsafe_staged_artifact");
		await fs.unlink(file);
		await fs.link(foreign, file);
		await expect(staged.readRange(id)).rejects.toThrow();
		await fs.rename(staged.dir, `${staged.dir}.old`);
		await fs.symlink(root, staged.dir);
		await expect(staged.exists(id)).rejects.toThrow("unsafe_staged_artifact");
	},
);

for (const managed of [true, false]) {
	describe(`${managed ? "managed" : "path-backed"} staging manifest`, () => {
		it("refuses a prior attempt's 0.read.log instead of aliasing the parent's 0.bash.log", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			expect(await parent.save("parent", "bash")).toBe("0");
			const prior = await attempt();
			await expect(attempt()).rejects.toThrow("unmapped_staged_artifact");
			expect(await prior.save("stale", "read")).toBe("0");
			await expect(attempt()).rejects.toThrow("unmapped_staged_artifact");
			const stale = await fs.readFile(path.join(prior.dir, "0.read.log"));
			await prior.discardAttemptStaging().catch(async error => {
				if (!managed || !(error instanceof Error) || error.message !== "cleanup_pending") throw error;
				// Retained Linux cleanup uses its own recovery directory, not a busy sibling.
				if ((await fs.readdir(path.dirname(prior.dir))).includes(`${attemptId}.removing`)) {
					await expect(attempt()).rejects.toThrow("artifact_attempt_cleanup_pending");
					await fs.rename(`${prior.dir}.removing`, `${prior.dir}.recovered`);
				}
			});
			const staged = await attempt();
			// Simulate a stale file appearing after exclusive issuance, before ID allocation.
			await staged.publishNamedNoReplace(".artifact-id-0", new Uint8Array());
			await staged.publishNamedNoReplace("0.read.log", stale);
			expect(await staged.save("candidate", "bash")).toBe("1");
			await staged.replaceNamed("0-Worker.md", "worker");
			const before = (await fs.readdir(root)).sort();
			let remapped = false;
			await expect(
				parent.commitAttemptStaging(staged, attemptId, {
					beforePublish: () => {
						remapped = true;
					},
				}),
			).rejects.toThrow("unmapped_staged_artifact");
			expect(remapped).toBe(false);
			expect((await fs.readdir(root)).sort()).toEqual(before);
			expect(await Bun.file(path.join(root, "0.bash.log")).text()).toBe("parent");
			expect(await parent.save("next", "read")).toBe("1");
		});

		it("rejects private writer names at issuance but accepts ordinary shared prefixes", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			const staged = await attempt();
			const name = `.gjc-publish-${process.pid}-${crypto.randomUUID()}`;
			await expect(staged.replaceNamed(name, "x")).rejects.toThrow("unsafe_staged_artifact");
			await expect(staged.replaceNamedBytes(name, Buffer.from("x"))).rejects.toThrow("unsafe_staged_artifact");
			await expect(staged.publishNamedNoReplace(name, Buffer.from("x"))).rejects.toThrow("unsafe_staged_artifact");
			await staged.replaceNamed(".gjc-publish-report", "report");
			await parent.commitAttemptStaging(staged, attemptId);
			expect(await Bun.file(path.join(root, ".gjc-publish-report")).text()).toBe("report");
		});

		for (const suffix of ["replacement", "staging"]) {
			it(`refuses a displaced writer's private ${suffix} before remapping`, async () => {
				const { parent, attempt, attemptId, root } = await fixture(managed);
				const staged = await attempt();
				await staged.save("current", "bash");
				// A prior issuer opened its temporary file after this attempt acquired
				// the directory. Model the interval after sync but before its final fence.
				const name = `.worker.md.${crypto.randomUUID()}.${suffix}`;
				const file = path.join(staged.dir, name);
				await fs.writeFile(file, "displaced", { mode: 0o600, flag: "wx" });
				const before = (await fs.readdir(root)).sort();
				const beforePublish = vi.fn(() => {});
				await expect(parent.commitAttemptStaging(staged, attemptId, { beforePublish })).rejects.toThrow(
					"unsafe_staged_artifact",
				);
				expect(beforePublish).not.toHaveBeenCalled();
				await expect(staged.discardAttemptStaging()).rejects.toThrow("unsafe_staged_artifact");
				expect(await Bun.file(file).text()).toBe("displaced");
				expect((await fs.readdir(root)).sort()).toEqual(before);
			});
		}

		it("refuses two tool files for the same allocated ID", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			const staged = await attempt();
			const id = await staged.save("candidate", "bash");
			await staged.replaceNamed(`${id}.read.log`, "duplicate");
			const before = (await fs.readdir(root)).sort();
			await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toThrow("ambiguous_staged_artifact");
			expect((await fs.readdir(root)).sort()).toEqual(before);
		});

		it("rejects nested content before publishing a direct sibling", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			const staged = await attempt();
			await staged.save("candidate", "bash");
			await fs.mkdir(path.join(staged.dir, "nested"), { mode: 0o700 });
			const before = (await fs.readdir(root)).sort();
			await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toThrow("unsafe_staged_artifact");
			expect((await fs.readdir(root)).sort()).toEqual(before);
		});

		it("discards an unused attempt without rewriting references", async () => {
			const { parent, attempt, attemptId } = await fixture(managed);
			const staged = await attempt();
			const beforePublish = vi.fn(() => {});
			await parent.commitAttemptStaging(staged, attemptId, { beforePublish });
			expect(beforePublish).not.toHaveBeenCalled();
			expect(await fs.lstat(staged.dir).catch(error => error.code)).toBe("ENOENT");
		});

		it("rejects a missing saved body before remapping but permits unused reservations", async () => {
			const { parent, attempt, attemptId } = await fixture(managed);
			const staged = await attempt();
			const reserved = await staged.allocatePath("read");
			const id = await staged.save("candidate", "bash");
			await fs.unlink(path.join(staged.dir, `${id}.bash.log`));
			const beforePublish = vi.fn(() => {});
			await expect(parent.commitAttemptStaging(staged, attemptId, { beforePublish })).rejects.toThrow(
				"staged_artifact_missing",
			);
			expect(beforePublish).not.toHaveBeenCalled();
			await staged.publishNamedNoReplace(`${id}.bash.log`, Buffer.from("candidate"));
			const mapping = await parent.commitAttemptStaging(staged, attemptId, { beforePublish });
			expect(mapping.get(reserved.id)).toBe("0");
			expect(await parent.readRange(mapping.get(id)!)).toBe("candidate");
		});

		it("excludes settlement during writes and freezes writes before remapping", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			const staged = await attempt();
			const writing = staged.save("candidate", "bash");
			const commit = parent.commitAttemptStaging(staged, attemptId);
			const discard = staged.discardAttemptStaging();
			await Promise.all([
				expect(commit).rejects.toThrow("artifact_attempt_already_claimed"),
				expect(discard).rejects.toThrow("artifact_attempt_already_claimed"),
				writing,
			]);
			await parent.commitAttemptStaging(staged, attemptId, {
				beforePublish: async () => {
					await expect(staged.replaceNamed("0-Worker.md", "late")).rejects.toThrow(
						"artifact_attempt_already_claimed",
					);
					await expect(staged.save("late", "read")).rejects.toThrow("artifact_attempt_already_claimed");
					expect(() => staged.allocateId()).toThrow("artifact_attempt_already_claimed");
					expect(await staged.removeNamedBestEffort("0.bash.log")).toBe(false);
				},
			});
			expect(await parent.readRange("0")).toBe("candidate");
			expect(await Bun.file(path.join(root, "0-Worker.md")).exists()).toBe(false);
		});

		it("does not retire an unlisted file added outside the manager during remapping", async () => {
			const { parent, attempt, attemptId } = await fixture(managed);
			const staged = await attempt();
			await staged.save("candidate", "bash");
			const late = path.join(staged.dir, "0-Worker.md");
			await expect(
				parent.commitAttemptStaging(staged, attemptId, {
					beforePublish: () => fs.writeFile(late, "foreign", { mode: 0o600 }),
				}),
			).rejects.toThrow("artifact_staging_inventory_changed");
			expect(await Bun.file(late).text()).toBe("foreign");
			expect(await parent.exists("0")).toBe(false);
		});

		it("fails if a listed file disappears before publication and keeps its ID claimed", async () => {
			const { parent, attempt, attemptId } = await fixture(managed);
			const staged = await attempt();
			const id = await staged.save("candidate", "bash");
			await expect(
				parent.commitAttemptStaging(staged, attemptId, {
					beforePublish: () => fs.unlink(path.join(staged.dir, `${id}.bash.log`)),
				}),
			).rejects.toThrow(managed ? "staged_artifact_missing" : "ENOENT");
			expect(await parent.save("next", "read")).toBe("1");
		});

		it("preserves named subagent output while remapping numeric logs", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			await parent.save("parent", "bash");
			const staged = await attempt();
			await staged.save("candidate", "read");
			await staged.replaceNamed("0-Worker.md", "worker");
			await parent.commitAttemptStaging(staged, attemptId);
			expect(await Bun.file(path.join(root, "1.read.log")).text()).toBe("candidate");
			expect(await Bun.file(path.join(root, "0-Worker.md")).text()).toBe("worker");
		});
	});
}

for (const kind of ["claim", "body"]) {
	it(`rejects synchronous ${kind} publication after a same-ID successor replaces the root`, async () => {
		const { attempt, parent, attemptId } = await fixture(false);
		const stale = await attempt();
		const { id } = await stale.allocatePath("read");
		const dir = stale.dir;
		await fs.rename(dir, `${dir}.old`);
		const successor = await attempt();
		expect((await successor.allocatePath("read")).id).toBe(id);
		await fs.rename(dir, `${dir}.new`);
		await fs.rename(`${dir}.old`, dir);
		// Replace the directory immediately after #beginWrite observes the old inode.
		const observed = fsSync.lstatSync(dir, { bigint: true });
		const statApi: { lstatSync(path: string, options: { bigint: true }): fsSync.BigIntStats } = fsSync;
		const hook = vi.spyOn(statApi, "lstatSync").mockImplementationOnce(() => {
			fsSync.renameSync(dir, `${dir}.old`);
			fsSync.renameSync(`${dir}.new`, dir);
			return observed;
		});
		try {
			expect(() =>
				kind === "claim" ? stale.allocateId() : stale.publishAllocatedSync(id, "read", Buffer.from("stale")),
			).toThrow("Managed root authority changed");
		} finally {
			hook.mockRestore();
		}
		expect(await fs.readdir(dir)).toEqual([`.artifact-id-${id}`]);
		successor.publishAllocatedSync(id, "read", Buffer.from("winner"));
		const mapping = await parent.commitAttemptStaging(successor, attemptId);
		expect(await parent.readRange(mapping.get(id)!)).toBe("winner");
	});
}

it.skipIf(process.platform === "win32")(
	"never lets an ancestor alias redirect an issued write into another attempt",
	async () => {
		const first = await fixture(false);
		const second = await fixture(false);
		const alias = `${first.root}.alias`;
		roots.push(alias);
		await fs.symlink(first.root, alias);
		const successor = await second.attempt();
		const { id } = await successor.allocatePath("read");
		let issued: ArtifactManager | undefined;
		try {
			issued = await new ArtifactManager(alias).createAttemptStaging(first.attemptId);
		} catch (error) {
			// POSIX owner-only verification can already reject the ancestor at issuance.
			expect(String(error)).toContain("reparse_point");
		}
		if (issued) {
			expect((await issued.allocatePath("read")).id).toBe(id);
			const open = fsSync.openSync;
			const hook = vi.spyOn(fsSync, "openSync").mockImplementationOnce((...args) => {
				fsSync.unlinkSync(alias);
				fsSync.symlinkSync(second.root, alias);
				return open(...args);
			});
			try {
				issued.publishAllocatedSync(id, "read", Buffer.from("original"));
			} finally {
				hook.mockRestore();
			}
			expect(await issued.readRange(id)).toBe("original");
		}
		expect(await fs.readdir(successor.dir)).toEqual([`.artifact-id-${id}`]);
		successor.publishAllocatedSync(id, "read", Buffer.from("winner"));
		const mapping = await second.parent.commitAttemptStaging(successor, second.attemptId);
		expect(await second.parent.readRange(mapping.get(id)!)).toBe("winner");
	},
);

for (const managed of [false, true]) {
	for (const settlement of ["commit", "discard"]) {
		it.skipIf(managed && process.platform === "linux")(
			`lets a ${managed ? "managed" : "path"} successor ${settlement} when the root changed immediately before open`,
			async () => {
				const { attempt, parent, attemptId } = await fixture(managed);
				const stale = await attempt();
				const { id } = await stale.allocatePath("read");
				const dir = stale.dir;
				await fs.rename(dir, `${dir}.old`);
				const successor = await attempt();
				expect((await successor.allocatePath("read")).id).toBe(id);
				await fs.rename(dir, `${dir}.new`);
				await fs.rename(`${dir}.old`, dir);
				const open = fsSync.openSync;
				const hook = vi.spyOn(fsSync, "openSync").mockImplementationOnce((...args) => {
					fsSync.renameSync(dir, `${dir}.old`);
					fsSync.renameSync(`${dir}.new`, dir);
					return open(...args);
				});
				try {
					expect(() => stale.publishAllocatedSync(id, "read", Buffer.from("stale"))).toThrow(
						"Managed root authority changed",
					);
				} finally {
					hook.mockRestore();
				}
				expect(await fs.readdir(dir)).toEqual([`.artifact-id-${id}`]);
				await successor.publishNamedNoReplace(`${id}.read.log`, Buffer.from("winner"));
				if (settlement === "discard") {
					try {
						await successor.discardAttemptStaging();
					} catch (error) {
						if (!managed) throw error;
						expect(error).toMatchObject({
							message: "cleanup_pending",
							outcome: { route: "exact", result: { code: "cleanup_pending" } },
						});
					}
				} else {
					const mapping = await parent.commitAttemptStaging(successor, attemptId);
					expect(await parent.readRange(mapping.get(id)!)).toBe("winner");
				}
				expect(fsSync.existsSync(dir)).toBe(false);
			},
		);
	}
}

for (const phase of ["inventory", "read"]) {
	it(`rejects same-size replacement bytes before ${phase}`, async () => {
		const { attempt, parent, attemptId } = await fixture(false);
		const staged = await attempt();
		const { id } = await staged.allocatePath("read");
		staged.publishAllocatedSync(id, "read", Buffer.from("owned"));
		const replace = async () => {
			const file = path.join(staged.dir, `${id}.read.log`);
			await fs.unlink(file);
			await fs.writeFile(file, "stale", { mode: 0o600 });
		};
		if (phase === "inventory") await replace();
		const remap = vi.fn(async () => {
			if (phase === "read") await replace();
		});
		await expect(parent.commitAttemptStaging(staged, attemptId, { beforePublish: remap })).rejects.toThrow(
			"artifact_staging_inventory_changed",
		);
		expect(remap).toHaveBeenCalledTimes(phase === "read" ? 1 : 0);
		expect(await parent.exists(id)).toBe(false);
	});
}

it("pins a relative parent across cwd changes before commit and rollback", async () => {
	const first = await fixture(false);
	const second = await fixture(false);
	const modulePath = new URL("../src/session/artifacts.ts", import.meta.url).href;
	const run = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
		import { ArtifactManager } from ${JSON.stringify(modulePath)};
		const parent = new ArtifactManager("out");
		const attempt = await parent.createAttemptStaging("relative");
		await attempt.save("original", "read");
		process.chdir(${JSON.stringify(second.root)});
		await parent.commitAttemptStaging(attempt, "relative");
		if (await parent.readRange("0") !== "original") throw new Error("wrong parent");
		await parent.rollbackLastAttemptCommit(attempt);
	`,
		],
		{ cwd: first.root, stdout: "ignore", stderr: "pipe" },
	);
	const diagnostic = await new Response(run.stderr).text();
	expect(await run.exited, diagnostic).toBe(0);
	expect(await fs.readdir(second.root)).toEqual([]);
	expect(fsSync.existsSync(path.join(first.root, "out", ".artifact-id-0"))).toBe(true);
	expect(fsSync.existsSync(path.join(first.root, "out", "0.read.log"))).toBe(false);
});

it("keeps a republished body when the prior unlink resolves late", async () => {
	const { attempt, parent, attemptId } = await fixture(false);
	const staged = await attempt();
	const id = await staged.save("owned", "read");
	const name = `${id}.read.log`;
	const unlink = fs.unlink;
	const hook = vi.spyOn(fs, "unlink").mockImplementationOnce(async pathname => {
		await unlink(pathname);
		await staged.publishNamedNoReplace(name, Buffer.from("owned"));
	});
	try {
		expect(await staged.removeNamedBestEffort(name)).toBe(true);
	} finally {
		hook.mockRestore();
	}
	const mapping = await parent.commitAttemptStaging(staged, attemptId);
	expect(await parent.readRange(mapping.get(id)!)).toBe("owned");
});

it("refuses to commit unissued bytes for a matching reservation", async () => {
	const { attempt, parent, attemptId } = await fixture(false);
	const successor = await attempt();
	const { id } = await successor.allocatePath("read");
	await fs.writeFile(path.join(successor.dir, `${id}.read.log`), "stale", { mode: 0o600 });
	await expect(parent.commitAttemptStaging(successor, attemptId)).rejects.toThrow("unmapped_staged_artifact");
	expect(await parent.exists(id)).toBe(false);
});

describe.skipIf(process.platform !== "linux")("path staging on mounts rejecting rename flags", () => {
	for (const code of ["invalid_request", "atomic_unavailable", "not_found", "io_error"]) {
		it(`rejects ${code} without replacing an empty successor`, async () => {
			const { attempt, root, attemptId } = await fixture(false);
			const destination = path.join(root, ".staging", attemptId);
			let winner: ArtifactManager | undefined;
			const unknown = code === "io_error";
			const fallback = vi.spyOn(native, "renameDirectoryNoReplacePath");
			const hook = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementationOnce(async () => {
				winner = await new ArtifactManager(root).createAttemptStaging(attemptId);
				return {
					ok: false,
					code,
					primitive: "renameat2_noreplace",
					mutationState: unknown ? "unknown" : "not_committed",
					durabilityState: unknown ? "not_provable" : "not_attempted",
					reason: unknown ? "unknown" : code === "not_found" ? "invalid_request" : code,
					phase: code === "invalid_request" || code === "not_found" ? "preflight" : "rename",
					diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
				};
			});
			try {
				await expect(attempt()).rejects.toThrow(
					unknown
						? "unknown"
						: code === "not_found"
							? "invalid_request"
							: "artifact_staging_requires_atomic_directory_rename",
				);
				expect(fallback).not.toHaveBeenCalled();
				const temporary = hook.mock.calls[0]![0];
				expect(fsSync.existsSync(temporary)).toBe(unknown);
				if (!winner) throw new Error("successor was not issued");
				await winner.replaceNamed("winner.md", "candidate");
				expect(await Bun.file(path.join(destination, "winner.md")).text()).toBe("candidate");
			} finally {
				hook.mockRestore();
				fallback.mockRestore();
			}
		});
	}
});

it.skipIf(process.platform !== "linux")(
	"requires atomic retained issuance without retrying the general tree mover",
	async () => {
		const { attempt, root, attemptId } = await fixture(true);
		const authority = native.RecoveryFsRoot.prototype;
		using general = vi.spyOn(authority, "renameManagedTreeNoReplace");
		using atomic = vi.spyOn(authority, "renameManagedTreeAtomicNoReplace").mockReturnValueOnce({
			ok: false,
			code: "atomic_unavailable",
			primitive: "renameat2_noreplace",
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "atomic_unavailable",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
		});
		await expect(attempt()).rejects.toThrow("artifact_staging_requires_atomic_directory_rename");
		expect(atomic).toHaveBeenCalledTimes(1);
		expect(general).not.toHaveBeenCalled();
		const [source, destination] = atomic.mock.calls[0]!;
		expect(destination).toBe(`.staging/${attemptId}`);
		await expect(fs.lstat(path.join(root, destination))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(path.join(root, source))).rejects.toMatchObject({ code: "ENOENT" });
		const winner = await attempt();
		await winner.replaceNamed("worker.md", "winner");
		expect(await Bun.file(path.join(winner.dir, "worker.md")).text()).toBe("winner");
		expect(general).not.toHaveBeenCalled();
	},
);

it("does not overwrite an empty managed winner during path issuance", async () => {
	const { attempt, root, attemptId } = await fixture(true);
	const peer = new ArtifactManager(root);
	const publish = native.renameNoReplacePathAsync;
	let winner: ArtifactManager | undefined;
	const race = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementationOnce(async (source, destination) => {
		winner = await attempt();
		return publish(source, destination);
	});
	try {
		await expect(peer.createAttemptStaging(attemptId)).rejects.toThrow("destination_conflict");
		if (!winner) throw new Error("managed issuer did not run");
		await winner.replaceNamed("worker.md", "winner");
		expect(await Bun.file(path.join(winner.dir, "worker.md")).text()).toBe("winner");
	} finally {
		race.mockRestore();
	}
});

it("rejects a successor installed immediately after path issuance", async () => {
	const { attempt, root, attemptId } = await fixture(false);
	const directory = path.join(root, ".staging", attemptId);
	const publish = native.renameNoReplacePathAsync;
	const race = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementationOnce(async (source, destination) => {
		const result = await publish(source, destination);
		if (result.ok) {
			fsSync.renameSync(destination, `${destination}.first`);
			fsSync.mkdirSync(destination, { mode: 0o700 });
			fsSync.writeFileSync(path.join(destination, "worker.md"), "successor", { mode: 0o600 });
		}
		return result;
	});
	try {
		await expect(attempt()).rejects.toThrow("artifact_staging_root_changed");
		expect(await fs.readdir(`${directory}.first`)).toEqual([]);
		expect(await Bun.file(path.join(directory, "worker.md")).text()).toBe("successor");
	} finally {
		race.mockRestore();
	}
});

it("cannot adopt a path issuer that wins between managed probing and creation", async () => {
	const { parent, attempt, attemptId, root } = await fixture(true);
	const store = parent.getManagedStore()!;
	const publish = store.moveTreeAtomicNoReplaceAsync.bind(store);
	const peer = new ArtifactManager(root);
	let winner: ArtifactManager | undefined;
	const race = vi.spyOn(store, "moveTreeAtomicNoReplaceAsync").mockImplementationOnce(async (...args) => {
		winner = await peer.createAttemptStaging(attemptId);
		return publish(...args);
	});
	try {
		await expect(attempt()).rejects.toThrow("destination_conflict");
		if (!winner) throw new Error("path issuer did not run");
		await winner.replaceNamed("worker.md", "winner");
		await peer.commitAttemptStaging(winner, attemptId);
		expect(await Bun.file(path.join(root, "worker.md")).text()).toBe("winner");
	} finally {
		race.mockRestore();
	}
});

it("preserves an allocated file written between inventory validation and detachment", async () => {
	const { parent, attempt, attemptId } = await fixture(false);
	const staged = await attempt();
	const allocated = await staged.allocatePath("read");
	expect(allocated.path).toBeUndefined();
	const late = `${staged.dir}.late`;
	await fs.writeFile(late, "late", { mode: 0o600 });
	const detach = native.exactUnlink;
	let detached = "";
	const race = vi.spyOn(native, "exactUnlink").mockImplementationOnce((from, expected) => {
		const result = detach(from, expected);
		detached = result.detachedPath!;
		fsSync.renameSync(late, path.join(detached, `${allocated.id}.read.log`));
		return result;
	});
	try {
		await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toThrow(
			"artifact_staging_inventory_changed",
		);
		expect(await Bun.file(path.join(detached, `${allocated.id}.read.log`)).text()).toBe("late");
		expect(await parent.exists(allocated.id)).toBe(false);
	} finally {
		race.mockRestore();
	}
});

it("does not detach a successor that replaces the issued directory at the native boundary", async () => {
	const { parent, attempt, attemptId } = await fixture(false);
	const staged = await attempt();
	await staged.save("first", "bash");
	const peer = `${staged.dir}.peer`;
	await fs.writeFile(peer, "peer", { mode: 0o600 });
	const detach = native.exactUnlink;
	const race = vi.spyOn(native, "exactUnlink").mockImplementationOnce((from, expected) => {
		fsSync.renameSync(from, `${from}.first`);
		fsSync.mkdirSync(from, { mode: 0o700 });
		fsSync.renameSync(peer, path.join(from, "worker.md"));
		return detach(from, expected);
	});
	try {
		await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toThrow("identity_mismatch");
		expect(await Bun.file(path.join(staged.dir, "worker.md")).text()).toBe("peer");
		expect(await parent.exists("0")).toBe(false);
	} finally {
		race.mockRestore();
	}
});

for (const collision of [false, true]) {
	it(`recovers an exchanged successor without overwriting a later issuer (collision=${collision})`, async () => {
		const { parent, attempt, attemptId } = await fixture(false);
		const staged = await attempt();
		await staged.save("first", "bash");
		let retained = "";
		let writes: Promise<PromiseSettledResult<unknown>[]> | undefined;
		// Park the second issued root before the synchronous exchange callback.
		await fs.rename(staged.dir, `${staged.dir}.first`);
		const second = await attempt();
		await fs.rename(staged.dir, `${staged.dir}.second`);
		await fs.rename(`${staged.dir}.first`, staged.dir);
		const peerFile = `${staged.dir}.third`;
		if (collision) await fs.writeFile(peerFile, "third", { mode: 0o600 });
		const race = vi.spyOn(native, "exactUnlink").mockImplementationOnce((from, expected) => {
			// Reproduce the native identity_mismatch result after an exchange
			// raced a successful issuance and removed its placeholder.
			fsSync.renameSync(from, `${from}.first`);
			fsSync.renameSync(`${from}.second`, from);
			if (collision)
				writes = Promise.allSettled([
					second.replaceNamed("worker.md", "second"),
					second.replaceNamedBytes("raw.bin", Buffer.from("second")),
					second.publishNamedNoReplace("extra.md", Buffer.from("second")),
					second.save("second", "read"),
				]);
			retained = path.join(path.dirname(from), expected.quarantineName!);
			fsSync.mkdirSync(path.join(from, "peer"));
			fsSync.renameSync(from, retained);
			if (collision) {
				fsSync.mkdirSync(from, { mode: 0o700 });
				fsSync.renameSync(peerFile, path.join(from, "worker.md"));
			}
			return { ok: false, code: "identity_mismatch", detachedPath: retained };
		});
		try {
			const failure = await parent.commitAttemptStaging(staged, attemptId).then(
				() => null,
				(error: Error) => error,
			);
			expect(failure?.message).toBe(collision ? `identity_mismatch; retained: ${retained}` : "identity_mismatch");
			if (collision) {
				const settled = await writes;
				expect(settled?.map(write => write.status)).toEqual(Array(4).fill("rejected"));
				expect(await Bun.file(path.join(staged.dir, "worker.md")).text()).toBe("third");
			}
			expect(await fs.readdir(staged.dir)).toEqual(collision ? ["worker.md"] : ["peer"]);
			if (collision) expect(await fs.readdir(retained)).toEqual(["peer"]);
			expect(await parent.exists("0")).toBe(false);
		} finally {
			race.mockRestore();
		}
	});
}

it("reports explicit discard failure even on a second call", async () => {
	const { attempt } = await fixture(false);
	const staged = await attempt();
	await staged.save("candidate", "bash");
	const cleanup = vi.spyOn(native, "exactUnlinkDirect").mockReturnValueOnce({ ok: false, code: "io_error" });
	try {
		await expect(staged.discardAttemptStaging()).rejects.toThrow("Artifact discard failed; retained:");
		await expect(staged.discardAttemptStaging()).rejects.toThrow("Artifact discard failed; retained:");
		expect(cleanup).toHaveBeenCalledTimes(1);
	} finally {
		cleanup.mockRestore();
	}
});

for (const collision of [false, true]) {
	it.skipIf(process.platform === "win32")(
		`recovers an append across native unlink (collision=${collision})`,
		async () => {
			const { parent, attempt, attemptId } = await fixture(false);
			const staged = await attempt();
			await staged.save("original", "bash");
			const descriptor = fsSync.openSync(path.join(staged.dir, "0.bash.log"), "a");
			const remove = native.exactUnlinkDirect;
			let removedFile = "";
			const race = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((file, expected) => {
				const result = remove(file, expected);
				if (file.endsWith("0.bash.log") && result.ok) {
					removedFile = file;
					fsSync.writeSync(descriptor, "-late");
					if (collision) fsSync.writeFileSync(file, "successor", { flag: "wx", mode: 0o600 });
				}
				return result;
			});
			try {
				await parent.commitAttemptStaging(staged, attemptId);
				expect(await Bun.file(removedFile).text()).toBe(collision ? "successor" : "original-late");
				if (collision) {
					const detached = path.dirname(removedFile);
					const recovered = (await fs.readdir(detached)).filter(name => name.startsWith(".recovered-"));
					expect(recovered).toHaveLength(1);
					expect(await Bun.file(path.join(detached, recovered[0]!)).text()).toBe("original-late");
				}
				expect(await parent.readRange("0")).toBe("original");
			} finally {
				fsSync.closeSync(descriptor);
				race.mockRestore();
			}
		},
	);
}

it.skipIf(process.platform === "win32")("recovers a same-size overwrite with restored mtime after unlink", async () => {
	const { parent, attempt, attemptId } = await fixture(false);
	const staged = await attempt();
	const prefix = "x".repeat(64 * 1024);
	await staged.save(`${prefix}original`, "bash");
	const descriptor = fsSync.openSync(path.join(staged.dir, "0.bash.log"), "r+");
	const timestamp = 1_700_000_000;
	const remove = native.exactUnlinkDirect;
	let removedFile = "";
	const race = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((file, expected) => {
		const result = remove(file, expected);
		if (file.endsWith("0.bash.log") && result.ok) {
			fsSync.writeSync(descriptor, "modified", prefix.length);
			fsSync.futimesSync(descriptor, timestamp, timestamp);
			removedFile = file;
		}
		return result;
	});
	try {
		fsSync.futimesSync(descriptor, timestamp, timestamp);
		const before = fsSync.fstatSync(descriptor, { bigint: true });
		await parent.commitAttemptStaging(staged, attemptId);
		const after = fsSync.fstatSync(descriptor, { bigint: true });
		expect(after.size).toBe(before.size);
		expect(after.mtimeNs).toBe(before.mtimeNs);
		expect(await Bun.file(removedFile).text()).toBe(`${prefix}modified`);
		expect(await parent.readRange("0")).toBe(`${prefix}original`);
	} finally {
		fsSync.closeSync(descriptor);
		race.mockRestore();
	}
});

it("preserves late descriptor writes while cleaning detached files", async () => {
	const { parent, attempt, attemptId } = await fixture(false);
	const staged = await attempt();
	await staged.save("original", "bash");
	const descriptor = fsSync.openSync(path.join(staged.dir, "0.bash.log"), "a");
	const remove = native.exactUnlinkDirect;
	let detached = "";
	const race = vi.spyOn(native, "exactUnlinkDirect").mockImplementationOnce((file, expected) => {
		detached = path.dirname(file);
		fsSync.writeSync(descriptor, "-late");
		return remove(file, expected);
	});
	try {
		await parent.commitAttemptStaging(staged, attemptId);
		expect(await Bun.file(path.join(detached, "0.bash.log")).text()).toBe("original-late");
		expect(await parent.readRange("0")).toBe("original");
	} finally {
		fsSync.closeSync(descriptor);
		race.mockRestore();
	}
});

it("keeps publication when final empty directory cleanup fails", async () => {
	const { parent, attempt, attemptId } = await fixture(false);
	const staged = await attempt();
	await staged.save("candidate", "bash");
	const cleanup = vi.spyOn(fs, "rmdir").mockRejectedValueOnce(new Error("busy"));
	try {
		await parent.commitAttemptStaging(staged, attemptId);
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(await parent.readRange("0")).toBe("candidate");
	} finally {
		cleanup.mockRestore();
	}
});

it("publishes one managed file before reading the next and rolls it back on read failure", async () => {
	const { parent, attempt, attemptId, root } = await fixture(true);
	const staged = await attempt();
	await staged.save("one", "bash");
	await staged.save("two", "read");
	const store = staged.getManagedStore();
	const destination = parent.getManagedStore();
	if (!store || !destination) throw new Error("managed_store_missing");
	const read = store.readExpected.bind(store);
	let first: string | undefined;
	const spy = vi.spyOn(store, "readExpected").mockImplementation(name => {
		if (first !== undefined) {
			expect(destination.readExpected(first)).not.toBeNull();
			return null;
		}
		first = name;
		return read(name);
	});
	try {
		await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toThrow("staged_artifact_missing");
		// Native cleanup can retain a private quarantine. Neither published name may remain visible.
		expect(await Bun.file(path.join(root, "0.bash.log")).exists()).toBe(false);
		expect(await Bun.file(path.join(root, "1.read.log")).exists()).toBe(false);
		expect(await parent.save("next", "read")).toBe("2");
		expect(await parent.readRange("2")).toBe("next");
	} finally {
		spy.mockRestore();
	}
});

it("propagates a transient capture failure without consuming a named-only attempt", async () => {
	const { parent, attempt, attemptId, root } = await fixture(true);
	const staged = await attempt();
	await staged.replaceNamed("0-Worker.md", "worker");
	const store = staged.getManagedStore();
	if (!store) throw new Error("managed_attempt_store_missing");
	const before = (await fs.readdir(root)).sort();
	const failure = new Error("transient capture failure");
	const capture = vi.spyOn(store, "captureTree").mockImplementationOnce(() => {
		throw failure;
	});
	try {
		await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toBe(failure);
		expect((await fs.readdir(root)).sort()).toEqual(before);
	} finally {
		capture.mockRestore();
	}
	await parent.commitAttemptStaging(staged, attemptId);
	expect(await Bun.file(path.join(root, "0-Worker.md")).text()).toBe("worker");
});
