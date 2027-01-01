import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	createHostedArtifactSession,
	type HostedArtifactTarget,
	inspectHostedArtifactSession,
	reserveHostedArtifactIds,
} from "../src/session/internal/artifact-host-checkpoint";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];

const sessionId = "host-1";
const name = "time_host-1.jsonl";

interface HostedRoots {
	readonly host: string;
	readonly parent: string;
	readonly witness: string;
	readonly transcripts: string;
}

function temporaryRoot(prefix: string): string {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(directory);
	return directory;
}

function freshRoots(prefix: string): HostedRoots {
	return {
		host: temporaryRoot(`${prefix}host-`),
		parent: temporaryRoot(`${prefix}parent-`),
		witness: temporaryRoot(`${prefix}witness-`),
		transcripts: temporaryRoot(`${prefix}transcripts-`),
	};
}

function openStore(directory: string, readOnly = false): ManagedSessionDescendantStore {
	const root = managedDirectoryRoot(directory);
	return readOnly
		? new ManagedSessionDescendantStore(root, directory, undefined, undefined, undefined, root, "read-only")
		: new ManagedSessionDescendantStore(root, directory);
}

function openTarget(hosted: HostedRoots, readOnly: boolean): HostedArtifactTarget {
	return {
		host: openStore(hosted.host, readOnly),
		parent: openStore(hosted.parent, readOnly),
		witness: openStore(hosted.witness, readOnly),
		transcripts: openStore(hosted.transcripts, readOnly),
		sessionId,
		name,
	};
}

function closeTarget(target: HostedArtifactTarget): void {
	target.transcripts.close();
	target.witness.close();
	target.parent.close();
	target.host.close();
}

async function treeDigest(...directories: string[]): Promise<string> {
	const hash = crypto.createHash("sha256");
	async function walk(file: string): Promise<void> {
		const stat = fs.lstatSync(file, { bigint: true });
		hash.update(
			`${file}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`,
		);
		if (stat.isDirectory()) {
			for (const child of fs.readdirSync(file).sort()) await walk(path.join(file, child));
		} else if (stat.isFile()) hash.update(await Bun.file(file).bytes());
	}
	for (const directory of directories) await walk(directory);
	return hash.digest("hex");
}

function runChild(script: string, env: Record<string, string>) {
	return Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
		cwd: path.join(import.meta.dir, "../src/session/internal"),
		env: { ...process.env, ...env },
		timeout: 8000,
	});
}

const CHILD_SCRIPT = `
import { createHostedArtifactSession, reserveHostedArtifactIds } from "./artifact-host-checkpoint";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";

const open = (dir) => new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
const host = open(process.env.HOST_ROOT);
const parent = open(process.env.PARENT_ROOT);
const witness = open(process.env.WITNESS_ROOT);
const transcripts = open(process.env.TRANSCRIPTS_ROOT);
const target = {
	host,
	parent,
	witness,
	transcripts,
	sessionId: process.env.SESSION_ID,
	name: process.env.NAME,
};
const point = process.env.CRASH_POINT;
const kill = () => process.kill(process.pid, "SIGKILL");
const checkpoint = "artifact-checkpoint";

if (point === "create-host-publish") {
	const publish = host.publishNoReplaceSync.bind(host);
	host.publishNoReplaceSync = (...args) => {
		const result = publish(...args);
		if (args[0] === checkpoint) kill();
		return result;
	};
} else if (point === "create-host-replace-before" || point === "create-host-replace-after") {
	const replace = host.replaceExpected.bind(host);
	host.replaceExpected = (...args) => {
		if (point === "create-host-replace-before") kill();
		const result = replace(...args);
		if (point === "create-host-replace-after") kill();
		return result;
	};
}

try {
	if (process.env.SCOPE) await createHostedArtifactSession(target, process.env.CWD, "cwd");
	else await createHostedArtifactSession(target, process.env.CWD);
	const replace = ManagedSessionDescendantStore.prototype.replaceExpected;
	ManagedSessionDescendantStore.prototype.replaceExpected = function(...args) {
		const result = replace.apply(this, args);
		const lane = this === host ? 'host' : this === witness ? 'witness' : 'local';
		if (point === 'reserve-' + lane + '-replace-after') kill();
		return result;
	};
	await reserveHostedArtifactIds(target, 1);
	if (point === "reserve-return") kill();
} finally {
	transcripts.close();
	witness.close();
	parent.close();
	host.close();
}
`;

type CrashPoint =
	| "create-host-publish"
	| "create-host-replace-before"
	| "create-host-replace-after"
	| "reserve-host-replace-after"
	| "reserve-witness-replace-after"
	| "reserve-local-replace-after"
	| "reserve-return";

const scenarios: Array<{ point: CrashPoint; expected: "verified" | "unknown"; scope?: "cwd" }> = [
	// A completed but unreturned reservation is a gap, not permission to reuse its ID.
	{ point: "create-host-publish", expected: "unknown" },
	{ point: "create-host-replace-before", expected: "unknown" },
	{ point: "create-host-replace-after", expected: "verified" },
	{ point: "reserve-host-replace-after", expected: "unknown" },
	{ point: "reserve-witness-replace-after", expected: "unknown" },
	{ point: "reserve-local-replace-after", expected: "verified" },
	{ point: "reserve-return", expected: "verified", scope: "cwd" },
];

async function assertCrashReopen(point: CrashPoint, expected: "verified" | "unknown", scope?: "cwd"): Promise<void> {
	const hosted = freshRoots("artifact-host-checkpoint-");
	const cwd = temporaryRoot("artifact-host-checkpoint-cwd-");
	const env: Record<string, string> = {
		HOST_ROOT: hosted.host,
		PARENT_ROOT: hosted.parent,
		WITNESS_ROOT: hosted.witness,
		TRANSCRIPTS_ROOT: hosted.transcripts,
		CWD: cwd,
		SESSION_ID: sessionId,
		NAME: name,
		CRASH_POINT: point,
	};
	if (scope) env.SCOPE = scope;
	const child = runChild(CHILD_SCRIPT, env);
	expect(child.signalCode, child.stderr.toString()).toBe("SIGKILL");

	// Read-only inspection must neither repair interrupted state nor mutate any root.
	const readRoots = [hosted.host, hosted.parent, hosted.witness, hosted.transcripts] as const;
	const beforeRead = await treeDigest(...readRoots);
	const reader = openTarget(hosted, true);
	try {
		expect(await inspectHostedArtifactSession(reader)).toBe(expected);
	} finally {
		closeTarget(reader);
	}
	expect(await treeDigest(...readRoots)).toBe(beforeRead);

	// Opening a writable owner may advance its native reaper before the reissue
	// is refused; compare only after that open so its effect is not conflated.
	const writer = openTarget(hosted, false);
	try {
		const afterOpen = await treeDigest(...readRoots);
		await expect(createHostedArtifactSession(writer, cwd, scope)).rejects.toThrow();
		expect(await treeDigest(...readRoots)).toBe(afterOpen);
		if (expected === "verified") {
			expect(await reserveHostedArtifactIds(writer, 1)).toBe(point.startsWith("reserve-") ? 1 : 0);
		} else {
			await expect(reserveHostedArtifactIds(writer, 1)).rejects.toThrow();
			expect(await treeDigest(...readRoots)).toBe(afterOpen);
		}
	} finally {
		closeTarget(writer);
	}
}

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact checkpoint crash", () => {
	for (const { point, expected, scope } of scenarios) {
		it(`reopens read-only as ${expected} after SIGKILL at ${point} and refuses reissue`, async () => {
			await assertCrashReopen(point, expected, scope);
		}, 15000);
	}
});
