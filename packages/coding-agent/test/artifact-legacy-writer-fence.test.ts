import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import type { HostedArtifactTarget } from "../src/session/internal/artifact-host-checkpoint";
import { prepareHostedArtifactWriter } from "../src/session/internal/artifact-hosted-writer";
import { createArtifactNamespace, openArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const refusal = "artifact_namespace_present";
const unsafeLink = "unsafe_artifact_link";

function tempRoot() {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-legacy-fence-"));
	roots.push(directory);
	return directory;
}

function openStore(directory: string) {
	const root = managedDirectoryRoot(directory);
	const store = new ManagedSessionDescendantStore(root, root.canonicalPath);
	stores.push(store);
	return store;
}

async function snapshot(root: string) {
	const hash = crypto.createHash("sha256");
	for (const name of fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
		const file = path.join(root, name);
		const stat = fs.lstatSync(file, { bigint: true });
		hash.update([name, stat.ino, stat.mode, stat.size, stat.ctimeNs].join(":"));
		if (stat.isFile()) hash.update(await Bun.file(file).bytes());
	}
	return hash.digest("hex");
}

async function issue() {
	const parent = openStore(tempRoot());
	const binding = await createArtifactNamespace(parent);
	const namespace = openArtifactNamespace(parent, binding);
	try {
		expect(namespace.reserve(3)).toBe(0);
	} finally {
		namespace.close();
	}
	return { parent, binding };
}

const roles = ["host", "parent", "witness", "transcripts"] as const;
type Role = (typeof roles)[number];

function preparedWriter() {
	const dirs = Object.fromEntries(roles.map(role => [role, tempRoot()])) as Record<Role, string>;
	const target: HostedArtifactTarget = {
		host: openStore(dirs.host),
		parent: openStore(dirs.parent),
		witness: openStore(dirs.witness),
		transcripts: openStore(dirs.transcripts),
		sessionId: "writer-host",
		name: "time_writer-host.jsonl",
	};
	const prepared = prepareHostedArtifactWriter(target, tempRoot());
	for (const role of roles) stores.push(prepared.target[role]);
	return { dirs, prepared };
}

afterEach(() => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("legacy artifact writer fence", () => {
	for (const mode of ["path", "store"] as const) {
		it(`does not reissue an empty payload reservation by ${mode}`, async () => {
			const { parent, binding } = await issue();
			const payload = binding.payload.canonicalPath;
			const target =
				mode === "store" ? parent.retainExistingSubtree("artifacts-v2/payload", binding.payload) : payload;
			if (typeof target !== "string") stores.push(target);
			const legacy = new ArtifactManager(target);
			const before = await snapshot(parent.dir);
			await expect(legacy.save("legacy", "bash")).rejects.toThrow(refusal);
			expect(() => legacy.allocateId()).toThrow(refusal);
			await expect(legacy.allocatePath("bash")).rejects.toThrow(refusal);
			await expect(legacy.createAttemptStaging("attempt")).rejects.toThrow(refusal);
			expect(await legacy.publishExactText("legacy")).toMatchObject({ outcome: "failed", diagnostic: refusal });
			expect(await snapshot(parent.dir)).toBe(before);
			const verified = ArtifactManager.openNamespaceManager(parent, binding);
			try {
				expect(await verified.save("verified", "bash")).toBe("3");
			} finally {
				verified.close();
			}
		});

		it(`protects owner, marker, counter and payload from named ${mode} mutations`, async () => {
			const { parent, binding } = await issue();
			const verified = ArtifactManager.openNamespaceManager(parent, binding);
			try {
				expect(await verified.save("body", "read")).toBe("3");
			} finally {
				verified.close();
			}
			for (const [root, probe] of [
				[binding.owner, "artifact-generation"],
				[binding.root, "generation"],
				[binding.control, "next-id"],
				[binding.payload, "3.read.log"],
			] as const) {
				const directory = root.canonicalPath;
				const manager = new ArtifactManager(mode === "path" ? directory : openStore(directory));
				const before = await snapshot(parent.dir);
				await expect(manager.publishNamedNoReplace(".artifact-id-0", Buffer.from("named"))).rejects.toThrow(
					refusal,
				);
				await expect(manager.replaceNamed(probe, "named")).rejects.toThrow(refusal);
				await expect(manager.replaceNamedBytes(probe, Buffer.from("named"))).rejects.toThrow(refusal);
				expect(await manager.removeNamedBestEffort(probe)).toBe(false);
				expect(await snapshot(parent.dir)).toBe(before);
			}
		});
	}

	it("checks the actual ancestor even for missing descendants and opaque aliases", async () => {
		const { binding } = await issue();
		const alias = path.join(tempRoot(), "opaque");
		fs.symlinkSync(binding.payload.canonicalPath, alias, "dir");
		const missing = path.join(alias, ".staging", "child");
		await expect(new ArtifactManager(missing).save("legacy", "read")).rejects.toThrow(refusal);
		expect(fs.existsSync(path.join(alias, ".staging"))).toBe(false);
		await expect(new ArtifactManager(openStore(alias)).save("legacy", "read")).rejects.toThrow(refusal);
	});

	it("refuses legacy writer issuance at every prepared container child by path and store", async () => {
		const { dirs, prepared } = preparedWriter();
		for (const role of roles) {
			const child = prepared.target[role].dir;
			expect(child).toBe(path.join(dirs[role], "writer"));
			expect(fs.existsSync(path.join(child, "artifact-generation"))).toBe(false);
			expect(fs.existsSync(path.join(dirs[role], "artifact-generation"))).toBe(true);
			for (const mode of ["path", "store"] as const) {
				const manager = new ArtifactManager(mode === "path" ? child : openStore(child));
				const before = await snapshot(dirs[role]);
				await expect(manager.save("legacy", "bash")).rejects.toThrow(refusal);
				expect(() => manager.allocateId()).toThrow(refusal);
				expect(() => manager.publishAllocatedSync("0", "read", Buffer.from("late"))).toThrow(refusal);
				await expect(manager.allocatePath("bash")).rejects.toThrow(refusal);
				await expect(manager.createAttemptStaging("attempt")).rejects.toThrow(refusal);
				expect(await manager.publishExactText("legacy")).toMatchObject({ outcome: "failed", diagnostic: refusal });
				await expect(manager.publishNamedNoReplace(".artifact-id-0", Buffer.from("named"))).rejects.toThrow(
					refusal,
				);
				await expect(manager.replaceNamed("named.log", "named")).rejects.toThrow(refusal);
				await expect(manager.replaceNamedBytes("named.log", Buffer.from("named"))).rejects.toThrow(refusal);
				expect(await snapshot(dirs[role])).toBe(before);
			}
		}
	});

	it("checks the prepared container marker through opaque writer aliases and missing descendants", async () => {
		const { dirs, prepared } = preparedWriter();
		const alias = path.join(tempRoot(), "opaque");
		fs.symlinkSync(prepared.target.host.dir, alias, "dir");
		const missing = path.join(alias, ".staging", "child");
		const before = await snapshot(dirs.host);
		await expect(new ArtifactManager(missing).save("legacy", "read")).rejects.toThrow(refusal);
		expect(() => new ArtifactManager(missing).allocateId()).toThrow(refusal);
		expect(fs.existsSync(path.join(alias, ".staging"))).toBe(false);
		expect(await snapshot(dirs.host)).toBe(before);
		const managed = new ArtifactManager(openStore(alias));
		const afterOpen = await snapshot(dirs.host);
		await expect(managed.save("legacy", "read")).rejects.toThrow(refusal);
		expect(() => managed.allocateId()).toThrow(refusal);
		expect(await snapshot(dirs.host)).toBe(afterOpen);
		const nested = path.join(prepared.target.witness.dir, "nested");
		fs.mkdirSync(nested, { mode: 0o700 });
		await Bun.write(path.join(nested, "named.log"), "keep", { mode: 0o600 });
		for (const mode of ["path", "store"] as const) {
			const manager = new ArtifactManager(mode === "path" ? nested : openStore(nested));
			const beforeNested = await snapshot(dirs.witness);
			await expect(manager.save("legacy", "read")).rejects.toThrow(refusal);
			expect(await manager.removeNamedBestEffort("named.log")).toBe(false);
			expect(await snapshot(dirs.witness)).toBe(beforeNested);
		}
	});

	it("rechecks a warm path after its ancestor is redirected", async () => {
		const { binding } = await issue();
		const root = tempRoot();
		const alias = path.join(root, "link");
		fs.mkdirSync(alias, { mode: 0o700 });
		const manager = new ArtifactManager(path.join(alias, "payload"));
		expect(await manager.save("first", "bash")).toBe("0");
		fs.renameSync(alias, path.join(root, "prior"));
		fs.symlinkSync(binding.root.canonicalPath, alias, "dir");
		expect(() => manager.allocateId()).toThrow(refusal);
		expect(() => manager.publishAllocatedSync("0", "read", Buffer.from("late"))).toThrow(refusal);
		await expect(manager.save("late", "bash")).rejects.toThrow(refusal);
		expect(fs.readdirSync(binding.payload.canonicalPath)).toEqual([]);
	});

	it("rejects an issued staging alias even when only the child marker remains", async () => {
		const { parent, binding } = await issue();
		const verified = ArtifactManager.openNamespaceManager(parent, binding);
		const child = await verified.createAttemptStaging("isolated");
		try {
			expect(await child.save("private", "bash")).toBe("0");
			const alias = new ArtifactManager(child.dir, { attemptId: "isolated" });
			await expect(alias.save("legacy", "bash")).rejects.toThrow(refusal);
			fs.unlinkSync(path.join(parent.dir, "artifact-generation"));
			const before = await snapshot(parent.dir);
			await expect(alias.save("legacy", "bash")).rejects.toThrow(refusal);
			expect(await snapshot(parent.dir)).toBe(before);
		} finally {
			child.close();
			verified.close();
		}
	});

	it("refuses replacing links to an issued artifact-generation marker", async () => {
		const { parent, binding } = await issue();
		const marker = path.join(parent.dir, "artifact-generation");
		expect(await Bun.file(marker).text()).toBe(binding.generation);
		for (const kind of ["symlink", "hardlink"] as const) {
			const directory = tempRoot();
			const link = path.join(directory, "marker-link");
			if (kind === "symlink") fs.symlinkSync(marker, link);
			else fs.linkSync(marker, link);
			const manager = new ArtifactManager(directory);
			const beforeDirectory = await snapshot(directory);
			const beforeOwner = await snapshot(parent.dir);
			const links = fs.lstatSync(marker).nlink;
			await expect(manager.replaceNamed("marker-link", "named")).rejects.toThrow(unsafeLink);
			await expect(manager.replaceNamedBytes("marker-link", Buffer.from("bytes"))).rejects.toThrow(unsafeLink);
			expect(fs.lstatSync(marker).nlink).toBe(links);
			expect(await Bun.file(link).text()).toBe(binding.generation);
			if (kind === "symlink") expect(fs.readlinkSync(link)).toBe(marker);
			expect(await snapshot(directory)).toBe(beforeDirectory);
			expect(await snapshot(parent.dir)).toBe(beforeOwner);
		}
		const controlDir = tempRoot();
		const control = path.join(controlDir, "ordinary.log");
		const manager = new ArtifactManager(controlDir);
		await manager.replaceNamedBytes("ordinary.log", Buffer.from("before"));
		await expect(manager.replaceNamedBytes("ordinary.log", Buffer.from("after"))).resolves.toBeUndefined();
		expect(await Bun.file(control).text()).toBe("after");
	});

	for (const mode of ["path", "store"] as const) {
		it(`does not let ordinary ${mode} names create issuance markers`, async () => {
			const root = tempRoot();
			const parent = new ArtifactManager(mode === "store" ? openStore(root) : root);
			const before = await snapshot(root);
			await expect(parent.replaceNamed("artifact-generation", "marker")).rejects.toThrow(refusal);
			await expect(parent.createAttemptStaging("artifact-generation")).rejects.toThrow(refusal);
			expect(await snapshot(root)).toBe(before);
			const child = await parent.createAttemptStaging("ordinary");
			try {
				await child.discardAttemptStaging();
			} catch (error) {
				// POSIX can retain the exact detached directory for separate cleanup.
				if (!(error instanceof Error && error.message === "cleanup_pending")) throw error;
			}
			expect(fs.existsSync(child.dir)).toBe(false);
		});

		it(`checks the ${mode} commit destination before reserving or remapping`, async () => {
			const root = path.join(tempRoot(), "artifacts-v2");
			fs.mkdirSync(root, { mode: 0o700 });
			const parent = new ArtifactManager(mode === "store" ? openStore(root) : root);
			const child = await parent.createAttemptStaging("ordinary");
			expect(await child.save("private", "bash")).toBe("0");
			await child.replaceNamed("generation", "not a marker here");
			const before = await snapshot(root);
			let called = false;
			await expect(
				parent.commitAttemptStaging(child, "ordinary", {
					beforePublish() {
						called = true;
					},
				}),
			).rejects.toThrow(refusal);
			expect(called).toBe(false);
			expect(await snapshot(root)).toBe(before);
			expect(await parent.save("ordinary", "bash")).toBe("0");
			try {
				await child.discardAttemptStaging();
			} catch (error) {
				if (!(error instanceof Error && error.message === "cleanup_pending")) throw error;
			}
			expect(fs.existsSync(child.dir)).toBe(false);
		});

		for (const location of ["attempt", "staging parent", "manager root"]) {
			it(`refuses commit and discard after issuance at the ${location} by ${mode}`, async () => {
				const root = tempRoot();
				const parent = new ArtifactManager(mode === "store" ? openStore(root) : root);
				const staging = await parent.createAttemptStaging("attempt");
				expect(await staging.save("staged", "bash")).toBe("0");
				const owner =
					location === "attempt" ? staging.dir : location === "manager root" ? root : path.dirname(staging.dir);
				const binding = await createArtifactNamespace(openStore(owner));
				expect(await Bun.file(path.join(owner, "artifact-generation")).text()).toBe(binding.generation);
				const before = await snapshot(root);
				await expect(parent.commitAttemptStaging(staging, "attempt")).rejects.toThrow(refusal);
				expect(await snapshot(root)).toBe(before);
				await expect(staging.discardAttemptStaging()).rejects.toThrow(refusal);
				expect(await snapshot(root)).toBe(before);
				expect(await Bun.file(path.join(staging.dir, "0.bash.log")).text()).toBe("staged");
			});
		}
	}

	it("keeps a nested issued tree when discarding an ordinary attempt", async () => {
		const root = tempRoot();
		const staging = await new ArtifactManager(openStore(root)).createAttemptStaging("attempt");
		await expect(staging.replaceNamed("artifact-generation", "marker")).rejects.toThrow(refusal);
		const nested = path.join(staging.dir, "nested");
		fs.mkdirSync(nested, { mode: 0o700 });
		await createArtifactNamespace(openStore(nested));
		const before = await snapshot(root);
		await expect(staging.discardAttemptStaging()).rejects.toThrow(refusal);
		expect(await snapshot(root)).toBe(before);
	});

	it("refuses attempt staging when the managed parent .staging itself is issued", async () => {
		const root = tempRoot();
		const stagingRoot = path.join(root, ".staging");
		fs.mkdirSync(stagingRoot, { mode: 0o700 });
		const binding = await createArtifactNamespace(openStore(stagingRoot));
		expect(await Bun.file(path.join(stagingRoot, "artifact-generation")).text()).toBe(binding.generation);
		const parent = new ArtifactManager(openStore(root));
		const before = await snapshot(root);
		await expect(parent.createAttemptStaging("attempt")).rejects.toThrow(refusal);
		expect(await snapshot(root)).toBe(before);
		expect(fs.existsSync(path.join(stagingRoot, "attempt"))).toBe(false);
	});

	it("rejects creation of a generation marker through an opaque alias", async () => {
		const root = tempRoot();
		const directory = path.join(root, "artifacts-v2");
		const alias = path.join(root, "alias");
		fs.mkdirSync(directory, { mode: 0o700 });
		fs.symlinkSync(directory, alias, "dir");
		const before = await snapshot(root);
		await expect(new ArtifactManager(alias).replaceNamedBytes("generation", Buffer.from("fake"))).rejects.toThrow(
			refusal,
		);
		expect(await snapshot(root)).toBe(before);
		expect(await new ArtifactManager(directory).save("normal", "bash")).toBe("0");
	});

	it("keeps an ordinary same-named writer writable without a container marker", async () => {
		for (const mode of ["path", "store"] as const) {
			const root = tempRoot();
			const directory = path.join(root, "writer");
			fs.mkdirSync(directory, { mode: 0o700 });
			const manager = new ArtifactManager(mode === "path" ? directory : openStore(directory));
			expect(await manager.save("normal", "bash")).toBe("0");
		}
	});

	it("keeps ordinary names and unissued lookalikes writable", async () => {
		for (const part of ["payload", "control", "artifacts-v2-similar", "artifacts-v2/payload"]) {
			const directory = path.join(tempRoot(), part);
			expect(await new ArtifactManager(directory).save("normal", "bash")).toBe("0");
			expect(await new ArtifactManager(openStore(directory)).save("normal", "read")).toBe("1");
		}
	});
});
