import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { reconcileSpillJournalTargetDevices } from "../src/session/internal/managed-session-scope";
import { bindManagedSpillJournal, parseManagedSpillJournal } from "../src/session/internal/managed-spill-cleanup";
import {
	FileSessionStorage,
	SessionDeleteVerificationError,
	type SessionDerivedArtifactsAuthorization,
	type SessionDerivedArtifactsCleanupResult,
	type SessionDerivedFileIdentity,
} from "../src/session/session-storage";

const temporaryRoots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

interface Fixture {
	readonly root: string;
	readonly sessionsDir: string;
	readonly transcriptPath: string;
	readonly artifactsDir: string;
	readonly storage: FileSessionStorage;
}

function makeFixture(transcriptName = "session.jsonl"): Fixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-derived-cleanup-"));
	temporaryRoots.push(root);
	const sessionsDir = path.join(root, "sessions");
	fs.mkdirSync(sessionsDir);
	const transcriptPath = path.join(sessionsDir, transcriptName);
	fs.writeFileSync(
		transcriptPath,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: "session-id",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: root,
		})}\n`,
	);
	return {
		root,
		sessionsDir,
		transcriptPath,
		artifactsDir: transcriptPath.slice(0, -6),
		storage: new FileSessionStorage(),
	};
}

function sha256File(pathname: string): string {
	return createHash("sha256").update(fs.readFileSync(pathname)).digest("hex");
}

function fileIdentity(pathname: string): SessionDerivedFileIdentity {
	const stat = fs.lstatSync(pathname, { bigint: true });
	return {
		dev: stat.dev,
		ino: stat.ino,
		nlink: stat.nlink,
		size: Number(stat.size),
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		...(stat.birthtimeNs > 0n ? { birthtimeNs: stat.birthtimeNs } : {}),
		sha256: sha256File(pathname),
	};
}

function writeSpill(fixture: Fixture, suffix: string, content: string): string {
	const spillPath = `${fixture.transcriptPath}.spill.${suffix}`;
	fs.writeFileSync(spillPath, content);
	return spillPath;
}

function removeTranscript(fixture: Fixture): void {
	fs.unlinkSync(fixture.transcriptPath);
}

function pathExists(pathname: string): boolean {
	try {
		fs.lstatSync(pathname);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function expectPending(result: SessionDerivedArtifactsCleanupResult): SessionDeleteVerificationError {
	expect(result.kind).toBe("pending");
	if (result.kind !== "pending") throw new Error("Expected derived-artifact cleanup to remain pending");
	expect(result.error).toBeInstanceOf(SessionDeleteVerificationError);
	return result.error;
}

function directorySnapshot(dir: string): Array<Record<string, string | undefined>> {
	return fs
		.readdirSync(dir)
		.sort()
		.map(name => {
			const pathname = path.join(dir, name);
			const stat = fs.lstatSync(pathname, { bigint: true });
			const kind = stat.isDirectory()
				? "directory"
				: stat.isFile()
					? "file"
					: stat.isSymbolicLink()
						? "symlink"
						: "other";
			return {
				name,
				kind,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
				nlink: stat.nlink.toString(),
				size: stat.size.toString(),
				mtimeNs: stat.mtimeNs.toString(),
				sha256: stat.isFile() ? sha256File(pathname) : undefined,
			};
		});
}

async function authorize(
	fixture: Fixture,
	expectedSpillPaths?: readonly string[],
): Promise<SessionDerivedArtifactsAuthorization> {
	const authorization = await fixture.storage.captureSessionDerivedArtifacts(fixture.transcriptPath);
	if (expectedSpillPaths) {
		expect(authorization.spillFiles.map(spill => spill.path).sort()).toEqual([...expectedSpillPaths].sort());
	}
	expect(authorization.transcriptPath).toBe(fixture.transcriptPath);
	const parentStat = fs.lstatSync(fixture.sessionsDir, { bigint: true });
	expect(authorization.parentIdentity.dev).toBe(parentStat.dev);
	expect(authorization.parentIdentity.ino).toBe(parentStat.ino);
	for (const spill of authorization.spillFiles) {
		expect(path.dirname(spill.plannedQuarantinePath)).toBe(fixture.sessionsDir);
		expect(path.basename(spill.plannedQuarantinePath).startsWith(".gjc-delete-spill-")).toBe(true);
		expect(spill.plannedQuarantinePath).not.toBe(spill.path);
		expect(pathExists(spill.plannedQuarantinePath)).toBe(false);
		const observed = fileIdentity(spill.path);
		expect(observed.nlink).toBe(1n);
		expect(spill.identity.dev).toBe(observed.dev);
		expect(spill.identity.ino).toBe(observed.ino);
		expect(spill.identity.nlink).toBe(observed.nlink);
		expect(spill.identity.size).toBe(observed.size);
		expect(spill.identity.mtimeNs).toBe(observed.mtimeNs);
		expect(spill.identity.ctimeNs).toBe(observed.ctimeNs);
		expect(spill.identity.birthtimeNs).toBe(observed.birthtimeNs);
		expect(spill.identity.sha256).toBe(observed.sha256);
	}
	return authorization;
}

const canForcePostDetachScrubFailure = process.platform !== "win32" && process.getuid?.() !== 0;

describe("session derived artifact cleanup", () => {
	it("refuses to authorize a derived spill that is not a single-link regular file", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "index\n");
		const aliasPath = path.join(fixture.sessionsDir, "shared-alias.bin");
		fs.linkSync(spillPath, aliasPath);

		const failure: unknown = await fixture.storage
			.captureSessionDerivedArtifacts(fixture.transcriptPath)
			.catch(error => error);

		expect(failure).toBeInstanceOf(SessionDeleteVerificationError);
		expect((failure as SessionDeleteVerificationError).kind).toBe("identity");
		expect(fs.readFileSync(spillPath, "utf8")).toBe("index\n");
		expect(fs.readFileSync(aliasPath, "utf8")).toBe("index\n");
	});

	it("refuses a single-link replacement at an authorized spill path and preserves its bytes", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);

		fs.unlinkSync(spillPath);
		fs.writeFileSync(spillPath, "replacement-index\n");
		const replacementStat = fs.lstatSync(spillPath, { bigint: true });
		expect(replacementStat.isFile()).toBe(true);
		expect(replacementStat.nlink).toBe(1n);
		expect(sha256File(spillPath)).not.toBe(authorized.identity.sha256);
		const stateBefore = directorySnapshot(fixture.sessionsDir);

		const error = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(error.kind).toBe("identity");
		expect(error.message).toContain("identity_mismatch");
		expect(fs.readFileSync(spillPath, "utf8")).toBe("replacement-index\n");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(stateBefore);
	});

	for (const stage of ["preflight", "native unlink"] as const) {
		it.skipIf(stage === "native unlink" && process.platform === "win32")(
			`preserves a reused spill inode when only ctime differs at ${stage}`,
			async () => {
				const fixture = makeFixture();
				const spill = writeSpill(fixture, "idx", "same bytes\n");
				const current = fileIdentity(spill);
				// Model an earlier generation without depending on inode recycling or clock resolution.
				const earlier = <T extends fs.Stats | fs.BigIntStats | undefined>(stat: T): T => {
					if (stat?.dev === current.dev && stat.ino === current.ino)
						Object.defineProperty(stat, "ctimeNs", { value: current.ctimeNs - 1n });
					return stat;
				};
				const lstat = fs.lstatSync.bind(fs);
				const fstat = fs.fstatSync.bind(fs);
				const named = vi
					.spyOn(fs, "lstatSync")
					.mockImplementation(((pathname: fs.PathLike, options?: unknown) =>
						earlier(lstat(pathname, options as never))) as typeof fs.lstatSync);
				const opened = vi
					.spyOn(fs, "fstatSync")
					.mockImplementation(((fd: number, options?: unknown) =>
						earlier(fstat(fd, options as never))) as typeof fs.fstatSync);
				const authorization = await authorize(fixture, [spill]);
				expect(authorization.spillFiles[0]?.identity).toEqual({ ...current, ctimeNs: current.ctimeNs - 1n });
				removeTranscript(fixture);
				if (stage === "preflight") {
					named.mockRestore();
					opened.mockRestore();
				}
				const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
				const error = expectPending(result);
				expect(error.kind).toBe("identity");
				expect(error.message).toBe(
					stage === "preflight"
						? "Derived artifact identity_mismatch"
						: "Derived artifact deletion rejected: identity_mismatch",
				);
				expect(fs.readFileSync(spill, "utf8")).toBe("same bytes\n");
			},
		);
	}
	// Rewriting the mode advances only ctime, like a same-content replacement that reuses the inode.
	const advanceCtime = (pathname: string): void => {
		const before = fs.statSync(pathname, { bigint: true });
		const deadline = Date.now() + 3_000;
		while (fs.statSync(pathname, { bigint: true }).ctimeNs === before.ctimeNs) {
			if (Date.now() > deadline) throw new Error("ctime did not advance");
			fs.chmodSync(pathname, Number(before.mode & 0o777n));
		}
	};

	it.skipIf(process.platform === "win32").each(["before cleanup", "before native deletion"] as const)(
		"refuses a spill whose ctime changed %s",
		async phase => {
			const fixture = makeFixture();
			const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
			const authorization = await authorize(fixture, [spillPath]);
			const authorized = authorization.spillFiles[0];
			if (!authorized) throw new Error("Expected exactly one authorized spill file");
			removeTranscript(fixture);
			if (phase === "before cleanup") advanceCtime(spillPath);
			else {
				// The second absence check runs after validation, right before the native call.
				const lstat = fs.lstatSync;
				let checks = 0;
				vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
					if (args[0] === fixture.transcriptPath && ++checks === 2) advanceCtime(spillPath);
					return lstat(...args);
				}) as typeof fs.lstatSync);
			}
			const error = expectPending(
				await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
			);
			vi.restoreAllMocks();
			expect(error.kind).toBe("identity");
			const current = fileIdentity(spillPath);
			expect(current.ctimeNs).not.toBe(authorized.identity.ctimeNs);
			expect({ ...current, ctimeNs: authorized.identity.ctimeNs }).toEqual(authorized.identity);
			expect(pathExists(authorized.plannedQuarantinePath)).toBe(false);
		},
	);

	it("keeps spill files when a transcript reappears at the authorized pathname", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		removeTranscript(fixture);

		const replacementTranscript = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "replacement-id",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: fixture.root,
		})}\n`;
		fs.writeFileSync(fixture.transcriptPath, replacementTranscript);
		const stateBefore = directorySnapshot(fixture.sessionsDir);

		const error = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(error.kind).toBe("identity");
		expect(error.message).toBe("Transcript path became occupied during derived-artifact cleanup");
		expect(fs.readFileSync(fixture.transcriptPath, "utf8")).toBe(replacementTranscript);
		expect(fs.readFileSync(spillPath, "utf8")).toBe("authorized-index\n");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(stateBefore);
	});

	it("refuses spill cleanup when the transcript parent directory was replaced", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);

		const retainedDir = path.join(fixture.root, "sessions-retained");
		fs.renameSync(fixture.sessionsDir, retainedDir);
		fs.mkdirSync(fixture.sessionsDir);
		// Moving the file preserves its identity apart from ctime; the parent inode changes.
		fs.renameSync(path.join(retainedDir, path.basename(spillPath)), spillPath);

		const parentStat = fs.lstatSync(fixture.sessionsDir, { bigint: true });
		expect(parentStat.dev).toBe(authorization.parentIdentity.dev);
		expect(parentStat.ino).not.toBe(authorization.parentIdentity.ino);
		expect({ ...fileIdentity(spillPath), ctimeNs: authorized.identity.ctimeNs }).toEqual(authorized.identity);
		const stateBefore = directorySnapshot(fixture.sessionsDir);

		const error = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(error.kind).toBe("stat");
		expect(error.message).toBe("Exact transcript deletion rejected: parent_mismatch");
		expect(fs.readFileSync(spillPath, "utf8")).toBe("authorized-index\n");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(stateBefore);
	});

	it("keeps pending cleanup and files invariant when spill removal fails and is retried", async () => {
		const fixture = makeFixture();
		const spillA = writeSpill(fixture, "idx", "index\n");
		const spillB = writeSpill(fixture, "tail", "tail\n");
		const authorization = await authorize(fixture, [spillA, spillB]);
		expect(authorization.spillFiles).toHaveLength(2);
		const first = authorization.spillFiles[0];
		if (!first) throw new Error("Expected a first authorized spill file");
		removeTranscript(fixture);

		// The first authorized target no longer matches its captured identity, so exact unlink must fail.
		fs.appendFileSync(first.path, "mutated\n");
		const stateBefore = directorySnapshot(fixture.sessionsDir);

		const firstError = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(firstError.kind).toBe("identity");
		expect(firstError.message).toContain("identity_mismatch");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(stateBefore);

		const retryError = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(retryError.kind).toBe(firstError.kind);
		expect(retryError.message).toBe(firstError.message);
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(stateBefore);
		const firstOriginal = first.path === spillA ? "index\n" : "tail\n";
		expect(fs.readFileSync(first.path, "utf8")).toBe(`${firstOriginal}mutated\n`);
		const otherPath = first.path === spillA ? spillB : spillA;
		expect(fs.readFileSync(otherPath, "utf8")).toBe(otherPath === spillA ? "index\n" : "tail\n");
	});

	it("removes only authorized derived spill files and preserves unrelated files and artifacts", async () => {
		const fixture = makeFixture();
		fs.mkdirSync(path.join(fixture.artifactsDir, "nested"), { recursive: true });
		fs.writeFileSync(path.join(fixture.artifactsDir, "artifact.txt"), "artifact payload\n");
		fs.writeFileSync(path.join(fixture.artifactsDir, "nested", "inner.txt"), "nested payload\n");

		const derivedSpills = [
			writeSpill(fixture, "idx", "idx\n"),
			writeSpill(fixture, "tail", "tail\n"),
			writeSpill(fixture, "commit", "commit\n"),
			writeSpill(fixture, "buckets", "buckets\n"),
			writeSpill(fixture, "dict-abc", "dict\n"),
			writeSpill(fixture, "overlay-1", "overlay\n"),
			writeSpill(fixture, "work.tmp", "tmp\n"),
		];
		const foreignSpill = writeSpill(fixture, "foreign", "foreign\n");
		const otherSessionSpill = path.join(fixture.sessionsDir, "other.jsonl.spill.idx");
		fs.writeFileSync(otherSessionSpill, "other session\n");

		const authorization = await authorize(fixture, derivedSpills);
		const artifactsAuthorization = authorization.artifacts;
		if (!artifactsAuthorization) throw new Error("Expected artifact directory authorization");
		const artifactsStat = fs.lstatSync(fixture.artifactsDir, { bigint: true });
		expect(artifactsAuthorization.identity.dev).toBe(artifactsStat.dev);
		expect(artifactsAuthorization.identity.ino).toBe(artifactsStat.ino);
		expect(artifactsAuthorization.identity.nlink).toBe(artifactsStat.nlink);
		expect(artifactsAuthorization.identity.size).toBe(Number(artifactsStat.size));
		expect(artifactsAuthorization.identity.mtimeNs).toBe(artifactsStat.mtimeNs);
		expect(artifactsAuthorization.identity.sha256).toBe("");
		expect(artifactsAuthorization.tree.rootDev).toBe(artifactsStat.dev.toString());
		expect(artifactsAuthorization.tree.rootIno).toBe(artifactsStat.ino.toString());
		expect(artifactsAuthorization.tree.entries.map(entry => entry.relativePath).sort()).toEqual([
			"",
			"artifact.txt",
			"nested",
			"nested/inner.txt",
		]);
		removeTranscript(fixture);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
		expect(result).toEqual({ kind: "cleaned" });

		for (const spillPath of derivedSpills) expect(pathExists(spillPath)).toBe(false);
		expect(fs.readFileSync(foreignSpill, "utf8")).toBe("foreign\n");
		expect(fs.readFileSync(otherSessionSpill, "utf8")).toBe("other session\n");
		expect(fs.readFileSync(path.join(fixture.artifactsDir, "artifact.txt"), "utf8")).toBe("artifact payload\n");
		expect(fs.readFileSync(path.join(fixture.artifactsDir, "nested", "inner.txt"), "utf8")).toBe("nested payload\n");

		const entries = fs.readdirSync(fixture.sessionsDir).sort();
		const scrubbed = entries.filter(name => name.startsWith(".gjc-delete-spill-"));
		if (process.platform === "win32") {
			// Windows exact deletion removes the verified handle without creating a quarantine entry.
			expect(scrubbed).toEqual([]);
		} else {
			// POSIX retains one durable, descriptor-scrubbed quarantine entry per completed spill.
			expect(scrubbed).toHaveLength(derivedSpills.length);
		}
		for (const name of scrubbed) {
			const stat = fs.lstatSync(path.join(fixture.sessionsDir, name), { bigint: true });
			expect(stat.isFile()).toBe(true);
			expect(stat.nlink).toBe(1n);
			expect(stat.size).toBe(0n);
		}
		expect(entries.filter(name => !name.startsWith(".gjc-delete-spill-"))).toEqual(
			[path.basename(fixture.artifactsDir), "other.jsonl.spill.idx", "session.jsonl.spill.foreign"].sort(),
		);

		const replay = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
		if (process.platform === "win32") {
			// A later replay sees only absence: that is not a success receipt on Windows.
			const replayError = expectPending(replay);
			expect(replayError.kind).toBe("stat");
			expect(replayError.message).toContain("completion evidence is missing");
		} else {
			expect(replay).toEqual({ kind: "cleaned" });
		}
	});

	it("refuses authorization replayed against another transcript path", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const otherTranscript = path.join(fixture.sessionsDir, "other.jsonl");
		expect(pathExists(otherTranscript)).toBe(false);

		const error = expectPending(await fixture.storage.deleteSessionDerivedArtifacts(otherTranscript, authorization));
		expect(error.kind).toBe("containment");
		expect(fs.readFileSync(fixture.transcriptPath, "utf8")).toContain('"id":"session-id"');
		expect(fs.readFileSync(spillPath, "utf8")).toBe("authorized-index\n");
		expect(fs.readdirSync(fixture.sessionsDir).sort()).toEqual(["session.jsonl", "session.jsonl.spill.idx"]);
	});

	it("propagates spill listing failures instead of authorizing an empty inventory", async () => {
		const fixture = makeFixture();
		writeSpill(fixture, "idx", "index\n");
		const scan = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
			throw new Error("scan_failed");
		});
		try {
			const failure: unknown = await fixture.storage
				.captureSessionDerivedArtifacts(fixture.transcriptPath)
				.catch(error => error);
			expect(failure).toBeInstanceOf(SessionDeleteVerificationError);
			expect((failure as SessionDeleteVerificationError).kind).toBe("stat");
			expect((failure as Error).message).toContain("listing failed");
		} finally {
			scan.mockRestore();
		}
	});

	it("keeps matching directories out of strict transcript listings but refuses spill directories", async () => {
		const fixture = makeFixture();
		fs.mkdirSync(path.join(fixture.sessionsDir, "notes.jsonl"));
		fs.mkdirSync(`${fixture.transcriptPath}.spill.idx`);
		expect(fixture.storage.listFilesStrictSync(fixture.sessionsDir, "*.jsonl")).toEqual([fixture.transcriptPath]);
		await expect(fixture.storage.captureSessionDerivedArtifacts(fixture.transcriptPath)).rejects.toMatchObject({
			kind: "identity",
		});
	});

	it.skipIf(process.platform === "win32")(
		"refuses a spill swapped for a FIFO without waiting for a writer",
		async () => {
			const fixture = makeFixture();
			const spill = writeSpill(fixture, "idx", "index");
			const fifo = path.join(fixture.root, "fifo");
			const created = Bun.spawnSync(["mkfifo", fifo]);
			expect(created.exitCode).toBe(0);
			const open = fs.openSync.bind(fs);
			let swapped = false;
			vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
				if (file === spill && !swapped) {
					// Never let a regression block the test process itself.
					if (typeof flags !== "number" || !(flags & fs.constants.O_NONBLOCK))
						throw new Error("Blocking spill open");
					fs.renameSync(fifo, spill);
					swapped = true;
				}
				return open(file, flags, mode);
			}) as typeof fs.openSync);
			await expect(fixture.storage.captureSessionDerivedArtifacts(fixture.transcriptPath)).rejects.toMatchObject({
				kind: "identity",
			});
			expect(swapped).toBe(true);
			expect(fs.lstatSync(spill).isFIFO()).toBe(true);
		},
	);

	it("validates every authorized spill before removing any file", async () => {
		const fixture = makeFixture();
		const spillA = writeSpill(fixture, "idx", "index\n");
		const spillB = writeSpill(fixture, "tail", "tail\n");
		const authorization = await authorize(fixture, [spillA, spillB]);
		removeTranscript(fixture);
		fs.appendFileSync(spillB, "mutated\n");
		const stateBefore = directorySnapshot(fixture.sessionsDir);

		const error = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(error.kind).toBe("identity");
		expect(error.message).toContain("identity_mismatch");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(stateBefore);
		expect(fs.readFileSync(spillA, "utf8")).toBe("index\n");
		expect(fs.readFileSync(spillB, "utf8")).toBe("tail\nmutated\n");
	});

	it.skipIf(!canForcePostDetachScrubFailure)(
		"preserves native detach evidence and resumes cleanup after a post-detach scrub failure",
		async () => {
			const fixture = makeFixture();
			const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
			const unrelatedSpill = writeSpill(fixture, "foreign", "foreign\n");
			fs.chmodSync(spillPath, 0o444);
			const authorization = await authorize(fixture, [spillPath]);
			const authorized = authorization.spillFiles[0];
			if (!authorized) throw new Error("Expected exactly one authorized spill file");
			const plannedQuarantinePath = authorized.plannedQuarantinePath;
			removeTranscript(fixture);

			const pending = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
			if (pending.kind !== "pending") throw new Error("Expected post-detach scrub failure to remain pending");
			expect(pending.error).toBeInstanceOf(SessionDeleteVerificationError);
			expect(pending.spillPath).toBe(spillPath);
			expect(pending.plannedQuarantinePath).toBe(plannedQuarantinePath);
			expect(pending.detachedPath).toBe(plannedQuarantinePath);
			expect(fs.lstatSync(spillPath, { bigint: true }).size).toBe(0n);
			expect(fs.readFileSync(plannedQuarantinePath, "utf8")).toBe("authorized-index\n");
			expect(fs.readFileSync(unrelatedSpill, "utf8")).toBe("foreign\n");

			fs.chmodSync(plannedQuarantinePath, 0o600);
			// Native cleanup reported the exchange placeholder. Its pathname alone cannot
			// authorize deleting the current inode, so retry must preserve both files.
			expect(pending.retainedPlaceholderPath).toBe(spillPath);
			const blockedResult = await fixture.storage.deleteSessionDerivedArtifacts(
				fixture.transcriptPath,
				authorization,
				pending,
			);
			if (blockedResult.kind !== "pending") throw new Error("Expected blocked cleanup to remain pending");
			const blockedError = expectPending(blockedResult);
			expect(blockedError.kind).toBe("identity");
			expect(blockedError.message).toBe("Native retained placeholder evidence remains");
			expect(blockedResult.retainedPlaceholderPath).toBe(spillPath);
			expect(blockedResult.detachedPath).toBe(plannedQuarantinePath);
			expect(fs.readFileSync(spillPath, "utf8")).toBe("");
			expect(fs.readFileSync(plannedQuarantinePath, "utf8")).toBe("authorized-index\n");

			// Explicitly resolving that unproven empty inode allows the quarantined payload to resume.
			fs.unlinkSync(spillPath);
			const resumed = await fixture.storage.deleteSessionDerivedArtifacts(
				fixture.transcriptPath,
				authorization,
				blockedResult,
			);
			expect(resumed).toEqual({ kind: "cleaned" });
			expect(pathExists(spillPath)).toBe(false);
			expect(pathExists(plannedQuarantinePath)).toBe(false);
			const recovery = fs.lstatSync(`${plannedQuarantinePath}.recovery`, { bigint: true });
			expect(recovery.isFile()).toBe(true);
			expect(recovery.nlink).toBe(1n);
			expect(recovery.size).toBe(0n);
			expect(fs.readFileSync(unrelatedSpill, "utf8")).toBe("foreign\n");
		},
	);

	it.skipIf(!canForcePostDetachScrubFailure)(
		"keeps completed spill evidence and resumes a later spill after a partial cleanup failure",
		async () => {
			const fixture = makeFixture();
			const spillA = writeSpill(fixture, "idx", "index\n");
			const spillB = writeSpill(fixture, "tail", "tail\n");
			const unrelatedSpill = writeSpill(fixture, "foreign", "foreign\n");
			fs.chmodSync(spillB, 0o444);
			const authorization = await authorize(fixture, [spillA, spillB]);
			const first = authorization.spillFiles.find(spill => spill.path === spillA);
			const second = authorization.spillFiles.find(spill => spill.path === spillB);
			if (!first || !second) throw new Error("Expected both authorized spill files");
			removeTranscript(fixture);

			const pending = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
			if (pending.kind !== "pending") throw new Error("Expected second spill to remain pending");
			expect(pending.spillPath).toBe(spillB);
			expect(pending.detachedPath).toBe(second.plannedQuarantinePath);
			expect(pending.retainedPlaceholderPath).toBe(spillB);
			expect(pending.completedSpills).toEqual([
				{ spillPath: spillA, plannedQuarantinePath: first.plannedQuarantinePath },
			]);
			expect(pathExists(spillA)).toBe(false);
			const firstScrubbed = fs.lstatSync(first.plannedQuarantinePath, { bigint: true });
			expect(firstScrubbed.isFile()).toBe(true);
			expect(firstScrubbed.size).toBe(0n);
			expect(fs.lstatSync(spillB, { bigint: true }).size).toBe(0n);
			expect(fs.readFileSync(second.plannedQuarantinePath, "utf8")).toBe("tail\n");
			expect(fs.readFileSync(unrelatedSpill, "utf8")).toBe("foreign\n");

			fs.chmodSync(second.plannedQuarantinePath, 0o600);
			const blocked = await fixture.storage.deleteSessionDerivedArtifacts(
				fixture.transcriptPath,
				authorization,
				pending,
			);
			if (blocked.kind !== "pending") throw new Error("Expected blocked cleanup to remain pending");
			const blockedError = expectPending(blocked);
			expect(blockedError.kind).toBe("identity");
			expect(blockedError.message).toBe("Native retained placeholder evidence remains");
			expect(blocked.retainedPlaceholderPath).toBe(spillB);
			expect(blocked.detachedPath).toBe(second.plannedQuarantinePath);
			expect(fs.lstatSync(first.plannedQuarantinePath, { bigint: true }).size).toBe(0n);
			expect(fs.readFileSync(second.plannedQuarantinePath, "utf8")).toBe("tail\n");

			// Model residue-free completion using the actual receipt from the partial run.
			fs.unlinkSync(first.plannedQuarantinePath);
			fs.unlinkSync(spillB);
			expect(() => Object.assign(first.identity, { ino: first.identity.ino + 1n })).toThrow(TypeError);
			const forged = structuredClone(authorization);
			const forgedSpill = forged.spillFiles.find(spill => spill.path === first.path);
			if (!forgedSpill) throw new Error("Missing cloned spill");
			forgedSpill.identity.ino += 1n;
			const changed = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, forged, blocked);
			expect(expectPending(changed).kind).toBe("containment");
			expect(fs.readFileSync(second.plannedQuarantinePath, "utf8")).toBe("tail\n");
			const resumed = await fixture.storage.deleteSessionDerivedArtifacts(
				fixture.transcriptPath,
				authorization,
				blocked,
			);
			expect(resumed).toEqual({ kind: "cleaned" });
			expect(pathExists(spillB)).toBe(false);
			expect(pathExists(second.plannedQuarantinePath)).toBe(false);
			const recovered = fs.lstatSync(`${second.plannedQuarantinePath}.recovery`, { bigint: true });
			expect(recovered.size).toBe(0n);
			expect(pathExists(first.plannedQuarantinePath)).toBe(false);
			expect(fs.readFileSync(unrelatedSpill, "utf8")).toBe("foreign\n");
		},
	);

	it("does not treat original path absence alone as completion evidence on any platform", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const unrelatedSpill = writeSpill(fixture, "foreign", "foreign\n");
		const authorization = await authorize(fixture, [spillPath]);
		removeTranscript(fixture);
		fs.unlinkSync(spillPath);

		const error = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(error.kind).toBe("stat");
		expect(error.message).toContain("completion evidence is missing");
		expect(fs.readdirSync(fixture.sessionsDir).sort()).toEqual(["session.jsonl.spill.foreign"]);
		expect(fs.readFileSync(unrelatedSpill, "utf8")).toBe("foreign\n");
	});

	it("rejects a fabricated completion receipt even with both authorized paths", async () => {
		const fixture = makeFixture();
		const spillA = writeSpill(fixture, "idx", "index\n");
		const spillB = writeSpill(fixture, "tail", "tail\n");
		const authorization = await authorize(fixture, [spillA, spillB]);
		const first = authorization.spillFiles.find(spill => spill.path === spillA);
		const second = authorization.spillFiles.find(spill => spill.path === spillB);
		if (!first || !second) throw new Error("Expected both authorized spill files");
		removeTranscript(fixture);
		fs.unlinkSync(spillA);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, {
			plannedQuarantinePath: first.plannedQuarantinePath,
			completedSpills: [{ spillPath: first.path, plannedQuarantinePath: first.plannedQuarantinePath }],
		});
		expect(expectPending(result).kind).toBe("containment");
		expect(pathExists(spillA)).toBe(false);
		expect(fs.readFileSync(spillB, "utf8")).toBe("tail\n");
	});

	it("rejects a completion receipt that does not match an authorized spill", async () => {
		const fixture = makeFixture();
		const spillA = writeSpill(fixture, "idx", "index\n");
		const spillB = writeSpill(fixture, "tail", "tail\n");
		const authorization = await authorize(fixture, [spillA, spillB]);
		const first = authorization.spillFiles.find(spill => spill.path === spillA);
		if (!first) throw new Error("Expected first authorized spill file");
		removeTranscript(fixture);
		fs.unlinkSync(spillA);
		const before = directorySnapshot(fixture.sessionsDir);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, {
			completedSpills: [{ spillPath: first.path, plannedQuarantinePath: `${first.plannedQuarantinePath}-other` }],
		});
		const error = expectPending(result);
		expect(error.kind).toBe("containment");
		expect(error.message).toContain("completion receipt");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(before);
		expect(fs.readFileSync(spillB, "utf8")).toBe("tail\n");
	});

	for (const suffix of ["", ".recovery"]) {
		it.skipIf(process.platform === "win32")(
			`pins the fresh ctime for native unlink at quarantine${suffix}`,
			async () => {
				const fixture = makeFixture();
				const spill = writeSpill(fixture, "idx", "same bytes\n");
				const authorization = await authorize(fixture, [spill]);
				const authorized = authorization.spillFiles[0];
				if (!authorized) throw new Error("Expected one authorized spill");
				removeTranscript(fixture);
				const target = authorized.plannedQuarantinePath + suffix;
				fs.renameSync(spill, target);
				advanceCtime(target);
				const birthtime = fileIdentity(target).birthtimeNs;
				const lstat = fs.lstatSync;
				let checks = 0;
				vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
					if (args[0] === fixture.transcriptPath && ++checks === 2) advanceCtime(target);
					return lstat(...args);
				}) as typeof fs.lstatSync);
				const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
				const error = expectPending(result);
				expect(error.message).toBe(
					birthtime === undefined || birthtime !== authorized.identity.birthtimeNs
						? "Derived artifact identity_mismatch"
						: "Derived artifact deletion rejected: identity_mismatch",
				);
				expect(fs.readFileSync(target, "utf8")).toBe("same bytes\n");
			},
		);

		it.each([
			"changed",
			"missing",
		] as const)(`preserves a detached spill at quarantine${suffix} with changed ctime and %s creation evidence`, async evidence => {
			const fixture = makeFixture();
			const spill = writeSpill(fixture, "idx", "same bytes\n");
			const original = fileIdentity(spill);
			let detached = false;
			// Simulate reuse without relying on the filesystem to recycle a particular inode.
			const generation = <T extends fs.Stats | fs.BigIntStats | undefined>(stat: T): T => {
				if (stat?.dev === original.dev && stat.ino === original.ino) {
					Object.defineProperty(stat, "birthtimeNs", { value: evidence === "missing" ? 0n : detached ? 2n : 1n });
					Object.defineProperty(stat, "ctimeNs", { value: original.ctimeNs - (detached ? 0n : 1n) });
				}
				return stat;
			};
			const lstat = fs.lstatSync.bind(fs);
			const fstat = fs.fstatSync.bind(fs);
			vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: unknown) =>
				generation(lstat(pathname, options as never))) as typeof fs.lstatSync);
			vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: unknown) =>
				generation(fstat(fd, options as never))) as typeof fs.fstatSync);
			const authorization = await authorize(fixture, [spill]);
			const authorized = authorization.spillFiles[0];
			if (!authorized) throw new Error("Expected one authorized spill");
			removeTranscript(fixture);
			const target = authorized.plannedQuarantinePath + suffix;
			fs.renameSync(spill, target);
			detached = true;
			const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
			expect(expectPending(result).message).toBe("Derived artifact identity_mismatch");
			expect(fs.readFileSync(target, "utf8")).toBe("same bytes\n");
		});
	}

	it("cleans a detached spill at its planned quarantine path when the original path is absent", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const unrelatedSpill = writeSpill(fixture, "foreign", "foreign\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);
		fs.renameSync(spillPath, authorized.plannedQuarantinePath);
		expect(pathExists(spillPath)).toBe(false);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
		expect(result).toEqual({ kind: "cleaned" });
		expect(pathExists(authorized.plannedQuarantinePath)).toBe(false);
		if (process.platform === "win32") {
			// The native Windows deletion consumed the verified handle directly, without a quarantine entry.
			expect(pathExists(`${authorized.plannedQuarantinePath}.recovery`)).toBe(false);
		} else {
			const recovery = fs.lstatSync(`${authorized.plannedQuarantinePath}.recovery`, { bigint: true });
			expect(recovery.size).toBe(0n);
		}
		expect(fs.readFileSync(unrelatedSpill, "utf8")).toBe("foreign\n");
	});

	it("preserves native retained evidence until a retry can prove it is gone", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);
		const retainedPath = path.join(fixture.sessionsDir, ".gjc-exact-unlink-placeholder-test");
		fs.writeFileSync(retainedPath, "retained\n");

		const pending = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, {
			spillPath,
			plannedQuarantinePath: authorized.plannedQuarantinePath,
			retainedUnknownPath: retainedPath,
		});
		if (pending.kind !== "pending") throw new Error("Expected retained evidence to remain pending");
		expect(pending.error.message).toContain("retained cleanup evidence remains");
		expect(pending.spillPath).toBe(spillPath);
		expect(pending.retainedUnknownPath).toBe(retainedPath);
		expect(fs.readFileSync(spillPath, "utf8")).toBe("authorized-index\n");

		fs.unlinkSync(retainedPath);
		const resumed = await fixture.storage.deleteSessionDerivedArtifacts(
			fixture.transcriptPath,
			authorization,
			pending,
		);
		expect(resumed).toEqual({ kind: "cleaned" });
		expect(pathExists(spillPath)).toBe(false);
	});

	it("authorizes spill files literally when the transcript basename contains glob metacharacters", async () => {
		const fixture = makeFixture("session[1].jsonl");
		const spillPath = writeSpill(fixture, "idx", "index\n");
		const decoy = path.join(fixture.sessionsDir, "session1.jsonl.spill.idx");
		fs.writeFileSync(decoy, "decoy\n");
		const authorization = await authorize(fixture, [spillPath]);
		expect(authorization.spillFiles).toHaveLength(1);
		removeTranscript(fixture);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
		expect(result).toEqual({ kind: "cleaned" });
		expect(pathExists(spillPath)).toBe(false);
		expect(fs.readFileSync(decoy, "utf8")).toBe("decoy\n");
	});

	it("preserves an unapproved empty replacement at an authorized spill path", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);

		const replacement = path.join(fixture.sessionsDir, "empty-replacement.tmp");
		fs.writeFileSync(replacement, "");
		expect(fs.lstatSync(replacement, { bigint: true }).ino).not.toBe(authorized.identity.ino);
		fs.unlinkSync(spillPath);
		fs.renameSync(replacement, spillPath);
		const before = directorySnapshot(fixture.sessionsDir);

		const error = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(error.kind).toBe("identity");
		expect(error.message).toContain("empty replacement");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(before);
		expect(fs.readFileSync(spillPath, "utf8")).toBe("");
	});

	it("preserves a new empty inode at the original path after successful cleanup", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		removeTranscript(fixture);
		expect(await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization)).toEqual({
			kind: "cleaned",
		});
		expect(pathExists(spillPath)).toBe(false);

		fs.writeFileSync(spillPath, "");
		const before = directorySnapshot(fixture.sessionsDir);
		const error = expectPending(
			await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization),
		);
		expect(error.kind).toBe("identity");
		expect(error.message).toContain("empty replacement");
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(before);
		expect(fs.readFileSync(spillPath, "utf8")).toBe("");
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"re-proves durability of scrubbed detached evidence before completing",
		async () => {
			const fixture = makeFixture();
			const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
			const authorization = await authorize(fixture, [spillPath]);
			const authorized = authorization.spillFiles[0];
			if (!authorized) throw new Error("Expected exactly one authorized spill file");
			removeTranscript(fixture);
			const planned = authorized.plannedQuarantinePath;
			fs.renameSync(spillPath, planned);
			fs.truncateSync(planned, 0);
			fs.chmodSync(planned, 0o444);

			const blocked = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
			if (blocked.kind !== "pending") throw new Error("Expected durability verification to remain pending");
			const error = expectPending(blocked);
			expect(error.kind).toBe("stat");
			expect(error.message).toContain("durability");
			expect(fs.lstatSync(planned, { bigint: true }).size).toBe(0n);

			fs.chmodSync(planned, 0o600);
			const resumed = await fixture.storage.deleteSessionDerivedArtifacts(
				fixture.transcriptPath,
				authorization,
				blocked,
			);
			expect(resumed).toEqual({ kind: "cleaned" });
			expect(fs.lstatSync(planned, { bigint: true }).size).toBe(0n);
		},
	);

	it.skipIf(process.platform === "win32")(
		"rejects a parent directory identity swap before syncing the opened descriptor",
		async () => {
			const fixture = makeFixture();
			const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
			const authorization = await authorize(fixture, [spillPath]);
			const authorized = authorization.spillFiles[0];
			if (!authorized) throw new Error("Expected exactly one authorized spill file");
			removeTranscript(fixture);
			const planned = authorized.plannedQuarantinePath;
			fs.renameSync(spillPath, planned);
			fs.truncateSync(planned, 0);
			const movedDir = path.join(fixture.root, "sessions-retained-parent");
			const realOpenSync = fs.openSync.bind(fs);
			let swapped = false;
			vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
				const pathname = typeof file === "string" ? file : file.toString();
				if (
					!swapped &&
					pathname === fixture.sessionsDir &&
					typeof flags === "number" &&
					(flags & fs.constants.O_DIRECTORY) !== 0
				) {
					swapped = true;
					fs.renameSync(fixture.sessionsDir, movedDir);
					fs.mkdirSync(fixture.sessionsDir);
					fs.renameSync(path.join(movedDir, path.basename(planned)), planned);
				}
				return realOpenSync(file, flags as never, mode as never);
			}) as typeof fs.openSync);

			const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
			const error = expectPending(result);
			expect(error.kind).toBe("stat");
			expect(error.message).toContain("parent_mismatch");
			expect(swapped).toBe(true);
			expect(fs.lstatSync(planned, { bigint: true }).size).toBe(0n);
		},
	);

	it.skipIf(process.platform === "win32")(
		"does not complete when syncing the verified parent descriptor fails",
		async () => {
			const fixture = makeFixture();
			const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
			const authorization = await authorize(fixture, [spillPath]);
			const authorized = authorization.spillFiles[0];
			if (!authorized) throw new Error("Expected exactly one authorized spill file");
			removeTranscript(fixture);
			const planned = authorized.plannedQuarantinePath;
			fs.renameSync(spillPath, planned);
			fs.truncateSync(planned, 0);
			const realOpenSync = fs.openSync.bind(fs);
			const realFsyncSync = fs.fsyncSync.bind(fs);
			let directoryFd: number | undefined;
			vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
				const pathname = typeof file === "string" ? file : file.toString();
				const opened = realOpenSync(file, flags as never, mode as never);
				if (
					pathname === fixture.sessionsDir &&
					typeof flags === "number" &&
					(flags & fs.constants.O_DIRECTORY) !== 0
				)
					directoryFd = opened;
				return opened;
			}) as typeof fs.openSync);
			vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
				if (fd === directoryFd) {
					const failure = new Error("injected parent fsync failure") as NodeJS.ErrnoException;
					failure.code = "EIO";
					throw failure;
				}
				return realFsyncSync(fd);
			});

			const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
			const error = expectPending(result);
			expect(error.kind).toBe("stat");
			expect(error.message).toContain("durability");
			expect(directoryFd).toBeDefined();
			expect(fs.lstatSync(planned, { bigint: true }).size).toBe(0n);
		},
	);

	it("preserves a retained placeholder whose name matches its current inode", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);

		const source = path.join(fixture.sessionsDir, "native-placeholder-source");
		fs.writeFileSync(source, "");
		const sourceStat = fs.lstatSync(source, { bigint: true });
		const provenName = `.gjc-exact-unlink-placeholder-${sourceStat.dev.toString(16)}-${sourceStat.ino.toString(16)}`;
		const provenPath = path.join(fixture.sessionsDir, provenName);
		fs.renameSync(source, provenPath);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, {
			spillPath,
			plannedQuarantinePath: authorized.plannedQuarantinePath,
			retainedPlaceholderPath: provenPath,
			payloadDurable: true,
		});
		const error = expectPending(result);
		expect(error.kind).toBe("identity");
		expect(error.message).toContain("Native retained placeholder evidence remains");
		if (result.kind === "pending") {
			expect(result.spillPath).toBe(spillPath);
			expect(result.plannedQuarantinePath).toBe(authorized.plannedQuarantinePath);
			expect(result.retainedPlaceholderPath).toBe(provenPath);
		}
		expect(pathExists(provenPath)).toBe(true);
		expect(pathExists(spillPath)).toBe(true);
		expect(fs.readFileSync(spillPath, "utf8")).toBe("authorized-index\n");
	});

	it("preserves retained placeholder evidence when no spill files were authorized", async () => {
		const fixture = makeFixture();
		const authorization = await authorize(fixture, []);
		removeTranscript(fixture);
		const placeholder = path.join(fixture.sessionsDir, ".gjc-exact-unlink-placeholder-0-0");
		fs.writeFileSync(placeholder, "");
		const placeholderStat = fs.lstatSync(placeholder, { bigint: true });
		const matchingName = `.gjc-exact-unlink-placeholder-${placeholderStat.dev.toString(16)}-${placeholderStat.ino.toString(16)}`;
		const matchingPath = path.join(fixture.sessionsDir, matchingName);
		fs.renameSync(placeholder, matchingPath);
		const before = directorySnapshot(fixture.sessionsDir);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, {
			retainedPlaceholderPath: matchingPath,
			payloadDurable: true,
		});
		const error = expectPending(result);
		expect(error.kind).toBe("identity");
		expect(error.message).toContain("Native retained placeholder evidence remains");
		if (result.kind === "pending") {
			expect(result.retainedPlaceholderPath).toBe(matchingPath);
			expect(result.spillPath).toBeUndefined();
		}
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(before);
	});

	it("does not rebind unbound retained placeholder evidence to an active spill", async () => {
		const fixture = makeFixture();
		const spillA = writeSpill(fixture, "idx", "index\n");
		const spillB = writeSpill(fixture, "tail", "tail\n");
		const authorization = await authorize(fixture, [spillA, spillB]);
		removeTranscript(fixture);
		const placeholder = path.join(fixture.sessionsDir, ".gjc-exact-unlink-placeholder-unbound");
		fs.writeFileSync(placeholder, "");
		const before = directorySnapshot(fixture.sessionsDir);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, {
			retainedPlaceholderPath: placeholder,
		});
		const error = expectPending(result);
		expect(error.kind).toBe("identity");
		if (result.kind === "pending") {
			expect(result.spillPath).toBeUndefined();
			expect(result.plannedQuarantinePath).toBeUndefined();
			expect(result.retainedPlaceholderPath).toBe(placeholder);
		}
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(before);
	});

	it("preserves a retained placeholder path whose identity is not proven", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);
		const unprovenPath = path.join(fixture.sessionsDir, ".gjc-exact-unlink-placeholder-0-0");
		fs.writeFileSync(unprovenPath, "");
		const before = directorySnapshot(fixture.sessionsDir);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, {
			spillPath,
			plannedQuarantinePath: authorized.plannedQuarantinePath,
			retainedPlaceholderPath: unprovenPath,
		});
		const error = expectPending(result);
		expect(error.kind).toBe("identity");
		expect(error.message).toContain("Native retained placeholder evidence remains");
		if (result.kind === "pending") expect(result.retainedPlaceholderPath).toBe(unprovenPath);
		expect(directorySnapshot(fixture.sessionsDir)).toEqual(before);
		expect(fs.readFileSync(spillPath, "utf8")).toBe("authorized-index\n");
	});

	it("preserves prior pending evidence when transcript reoccupies before active spill selection", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		const transcriptContent = fs.readFileSync(fixture.transcriptPath, "utf8");
		removeTranscript(fixture);
		const retainedPath = path.join(fixture.sessionsDir, ".gjc-retained-unknown-test");
		fs.writeFileSync(retainedPath, "retained\n");
		const prior = {
			spillPath,
			plannedQuarantinePath: authorized.plannedQuarantinePath,
			retainedUnknownPath: retainedPath,
		};
		fs.writeFileSync(fixture.transcriptPath, transcriptContent);

		const first = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, prior);
		if (first.kind !== "pending") throw new Error("Expected transcript reoccupation to remain pending");
		const firstError = expectPending(first);
		expect(firstError.kind).toBe("identity");
		expect(firstError.message).toBe("Transcript path became occupied during derived-artifact cleanup");
		expect(first.spillPath).toBe(spillPath);
		expect(first.plannedQuarantinePath).toBe(authorized.plannedQuarantinePath);
		expect(first.retainedUnknownPath).toBe(retainedPath);

		removeTranscript(fixture);
		const second = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, first);
		if (second.kind !== "pending") throw new Error("Expected prior retained evidence to remain pending");
		const secondError = expectPending(second);
		expect(secondError.kind).toBe("identity");
		expect(secondError.message).toContain("retained cleanup evidence remains");
		expect(second.retainedUnknownPath).toBe(retainedPath);
		expect(fs.readFileSync(spillPath, "utf8")).toBe("authorized-index\n");

		fs.unlinkSync(retainedPath);
		const third = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization, second);
		expect(third).toEqual({ kind: "cleaned" });
	});

	it("refuses to capture derived artifacts after the transcript is gone", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "index\n");
		removeTranscript(fixture);

		const failure: unknown = await fixture.storage
			.captureSessionDerivedArtifacts(fixture.transcriptPath)
			.catch(error => error);

		expect(failure).toBeInstanceOf(SessionDeleteVerificationError);
		expect((failure as SessionDeleteVerificationError).kind).toBe("stat");
		expect(fs.readFileSync(spillPath, "utf8")).toBe("index\n");
	});

	it("refuses to capture when the transcript path is a symlink or directory", async () => {
		const symlinkFixture = makeFixture();
		const symlinkSpill = writeSpill(symlinkFixture, "idx", "index\n");
		const target = path.join(symlinkFixture.root, "real-transcript.jsonl");
		fs.renameSync(symlinkFixture.transcriptPath, target);
		fs.symlinkSync(target, symlinkFixture.transcriptPath);

		const symlinkFailure: unknown = await symlinkFixture.storage
			.captureSessionDerivedArtifacts(symlinkFixture.transcriptPath)
			.catch(error => error);
		expect(symlinkFailure).toBeInstanceOf(SessionDeleteVerificationError);
		expect((symlinkFailure as SessionDeleteVerificationError).kind).toBe("symlink");
		expect(fs.readFileSync(symlinkSpill, "utf8")).toBe("index\n");
		expect(fs.readFileSync(target, "utf8")).toContain('"id":"session-id"');

		const directoryFixture = makeFixture("directory-transcript.jsonl");
		const directorySpill = writeSpill(directoryFixture, "idx", "index\n");
		fs.unlinkSync(directoryFixture.transcriptPath);
		fs.mkdirSync(directoryFixture.transcriptPath);

		const directoryFailure: unknown = await directoryFixture.storage
			.captureSessionDerivedArtifacts(directoryFixture.transcriptPath)
			.catch(error => error);
		expect(directoryFailure).toBeInstanceOf(SessionDeleteVerificationError);
		expect((directoryFailure as SessionDeleteVerificationError).kind).toBe("identity");
		expect(fs.lstatSync(directoryFixture.transcriptPath).isDirectory()).toBe(true);
		expect(fs.readFileSync(directorySpill, "utf8")).toBe("index\n");
	});

	it("binds capture to the caller-verified transcript identity", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "index\n");
		const stat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const expected = {
			dev: stat.dev,
			ino: stat.ino,
			nlink: stat.nlink,
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs,
			sha256: sha256File(fixture.transcriptPath),
		};

		const authorization = await fixture.storage.captureSessionDerivedArtifacts(fixture.transcriptPath, expected);
		expect(authorization.spillFiles.map(spill => spill.path)).toEqual([spillPath]);

		const mismatch: unknown = await fixture.storage
			.captureSessionDerivedArtifacts(fixture.transcriptPath, { ...expected, ino: stat.ino + 1n })
			.catch(error => error);
		expect(mismatch).toBeInstanceOf(SessionDeleteVerificationError);
		expect((mismatch as SessionDeleteVerificationError).kind).toBe("identity");
	});

	it("refuses to authorize a symlink or directory in the derived spill namespace", async () => {
		const symlinkFixture = makeFixture();
		const target = path.join(symlinkFixture.sessionsDir, "target.bin");
		fs.writeFileSync(target, "target\n");
		const symlinkSpill = `${symlinkFixture.transcriptPath}.spill.idx`;
		fs.symlinkSync(target, symlinkSpill);

		const symlinkFailure: unknown = await symlinkFixture.storage
			.captureSessionDerivedArtifacts(symlinkFixture.transcriptPath)
			.catch(error => error);
		expect(symlinkFailure).toBeInstanceOf(SessionDeleteVerificationError);
		expect((symlinkFailure as SessionDeleteVerificationError).kind).toBe("identity");
		expect(fs.lstatSync(symlinkSpill).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(target, "utf8")).toBe("target\n");

		const directoryFixture = makeFixture();
		const directorySpill = `${directoryFixture.transcriptPath}.spill.idx`;
		fs.mkdirSync(directorySpill);
		fs.writeFileSync(path.join(directorySpill, "inner.bin"), "inner\n");

		const directoryFailure: unknown = await directoryFixture.storage
			.captureSessionDerivedArtifacts(directoryFixture.transcriptPath)
			.catch(error => error);
		expect(directoryFailure).toBeInstanceOf(SessionDeleteVerificationError);
		expect((directoryFailure as SessionDeleteVerificationError).kind).toBe("identity");
		expect(fs.lstatSync(directorySpill).isDirectory()).toBe(true);
		expect(fs.readFileSync(path.join(directorySpill, "inner.bin"), "utf8")).toBe("inner\n");
	});

	it("authorizes and cleans derived spills when the transcript basename contains .spill.", async () => {
		const fixture = makeFixture("report.spill.old.jsonl");
		const idxSpill = writeSpill(fixture, "idx", "index\n");
		const tailSpill = writeSpill(fixture, "tail", "tail\n");
		const foreignSpill = writeSpill(fixture, "foreign", "foreign\n");

		const authorization = await authorize(fixture, [idxSpill, tailSpill]);
		removeTranscript(fixture);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
		expect(result).toEqual({ kind: "cleaned" });
		expect(pathExists(idxSpill)).toBe(false);
		expect(pathExists(tailSpill)).toBe(false);
		expect(fs.readFileSync(foreignSpill, "utf8")).toBe("foreign\n");
	});

	it("rechecks transcript absence before each spill removal step", async () => {
		const fixture = makeFixture();
		const spillA = writeSpill(fixture, "idx", "index\n");
		const spillB = writeSpill(fixture, "tail", "tail\n");
		const contents = new Map([
			[spillA, "index\n"],
			[spillB, "tail\n"],
		]);
		const transcriptContent = fs.readFileSync(fixture.transcriptPath, "utf8");
		const authorization = await authorize(fixture, [spillA, spillB]);
		const first = authorization.spillFiles[0];
		const second = authorization.spillFiles[1];
		if (!first || !second) throw new Error("Expected both authorized spill files");
		removeTranscript(fixture);

		const realLstatSync = fs.lstatSync.bind(fs);
		let transcriptChecks = 0;
		vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: unknown) => {
			const value = typeof pathname === "string" ? path.resolve(pathname) : pathname.toString();
			if (value === fixture.transcriptPath) {
				transcriptChecks += 1;
				if (transcriptChecks === 3) fs.writeFileSync(fixture.transcriptPath, transcriptContent);
			}
			return realLstatSync(pathname, options as never);
		}) as typeof fs.lstatSync);

		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization);
		const error = expectPending(result);
		expect(error.kind).toBe("identity");
		expect(error.message).toBe("Transcript path became occupied during derived-artifact cleanup");
		expect(pathExists(first.path)).toBe(false);
		const expected = contents.get(second.path);
		if (expected === undefined) throw new Error("Unexpected authorized spill");
		expect(fs.readFileSync(second.path, "utf8")).toBe(expected);
	});

	for (const mode of ["strict", "explicit"] as const) {
		it(`preserves neighboring transcripts and their indexes under a spill prefix (${mode})`, async () => {
			const fixture = makeFixture("report.spill.old.jsonl");
			const owned = writeSpill(fixture, "idx", "owned");
			const sibling = writeSpill(fixture, "dict-copy.jsonl", "sibling");
			const index = writeSpill(fixture, "dict-copy.jsonl.spill.idx", "sibling-index");
			const other = writeSpill(fixture, "other.jsonl.spill.idx", "other-index");
			if (mode === "strict") {
				const authorization = await authorize(fixture, [owned]);
				removeTranscript(fixture);
				expect(await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization)).toEqual({
					kind: "cleaned",
				});
			} else {
				await fixture.storage.deleteSessionWithArtifacts(fixture.transcriptPath);
			}
			expect(pathExists(owned)).toBe(false);
			expect(fs.readFileSync(sibling, "utf8")).toBe("sibling");
			expect(fs.readFileSync(index, "utf8")).toBe("sibling-index");
			expect(fs.readFileSync(other, "utf8")).toBe("other-index");
		});
	}

	it("ignores a neighboring transcript's artifact directory under the spill prefix", async () => {
		const fixture = makeFixture();
		const owned = writeSpill(fixture, "idx", "owned");
		const neighborTranscript = `${fixture.transcriptPath}.spill.dict-neighbor.jsonl`;
		const neighborArtifacts = neighborTranscript.slice(0, -6);
		fs.writeFileSync(neighborTranscript, '{"type":"session"}\n');
		fs.mkdirSync(neighborArtifacts);
		fs.writeFileSync(path.join(neighborArtifacts, "inner.bin"), "inner\n");

		const authorization = await authorize(fixture, [owned]);
		expect(authorization.spillFiles.map(spill => spill.path)).toEqual([owned]);
		removeTranscript(fixture);

		expect(await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization)).toEqual({
			kind: "cleaned",
		});
		expect(pathExists(owned)).toBe(false);
		expect(fs.lstatSync(neighborArtifacts).isDirectory()).toBe(true);
		expect(fs.readFileSync(path.join(neighborArtifacts, "inner.bin"), "utf8")).toBe("inner\n");
		expect(fs.readFileSync(neighborTranscript, "utf8")).toBe('{"type":"session"}\n');
	});

	it("binds win32 cleanup and retries to the captured spelling in a case-sensitive directory", async () => {
		const fixture = makeFixture("Session.jsonl");
		const owned = writeSpill(fixture, "idx", "owned\n");
		const other = path.join(fixture.sessionsDir, "session.jsonl");
		const foreign = `${other}.spill.tail`;
		fs.writeFileSync(foreign, "foreign\n");
		await fixture.storage.listFilesByMtime(fixture.sessionsDir, "*.jsonl");
		// Model an absent lowercase spelling even on case-insensitive hosts.
		const lstatSync = fs.lstatSync.bind(fs);
		vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: unknown) => {
			if (pathname === other) throw Object.assign(new Error("missing"), { code: "ENOENT" });
			return lstatSync(pathname, options as never);
		}) as typeof fs.lstatSync);
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			const authorization = await authorize(fixture, [owned]);
			const cleanup = (pathname: string) => fixture.storage.deleteSessionDerivedArtifacts(pathname, authorization);
			expect(expectPending(await cleanup(other)).kind).toBe("containment");
			expect(expectPending(await cleanup(fixture.transcriptPath)).kind).toBe("identity");
			expect(fs.readFileSync(owned, "utf8")).toBe("owned\n");
			removeTranscript(fixture);
			expect(expectPending(await cleanup(other)).kind).toBe("containment");
			expect(fs.readFileSync(owned, "utf8")).toBe("owned\n");
			expect(await cleanup(fixture.transcriptPath)).toEqual({ kind: "cleaned" });
			expect(pathExists(owned)).toBe(false);
			expect(fs.readFileSync(foreign, "utf8")).toBe("foreign\n");
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("authorizes and cleans spills for a case-variant transcript spelling on win32", async () => {
		const fixture = makeFixture("Session.jsonl");
		const aliasTranscript = path.join(fixture.sessionsDir, "session.jsonl");
		const requestedSpill = `${aliasTranscript}.spill.idx`;
		const listedSpill = `${fixture.transcriptPath}.spill.idx`;
		if (process.platform !== "win32") {
			vi.spyOn(native, "windowsOrdinalCaseFold").mockImplementation(value => value.toUpperCase());
		}
		if (pathExists(aliasTranscript)) {
			writeSpill(fixture, "idx", "index\n");
		} else {
			// Case sensitivity belongs to the directory, including on Windows. Model the listing
			// and alias lookups only when needed; native unlink always uses a real requested path.
			fs.writeFileSync(requestedSpill, "index\n");
			const readdir = fs.readdirSync.bind(fs);
			vi.spyOn(fs, "readdirSync").mockImplementation(((directory: fs.PathLike, options?: unknown) => {
				if (directory !== fixture.sessionsDir || options !== undefined) return readdir(directory, options as never);
				return readdir(directory).map(name =>
					name === path.basename(requestedSpill) ? path.basename(listedSpill) : name,
				);
			}) as typeof fs.readdirSync);
			const mapAlias = (value: fs.PathLike): fs.PathLike => {
				if (value === aliasTranscript) return fixture.transcriptPath;
				if (value === listedSpill) return requestedSpill;
				return value;
			};
			const lstatSync = fs.lstatSync.bind(fs);
			vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: unknown) =>
				lstatSync(mapAlias(pathname), options as never)) as typeof fs.lstatSync);
			const openSync = fs.openSync.bind(fs);
			vi.spyOn(fs, "openSync").mockImplementation(((pathname: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) =>
				openSync(mapAlias(pathname), flags, mode)) as typeof fs.openSync);
		}
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			const authorization = await fixture.storage.captureSessionDerivedArtifacts(aliasTranscript);
			expect(authorization.transcriptPath).toBe(aliasTranscript);
			expect(authorization.spillFiles.map(spill => spill.path)).toEqual([requestedSpill]);
			removeTranscript(fixture);

			expect(await fixture.storage.deleteSessionDerivedArtifacts(aliasTranscript, authorization)).toEqual({
				kind: "cleaned",
			});
			expect(pathExists(requestedSpill)).toBe(false);
			expect(pathExists(listedSpill)).toBe(false);
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("rejects a modified authorization snapshot and preserves a replacement spill", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const authorized = authorization.spillFiles[0];
		if (!authorized) throw new Error("Expected exactly one authorized spill file");
		removeTranscript(fixture);

		fs.writeFileSync(`${spillPath}.new`, "replacement-index\n");
		fs.renameSync(`${spillPath}.new`, spillPath);
		const replacementIdentity = fileIdentity(spillPath);
		expect(replacementIdentity.ino).not.toBe(authorized.identity.ino);
		expect(() => Object.assign(authorized.identity, replacementIdentity)).toThrow(TypeError);
		const forged = { ...authorization, spillFiles: [{ ...authorized, identity: replacementIdentity }] };
		const result = await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, forged);
		expect(expectPending(result).kind).toBe("containment");
		expectPending(await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization));
		expect(fs.readFileSync(spillPath, "utf8")).toBe("replacement-index\n");
	});
	it("normalizes signed Windows device observations against a rebound spill authorization", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const scrubbedSpillPath = writeSpill(fixture, "tail", "scrubbed-index\n");
		// Prime the native loader while the host platform still matches the installed addon.
		await fixture.storage.listFilesByMtime(fixture.sessionsDir, "*.jsonl");
		const canonicalDev = 0xf1234567n;
		const signedDev = BigInt.asIntN(32, canonicalDev);
		const rawLstat = fs.lstatSync.bind(fs);
		const rawFstat = fs.fstatSync.bind(fs);
		const rawOpen = fs.openSync.bind(fs);
		const rawClose = fs.closeSync.bind(fs);
		const realParentDev = rawLstat(fixture.sessionsDir, { bigint: true }).dev;
		const realSpillDev = rawLstat(spillPath, { bigint: true }).dev;
		const parentRoot = path.resolve(fixture.sessionsDir);
		const underSessions = (target: unknown): boolean => {
			const resolved = path.resolve(String(target));
			return resolved === parentRoot || resolved.startsWith(`${parentRoot}${path.sep}`);
		};
		const withSignedDev = (stat: fs.BigIntStats): fs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: signedDev }) as fs.BigIntStats;
		const descriptors = new Map<number, string>();
		const open = vi.spyOn(fs, "openSync").mockImplementation(((
			target: fs.PathLike,
			flags: fs.OpenMode,
			mode?: fs.Mode,
		) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof fs.openSync);
		const close = vi.spyOn(fs, "closeSync").mockImplementation(((descriptor: number) => {
			try {
				return rawClose(descriptor);
			} finally {
				descriptors.delete(descriptor);
			}
		}) as typeof fs.closeSync);
		const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
			target: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && underSessions(target) ? withSignedDev(stat) : stat;
		}) as typeof fs.lstatSync);
		const fstat = vi.spyOn(fs, "fstatSync").mockImplementation(((
			descriptor: number,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawFstat(descriptor, options) as fs.BigIntStats;
			const mapped = descriptors.get(descriptor);
			return typeof stat.dev === "bigint" && mapped !== undefined && underSessions(mapped)
				? withSignedDev(stat)
				: stat;
		}) as typeof fs.fstatSync);
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			const dev = pathname === spillPath ? realSpillDev : realParentDev;
			return exactUnlink(pathname, {
				...identity,
				dev,
				parentDev: realParentDev,
			});
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			const authorization = await fixture.storage.captureSessionDerivedArtifacts(fixture.transcriptPath);
			expect(authorization.parentIdentity.dev).toBe(canonicalDev);
			expect(authorization.spillFiles).toHaveLength(2);
			expect(authorization.spillFiles.every(spill => spill.identity.dev === canonicalDev)).toBe(true);
			const scrubbed = authorization.spillFiles.find(spill => spill.path === scrubbedSpillPath);
			if (!scrubbed) throw new Error("Expected scrubbed spill authorization");
			fs.renameSync(scrubbedSpillPath, scrubbed.plannedQuarantinePath);
			fs.truncateSync(scrubbed.plannedQuarantinePath, 0);
			removeTranscript(fixture);
			expect(await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization)).toEqual({
				kind: "cleaned",
			});
			expect(pathExists(spillPath)).toBe(false);
			expect(fs.lstatSync(scrubbed.plannedQuarantinePath, { bigint: true }).size).toBe(0n);
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
			unlink.mockRestore();
			fstat.mockRestore();
			lstat.mockRestore();
			close.mockRestore();
			open.mockRestore();
		}
	});

	it("normalizes legacy Windows spill journal devices without serial rebinding", async () => {
		const fixture = makeFixture();
		const spillPath = writeSpill(fixture, "idx", "authorized-index\n");
		const authorization = await authorize(fixture, [spillPath]);
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const transcriptIdentity = {
			canonicalPath: path.resolve(fixture.transcriptPath),
			sessionId: "session-id",
			dev: transcriptStat.dev,
			ino: transcriptStat.ino,
			size: Number(transcriptStat.size),
			mtimeMs: Number(transcriptStat.mtimeMs),
			mtimeNs: transcriptStat.mtimeNs,
			sha256: sha256File(fixture.transcriptPath),
		};
		const target = { path: fixture.transcriptPath, sessionId: "session-id", identity: transcriptIdentity };
		const journal = bindManagedSpillJournal(authorization, target);
		if (!journal) throw new Error("Expected a managed spill journal");
		const canonicalSerial = 0xf1234567n;
		const signedSerial = BigInt.asIntN(32, canonicalSerial);
		const liveSerial = 0x89abcdefn;
		for (const legacySerial of [signedSerial, BigInt.asUintN(64, signedSerial)]) {
			const raw = JSON.parse(
				JSON.stringify(journal, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)),
			) as Record<string, unknown>;
			const legacyDev = legacySerial.toString();
			(raw.targetIdentity as Record<string, unknown>).dev = legacyDev;
			(raw.parentIdentity as Record<string, unknown>).dev = legacyDev;
			for (const spill of raw.spillFiles as Array<{ identity: Record<string, unknown> }>) {
				spill.identity.dev = legacyDev;
			}
			const parsed = parseManagedSpillJournal(raw, {
				...target,
				identity: { ...transcriptIdentity, dev: legacySerial },
			});
			const unchanged = reconcileSpillJournalTargetDevices(
				parsed,
				{ persistedDev: canonicalSerial, identity: { dev: canonicalSerial } },
				"win32",
			);
			expect(unchanged.targetIdentity.dev).toBe(canonicalSerial);
			expect(unchanged.parentIdentity.dev).toBe(canonicalSerial);
			expect(unchanged.spillFiles.map(spill => spill.identity.dev)).toEqual([canonicalSerial]);
			const rebound = reconcileSpillJournalTargetDevices(
				parsed,
				{ persistedDev: canonicalSerial, identity: { dev: liveSerial } },
				"win32",
			);
			expect(rebound.targetIdentity.dev).toBe(liveSerial);
			expect(rebound.parentIdentity.dev).toBe(liveSerial);
			expect(rebound.spillFiles.map(spill => spill.identity.dev)).toEqual([liveSerial]);
		}
	});
});
