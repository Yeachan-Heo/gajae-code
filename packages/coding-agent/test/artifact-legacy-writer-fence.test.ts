import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import { createArtifactNamespace, openArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const refusal = "artifact_namespace_present";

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

	it("keeps ordinary names and unissued lookalikes writable", async () => {
		for (const part of ["payload", "control", "artifacts-v2-similar", "artifacts-v2/payload"]) {
			const directory = path.join(tempRoot(), part);
			expect(await new ArtifactManager(directory).save("normal", "bash")).toBe("0");
			expect(await new ArtifactManager(openStore(directory)).save("normal", "read")).toBe("1");
		}
	});
});
