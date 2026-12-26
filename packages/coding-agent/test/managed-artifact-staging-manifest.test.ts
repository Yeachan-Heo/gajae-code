import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import {
	ManagedSessionDescendantStore,
	prepareManagedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";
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
	function attempt() {
		const staged = parent.createAttemptStaging(attemptId);
		const child = staged.getManagedStore();
		if (child) stores.push(child);
		return staged;
	}
	return { parent, attempt, attemptId, root };
}

it.skipIf(process.platform === "win32")(
	"never follows a path-backed attempt link at lookup or after opening a stream",
	async () => {
		const { root, attempt } = await fixture(false);
		const staged = attempt();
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
			const prior = attempt();
			const staged = attempt();
			expect(await prior.save("stale", "read")).toBe("0");
			prior.getManagedStore()?.close();
			expect(attempt).toThrow("unmapped_staged_artifact");
			await staged.save("candidate", "bash");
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

		it("refuses two tool files for the same allocated ID", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			const staged = attempt();
			const id = await staged.save("candidate", "bash");
			await staged.replaceNamed(`${id}.read.log`, "duplicate");
			const before = (await fs.readdir(root)).sort();
			await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toThrow("ambiguous_staged_artifact");
			expect((await fs.readdir(root)).sort()).toEqual(before);
		});

		it("rejects nested content before publishing a direct sibling", async () => {
			const { parent, attempt, attemptId, root } = await fixture(managed);
			const staged = attempt();
			await staged.save("candidate", "bash");
			await fs.mkdir(path.join(staged.dir, "nested"), { mode: 0o700 });
			const before = (await fs.readdir(root)).sort();
			await expect(parent.commitAttemptStaging(staged, attemptId)).rejects.toThrow("unsafe_staged_artifact");
			expect((await fs.readdir(root)).sort()).toEqual(before);
		});

		it("discards an unused attempt without rewriting references", async () => {
			const { parent, attempt, attemptId } = await fixture(managed);
			const staged = attempt();
			const beforePublish = vi.fn(() => {});
			await parent.commitAttemptStaging(staged, attemptId, { beforePublish });
			expect(beforePublish).not.toHaveBeenCalled();
			expect(await fs.lstat(staged.dir).catch(error => error.code)).toBe("ENOENT");
		});

		it("fails if a listed file disappears before publication and keeps its ID claimed", async () => {
			const { parent, attempt, attemptId } = await fixture(managed);
			const staged = attempt();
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
			const staged = attempt();
			await staged.save("candidate", "read");
			await staged.replaceNamed("0-Worker.md", "worker");
			await parent.commitAttemptStaging(staged, attemptId);
			expect(await Bun.file(path.join(root, "1.read.log")).text()).toBe("candidate");
			expect(await Bun.file(path.join(root, "0-Worker.md")).text()).toBe("worker");
		});
	});
}

it("publishes one managed file before reading the next and rolls it back on read failure", async () => {
	const { parent, attempt, attemptId, root } = await fixture(true);
	const staged = attempt();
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
	const staged = attempt();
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
