import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	FileSessionStorage,
	SessionDeleteVerificationError,
	type SessionDerivedArtifactsAuthorization,
	type SessionDerivedArtifactsCleanupResult,
	type SessionStorageFileIdentity,
} from "../src/session/session-storage";

const temporaryRoots: string[] = [];

afterEach(() => {
	for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

interface Fixture {
	readonly root: string;
	readonly sessionsDir: string;
	readonly transcriptPath: string;
	readonly artifactsDir: string;
	readonly storage: FileSessionStorage;
}

function makeFixture(): Fixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-derived-cleanup-"));
	temporaryRoots.push(root);
	const sessionsDir = path.join(root, "sessions");
	fs.mkdirSync(sessionsDir);
	const transcriptPath = path.join(sessionsDir, "session.jsonl");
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

function fileIdentity(pathname: string): SessionStorageFileIdentity {
	const stat = fs.lstatSync(pathname, { bigint: true });
	return {
		dev: stat.dev,
		ino: stat.ino,
		nlink: stat.nlink,
		size: Number(stat.size),
		mtimeNs: stat.mtimeNs,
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
	const parentStat = fs.lstatSync(fixture.sessionsDir, { bigint: true });
	expect(authorization.parentIdentity.dev).toBe(parentStat.dev);
	expect(authorization.parentIdentity.ino).toBe(parentStat.ino);
	for (const spill of authorization.spillFiles) {
		const observed = fileIdentity(spill.path);
		expect(observed.nlink).toBe(1n);
		expect(spill.identity.dev).toBe(observed.dev);
		expect(spill.identity.ino).toBe(observed.ino);
		expect(spill.identity.nlink).toBe(observed.nlink);
		expect(spill.identity.size).toBe(observed.size);
		expect(spill.identity.mtimeNs).toBe(observed.mtimeNs);
		expect(spill.identity.sha256).toBe(observed.sha256);
	}
	return authorization;
}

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
		// Moving the file preserves every authorized file identity; only the parent inode changes.
		fs.renameSync(path.join(retainedDir, path.basename(spillPath)), spillPath);

		const parentStat = fs.lstatSync(fixture.sessionsDir, { bigint: true });
		expect(parentStat.dev).toBe(authorization.parentIdentity.dev);
		expect(parentStat.ino).not.toBe(authorization.parentIdentity.ino);
		expect(fileIdentity(spillPath)).toEqual(authorized.identity);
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
		for (const name of scrubbed) {
			const stat = fs.lstatSync(path.join(fixture.sessionsDir, name), { bigint: true });
			expect(stat.isFile()).toBe(true);
			expect(stat.nlink).toBe(1n);
			expect(stat.size).toBe(0n);
		}
		expect(entries.filter(name => !name.startsWith(".gjc-delete-spill-"))).toEqual(
			[path.basename(fixture.artifactsDir), "other.jsonl.spill.idx", "session.jsonl.spill.foreign"].sort(),
		);

		expect(await fixture.storage.deleteSessionDerivedArtifacts(fixture.transcriptPath, authorization)).toEqual({
			kind: "cleaned",
		});
	});
});
