import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HostedArtifactTarget } from "../src/session/internal/artifact-host-checkpoint";
import {
	type PreparedHostedArtifactWriter,
	prepareHostedArtifactWriter,
} from "../src/session/internal/artifact-hosted-writer";
import { readArtifactSessionReceipt } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roles = ["host", "parent", "witness", "transcripts"] as const;
type Role = (typeof roles)[number];
type Fixture = { dirs: Record<Role, string>; target: HostedArtifactTarget; cwd: string };
const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

function temporaryRoot(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	fs.chmodSync(dir, 0o700);
	roots.push(dir);
	return dir;
}

function openStore(dir: string): ManagedSessionDescendantStore {
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

function readOnlyStore(dir: string): ManagedSessionDescendantStore {
	const root = managedDirectoryRoot(dir);
	const store = new ManagedSessionDescendantStore(root, dir, undefined, undefined, undefined, root, "read-only");
	stores.push(store);
	return store;
}

function makeContainers(): Fixture {
	const dirs = Object.fromEntries(roles.map(role => [role, temporaryRoot(`hosted-writer-${role}-`)])) as Record<
		Role,
		string
	>;
	const target: HostedArtifactTarget = {
		host: openStore(dirs.host),
		parent: openStore(dirs.parent),
		witness: openStore(dirs.witness),
		transcripts: openStore(dirs.transcripts),
		sessionId: "writer-host",
		name: "time_writer-host.jsonl",
	};
	return { dirs, target, cwd: temporaryRoot("hosted-writer-cwd-") };
}

async function treeDigest(...dirs: string[]): Promise<string> {
	const hash = crypto.createHash("sha256");
	async function walk(file: string) {
		const stat = fs.lstatSync(file, { bigint: true });
		hash.update(
			`${file}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`,
		);
		if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
		else if (stat.isDirectory()) {
			for (const child of fs.readdirSync(file).sort()) await walk(path.join(file, child));
		} else if (stat.isFile()) hash.update(await Bun.file(file).bytes());
	}
	for (const dir of dirs) await walk(dir);
	return hash.digest("hex");
}

const containerDigest = (fixture: Fixture): Promise<string> => treeDigest(...Object.values(fixture.dirs));
const prepare = (fixture: Fixture, target: HostedArtifactTarget = fixture.target) =>
	prepareHostedArtifactWriter(target, fixture.cwd);

function assertNoIssuance(fixture: Fixture): void {
	const child = (role: Role) => path.join(fixture.dirs[role], "writer");
	for (const file of [
		path.join(child("host"), "artifact-checkpoint"),
		path.join(child("host"), "artifact-binding"),
		path.join(child("parent"), "artifact-generation"),
		path.join(child("parent"), "artifacts-v2"),
		path.join(child("witness"), "artifact-issuance"),
		path.join(child("transcripts"), fixture.target.name),
	])
		expect(fs.existsSync(file)).toBe(false);
}

async function expectPrepareFailure(fixture: Fixture, run: () => unknown, message: string): Promise<void> {
	const before = await containerDigest(fixture);
	expect(run).toThrow(message);
	expect(await containerDigest(fixture)).toBe(before);
}

async function expectStartRefusal(
	fixture: Fixture,
	prepared: PreparedHostedArtifactWriter,
	reason = "artifact_writer_refused",
): Promise<void> {
	const before = await containerDigest(fixture);
	const result = await prepared.start(new AbortController().signal).catch((error: unknown) => error);
	expect(result).toEqual(new Error(reason));
	expect(await containerDigest(fixture)).toBe(before);
	assertNoIssuance(fixture);
	await expect(prepared.start(new AbortController().signal)).rejects.toThrow("artifact_writer_closed");
}

afterEach(() => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact writer admission", () => {
	it("issues a generation only through a verified start and allows one start", async () => {
		const fixture = makeContainers();
		const { dirs, target } = fixture;
		const prepared = prepare(fixture);
		for (const role of roles) {
			const container = dirs[role];
			expect(fs.statSync(container).mode & 0o777).toBe(0o700);
			expect(fs.readFileSync(path.join(container, "artifact-generation")).length).toBeGreaterThan(0);
			expect(fs.lstatSync(path.join(container, "writer")).isDirectory()).toBe(true);
			expect(prepared.target[role].dir).toBe(path.join(container, "writer"));
			expect(() => prepared.target[role].ensureDirectory("probe")).toThrow("managed_store_read_only");
		}
		assertNoIssuance(fixture);
		const writer = await prepared.start(new AbortController().signal);
		try {
			const child = prepared.target;
			expect(readArtifactSessionReceipt(child.parent, child.witness, child.sessionId).generation).toBe(
				writer.generation,
			);
			expect(fs.readFileSync(path.join(child.host.dir, "artifact-checkpoint")).subarray(0, 4).toString()).toBe(
				"AHC1",
			);
			const evidence = [
				path.join(child.host.dir, "artifact-binding"),
				path.join(child.parent.dir, "artifact-generation"),
				path.join(child.parent.dir, "artifacts-v2"),
				path.join(child.witness.dir, "artifact-issuance"),
				path.join(child.transcripts.dir, target.name),
			];
			for (const file of evidence) expect(fs.existsSync(file)).toBe(true);
		} finally {
			await writer.close();
		}
		await expect(prepared.start(new AbortController().signal)).rejects.toThrow("artifact_writer_closed");
	});

	it("rejects invalid containers and metadata without changes", async () => {
		const occupied = makeContainers();
		fs.writeFileSync(path.join(occupied.dirs.transcripts, "occupied"), "occupied", { mode: 0o600 });
		await expectPrepareFailure(occupied, () => prepare(occupied), "artifact_id_control_not_empty");
		const readOnly = makeContainers();
		const reader = readOnlyStore(readOnly.dirs.transcripts);
		await expectPrepareFailure(
			readOnly,
			() => prepare(readOnly, { ...readOnly.target, transcripts: reader }),
			"managed_store_read_only",
		);
		const derived = makeContainers();
		const inherited = derived.target.transcripts.deriveSubtree("isolated");
		stores.push(inherited);
		await expectPrepareFailure(
			derived,
			() => prepare(derived, { ...derived.target, transcripts: inherited }),
			"artifact_namespace_requires_retained_owner",
		);
		const closed = makeContainers();
		closed.target.host.close();
		await expectPrepareFailure(closed, () => prepare(closed), "Managed descendant root binding changed");
		const duplicate = makeContainers();
		await expectPrepareFailure(
			duplicate,
			() => prepare(duplicate, { ...duplicate.target, witness: duplicate.target.parent }),
			"artifact_id_witness_overlap",
		);
		const nested = makeContainers();
		const inner = path.join(nested.dirs.host, "inner");
		fs.mkdirSync(inner, { mode: 0o700 });
		fs.chmodSync(inner, 0o700);
		await expectPrepareFailure(
			nested,
			() => prepare(nested, { ...nested.target, transcripts: openStore(inner) }),
			"artifact_id_witness_overlap",
		);
		const metadata: {
			overrides: Partial<Pick<HostedArtifactTarget, "sessionId" | "name">>;
			cwd?: string;
			scope?: "cwd";
			error: string;
		}[] = [
			{ overrides: { sessionId: "../bad" }, error: "invalid_artifact_host_target" },
			{ overrides: { name: "not-a-transcript.txt" }, error: "invalid_artifact_host_target" },
			{ overrides: {}, cwd: "relative", error: "invalid_artifact_host_header" },
			{ overrides: {}, scope: "invalid" as unknown as "cwd", error: "invalid_artifact_host_header" },
		];
		for (const item of metadata) {
			const fixture = makeContainers();
			await expectPrepareFailure(
				fixture,
				() =>
					prepareHostedArtifactWriter(
						{ ...fixture.target, ...item.overrides },
						item.cwd ?? fixture.cwd,
						item.scope,
					),
				item.error,
			);
		}
	});

	it("rejects hidden files, dangling symlinks and inode swaps injected into any child before start", async () => {
		const injections = [
			(child: string) => fs.writeFileSync(path.join(child, ".hidden"), "planted", { mode: 0o600 }),
			(child: string) => fs.chmodSync(child, 0o755),
			(child: string) => fs.symlinkSync("missing-target", path.join(child, ".dangling")),
			(child: string) => {
				fs.renameSync(child, `${child}.displaced`);
				fs.mkdirSync(child, { mode: 0o700 });
				fs.chmodSync(child, 0o700);
			},
		];
		for (const role of roles) {
			for (const inject of injections) {
				const fixture = makeContainers();
				const prepared = prepare(fixture);
				inject(prepared.target[role].dir);
				await expectStartRefusal(fixture, prepared);
			}
		}
	});

	it("preserves an old recovery candidate without issuing or reaping", async () => {
		const fixture = makeContainers();
		const prepared = prepare(fixture);
		const recovery = path.join(prepared.target.host.dir, ".gjc-recovery");
		fs.mkdirSync(recovery, { mode: 0o700 });
		fs.chmodSync(recovery, 0o700);
		const candidateName = ".gjc-managed-remove-929-1-1";
		const candidate = path.join(recovery, candidateName);
		fs.writeFileSync(candidate, "stale evidence", { mode: 0o600 });
		fs.chmodSync(candidate, 0o600);
		const stale = new Date(Date.now() - 24 * 60 * 60 * 1000);
		fs.utimesSync(candidate, stale, stale);
		const candidateBytes = fs.readFileSync(candidate);
		const candidateIno = fs.lstatSync(candidate, { bigint: true }).ino;
		await expectStartRefusal(fixture, prepared);
		expect(fs.readFileSync(candidate)).toEqual(candidateBytes);
		expect(fs.lstatSync(candidate, { bigint: true }).ino).toBe(candidateIno);
		expect(fs.readdirSync(recovery)).toEqual([candidateName]);
		expect(
			fs
				.readdirSync(fixture.dirs.host, { recursive: true, encoding: "utf8" })
				.filter(entry => path.basename(entry) === ".gjc-reaper-cursor"),
		).toEqual([]);
	});

	it("rejects a last-child fault without repairing or deleting it", async () => {
		const fixture = makeContainers();
		const prepared = prepare(fixture);
		const lastChild = prepared.target.transcripts.dir;
		const fault = path.join(lastChild, ".last-fault");
		fs.symlinkSync("missing-target", fault);
		await expectStartRefusal(fixture, prepared);
		expect(fs.readlinkSync(fault)).toBe("missing-target");
		expect(fs.readdirSync(lastChild)).toEqual([".last-fault"]);
	});

	it("does not start after a provisioning fence is replaced with identical bytes", async () => {
		const fixture = makeContainers();
		const prepared = prepare(fixture);
		const marker = path.join(fixture.dirs.transcripts, "artifact-generation");
		await Bun.write(`${marker}.replacement`, await Bun.file(marker).bytes(), { mode: 0o600 });
		fs.renameSync(`${marker}.replacement`, marker);
		const before = await containerDigest(fixture);
		const signal = new AbortController().signal;
		await expect(prepared.start(signal)).rejects.toThrow("artifact_writer_refused");
		expect(await containerDigest(fixture)).toBe(before);
		assertNoIssuance(fixture);
		await expect(prepared.start(signal)).rejects.toThrow("artifact_writer_closed");
	});

	it("does not dispatch after a provisioning fence is replaced with identical bytes", async () => {
		const fixture = makeContainers();
		const prepared = prepare(fixture);
		const signal = new AbortController().signal;
		const writer = await prepared.start(signal);
		try {
			const marker = path.join(fixture.dirs.parent, "artifact-generation");
			await Bun.write(`${marker}.replacement`, await Bun.file(marker).bytes(), { mode: 0o600 });
			fs.renameSync(`${marker}.replacement`, marker);
			const before = await containerDigest(fixture);
			const result = await writer.publish(crypto.randomUUID(), [null], signal).catch((error: unknown) => error);
			expect(result).toEqual(new Error("artifact_writer_refused"));
			expect(await containerDigest(fixture)).toBe(before);
			await expect(writer.publish(crypto.randomUUID(), [null], signal)).rejects.toThrow("artifact_writer_closed");
		} finally {
			await writer.close();
		}
	});

	it("refuses closed provisioning stores and a pre-aborted start", async () => {
		const closed = makeContainers();
		const closedPrepared = prepare(closed);
		for (const role of roles) closed.target[role].close();
		await expectStartRefusal(closed, closedPrepared, "Managed descendant root binding changed");
		const aborted = makeContainers();
		const abortedPrepared = prepare(aborted);
		const controller = new AbortController();
		const reason = new Error("cancelled_before_start");
		controller.abort(reason);
		const before = await containerDigest(aborted);
		await expect(abortedPrepared.start(controller.signal)).rejects.toBe(reason);
		expect(await containerDigest(aborted)).toBe(before);
		assertNoIssuance(aborted);
		await expect(abortedPrepared.start(new AbortController().signal)).rejects.toThrow("artifact_writer_closed");
	});
});

describe("hosted artifact writer production isolation", () => {
	it("keeps the writer and its worker unreachable from production modules", () => {
		const src = path.resolve(import.meta.dir, "../src");
		const tokens = [
			"artifact-hosted-writer",
			"prepareHostedArtifactWriter",
			"openHostedWorkerPublisher",
			"issueHostedWorkerSlot",
			"captureHostedWorkerSlot",
			"openHostedWorkerReservations",
			"inspectHostedWriterWork",
		];
		const expected = new Map<string, string[]>([
			["session/internal/artifact-hosted-writer-worker.ts", ["artifact-hosted-writer", "openHostedWorkerPublisher"]],
			["session/internal/artifact-hosted-writer.ts", ["artifact-hosted-writer", "prepareHostedArtifactWriter"]],
			[
				"session/internal/artifact-host-checkpoint.ts",
				["issueHostedWorkerSlot", "captureHostedWorkerSlot", "openHostedWorkerReservations"],
			],
			[
				"session/internal/artifact-group-store.ts",
				[
					"openHostedWorkerPublisher",
					"issueHostedWorkerSlot",
					"captureHostedWorkerSlot",
					"openHostedWorkerReservations",
					"inspectHostedWriterWork",
				],
			],
		]);
		const runtimeImport = /(?:^|\n)\s*import\s+(?!type\b)[^\n]*from\s+["'][^"']*artifact-hosted-writer["']/;
		const dynamicImport = /import\(\s*["'][^"']*artifact-hosted-writer["']/;
		const workerSpawn = /new Worker\([\s\S]{0,200}artifact-hosted-writer-worker\.ts/;
		const hits = new Map<string, string[]>();
		for (const entry of fs
			.readdirSync(src, { recursive: true, encoding: "utf8" })
			.filter(file => file.endsWith(".ts") && file !== path.join("internal-urls", "docs-index.generated.ts"))) {
			const relative = entry.split(path.sep).join("/");
			const text = fs.readFileSync(path.join(src, entry), "utf8");
			const found = tokens.filter(token => text.includes(token));
			if (found.length) hits.set(relative, found);
			expect(runtimeImport.test(text), `${relative} imports the writer at runtime`).toBe(false);
			expect(dynamicImport.test(text), `${relative} dynamically imports the writer`).toBe(false);
			if (workerSpawn.test(text)) expect(relative).toBe("session/internal/artifact-hosted-writer.ts");
		}
		expect(Object.fromEntries(hits)).toEqual(Object.fromEntries(expected));
	});
});
