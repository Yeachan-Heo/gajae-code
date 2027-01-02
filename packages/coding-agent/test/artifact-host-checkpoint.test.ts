import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isSupportedSessionHeader, parseStoredSessionEntries } from "../src/sdk/session-readonly/format";
import { readSessionMetadata } from "../src/sdk/session-readonly/metadata";
import {
	createHostedArtifactSession,
	type HostedArtifactTarget,
	inspectHostedArtifactSession,
	openHostedWorkerReservations,
	reserveHostedArtifactIds,
} from "../src/session/internal/artifact-host-checkpoint";
import { readArtifactSessionReceipt } from "../src/session/internal/artifact-issuance-receipt";
import { LegacyArtifactGcFence } from "../src/session/internal/legacy-artifact-gc-fence";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";
import { inspectSessionTranscriptFormatBounded } from "../src/session/session-retirement";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

function temporaryRoot(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(dir);
	return dir;
}

function openStore(dir: string): ManagedSessionDescendantStore {
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

interface Dirs {
	host: string;
	parent: string;
	witness: string;
	transcripts: string;
}

interface Fixture {
	dirs: Dirs;
	sessionId: string;
	name: string;
	cwd: string;
	target: HostedArtifactTarget;
}

const evidenceKeys = ["checkpoint", "binding", "transcript", "receipt", "local", "witness"] as const;
type EvidenceKey = (typeof evidenceKeys)[number];

function makeDirs(host?: string): Dirs {
	return {
		host: host ?? temporaryRoot("artifact-host-checkpoint-host-"),
		parent: temporaryRoot("artifact-host-checkpoint-parent-"),
		witness: temporaryRoot("artifact-host-checkpoint-witness-"),
		transcripts: temporaryRoot("artifact-host-checkpoint-transcripts-"),
	};
}

function openTarget(dirs: Dirs, sessionId: string, name: string): HostedArtifactTarget {
	return {
		host: openStore(dirs.host),
		parent: openStore(dirs.parent),
		witness: openStore(dirs.witness),
		transcripts: openStore(dirs.transcripts),
		sessionId,
		name,
	};
}

function makeFixture(options: { dirs?: Dirs; sessionId?: string; name?: string; cwd?: string } = {}): Fixture {
	const dirs = options.dirs ?? makeDirs();
	const sessionId = options.sessionId ?? "host-1";
	const name = options.name ?? "time_host-1.jsonl";
	const cwd = options.cwd ?? temporaryRoot("artifact-host-checkpoint-cwd-");
	return { dirs, sessionId, name, cwd, target: openTarget(dirs, sessionId, name) };
}

async function issuedFixture(options?: {
	dirs?: Dirs;
	sessionId?: string;
	name?: string;
	cwd?: string;
}): Promise<Fixture> {
	const fixture = makeFixture(options);
	await createHostedArtifactSession(fixture.target, fixture.cwd);
	return fixture;
}

function reopen(fixture: Fixture): HostedArtifactTarget {
	for (const store of [fixture.target.host, fixture.target.parent, fixture.target.witness, fixture.target.transcripts])
		store.close();
	fixture.target = openTarget(fixture.dirs, fixture.sessionId, fixture.name);
	return fixture.target;
}

async function treeDigest(...dirs: string[]): Promise<string> {
	const hash = crypto.createHash("sha256");
	async function walk(file: string) {
		const stat = fs.lstatSync(file, { bigint: true });
		hash.update(
			`${file}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`,
		);
		if (stat.isDirectory()) {
			for (const child of fs.readdirSync(file).sort()) await walk(path.join(file, child));
		} else if (stat.isFile()) hash.update(await Bun.file(file).bytes());
	}
	for (const dir of dirs) await walk(dir);
	return hash.digest("hex");
}

function fixtureDigest(...fixtures: Fixture[]): Promise<string> {
	return treeDigest(...new Set(fixtures.flatMap(fixture => Object.values(fixture.dirs))));
}

function transcriptsFile(fixture: Fixture): string {
	return path.join(fixture.dirs.transcripts, fixture.name);
}

function counterPaths(fixture: Fixture): { local: string; witness: string } {
	return {
		local: path.join(fixture.dirs.parent, "artifacts-v2", "control", "next-id"),
		witness: path.join(fixture.dirs.witness, "next-id"),
	};
}

function evidencePaths(fixture: Fixture): Record<EvidenceKey, string> {
	const counters = counterPaths(fixture);
	return {
		checkpoint: path.join(fixture.dirs.host, "artifact-checkpoint"),
		binding: path.join(fixture.dirs.host, "artifact-binding"),
		transcript: transcriptsFile(fixture),
		receipt: path.join(fixture.dirs.witness, "artifact-issuance"),
		local: counters.local,
		witness: counters.witness,
	};
}

function nextId(file: string): number {
	return Number(fs.readFileSync(file).readBigUInt64BE(4));
}

function flipFirstByte(file: string): void {
	const bytes = fs.readFileSync(file);
	bytes.writeUInt8(bytes.readUInt8(0) ^ 0xff, 0);
	fs.writeFileSync(file, bytes);
}

function headerOf(fixture: Fixture): Record<string, unknown> {
	const text = fs.readFileSync(transcriptsFile(fixture), "utf8");
	const newline = text.indexOf("\n");
	expect(newline).toBeGreaterThan(0);
	return JSON.parse(text.slice(0, newline)) as Record<string, unknown>;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact checkpoint", () => {
	it("keeps the counter warm until close, fences pending ranges and resumes cold recovery on reopen", async () => {
		const fixture = await issuedFixture();
		const { target } = fixture;
		const control = path.dirname(counterPaths(fixture).local);
		const expired = Math.floor(Date.now() / 1000) - 3 * 60 * 60;
		const candidate = path.join(
			control,
			".gjc-recovery",
			`.gjc-managed-replace-complete-${process.pid}-0-${expired}`,
		);
		const worker = openHostedWorkerReservations(target);
		try {
			expect(worker.prepare(1).reserve().start).toBe(0);
			// A new writable recovery root would immediately sweep this predecessor.
			await Bun.write(candidate, "expired", { createPath: false });
			fs.chmodSync(candidate, 0o600);
			expect(worker.prepare(2).reserve().start).toBe(1);
			expect(await Bun.file(candidate).text()).toBe("expired");
			const pending = worker.prepare(4);
			worker.close();
			const before = await fixtureDigest(fixture);
			expect(() => pending.reserve()).toThrow("artifact_writer_closed");
			expect(() => worker.prepare(4)).toThrow("artifact_writer_closed");
			expect(await fixtureDigest(fixture)).toBe(before);
		} finally {
			worker.close();
		}
		expect(await reserveHostedArtifactIds(target, 1)).toBe(3);
		expect(await Bun.file(candidate).exists()).toBe(false);
		expect(await inspectHostedArtifactSession(target)).toBe("verified");
	});

	it("rejects reservation exchanges outside the active record, role and direct owner", async () => {
		const fixture = await issuedFixture();
		const { host, parent } = fixture.target;
		const leaf = "artifact-checkpoint";
		const prior = host.readExpected(leaf)!;
		const next = Buffer.from(prior.bytes);
		next.writeBigUInt64BE(1n, 4);
		const wrongRole = Buffer.from(next);
		wrongRole.write("AIW3");
		const beyond = Buffer.from(next);
		beyond.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 2n, 4);
		const root = host.subtreeRootAuthority;
		const reader = new ManagedSessionDescendantStore(
			root,
			host.dir,
			undefined,
			undefined,
			undefined,
			root,
			"read-only",
		);
		const binding = readArtifactSessionReceipt(parent, fixture.target.witness, fixture.sessionId);
		const derived = parent.retainExistingSubtree("artifacts-v2/control", binding.control);
		stores.push(reader, derived);
		const before = await fixtureDigest(fixture);
		const mode = "witnessed-reservation";
		const invalid = "invalid_artifact_reservation_exchange";
		for (const bytes of [
			next.subarray(0, 43),
			Buffer.concat([next, Buffer.alloc(1)]),
			wrongRole,
			prior.bytes,
			beyond,
		])
			expect(() => host.replaceExpected(leaf, bytes, prior, mode)).toThrow(invalid);
		expect(() => host.replaceExpected("next-id", next, prior, mode)).toThrow(invalid);
		const altered = Buffer.from(prior.bytes);
		altered[43] ^= 1;
		expect(() => host.replaceExpected(leaf, next, { ...prior, bytes: altered }, mode)).toThrow(invalid);
		expect(() => reader.replaceExpected(leaf, next, prior, mode)).toThrow("managed_store_read_only");
		expect(() => derived.replaceExpected(leaf, next, prior, mode)).toThrow(
			"artifact_namespace_requires_retained_owner",
		);
		host.close();
		expect(() => host.replaceExpected(leaf, next, prior, mode)).toThrow("Managed descendant root binding changed");
		expect(await fixtureDigest(fixture)).toBe(before);
	});

	it("issues a v7 transcript and verifies after reopening", async () => {
		const fixture = await issuedFixture();
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
		const header = headerOf(fixture);
		const { parent, witness, sessionId } = fixture.target;
		const receipt = readArtifactSessionReceipt(parent, witness, sessionId);
		expect(header).toMatchObject({
			type: "session",
			id: fixture.sessionId,
			version: 7,
			cwd: fixture.cwd,
			artifactGeneration: receipt.generation,
		});
		expect(typeof header.timestamp).toBe("string");
		expect((header.timestamp as string).length).toBeGreaterThan(0);
		expect(header.artifactGeneration).toHaveLength(36);
		expect(header.filesystemScope).toBeUndefined();

		reopen(fixture);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
	});

	it("records the optional confined filesystem scope in the v7 header", async () => {
		const fixture = makeFixture();
		await createHostedArtifactSession(fixture.target, fixture.cwd, "cwd");
		expect(headerOf(fixture)).toMatchObject({ version: 7, filesystemScope: "cwd" });
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
	});

	it("keeps reservations continuous across reopening", async () => {
		const fixture = await issuedFixture();
		expect(await reserveHostedArtifactIds(fixture.target, 2)).toBe(0);
		expect(await reserveHostedArtifactIds(fixture.target, 3)).toBe(2);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
		const counters = counterPaths(fixture);
		expect(nextId(counters.local)).toBe(5);
		expect(nextId(counters.witness)).toBe(5);

		reopen(fixture);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
		expect(await reserveHostedArtifactIds(fixture.target, 1)).toBe(5);
		expect(nextId(counters.local)).toBe(6);
		expect(nextId(counters.witness)).toBe(6);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
	});

	it("issues only the first tree when concurrent creations claim one host", async () => {
		const dirsA = makeDirs();
		const dirsB = makeDirs(dirsA.host);
		const cwd = temporaryRoot("artifact-host-checkpoint-race-cwd-");
		const a = makeFixture({ dirs: dirsA, sessionId: "host-race-a", name: "time_host-race-a.jsonl", cwd });
		const b = makeFixture({ dirs: dirsB, sessionId: "host-race-b", name: "time_host-race-b.jsonl", cwd });
		// Both contenders must pass the empty-directory checks before either publishes.
		const publish = a.target.host.publishNoReplaceSync.bind(a.target.host);
		let contender: Promise<void> | undefined;
		vi.spyOn(a.target.host, "publishNoReplaceSync").mockImplementationOnce((...args) => {
			contender = createHostedArtifactSession(b.target, b.cwd);
			publish(...args);
		});
		const first = createHostedArtifactSession(a.target, a.cwd);
		if (!contender) throw new Error("host claim publication not reached");
		const results = await Promise.allSettled([first, contender]);
		expect(results.map(result => result.status)).toEqual(["rejected", "fulfilled"]);
		expect(await inspectHostedArtifactSession(b.target)).toBe("verified");
		expect(await inspectHostedArtifactSession(a.target)).toBe("unknown");
		expect(fs.existsSync(path.join(dirsA.host, "artifact-checkpoint"))).toBe(true);
		expect(fs.existsSync(transcriptsFile(b))).toBe(true);
		for (const key of ["parent", "witness", "transcripts"] as const) expect(fs.readdirSync(a.dirs[key])).toEqual([]);
	});

	it("rejects both counters restored to older bytes while the host stays current", async () => {
		const fixture = await issuedFixture();
		expect(await reserveHostedArtifactIds(fixture.target, 2)).toBe(0);
		const counters = counterPaths(fixture);
		const past = {
			local: fs.readFileSync(counters.local),
			witness: fs.readFileSync(counters.witness),
		};
		expect(await reserveHostedArtifactIds(fixture.target, 3)).toBe(2);
		const checkpoint = evidencePaths(fixture).checkpoint;
		const hostBytes = fs.readFileSync(checkpoint);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");

		fs.writeFileSync(counters.local, past.local);
		fs.writeFileSync(counters.witness, past.witness);
		const before = await fixtureDigest(fixture);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("unknown");
		await expect(reserveHostedArtifactIds(fixture.target, 1)).rejects.toThrow();
		expect(fs.readFileSync(checkpoint).equals(hostBytes)).toBe(true);
		expect(await fixtureDigest(fixture)).toBe(before);
	});

	it("rejects wrong mappings and names without changing either host", async () => {
		const a = await issuedFixture({ sessionId: "host-a", name: "time_host-a.jsonl" });
		const b = await issuedFixture({ sessionId: "host-b", name: "time_host-b.jsonl" });
		const before = await fixtureDigest(a, b);
		const mismatches: HostedArtifactTarget[] = [
			{ ...a.target, host: b.target.host },
			{ ...a.target, parent: b.target.parent },
			{ ...a.target, witness: b.target.witness },
			{ ...a.target, transcripts: b.target.transcripts },
			{ ...a.target, sessionId: b.sessionId },
			{ ...a.target, name: b.name },
			{ ...a.target, name: "elsewhere.jsonl" },
		];
		for (const target of mismatches) {
			expect(await inspectHostedArtifactSession(target)).toBe("unknown");
			await expect(reserveHostedArtifactIds(target, 1)).rejects.toThrow();
		}
		expect(await inspectHostedArtifactSession(a.target)).toBe("verified");
		expect(await inspectHostedArtifactSession(b.target)).toBe("verified");
		expect(await fixtureDigest(a, b)).toBe(before);
	});

	it("rejects invalid names, relative cwd, aliases and nested roots without claiming anything", async () => {
		const invalidInputs: Array<{ name?: string; cwd?: string }> = [
			{ name: "" },
			{ name: ".hidden.jsonl" },
			{ name: "time_host-1.txt" },
			{ name: "nested/time_host-1.jsonl" },
			{ name: "../time_host-1.jsonl" },
			{ name: "time_host-1.jsonl\\x" },
			{ cwd: "relative-workspace" },
		];
		for (const invalid of invalidInputs) {
			const fixture = makeFixture({
				...(invalid.name === undefined ? {} : { name: invalid.name }),
				...(invalid.cwd === undefined ? {} : { cwd: invalid.cwd }),
			});
			const before = await fixtureDigest(fixture);
			await expect(createHostedArtifactSession(fixture.target, fixture.cwd)).rejects.toThrow();
			expect(await inspectHostedArtifactSession(fixture.target)).toBe("unknown");
			await expect(reserveHostedArtifactIds(fixture.target, 1)).rejects.toThrow();
			expect(await fixtureDigest(fixture)).toBe(before);
		}

		const alias = makeFixture();
		alias.target = { ...alias.target, witness: alias.target.parent };
		const aliasBefore = await fixtureDigest(alias);
		await expect(createHostedArtifactSession(alias.target, alias.cwd)).rejects.toThrow();
		expect(await inspectHostedArtifactSession(alias.target)).toBe("unknown");
		await expect(reserveHostedArtifactIds(alias.target, 1)).rejects.toThrow();
		expect(await fixtureDigest(alias)).toBe(aliasBefore);

		for (const layout of ["host-inside-transcripts", "transcripts-inside-host"] as const) {
			const outer = temporaryRoot("artifact-host-checkpoint-nested-");
			const inner = path.join(outer, "inner");
			fs.mkdirSync(inner, { mode: 0o700 });
			fs.chmodSync(inner, 0o700);
			const parent = temporaryRoot("artifact-host-checkpoint-parent-");
			const witness = temporaryRoot("artifact-host-checkpoint-witness-");
			const dirs: Dirs =
				layout === "host-inside-transcripts"
					? { host: inner, transcripts: outer, parent, witness }
					: { host: outer, transcripts: inner, parent, witness };
			const fixture = makeFixture({ dirs });
			const before = await fixtureDigest(fixture);
			await expect(createHostedArtifactSession(fixture.target, fixture.cwd)).rejects.toThrow();
			expect(await inspectHostedArtifactSession(fixture.target)).toBe("unknown");
			await expect(reserveHostedArtifactIds(fixture.target, 1)).rejects.toThrow();
			expect(await fixtureDigest(fixture)).toBe(before);
		}
	});

	it("rejects insecure roots and permissions without repairing them", async () => {
		const insecureRoot = makeFixture();
		fs.chmodSync(insecureRoot.dirs.host, 0o755);
		const rootBefore = await fixtureDigest(insecureRoot);
		await expect(createHostedArtifactSession(insecureRoot.target, insecureRoot.cwd)).rejects.toThrow();
		expect(await inspectHostedArtifactSession(insecureRoot.target)).toBe("unknown");
		await expect(reserveHostedArtifactIds(insecureRoot.target, 1)).rejects.toThrow();
		expect(await fixtureDigest(insecureRoot)).toBe(rootBefore);

		for (const key of evidenceKeys) {
			const fixture = await issuedFixture();
			const file = evidencePaths(fixture)[key];
			fs.chmodSync(file, 0o644);
			const before = await fixtureDigest(fixture);
			expect(await inspectHostedArtifactSession(fixture.target)).toBe("unknown");
			await expect(reserveHostedArtifactIds(fixture.target, 1)).rejects.toThrow();
			expect(fs.statSync(file).mode & 0o777).toBe(0o644);
			expect(await fixtureDigest(fixture)).toBe(before);
		}
	});

	it("rejects missing and tampered evidence without repair", async () => {
		for (const failure of ["missing", "tampered"] as const) {
			for (const key of evidenceKeys) {
				const fixture = await issuedFixture();
				const file = evidencePaths(fixture)[key];
				if (failure === "missing") fs.unlinkSync(file);
				else flipFirstByte(file);
				const before = await fixtureDigest(fixture);
				expect(await inspectHostedArtifactSession(fixture.target)).toBe("unknown");
				await expect(reserveHostedArtifactIds(fixture.target, 1)).rejects.toThrow();
				expect(await fixtureDigest(fixture)).toBe(before);
			}
		}
	});

	for (const key of ["transcript", "receipt", "binding"] as const) {
		it(`rejects a byte-identical ${key} replacement`, async () => {
			const fixture = await issuedFixture();
			const file = evidencePaths(fixture)[key];
			const original = fs.statSync(file, { bigint: true });
			const bytes = fs.readFileSync(file);
			const replacement = `${file}.replacement`;
			fs.copyFileSync(file, replacement);
			fs.chmodSync(replacement, 0o600);
			fs.renameSync(replacement, file);
			const swapped = fs.statSync(file, { bigint: true });
			expect(swapped.ino).not.toBe(original.ino);
			expect(fs.readFileSync(file).equals(bytes)).toBe(true);
			expect(fs.statSync(file).mode & 0o777).toBe(0o600);

			const before = await fixtureDigest(fixture);
			expect(await inspectHostedArtifactSession(fixture.target)).toBe("unknown");
			await expect(reserveHostedArtifactIds(fixture.target, 1)).rejects.toThrow();
			expect(await fixtureDigest(fixture)).toBe(before);
		});
	}

	it("rejects invalid and impossible reservation counts without advancing evidence", async () => {
		const fixture = await issuedFixture();
		expect(await reserveHostedArtifactIds(fixture.target, 2)).toBe(0);
		for (const count of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 1,
			Number.MAX_SAFE_INTEGER,
		]) {
			const before = await fixtureDigest(fixture);
			await expect(reserveHostedArtifactIds(fixture.target, count)).rejects.toThrow();
			expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
			expect(await fixtureDigest(fixture)).toBe(before);
		}
		expect(await reserveHostedArtifactIds(fixture.target, 1)).toBe(2);
	});

	it("keeps v7 outside ordinary session reading and retirement", async () => {
		const fixture = await issuedFixture();
		const file = transcriptsFile(fixture);
		const content = fs.readFileSync(file, "utf8");
		const header = headerOf(fixture);
		expect(isSupportedSessionHeader(header)).toBe(false);
		expect(() => parseStoredSessionEntries(content)).toThrow("Unsupported session version: 7");
		expect(await readSessionMetadata([file])).toEqual([]);
		const fence = new LegacyArtifactGcFence();
		fence.shareCapacity({ checked: false });
		fence.bindTranscript(fs.lstatSync(file));
		fence.bindInitialRoot(file.slice(0, -".jsonl".length));
		expect(inspectSessionTranscriptFormatBounded(file, fence)).toEqual({
			kind: "unsupported",
			reason: "transcript_unsupported_session_version",
		});
		const before = await fixtureDigest(fixture);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
		expect(await fixtureDigest(fixture)).toBe(before);
	});
});
