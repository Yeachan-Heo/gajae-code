import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readCommittedArtifactAsync } from "../src/session/internal/artifact-group-reader";
import { encodeArtifactGroup, inspectArtifactReferenceRecord } from "../src/session/internal/artifact-group-record";
import { publishArtifactGroup } from "../src/session/internal/artifact-group-store";
import { type ArtifactNamespaceBinding, createArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const stores: ManagedSessionDescendantStore[] = [];
const first = { tool: "bash", bytes: Buffer.from("left") };
const second = { tool: "ssh", bytes: Buffer.from("right") };
const OTHER_GENERATION = "cccccccc-ccc4-4ccc-8ccc-cccccccccccc";

async function setup() {
	const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "group-read-worker-")));
	const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(parent);
	const binding = await createArtifactNamespace(parent);
	publishArtifactGroup(parent, binding, [first, null, second]);
	return { parent, binding };
}

afterEach(async () => {
	for (const parent of stores.splice(0)) {
		parent.close();
		await fsp.rm(parent.dir, { recursive: true, force: true });
	}
});

function sha256Hex(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function shardPath(binding: ArtifactNamespaceBinding, id: number): string {
	const hex = Math.floor(id / 64)
		.toString(16)
		.padStart(12, "0");
	return path.join(binding.payload.canonicalPath, "+0.shards", ...hex.match(/../g)!);
}

async function replaceLeaf(target: string, bytes: Uint8Array): Promise<void> {
	const original = await fsp.stat(target);
	const temporary = `${target}.replacement`;
	await fsp.writeFile(temporary, bytes);
	await fsp.chmod(temporary, original.mode & 0o777);
	await fsp.rename(temporary, target);
}

function snapshotOwnerRecovery(ownerDir: string): unknown {
	const root = path.join(ownerDir, ".gjc-recovery");
	if (!fs.existsSync(root)) return null;
	const entries: unknown[] = [];
	const visit = (target: string, relative: string): void => {
		const stat = fs.lstatSync(target, { bigint: true });
		const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : "file";
		entries.push([
			relative,
			kind,
			stat.dev.toString(),
			stat.ino.toString(),
			stat.size.toString(),
			stat.mode.toString(),
			stat.mtimeNs.toString(),
			stat.ctimeNs.toString(),
		]);
		if (kind === "symlink") {
			entries.push([relative, "target", fs.readlinkSync(target)]);
			return;
		}
		if (kind === "file") {
			entries.push([relative, "content", fs.readFileSync(target).toString("base64")]);
			return;
		}
		for (const name of fs.readdirSync(target).sort())
			visit(path.join(target, name), relative ? `${relative}/${name}` : name);
	};
	visit(root, "");
	return entries;
}

describe.skipIf(process.platform !== "linux")("offline committed artifact worker reads", () => {
	for (const [id, body, untrusted] of [
		[0, first, false],
		[2, second, true],
	] as const) {
		it.serial(`reads committed group member ${id} through the real worker`, async () => {
			const { parent, binding } = await setup();
			const before = snapshotOwnerRecovery(parent.dir);
			const found = await readCommittedArtifactAsync(parent, binding, id, new AbortController().signal);
			expect(found).not.toBeNull();
			expect(found?.bytes).toEqual(new Uint8Array(body.bytes));
			expect(found?.bytes.buffer.byteLength).toBe(body.bytes.byteLength);
			expect(found?.item).toMatchObject({
				id,
				tool: body.tool,
				size: body.bytes.byteLength,
				digest: sha256Hex(body.bytes),
				untrusted,
			});
			expect(snapshotOwnerRecovery(parent.dir)).toEqual(before);
		});
	}

	for (const id of [1, 64]) {
		it.serial(`returns null for uncommitted member ${id} through the real worker`, async () => {
			const { parent, binding } = await setup();
			const before = snapshotOwnerRecovery(parent.dir);
			expect(await readCommittedArtifactAsync(parent, binding, id, new AbortController().signal)).toBeNull();
			expect(snapshotOwnerRecovery(parent.dir)).toEqual(before);
		});
	}

	it.serial("bounds in-flight reads without queuing and delivers both admitted results", async () => {
		const { parent, binding } = await setup();
		const signal = AbortSignal.timeout(5000);
		expect(await readCommittedArtifactAsync(parent, binding, 1, signal)).toBeNull();
		const left = readCommittedArtifactAsync(parent, binding, 0, signal);
		const right = readCommittedArtifactAsync(parent, binding, 2, signal);
		const extra = readCommittedArtifactAsync(parent, binding, 1, signal);
		const [a, b] = await Promise.all([left, right, expect(extra).rejects.toThrow("artifact_read_busy")]);
		expect(a?.item.id).toBe(0);
		expect(b?.item.id).toBe(2);
	});

	it.serial("rejects a committed group whose body no longer matches the member digest", async () => {
		const { parent, binding } = await setup();
		const shard = shardPath(binding, 0);
		const firstReference = inspectArtifactReferenceRecord(
			await fsp.readFile(path.join(shard, "0.ref")),
			binding.generation,
			0,
		);
		const secondReference = inspectArtifactReferenceRecord(
			await fsp.readFile(path.join(shard, "2.ref")),
			binding.generation,
			2,
		);
		const tampered = { ...firstReference.item, digest: sha256Hex("different") };
		const encoded = encodeArtifactGroup(firstReference.identity, [tampered, secondReference.item]);
		await replaceLeaf(path.join(shard, "0.ref"), encoded.references.get(0)!);
		await replaceLeaf(path.join(shard, "0.commit"), encoded.commit);
		const before = snapshotOwnerRecovery(parent.dir);
		await expect(readCommittedArtifactAsync(parent, binding, 0, new AbortController().signal)).rejects.toThrow(
			"artifact_group_read_refused",
		);
		expect(snapshotOwnerRecovery(parent.dir)).toEqual(before);
	});

	it.serial(
		"selects the source worker outside the checkout despite PI_COMPILED",
		async () => {
			const { parent } = await setup();
			const child = Bun.spawn(
				[process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures/artifact-group-read-source.ts")],
				{
					cwd: parent.dir,
					env: { ...process.env, PI_COMPILED: "true" },
					stdout: "ignore",
					stderr: "pipe",
					timeout: 10000,
				},
			);
			const [exit, stderr] = await Promise.all([child.exited, child.stderr.text()]);
			expect(exit, stderr).toBe(0);
		},
		15000,
	);

	for (const preAborted of [false, true]) {
		it.serial(`propagates the caller abort reason (preAborted=${preAborted})`, async () => {
			const { parent, binding } = await setup();
			const controller = new AbortController();
			const reason = new Error("caller cancelled the group read");
			if (preAborted) controller.abort(reason);
			const before = snapshotOwnerRecovery(parent.dir);
			const pending = readCommittedArtifactAsync(parent, binding, 0, controller.signal);
			if (!preAborted) controller.abort(reason);
			await expect(pending).rejects.toBe(reason);
			expect(snapshotOwnerRecovery(parent.dir)).toEqual(before);
		});
	}

	it.serial("rejects after the owner closes following worker dispatch", async () => {
		const { parent, binding } = await setup();
		const before = snapshotOwnerRecovery(parent.dir);
		// The synchronous dispatch has posted the binding before this close; the
		// parent must revalidate its authority after the first await.
		const pending = readCommittedArtifactAsync(parent, binding, 0, new AbortController().signal);
		parent.close();
		await expect(pending).rejects.toThrow("artifact_read_authority_changed");
		expect(snapshotOwnerRecovery(parent.dir)).toEqual(before);
	});

	const generationMarkers: readonly [
		string,
		(parent: ManagedSessionDescendantStore, binding: ArtifactNamespaceBinding) => string,
	][] = [
		["owner", parent => path.join(parent.dir, "artifact-generation")],
		["namespace", (_parent, binding) => path.join(binding.root.canonicalPath, "generation")],
	];
	for (const [label, marker] of generationMarkers) {
		it.serial(`rejects after the ${label} generation marker is replaced following worker dispatch`, async () => {
			const { parent, binding } = await setup();
			const before = snapshotOwnerRecovery(parent.dir);
			// Replace the marker at the first post-dispatch point, before any await.
			const pending = readCommittedArtifactAsync(parent, binding, 0, new AbortController().signal);
			fs.writeFileSync(marker(parent, binding), OTHER_GENERATION);
			await expect(pending).rejects.toThrow(/artifact_group_read_refused|artifact_read_authority_changed/);
			expect(snapshotOwnerRecovery(parent.dir)).toEqual(before);
		});
	}
});
