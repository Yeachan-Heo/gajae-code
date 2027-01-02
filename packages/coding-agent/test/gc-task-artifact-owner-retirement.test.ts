import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeExactUnlinkResult } from "@gajae-code/natives";
import * as native from "@gajae-code/natives";
import { collectGcDiskReport, resolveGcDiskPolicy } from "../src/gjc-runtime/gc-runtime";
import { Broker } from "../src/sdk/broker/broker";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { MANAGED_ARTIFACT_MAX_FILES } from "../src/sdk/session-readonly/inspection";
import {
	listManagedCandidates,
	MANAGED_INTERNAL_DIRECTORY,
	MANAGED_RECEIPTS_DIRECTORY,
	MANAGED_SESSION_BINDING_FILE,
	type ManagedScope,
	ManagedSessionScopeTestHooks,
} from "../src/sdk/session-readonly/scope";
import { captureGcArtifactPlan, LegacyArtifactGcFence } from "../src/session/internal/legacy-artifact-gc-fence";
import {
	bindManagedGcSessionRetirementTarget,
	deleteManagedSessionCandidate,
	discoverManagedGcSessionRetirementReceipts,
	ManagedGcArtifactJournal,
	managedGcProtocolScopeInspectorForScope,
	prepareManagedSessionScopeForWriteSync,
	publishManagedGcSessionRetirementReceipt,
	readManagedGcSessionRetirementReceipt,
	readManagedGcSessionRetirementReceiptReadOnly,
	resolveManagedScopeForWrite,
	taskArtifactOwnerStorageContextForScope,
} from "../src/session/internal/managed-session-scope";
import { acquireManagedLock, ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import {
	captureTaskArtifactOwnerDeletionEvidence,
	newSessionRootStore,
	TaskArtifactOwnerAccessTestHooks,
} from "../src/session/internal/task-artifact-owner-access";
import { hasSiblingTaskArtifactOwnerTranscript } from "../src/session/internal/task-artifact-owner-transcript";
import { retireSessionTranscript } from "../src/session/session-retirement";
import { FileSessionStorage } from "../src/session/session-storage";
import {
	OWNER_DIRECTORY,
	OWNER_MANIFEST,
	OWNER_SCHEMA_VERSION,
	ownerIdForSession,
	ownerRelativePath,
	rebindTaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerLocator,
	type TaskArtifactOwnerRetirementOutcome,
} from "../src/session/task-artifact-owner-codec";
import { verifyTaskArtifactOwnerRetirementContinuation } from "../src/session/task-artifact-owner-retirement";

interface Fixture {
	root: string;
	agentDir: string;
	sessionsRoot: string;
	cwd: string;
	scope: ManagedScope;
	sessionId: string;
	transcriptPath: string;
	ownerPath: string;
	locator: TaskArtifactOwnerLocator;
}

const roots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	ManagedSessionScopeTestHooks.platform = undefined;
	ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
	TaskArtifactOwnerAccessTestHooks.platform = undefined;
	TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = undefined;
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function managedScope(agentDir: string, sessionsRoot: string, cwd: string): ManagedScope {
	const resolved = resolveManagedScopeForWrite({ agentDir, sessionsRoot, cwd });
	if (resolved.kind !== "resolved") throw new Error(`fixture_scope_resolution_failed:${resolved.code}`);
	const prepared = prepareManagedSessionScopeForWriteSync(resolved.scope);
	if (prepared.kind !== "resolved") throw new Error(`fixture_scope_prepare_failed:${prepared.code}`);
	return prepared.scope;
}

function writeSession(
	scope: ManagedScope,
	id: string,
	cwd: string,
	locator?: TaskArtifactOwnerLocator,
	version = 3,
): string {
	const transcriptPath = path.join(scope.directoryPath, `${id}.jsonl`);
	const header = { type: "session", id, cwd, version, ...(locator ? { taskArtifactOwner: locator } : {}) };
	fs.writeFileSync(transcriptPath, `${JSON.stringify(header)}\n`, { mode: 0o600 });
	return transcriptPath;
}

function makeHistoricalExternalScope() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-external-historical-scope-")));
	roots.push(root);
	const agentDir = path.join(root, "profile");
	const configuredRoot = path.join(root, "external");
	const sessionsRoot = path.join(configuredRoot, "sessions");
	const cwd = path.join(root, "workspace");
	for (const directory of [agentDir, configuredRoot, cwd]) fs.mkdirSync(directory, { mode: 0o700 });
	const scope = managedScope(agentDir, sessionsRoot, cwd);
	writeSession(scope, crypto.randomUUID(), cwd);
	fs.rmSync(cwd, { recursive: true });
	return { root, agentDir, configuredRoot, sessionsRoot };
}

function makeFixture(version = 3): Fixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "gc-task-owner-retirement-"));
	roots.push(root);
	const agentDir = path.join(root, "profile");
	const sessionsRoot = path.join(agentDir, "sessions");
	const cwd = path.join(root, "workspace");
	fs.mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
	fs.mkdirSync(cwd, { mode: 0o700 });
	const scope = managedScope(agentDir, sessionsRoot, cwd);
	const context = taskArtifactOwnerStorageContextForScope(scope);
	const sessionId = `gc-owner-${crypto.randomUUID()}`;
	const ownerId = ownerIdForSession(sessionId);
	const rootStore = newSessionRootStore(context);
	let locator: TaskArtifactOwnerLocator | undefined;
	try {
		rootStore.verifyRootSecurity();
		rootStore.ensureDirectory(OWNER_DIRECTORY);
		const ownerDirectory = rootStore.ensureDirectory(ownerRelativePath(ownerId));
		locator = {
			schemaVersion: OWNER_SCHEMA_VERSION,
			ownerId,
			directoryDev: ownerDirectory.dev.toString(),
			directoryIno: ownerDirectory.ino.toString(),
		};
		const ownerStore = rootStore.deriveSubtree(ownerRelativePath(ownerId));
		try {
			ownerStore.publishNoReplaceSync(
				OWNER_MANIFEST,
				Buffer.from(JSON.stringify({ ...locator, sessionId }), "utf8"),
			);
			ownerStore.publishNoReplaceSync("payload.bin", Buffer.from("owner payload", "utf8"));
		} finally {
			ownerStore.close();
		}
	} finally {
		rootStore.close();
	}
	if (!locator) throw new Error("fixture_owner_locator_missing");
	const transcriptPath = writeSession(scope, sessionId, cwd, locator, version);
	return {
		root,
		agentDir,
		sessionsRoot,
		cwd,
		scope,
		sessionId,
		transcriptPath,
		ownerPath: path.join(sessionsRoot, OWNER_DIRECTORY, ownerId),
		locator,
	};
}

function gcEnv(fixture: Fixture): NodeJS.ProcessEnv {
	return {
		...process.env,
		GJC_CODING_AGENT_DIR: fixture.agentDir,
		GJC_HARNESS_ROOT_REGISTRY_DIR: path.join(fixture.root, "registry"),
		TMPDIR: path.join(fixture.root, "tmp"),
	};
}

async function backdate(pathname: string, days: number): Promise<void> {
	const old = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	await fs.promises.utimes(pathname, old, old);
}

function snapshotTree(root: string): string[] {
	const rootStat = fs.lstatSync(root, { bigint: true });
	const result: string[] = [
		`.:${rootStat.dev}:${rootStat.ino}:${rootStat.mode}:${rootStat.size}:${rootStat.mtimeNs}:${rootStat.ctimeNs}`,
	];
	const walk = (directory: string, relative = "") => {
		for (const name of fs.readdirSync(directory).sort()) {
			const pathname = path.join(directory, name);
			const entryRelative = relative ? `${relative}/${name}` : name;
			const stat = fs.lstatSync(pathname, { bigint: true });
			result.push(
				`${entryRelative}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
			);
			if (stat.isDirectory() && !stat.isSymbolicLink()) walk(pathname, entryRelative);
		}
	};
	walk(root);
	return result;
}

async function runGc(fixture: Fixture, prune: boolean, maxAgeDays = 30) {
	return collectGcDiskReport({
		agentDir: fixture.agentDir,
		env: gcEnv(fixture),
		policy: resolveGcDiskPolicy({
			sessions_max_age_days: maxAgeDays,
			sessions_max_total_bytes: 0,
			natives_keep_versions: 100,
			backups_max_age_days: 3650,
		}),
		prune,
		now: Date.now(),
	});
}

function journalRecords(scopeDirectory: string): Array<{ path: string; record: Record<string, unknown> }> {
	const records: Array<{ path: string; record: Record<string, unknown> }> = [];
	const walk = (directory: string) => {
		for (const name of fs.readdirSync(directory)) {
			const pathname = path.join(directory, name);
			const stat = fs.lstatSync(pathname);
			if (stat.isDirectory() && !stat.isSymbolicLink()) {
				walk(pathname);
				continue;
			}
			if (!stat.isFile() || !name.startsWith("gc-retirement-") || !name.endsWith(".json")) continue;
			records.push({
				path: pathname,
				record: JSON.parse(fs.readFileSync(pathname, "utf8")) as Record<string, unknown>,
			});
		}
	};
	walk(scopeDirectory);
	return records;
}

async function publishPrepared(fixture: Fixture, version: 1 | 2 = 1) {
	const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
	const context = taskArtifactOwnerStorageContextForScope(fixture.scope);
	const evidence = captureTaskArtifactOwnerDeletionEvidence(
		context,
		fixture.sessionId,
		target.taskArtifactOwnerLocator,
	);
	if (!evidence) throw new Error("fixture_owner_evidence_missing");
	const receipt = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
		...target,
		state: "prepared",
		...(version === 2
			? {
					artifactPlan: captureGcArtifactPlan(
						fixture.transcriptPath,
						`.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
					),
				}
			: {}),
		taskArtifactOwnerDeletionEvidence: evidence,
	});
	return { target, context, evidence, receipt };
}

function windowsVolumeDirectoryResolver(volumeGuid: string) {
	return (pathname: string) => {
		const stat = fs.lstatSync(pathname, { bigint: true });
		return {
			ok: true as const,
			platform: "win32" as const,
			canonicalPath: `${volumeGuid}\\${path.basename(pathname)}`,
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
		};
	};
}

async function stageV2WindowsSerialRebind(fixture: Fixture, volumeGuid: string) {
	const artifactPath = fixture.transcriptPath.slice(0, -".jsonl".length);
	fs.mkdirSync(artifactPath, { mode: 0o700 });
	await Bun.write(path.join(artifactPath, "3.bash.log"), "prepared v2 rebind artifact", { mode: 0o600 });
	const manifestPath = path.join(fixture.ownerPath, OWNER_MANIFEST);
	const manifest = JSON.parse(await Bun.file(manifestPath).text()) as Record<string, unknown>;
	await Bun.write(manifestPath, JSON.stringify({ ...manifest, directoryVolumeGuid: volumeGuid }), { mode: 0o600 });
	const persisted = await publishPrepared(fixture, 2);
	const plan = persisted.receipt.artifactPlan?.directory;
	if (!plan) throw new Error("v2_artifact_plan_missing");
	const currentDev = BigInt(plan.dev);
	if (BigInt(fixture.locator.directoryDev) !== currentDev)
		throw new Error("fixture_owner_and_artifact_devices_differ");
	const oldDev = (currentDev + 1n) & 0xffffffffn;
	if (oldDev === currentDev) throw new Error("fixture_old_serial_unchanged");
	const header = JSON.parse((await Bun.file(fixture.transcriptPath).text()).split("\n")[0]!);
	header.taskArtifactOwner = { ...header.taskArtifactOwner, directoryDev: oldDev.toString() };
	const bytes = Buffer.from(`${JSON.stringify(header)}\n`);
	await Bun.write(fixture.transcriptPath, bytes, { mode: 0o600 });
	const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
	const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
		entry => entry.record.state === "prepared" && entry.record.transcriptPath === fixture.transcriptPath,
	);
	if (!preparedRecord) throw new Error("prepared_record_missing");
	const oldEvidence = rebindTaskArtifactOwnerDeletionEvidence(
		persisted.receipt.taskArtifactOwnerDeletionEvidence,
		currentDev,
		oldDev,
		"win32",
		volumeGuid,
	);
	const rawPlan = preparedRecord.record.artifactPlan as {
		quarantineName: string;
		directory: Record<string, string>;
	};
	await Bun.write(
		preparedRecord.path,
		`${JSON.stringify({
			...preparedRecord.record,
			transcriptIdentity: {
				...(preparedRecord.record.transcriptIdentity as Record<string, unknown>),
				dev: oldDev.toString(),
				ino: transcriptStat.ino.toString(),
				size: Number(transcriptStat.size),
				mtimeNs: transcriptStat.mtimeNs.toString(),
				sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
			},
			taskArtifactOwnerDeletionEvidence: oldEvidence,
			artifactPlan: { ...rawPlan, directory: { ...rawPlan.directory, dev: oldDev.toString() } },
		})}\n`,
		{ mode: 0o600 },
	);
	return { artifactPath, persisted, currentDev, oldDev, preparedRecordPath: preparedRecord.path };
}

async function runArtifactPhase(fixture: Fixture) {
	const prepared = await publishPrepared(fixture);
	const directory = path.dirname(fixture.transcriptPath);
	const artifactPhase = await new FileSessionStorage().deleteSessionVerified(
		{
			sessionsRoot: fixture.sessionsRoot,
			transcriptPath: fixture.transcriptPath,
			sessionId: fixture.sessionId,
			cwd: fixture.cwd,
			transcriptIdentity: prepared.target.transcriptIdentity,
			plannedArtifactsPath: path.join(directory, `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`),
			plannedTranscriptPath: path.join(directory, `.gjc-delete-gc-${crypto.randomUUID()}-transcript`),
			taskArtifactOwnerStorageContext: prepared.context,
			taskArtifactOwnerDeletionEvidence: prepared.evidence,
			deferTaskArtifactOwnerRetirement: true,
		},
		managedGcProtocolScopeInspectorForScope(fixture.scope),
	);
	if (artifactPhase.kind !== "artifacts_removed")
		throw new Error(`fixture_artifact_phase_failed:${artifactPhase.kind}`);
	return prepared;
}

async function publishArtifactsRemoved(fixture: Fixture) {
	const prepared = await runArtifactPhase(fixture);
	const receipt = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
		...prepared.target,
		state: "artifacts_removed",
		taskArtifactOwnerDeletionEvidence: prepared.evidence,
		artifactsRemoved: true,
	});
	return { ...prepared, receipt };
}

describe("owner-aware disk session retirement", () => {
	it("counts a same-owner sibling transcript whatever its legal .jsonl name", async () => {
		const fixture = makeFixture();
		// Append locks live under ~/.gjc/runtime/append-locks, never beside transcripts, so
		// a copied sibling whose name merely contains `.append-lock.` is still a real transcript.
		const sibling = path.join(
			path.dirname(fixture.transcriptPath),
			`${path.basename(fixture.transcriptPath)}.append-lock.bak`,
		);
		fs.copyFileSync(fixture.transcriptPath, sibling);
		expect(
			await hasSiblingTaskArtifactOwnerTranscript(
				new FileSessionStorage(),
				fixture.transcriptPath,
				fixture.locator,
				taskArtifactOwnerStorageContextForScope(fixture.scope),
				managedGcProtocolScopeInspectorForScope(fixture.scope),
			),
		).toBe(true);
	});

	it.each([
		"live",
		"removed",
		"shared",
		"removed-shared",
	] as const)("authenticates unrelated historical sibling storage without borrowing workspace authority (%s)", async mode => {
		const fixture = makeFixture();
		const otherCwd = path.join(fixture.root, "other-workspace");
		fs.mkdirSync(otherCwd, { mode: 0o700 });
		const other = managedScope(fixture.agentDir, fixture.sessionsRoot, otherCwd);
		const shared = mode === "shared" || mode === "removed-shared";
		writeSession(
			other,
			shared ? fixture.sessionId : crypto.randomUUID(),
			otherCwd,
			shared ? fixture.locator : undefined,
		);
		const bindingPath = path.join(other.directoryPath, MANAGED_SESSION_BINDING_FILE);
		const binding = fs.readFileSync(bindingPath);
		if (mode === "removed" || mode === "removed-shared") fs.rmSync(otherCwd, { recursive: true });
		const owner = snapshotTree(fixture.ownerPath);
		expect(
			await hasSiblingTaskArtifactOwnerTranscript(
				new FileSessionStorage(),
				fixture.transcriptPath,
				fixture.locator,
				taskArtifactOwnerStorageContextForScope(fixture.scope),
				managedGcProtocolScopeInspectorForScope(fixture.scope),
			),
		).toBe(shared);
		expect(fs.readFileSync(bindingPath)).toEqual(binding);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
	});
	it.each([
		"same-owner-sibling",
		"reserved-protocol-alias",
	] as const)("reports a real pre-effect storage refusal as kept with its journal still prepared (%s)", async obstruction => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const transcript = fs.readFileSync(fixture.transcriptPath);
		const owner = snapshotTree(fixture.ownerPath);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		await Bun.write(log, "still bound", { mode: 0o600 });
		await Bun.write(path.join(sibling, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(log, 90);
		const originalTree = snapshotTree(sibling);
		let injected = false;
		let obstructionPath: string | undefined;
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		const fault = vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementation(async function (
			this: FileSessionStorage,
			target,
			inspector,
		) {
			if (target.transcriptPath === fixture.transcriptPath && !injected) {
				injected = true;
				expect((await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath))?.state).toBe(
					"prepared",
				);
				if (obstruction === "same-owner-sibling") {
					obstructionPath = writeSession(fixture.scope, crypto.randomUUID(), fixture.cwd, fixture.locator);
				} else {
					obstructionPath = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal.saved");
					fs.mkdirSync(obstructionPath, { mode: 0o700 });
				}
			}
			const result = await originalDelete.call(this, target, inspector);
			if (target.transcriptPath === fixture.transcriptPath)
				expect(result).toMatchObject({
					kind: "cleanup_pending",
					phase: "task_artifact_owner",
					artifactsRemoved: false,
				});
			return result;
		});
		const report = await runGc(fixture, true);
		fault.mockRestore();
		expect(injected).toBe(true);
		expect(report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
			action: "keep",
			reason: expect.stringContaining("retention_declined"),
		});
		expect(report.totals.failed).toBe(0);
		expect(fs.readFileSync(fixture.transcriptPath)).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
		expect(receipt?.state).toBe("prepared");
		expect(receipt?.artifactsRemoved).toBeUndefined();
		if (!obstructionPath) throw new Error("fixture_obstruction_missing");
		fs.rmSync(obstructionPath, { recursive: true });
		expect(snapshotTree(sibling)).toEqual(originalTree);
		for (const prune of [false, true]) {
			const kept = await runGc(fixture, prune, 180);
			expect(kept.surfaces.artifacts.records.find(item => item.path === log)).toMatchObject({
				action: "keep",
				reason: "retirement_journal_protected",
			});
			expect(snapshotTree(sibling)).toEqual(originalTree);
		}
		const retry = await runGc(fixture, true);
		expect(retry.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)?.reason).not.toContain(
			"artifact_directory_changed",
		);
		expect(fs.existsSync(log)).toBe(false);
		expect(
			retry.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)?.reason,
		).not.toContain("task_artifact_owner_shared_with_sibling_transcript");
	});
	it("preserves partial failure after real native scrub when outcome publication fails", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const transcript = fs.readFileSync(fixture.transcriptPath);
		const payload = fs.readFileSync(path.join(fixture.ownerPath, "payload.bin"));
		const originalRemove = native.exactRemoveDirectoryTree;
		const results: NativeExactUnlinkResult[] = [];
		vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			const result = originalRemove(pathname, tree, options);
			if (pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`) results.push(result);
			return result;
		});
		const originalPublish = ManagedSessionDescendantStore.prototype.publishNoReplaceSync;
		const digest = crypto.createHash("sha256").update(path.resolve(fixture.transcriptPath)).digest("hex");
		const pending = `.gjc-managed-session-internal/receipts/gc-retirement-${digest}-owner_pending-00000001.json`;
		const retired = `.gjc-managed-session-internal/receipts/gc-retirement-${digest}-owner_retired.json`;
		let blocked = false;
		const fault = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "publishNoReplaceSync")
			.mockImplementation(function (this: ManagedSessionDescendantStore, relative, bytes) {
				if (!blocked && (relative === pending || relative === retired)) {
					blocked = true;
					throw Object.assign(new Error("Injected owner outcome publication failure"), { code: "EIO" });
				}
				return originalPublish.call(this, relative, bytes);
			});
		const first = await runGc(fixture, true);
		fault.mockRestore();
		expect(blocked).toBe(true);
		expect(results.length).toBeGreaterThan(0);
		expect(first.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)?.action).toBe(
			"reclaim_failed",
		);
		const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
		expect(receipt?.state).toBe("artifacts_removed");
		const payloadPaths = [
			path.join(fixture.ownerPath, "payload.bin"),
			path.join(`${fixture.ownerPath}.removing`, "payload.bin"),
		];
		expect(payloadPaths.some(pathname => fs.existsSync(pathname) && fs.readFileSync(pathname).equals(payload))).toBe(
			false,
		);
		const nativeCalls = results.length;
		for (const prune of [false, true]) {
			const before = snapshotTree(fixture.root);
			const replay = await runGc(fixture, prune);
			expect(replay.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
				action: "reclaim_failed",
				phase: "artifacts",
				reason: expect.stringContaining("task_artifact_owner_continuation_invalid"),
			});
			expect(replay.totals.failed).toBeGreaterThan(0);
			expect(fs.readFileSync(fixture.transcriptPath)).toEqual(transcript);
			if (!prune) expect(snapshotTree(fixture.root)).toEqual(before);
			expect(await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath)).toEqual(receipt);
			expect(results.length).toBe(nativeCalls);
		}
	});
	it.each([
		false,
		true,
	])("keeps owner-free GC usable after its historical workspace is removed (prune=%s)", async prune => {
		const fixture = makeFixture();
		writeSession(fixture.scope, fixture.sessionId, fixture.cwd);
		await fs.promises.rm(fixture.ownerPath, { recursive: true });
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		await fs.promises.rm(fixture.cwd, { recursive: true });
		const report = await runGc(fixture, prune);
		expect(report.errors).toEqual([]);
		const oldSession = report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath);
		expect(oldSession?.action).toBe(prune ? "reclaimed" : "would_reclaim");
		expect(fs.existsSync(fixture.transcriptPath)).toBe(!prune);
		expect(fs.existsSync(path.join(fixture.scope.directoryPath, "newest-session.jsonl"))).toBe(true);
	});
	it.each([
		"binding-bytes",
		"binding-digest",
		"protocol-symlink",
		"journal",
	] as const)("refuses unauthenticated or journal-bearing historical scopes after workspace deletion (%s)", async obstruction => {
		const fixture = makeFixture();
		const bindingPath = path.join(fixture.scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
		if (obstruction === "binding-bytes") {
			const bytes = await Bun.file(bindingPath).text();
			await Bun.write(bindingPath, bytes.trim());
		} else if (obstruction === "binding-digest") {
			const binding = await Bun.file(bindingPath).json();
			await Bun.write(bindingPath, `${JSON.stringify({ ...binding, identityDigest: "a".repeat(52) })}\n`);
		} else if (obstruction === "protocol-symlink") {
			const protocol = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal");
			await fs.promises.rm(protocol, { recursive: true, force: true });
			const foreign = path.join(fixture.root, "foreign-protocol");
			await fs.promises.mkdir(foreign, { mode: 0o700 });
			await fs.promises.symlink(foreign, protocol, process.platform === "win32" ? "junction" : "dir");
		} else {
			await publishPrepared(fixture);
		}
		await fs.promises.rm(fixture.cwd, { recursive: true });
		const before = snapshotTree(fixture.scope.directoryPath);
		const report = await runGc(fixture, false);
		expect(JSON.stringify(report.errors)).toContain(
			obstruction === "protocol-symlink"
				? "Managed descendant path escapes retained store"
				: "managed_gc_scope_authority_mismatch",
		);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(before);
	});

	it("authenticates an external configured root for empty historical journal discovery without mutation", async () => {
		const fixture = makeHistoricalExternalScope();
		const before = snapshotTree(fixture.configuredRoot);
		expect(await discoverManagedGcSessionRetirementReceipts(fixture)).toEqual([]);
		expect(snapshotTree(fixture.configuredRoot)).toEqual(before);
	});

	it.skipIf(process.platform === "win32")(
		"rejects insecure POSIX configured-root permissions without repair",
		async () => {
			const fixture = makeHistoricalExternalScope();
			fs.chmodSync(fixture.configuredRoot, 0o777);
			const before = snapshotTree(fixture.configuredRoot);
			await expect(discoverManagedGcSessionRetirementReceipts(fixture)).rejects.toThrow(
				"managed_gc_scope_authority_mismatch",
			);
			expect(snapshotTree(fixture.configuredRoot)).toEqual(before);
		},
	);

	it("rejects configured-parent replacement even when the original sessions subtree is preserved", async () => {
		const fixture = makeHistoricalExternalScope();
		const originalParent = fs.lstatSync(fixture.configuredRoot, { bigint: true });
		const originalSessions = fs.lstatSync(fixture.sessionsRoot, { bigint: true });
		let checks = 0;
		let retainedSnapshot: string[] | undefined;
		const replaceAfterVerification = (pathname: string): void => {
			if (pathname !== fixture.configuredRoot || ++checks !== 2) return;
			const retained = `${fixture.configuredRoot}.original`;
			fs.renameSync(fixture.configuredRoot, retained);
			fs.mkdirSync(fixture.configuredRoot, { mode: 0o700 });
			fs.renameSync(path.join(retained, "sessions"), fixture.sessionsRoot);
			retainedSnapshot = snapshotTree(fixture.sessionsRoot);
		};
		const originalVerify = native.verifyOwnerOnlyPathSecurity;
		vi.spyOn(native, "verifyOwnerOnlyPathSecurity").mockImplementation((pathname, kind) => {
			const result = originalVerify(pathname, kind);
			replaceAfterVerification(pathname);
			return result;
		});
		const originalExpected = native.verifyOwnerOnlyPathSecurityExpected;
		vi.spyOn(native, "verifyOwnerOnlyPathSecurityExpected").mockImplementation((pathname, kind, dev, ino) => {
			const result = originalExpected(pathname, kind, dev, ino);
			replaceAfterVerification(pathname);
			return result;
		});
		await expect(discoverManagedGcSessionRetirementReceipts(fixture)).rejects.toThrow(
			process.platform === "win32" ? "identity_mismatch" : "managed_gc_scope_authority_mismatch",
		);
		if (!retainedSnapshot) throw new Error("Configured-parent replacement did not reach the verified boundary");
		expect(fs.lstatSync(fixture.configuredRoot, { bigint: true }).ino).not.toBe(originalParent.ino);
		expect(fs.lstatSync(fixture.sessionsRoot, { bigint: true }).ino).toBe(originalSessions.ino);
		expect(snapshotTree(fixture.sessionsRoot)).toEqual(retainedSnapshot);
	});

	for (const phase of ["prepared", "artifacts_removed"] as const) {
		for (const transcriptAuthority of ["retained", "absent", "fsync-empty"] as const) {
			it(`retains a genuine legacy SDK receipt after GC ${phase} with ${transcriptAuthority} authority`, async () => {
				const fixture = makeFixture();
				writeSession(fixture.scope, fixture.sessionId, fixture.cwd);
				const canonicalTranscript = fs.realpathSync(fixture.transcriptPath);
				const originalUnlink = native.exactUnlink;
				const failure = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
					if (pathname === fixture.transcriptPath || pathname === canonicalTranscript)
						return { ok: false, code: "io_error" };
					return originalUnlink(pathname, identity);
				});
				let broker = new Broker({ agentDir: fixture.agentDir });
				const request = {
					cwd: fixture.cwd,
					stateRoot: path.join(fixture.cwd, ".gjc", "state"),
					sessionId: fixture.sessionId,
					sessionPath: fixture.transcriptPath,
				};
				const requestId = `legacy-sdk-before-gc-${phase}`;
				try {
					await broker.start();
					const initial = await broker.handleRequest("session.delete", request, requestId);
					if (initial.ok || !initial.error.cleanup)
						throw new Error(`Expected genuine SDK pending receipt: ${JSON.stringify(initial)}`);
					expect(initial.error.code).toBe("cleanup_pending");
					expect(initial.error.cleanup.phase).toBe("transcript");
					expect(
						failure.mock.calls.some(
							([pathname]) => pathname === fixture.transcriptPath || pathname === canonicalTranscript,
						),
					).toBe(true);
					failure.mockRestore();
					await broker.stop();
					writeSession(fixture.scope, fixture.sessionId, fixture.cwd, fixture.locator);
					await backdate(fixture.transcriptPath, 90);
					writeSession(fixture.scope, "newest-session", fixture.cwd);
					const { evidence } =
						phase === "prepared" ? await publishPrepared(fixture) : await publishArtifactsRemoved(fixture);
					await runGc(fixture, true);
					const before = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
					if (!before) throw new Error("Expected original GC native disposition");
					if (transcriptAuthority === "absent" && fs.existsSync(fixture.transcriptPath))
						fs.unlinkSync(fixture.transcriptPath);
					if (transcriptAuthority === "fsync-empty") {
						const descriptor = fs.openSync(fixture.transcriptPath, "w", 0o600);
						try {
							fs.fsyncSync(descriptor);
						} finally {
							fs.closeSync(descriptor);
						}
					}
					const journalBefore = journalRecords(fixture.scope.directoryPath);
					const ownerBefore = fs.existsSync(fixture.ownerPath) ? snapshotTree(fixture.ownerPath) : undefined;
					const retainedOwner = before.taskArtifactOwnerRetirementContinuation?.retainedRootPath;
					const retainedBefore =
						retainedOwner && fs.existsSync(retainedOwner) ? snapshotTree(retainedOwner) : undefined;
					const transcriptBefore = fs.existsSync(fixture.transcriptPath)
						? fs.readFileSync(fixture.transcriptPath)
						: undefined;
					broker = new Broker({ agentDir: fixture.agentDir });
					await broker.start();
					const replay = await broker.handleRequest("session.delete", request, requestId);
					expect(retainedOwner && fs.existsSync(retainedOwner) ? snapshotTree(retainedOwner) : undefined).toEqual(
						retainedBefore,
					);
					expect(replay.ok).toBe(false);
					if (replay.ok) throw new Error("Legacy SDK receipt promoted owner/header drift to completion");
					expect(replay.error.code).toBe(
						transcriptAuthority === "fsync-empty" ? "invalid_input" : "cleanup_pending",
					);
					expect(fs.existsSync(fixture.ownerPath) ? snapshotTree(fixture.ownerPath) : undefined).toEqual(
						ownerBefore,
					);
					expect(
						fs.existsSync(fixture.transcriptPath) ? fs.readFileSync(fixture.transcriptPath) : undefined,
					).toEqual(transcriptBefore);
					expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalBefore);
					if (transcriptAuthority === "fsync-empty") {
						await expect(
							readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath),
						).rejects.toThrow("task_artifact_owner_transcript_header_invalid");
					} else {
						const after = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
						expect(after?.taskArtifactOwnerDeletionEvidence).toEqual(evidence);
						expect(after?.taskArtifactOwnerRetirementOutcome).toEqual(before.taskArtifactOwnerRetirementOutcome);
					}
				} finally {
					failure.mockRestore();
					await broker.stop();
				}
			});
		}
	}

	for (const phase of ["prepared", "artifacts_removed"] as const) {
		it(`refuses fresh SDK authority adoption after GC ${phase}`, async () => {
			const fixture = makeFixture();
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			let broker = new Broker({ agentDir: fixture.agentDir });
			const request = {
				cwd: fixture.cwd,
				stateRoot: path.join(fixture.cwd, ".gjc", "state"),
				sessionId: fixture.sessionId,
				sessionPath: fixture.transcriptPath,
			};
			const requestId = `sdk-before-gc-${phase}`;
			try {
				const { evidence } =
					phase === "prepared" ? await publishPrepared(fixture) : await publishArtifactsRemoved(fixture);
				await runGc(fixture, true);
				const before = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
				if (!before) throw new Error("Expected original GC owner disposition");
				expect(before.taskArtifactOwnerDeletionEvidence).toEqual(evidence);
				const ownerBefore = fs.existsSync(fixture.ownerPath) ? snapshotTree(fixture.ownerPath) : undefined;
				const retainedOwner = before.taskArtifactOwnerRetirementContinuation?.retainedRootPath;
				const retainedBefore =
					retainedOwner && fs.existsSync(retainedOwner) ? snapshotTree(retainedOwner) : undefined;
				const transcriptBefore = fs.existsSync(fixture.transcriptPath)
					? fs.readFileSync(fixture.transcriptPath)
					: undefined;
				broker = new Broker({ agentDir: fixture.agentDir });
				await broker.start();
				const replay = await broker.handleRequest("session.delete", request, requestId);
				expect(retainedOwner && fs.existsSync(retainedOwner) ? snapshotTree(retainedOwner) : undefined).toEqual(
					retainedBefore,
				);
				expect(replay.ok).toBe(false);
				if (replay.ok) throw new Error("SDK promoted missing owner authority to completion");
				if (replay.error.code === "cleanup_pending") {
					expect(replay.error.cleanup?.phase).toBe("artifacts");
					expect(replay.error.cleanup).not.toHaveProperty("taskArtifactOwnerRetired", true);
				} else {
					expect(replay.error.code).toBe(transcriptBefore ? "invalid_input" : "not_found");
				}
				expect(fs.existsSync(fixture.ownerPath) ? snapshotTree(fixture.ownerPath) : undefined).toEqual(ownerBefore);
				expect(fs.existsSync(fixture.transcriptPath) ? fs.readFileSync(fixture.transcriptPath) : undefined).toEqual(
					transcriptBefore,
				);
				const after = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
				expect(after?.taskArtifactOwnerDeletionEvidence).toEqual(evidence);
				expect(after?.taskArtifactOwnerRetirementOutcome).toEqual(before.taskArtifactOwnerRetirementOutcome);
			} finally {
				await broker.stop();
			}
		});
	}

	it.each([
		false,
		true,
	])("reports cleanup pending without advancing an existing v7 artifacts_removed journal (prune=%s)", async prune => {
		const fixture = makeFixture(7);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const removed = await publishArtifactsRemoved(fixture);
		expect(removed.receipt.state).toBe("artifacts_removed");
		const transcript = fs.readFileSync(fixture.transcriptPath);
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const before = snapshotTree(fixture.root);

		const report = await runGc(fixture, prune);

		expect(report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
			action: "reclaim_failed",
			phase: "artifacts",
			reason: "retention_incomplete: transcript_unsupported_session_version",
			error: "transcript_unsupported_session_version",
		});
		expect(report.totals.failed).toBeGreaterThan(0);
		expect(snapshotTree(fixture.root)).toEqual(before);
		expect(fs.readFileSync(fixture.transcriptPath)).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath)).toEqual(
			removed.receipt,
		);
	});

	for (const completed of [false, true]) {
		it.each([
			false,
			true,
		])(`reports prepared artifact effect unknown before artifacts_removed publication (phase completed=${completed}, prune=%s)`, async prune => {
			const fixture = makeFixture(7);
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
			const log = path.join(sibling, "2.bash.log");
			if (!completed) {
				fs.mkdirSync(sibling, { mode: 0o700 });
				await Bun.write(log, "surviving output", { mode: 0o600 });
				await Bun.write(path.join(sibling, ".artifact-id-9"), "", { mode: 0o600 });
				await backdate(log, 90);
			}
			const prepared = completed ? await runArtifactPhase(fixture) : await publishPrepared(fixture);
			expect(fs.existsSync(log)).toBe(!completed);
			expect(prepared.receipt.state).toBe("prepared");
			expect(journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state)).toEqual(["prepared"]);
			const transcript = fs.readFileSync(fixture.transcriptPath);
			const owner = snapshotTree(fixture.ownerPath);
			const journal = journalRecords(fixture.scope.directoryPath);
			const before = snapshotTree(fixture.root);

			const report = await runGc(fixture, prune);

			expect(report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
				action: "reclaim_failed",
				phase: "artifacts",
				reason: "retention_incomplete: transcript_unsupported_session_version: prepared_artifact_effect_unknown",
				error: "transcript_unsupported_session_version: prepared_artifact_effect_unknown",
			});
			expect(report.totals.failed).toBeGreaterThan(0);
			if (!completed) expect(await Bun.file(log).text()).toBe("surviving output");
			expect(snapshotTree(fixture.root)).toEqual(before);
			expect(fs.readFileSync(fixture.transcriptPath)).toEqual(transcript);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath)).toEqual(
				prepared.receipt,
			);
		});
	}

	for (const phase of ["prepared", "artifacts_removed"] as const) {
		it(`stops ${phase} GC replay on namespace evidence despite a supported transcript`, async () => {
			const fixture = makeFixture(5);
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const { receipt } =
				phase === "prepared" ? await publishPrepared(fixture) : await publishArtifactsRemoved(fixture);
			const marker = path.join(fixture.transcriptPath.slice(0, -6), "artifact-generation");
			await Bun.write(marker, "issued", { mode: 0o600 });
			await backdate(marker, 90);
			const before = snapshotTree(fixture.root);
			for (const prune of [false, true]) {
				const report = await runGc(fixture, prune);
				expect(
					report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath),
				).toMatchObject({
					action: "reclaim_failed",
					phase: "artifacts",
					error:
						phase === "prepared"
							? "artifact_namespace_present: prepared_artifact_effect_unknown"
							: "artifact_namespace_present",
				});
				expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
					receipt,
				);
				expect(snapshotTree(fixture.root)).toEqual(before);
			}
		});
	}

	it.each([
		"detached",
		"removing",
		"replaced",
		"appeared",
		"unrelated",
	] as const)("binds the prepared GC quarantine and directory across restart (%s)", async mode => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		if (mode !== "appeared") {
			fs.mkdirSync(sibling, { mode: 0o700 });
			// Empty .removing directories belong to the separate empty-delete collector.
			await Bun.write(path.join(sibling, "legacy.log"), "unfinished cleanup", { mode: 0o600 });
		}
		const stop = vi
			.spyOn(FileSessionStorage.prototype, "deleteSessionVerified")
			.mockRejectedValueOnce(new Error("stop after prepared"));
		let planned: string | undefined;
		try {
			await runGc(fixture, true);
			planned = stop.mock.calls[0]?.[0].plannedArtifactsPath;
		} finally {
			stop.mockRestore();
		}
		const prepared = await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath);
		if (!planned || !prepared?.artifactPlan) throw new Error("missing GC artifact plan");
		expect(prepared.state).toBe("prepared");
		expect(path.join(fixture.scope.directoryPath, prepared.artifactPlan.quarantineName)).toBe(planned);
		if (mode === "appeared") expect(prepared.artifactPlan.directory).toBeNull();
		else expect(prepared.artifactPlan.directory?.ino).toBe(String(fs.lstatSync(sibling, { bigint: true }).ino));
		await expect(
			publishManagedGcSessionRetirementReceipt(fixture.scope, {
				...prepared,
				artifactPlan: {
					...prepared.artifactPlan,
					quarantineName: `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
				},
			}),
		).rejects.toThrow("evidence_mismatch");
		if (mode === "unrelated") {
			const other = path.join(fixture.scope.directoryPath, `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`);
			fs.mkdirSync(other, { mode: 0o700 });
			const report = await runGc(fixture, false);
			expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)?.action).toBe(
				"would_reclaim",
			);
			return;
		}
		if (mode === "detached" || mode === "removing")
			fs.renameSync(sibling, mode === "detached" ? planned : `${planned}.removing`);
		else {
			if (mode === "replaced") fs.renameSync(sibling, `${sibling}.old`);
			fs.mkdirSync(sibling, { mode: 0o700 });
			await Bun.write(path.join(sibling, "unrelated.log"), "keep");
		}
		const before = snapshotTree(fixture.root);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toMatchObject({
				action: "reclaim_failed",
				phase: "artifacts",
				error: expect.stringContaining("prepared_artifact_effect_unknown"),
			});
			expect(snapshotTree(fixture.root)).toEqual(before);
		}
	});

	it("blocks a legacy quarantine arriving after the artifact phase returns", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const { receipt } = await publishPrepared(fixture);
		const owner = snapshotTree(fixture.ownerPath);
		const retained = path.join(
			fixture.scope.directoryPath,
			`.gjc-delete-gc-${crypto.randomUUID()}-artifacts.removing`,
		);
		const original = FileSessionStorage.prototype.deleteSessionVerified;
		vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementationOnce(async function (
			this: FileSessionStorage,
			...args: Parameters<typeof original>
		) {
			const phase = await original.call(this, ...args);
			fs.mkdirSync(retained, { mode: 0o700 });
			await Bun.write(path.join(retained, "next-id"), "42", { mode: 0o600 });
			return phase;
		});
		const report = await runGc(fixture, true);
		expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toMatchObject({
			action: "reclaim_failed",
			phase: "artifacts",
			error: expect.stringContaining("prepared_artifact_effect_unknown"),
		});
		expect(await Bun.file(path.join(retained, "next-id")).text()).toBe("42");
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			receipt,
		);
	});

	it("rejects a detached namespace-bearing quarantine arriving after legacy replay admission", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const { receipt } = await publishPrepared(fixture);
		const owner = snapshotTree(fixture.ownerPath);
		const detached = path.join(fixture.scope.directoryPath, `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`);
		const original = FileSessionStorage.prototype.deleteSessionVerified;
		vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementationOnce(function (
			this: FileSessionStorage,
			...args: Parameters<typeof original>
		) {
			fs.symlinkSync("missing", detached);
			return original.call(this, ...args);
		});
		const report = await runGc(fixture, true);
		expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toMatchObject({
			action: "reclaim_failed",
			phase: "artifacts",
			error: expect.stringContaining("prepared_artifact_effect_unknown"),
		});
		expect(fs.readlinkSync(detached)).toBe("missing");
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			receipt,
		);
	});

	for (const suffix of ["", ".removing"] as const) {
		for (const markerKind of ["regular", "dangling"] as const) {
			it.serial(
				`fails closed when a prepared receipt replay finds a detached namespace-bearing ${suffix ? "artifacts.removing" : "artifacts"} quarantine (${markerKind} marker)`,
				async () => {
					const fixture = makeFixture(5);
					await backdate(fixture.transcriptPath, 90);
					writeSession(fixture.scope, "newest-session", fixture.cwd);
					const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
					fs.mkdirSync(sibling, { mode: 0o700 });
					const markerName = "artifact-generation";
					const marker = path.join(sibling, markerName);
					if (markerKind === "dangling") fs.symlinkSync("absent", marker, "file");
					else await Bun.write(marker, "issued", { mode: 0o600 });
					const prepared = await publishPrepared(fixture);
					const detachedName = `.gjc-delete-gc-${crypto.randomUUID()}-artifacts${suffix}`;
					const detachedPath = path.join(path.dirname(fixture.transcriptPath), detachedName);
					fs.renameSync(sibling, detachedPath);
					const retainedMarker = path.join(detachedPath, markerName);
					const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
					const owner = snapshotTree(fixture.ownerPath);
					const detached = snapshotTree(detachedPath);
					const journal = journalRecords(fixture.scope.directoryPath);
					const before = snapshotTree(fixture.root);
					const deleteSpy = vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified");
					try {
						for (const prune of [false, true]) {
							const report = await runGc(fixture, prune);
							const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
							expect(record).toMatchObject({
								action: "reclaim_failed",
								phase: "artifacts",
								error: expect.stringContaining("prepared_artifact_effect_unknown"),
							});
							expect(record?.reason).toContain("prepared_artifact_effect_unknown");
							expect(record?.task_artifact_owner_retired).toBeUndefined();
							expect(record?.task_artifact_owner_payload_retired).toBeUndefined();
							expect(report.totals.failed).toBeGreaterThan(0);
							expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
							expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
							expect(snapshotTree(detachedPath)).toEqual(detached);
							if (markerKind === "dangling") expect(fs.readlinkSync(retainedMarker)).toBe("absent");
							else expect(await Bun.file(retainedMarker).text()).toBe("issued");
							const after = await readManagedGcSessionRetirementReceiptReadOnly(
								fixture.scope,
								fixture.transcriptPath,
							);
							expect(after).toEqual(prepared.receipt);
							expect(after?.state).toBe("prepared");
							expect(after?.artifactsRemoved).toBeUndefined();
							expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
							expect(
								fs.readdirSync(fixture.scope.directoryPath).filter(name => name.startsWith(".gjc-delete-gc-")),
							).toEqual([detachedName]);
							expect(snapshotTree(fixture.root)).toEqual(before);
							expect(deleteSpy).not.toHaveBeenCalled();
						}
					} finally {
						deleteSpy.mockRestore();
					}
				},
			);
		}
	}

	for (const kind of ["regular", "dangling", "late dangling"] as const) {
		it.serial(`rejects a ${kind} namespace marker just before GC detach`, async () => {
			const fixture = makeFixture(5);
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const { receipt } = await publishPrepared(fixture);
			const owner = snapshotTree(fixture.ownerPath);
			const marker = path.join(fixture.transcriptPath.slice(0, -6), "artifact-generation");
			const directory = path.dirname(marker);
			fs.mkdirSync(directory, { mode: 0o700 });
			let calls = 0;
			if (kind === "dangling") {
				// Native tree capture rejects links before returning any entry names.
				const remove = FileSessionStorage.prototype.deleteSessionVerified;
				vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementation(function (
					this: FileSessionStorage,
					...args: Parameters<typeof remove>
				) {
					calls++;
					fs.symlinkSync("absent", marker, "file");
					return remove.apply(this, args);
				});
			} else {
				// After the direct no-follow check, capture either reports a name or rejects a link.
				const staged = path.join(fixture.root, "staged");
				if (kind === "regular") await Bun.write(staged, "late issuance", { mode: 0o600 });
				else fs.symlinkSync("absent", staged, "file");
				const capture = native.snapshotDirectoryTree;
				vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(target => {
					if (target === directory) {
						calls++;
						fs.renameSync(staged, marker);
					}
					return capture(target);
				});
			}
			const report = await runGc(fixture, true);
			expect(calls).toBe(1);
			expect(report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
				action: "reclaim_failed",
				phase: "artifacts",
				error: "artifact_namespace_present: prepared_artifact_effect_unknown",
			});
			if (kind !== "regular") expect(fs.readlinkSync(marker)).toBe("absent");
			else expect(await Bun.file(marker).text()).toBe("late issuance");
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
				receipt,
			);
		});
	}

	it("keeps dry-run read-only while projecting the owner-aware retirement decision", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const before = snapshotTree(fixture.root);

		const report = await runGc(fixture, false);

		expect(report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)?.action).toBe(
			"would_reclaim",
		);
		expect(snapshotTree(fixture.root)).toEqual(before);
		expect(fs.existsSync(fixture.ownerPath)).toBe(true);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
	});

	it("blocks a cross-cwd sibling reference but ignores a valid owner in another private profile", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);

		const otherProfile = path.join(fixture.root, "other-profile");
		const otherSessions = path.join(otherProfile, "sessions");
		fs.mkdirSync(otherSessions, { recursive: true, mode: 0o700 });
		const otherCwd = path.join(fixture.root, "other-workspace");
		fs.mkdirSync(otherCwd, { mode: 0o700 });
		const otherScope = managedScope(otherProfile, otherSessions, otherCwd);
		const otherContext = taskArtifactOwnerStorageContextForScope(otherScope);
		const otherRootStore = newSessionRootStore(otherContext);
		let otherLocator: TaskArtifactOwnerLocator | undefined;
		try {
			otherRootStore.ensureDirectory(OWNER_DIRECTORY);
			const ownerDirectory = otherRootStore.ensureDirectory(ownerRelativePath(fixture.locator.ownerId));
			otherLocator = {
				schemaVersion: OWNER_SCHEMA_VERSION,
				ownerId: fixture.locator.ownerId,
				directoryDev: ownerDirectory.dev.toString(),
				directoryIno: ownerDirectory.ino.toString(),
			};
			const ownerStore = otherRootStore.deriveSubtree(ownerRelativePath(otherLocator.ownerId));
			try {
				ownerStore.publishNoReplaceSync(
					OWNER_MANIFEST,
					Buffer.from(JSON.stringify({ ...otherLocator, sessionId: fixture.sessionId }), "utf8"),
				);
				ownerStore.publishNoReplaceSync("payload.bin", Buffer.from("other profile payload", "utf8"));
			} finally {
				ownerStore.close();
			}
		} finally {
			otherRootStore.close();
		}
		if (!otherLocator) throw new Error("other_profile_owner_locator_missing");
		const otherTranscript = writeSession(otherScope, fixture.sessionId, otherCwd, otherLocator);
		const profileOnly = await runGc(fixture, false);
		expect(profileOnly.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)?.action).toBe(
			"would_reclaim",
		);
		fs.unlinkSync(otherTranscript);

		const siblingCwd = path.join(fixture.root, "sibling-workspace");
		fs.mkdirSync(siblingCwd, { mode: 0o700 });
		const siblingScope = managedScope(fixture.agentDir, fixture.sessionsRoot, siblingCwd);
		const siblingTranscript = writeSession(siblingScope, fixture.sessionId, siblingCwd, fixture.locator);
		const shared = await runGc(fixture, false);
		expect(shared.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
			action: "keep",
			reason: expect.stringContaining("task_artifact_owner_shared_with_sibling_transcript"),
		});
		expect(fs.existsSync(siblingTranscript)).toBe(true);
		expect(fs.existsSync(fixture.ownerPath)).toBe(true);
	});

	it.skipIf(process.platform !== "darwin")(
		"retains the transcript when actual legacy artifact cleanup is native-pending",
		async () => {
			const fixture = makeFixture();
			const artifactsPath = fixture.transcriptPath.slice(0, -".jsonl".length);
			fs.mkdirSync(artifactsPath, { mode: 0o700 });
			fs.writeFileSync(path.join(artifactsPath, "legacy.log"), "actual legacy artifact payload");
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const ownerBefore = snapshotTree(fixture.ownerPath);
			const originalRemove = native.exactRemoveDirectoryTree;
			const removeSpy = vi
				.spyOn(native, "exactRemoveDirectoryTree")
				.mockImplementation((pathname, snapshot, parent) => originalRemove(pathname, snapshot, parent));
			try {
				const report = await runGc(fixture, true);
				const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
				expect(record).toMatchObject({ action: "reclaim_failed", phase: "artifacts" });
				expect(record?.reason).toContain("cleanup_pending");
				expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
				expect(snapshotTree(fixture.ownerPath)).toEqual(ownerBefore);
				expect(removeSpy.mock.calls.some(([pathname]) => pathname === fixture.ownerPath)).toBe(false);
				const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
				expect(receipt?.state).toBe("prepared");
				expect(receipt?.taskArtifactOwnerDeletionEvidence).toBeDefined();
			} finally {
				removeSpy.mockRestore();
			}
		},
	);

	it("reads retirement journal after a Windows volume serial roundtrip restores the original serial", async () => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = (pathname: string) => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			return {
				ok: true as const,
				platform: "win32" as const,
				canonicalPath: `${volumeGuid}\\${path.basename(pathname)}`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const persisted = await publishPrepared(fixture);
		const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
			entry => entry.record.state === "prepared",
		);
		if (!preparedRecord) throw new Error("prepared_journal_record_missing");
		const evidence = persisted.receipt.taskArtifactOwnerDeletionEvidence;
		expect(evidence.volumeGuid).toBe(volumeGuid);
		const currentDev = BigInt(evidence.locator.directoryDev);
		const nextDev = (currentDev + 1n) & 0xffffffffn;
		const rebound = rebindTaskArtifactOwnerDeletionEvidence(evidence, currentDev, nextDev, "win32", volumeGuid);
		const artifactsPath = preparedRecord.path.replace(/prepared\.json$/, "artifacts_removed.json");
		const transcriptIdentity = preparedRecord.record.transcriptIdentity as Record<string, unknown>;
		await Bun.write(
			artifactsPath,
			`${JSON.stringify({
				...preparedRecord.record,
				state: "artifacts_removed",
				artifactsRemoved: true,
				transcriptIdentity: { ...transcriptIdentity, dev: nextDev.toString() },
				taskArtifactOwnerDeletionEvidence: rebound,
			})}\n`,
		);
		const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
		expect(receipt?.state).toBe("artifacts_removed");
		const payloadEntry = receipt?.taskArtifactOwnerDeletionEvidence.treeSnapshot.entries.find(
			entry => entry.relativePath === "payload.bin",
		);
		expect(payloadEntry).toMatchObject({ dev: currentDev.toString(), quarantineDev: currentDev.toString() });
	});

	it("reads a retirement journal after restoring the same transcript bytes on Windows", async () => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = (pathname: string) => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			return {
				ok: true as const,
				platform: "win32" as const,
				canonicalPath: `${volumeGuid}\\${path.basename(pathname)}`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const { receipt } = await publishArtifactsRemoved(fixture);
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const restored = path.join(fixture.root, "restored-transcript.jsonl");
		await Bun.write(restored, transcript, { mode: 0o600 });
		fs.renameSync(restored, fixture.transcriptPath);
		expect(await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath)).toEqual(receipt);
	});

	it("reads a restored retirement journal after a verified Windows volume serial rebind", async () => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = (pathname: string) => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			return {
				ok: true as const,
				platform: "win32" as const,
				canonicalPath: `${volumeGuid}\\${path.basename(pathname)}`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const persisted = await publishPrepared(fixture);
		const currentDev = BigInt(fixture.locator.directoryDev);
		const oldDev = (currentDev + 1n) & 0xffffffffn;
		const header = JSON.parse((await Bun.file(fixture.transcriptPath).text()).split("\n")[0]!);
		header.taskArtifactOwner = { ...header.taskArtifactOwner, directoryDev: oldDev.toString() };
		const bytes = Buffer.from(`${JSON.stringify(header)}\n`);
		await Bun.write(fixture.transcriptPath, bytes, { mode: 0o600 });
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
			entry => entry.record.state === "prepared" && entry.record.transcriptPath === fixture.transcriptPath,
		);
		if (!preparedRecord) throw new Error("prepared_record_missing");
		const oldEvidence = rebindTaskArtifactOwnerDeletionEvidence(
			persisted.receipt.taskArtifactOwnerDeletionEvidence,
			currentDev,
			oldDev,
			"win32",
			volumeGuid,
		);
		await Bun.write(
			preparedRecord.path,
			`${JSON.stringify({
				...preparedRecord.record,
				transcriptIdentity: {
					...(preparedRecord.record.transcriptIdentity as Record<string, unknown>),
					dev: oldDev.toString(),
					ino: transcriptStat.ino.toString(),
					size: Number(transcriptStat.size),
					mtimeNs: transcriptStat.mtimeNs.toString(),
					sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
				},
				taskArtifactOwnerDeletionEvidence: oldEvidence,
			})}\n`,
			{ mode: 0o600 },
		);
		const restored = path.join(fixture.root, "restored-serial-transcript.jsonl");
		await Bun.write(restored, bytes, { mode: 0o600 });
		fs.renameSync(restored, fixture.transcriptPath);
		const receipt = await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath);
		expect(receipt?.state).toBe("prepared");
		expect(receipt?.transcriptIdentity.dev).toBe(persisted.receipt.transcriptIdentity.dev);
		expect(receipt?.taskArtifactOwnerLocator.directoryDev).toBe(
			persisted.receipt.taskArtifactOwnerLocator.directoryDev,
		);
	});

	it("advances a v2 prepared retirement after a verified Windows volume serial rebind", async () => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = windowsVolumeDirectoryResolver(volumeGuid);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const staged = await stageV2WindowsSerialRebind(fixture, volumeGuid);
		// Model the completed Windows native removal even on POSIX hosts that retain the scrubbed namespace.
		const remove = native.exactRemoveDirectoryTree;
		const complete = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (!pathname.startsWith(fixture.root)) return remove(pathname, tree, options);
			fs.rmSync(pathname, { recursive: true, force: true });
			return { ok: true };
		});
		try {
			const outcome = await retireSessionTranscript(
				new FileSessionStorage(),
				fixture.sessionsRoot,
				fixture.transcriptPath,
				new LegacyArtifactGcFence(),
				{ managedScope: fixture.scope },
			);
			if (outcome.kind === "kept" || outcome.kind === "effect_unknown")
				throw new Error(`v2 serial rebind retirement was refused: ${outcome.reason}`);
			expect(outcome.kind).toBe("retired");
			const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
			expect(receipt?.artifactsRemoved).toBe(true);
			expect(receipt?.state).toBe("owner_retired");
			expect(receipt?.artifactPlan).toBeUndefined();
			expect(fs.existsSync(staged.artifactPath)).toBe(false);
		} finally {
			complete.mockRestore();
		}
	});

	it("refuses a v2 prepared serial rebind when the recorded evidence names another volume", async () => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = windowsVolumeDirectoryResolver(volumeGuid);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const staged = await stageV2WindowsSerialRebind(fixture, volumeGuid);
		const record = JSON.parse(await Bun.file(staged.preparedRecordPath).text());
		const evidence = record.taskArtifactOwnerDeletionEvidence as Record<string, unknown>;
		await Bun.write(
			staged.preparedRecordPath,
			`${JSON.stringify({
				...record,
				taskArtifactOwnerDeletionEvidence: {
					...evidence,
					volumeGuid: "\\\\?\\volume{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}",
				},
			})}\n`,
			{ mode: 0o600 },
		);
		const outcome = await retireSessionTranscript(
			new FileSessionStorage(),
			fixture.sessionsRoot,
			fixture.transcriptPath,
			new LegacyArtifactGcFence(),
			{ managedScope: fixture.scope },
		);
		expect(outcome.kind).toBe("kept");
		if (outcome.kind === "kept") expect(outcome.reason).toContain("evidence_mismatch");
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(fs.existsSync(staged.artifactPath)).toBe(true);
	});

	it.each([
		"replaced directory",
		"changed inode",
	] as const)("refuses a v2 prepared serial rebind with a %s", async mode => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = windowsVolumeDirectoryResolver(volumeGuid);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const staged = await stageV2WindowsSerialRebind(fixture, volumeGuid);
		if (mode === "replaced directory") {
			fs.rmSync(staged.artifactPath, { recursive: true, force: true });
			fs.mkdirSync(staged.artifactPath, { mode: 0o700 });
			await Bun.write(path.join(staged.artifactPath, "3.bash.log"), "replaced artifact directory", { mode: 0o600 });
		} else {
			const record = JSON.parse(await Bun.file(staged.preparedRecordPath).text());
			const plan = record.artifactPlan as {
				quarantineName: string;
				directory: Record<string, string>;
			};
			await Bun.write(
				staged.preparedRecordPath,
				`${JSON.stringify({
					...record,
					artifactPlan: {
						...plan,
						directory: {
							...plan.directory,
							ino: (BigInt(plan.directory.ino) + 1n).toString(),
						},
					},
				})}\n`,
				{ mode: 0o600 },
			);
		}
		const outcome = await retireSessionTranscript(
			new FileSessionStorage(),
			fixture.sessionsRoot,
			fixture.transcriptPath,
			new LegacyArtifactGcFence(),
			{ managedScope: fixture.scope },
		);
		expect(outcome.kind).toBe("effect_unknown");
		if (outcome.kind === "effect_unknown") expect(outcome.reason).toContain("artifact_directory_changed");
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(fs.existsSync(staged.artifactPath)).toBe(true);
	});

	it("replays a v2 prepared serial rebind after a crash before the artifact phase", async () => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = windowsVolumeDirectoryResolver(volumeGuid);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const staged = await stageV2WindowsSerialRebind(fixture, volumeGuid);
		const remove = native.exactRemoveDirectoryTree;
		const complete = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (!pathname.startsWith(fixture.root)) return remove(pathname, tree, options);
			fs.rmSync(pathname, { recursive: true, force: true });
			return { ok: true };
		});
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let attempts = 0;
		const crash = vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementation(async function (
			this: FileSessionStorage,
			target,
			inspectProtocol,
			verifyAuthority,
			isScrubbed,
		) {
			attempts++;
			if (attempts === 1) throw new Error("injected crash after prepared v2 rebind");
			return originalDelete.call(this, target, inspectProtocol, verifyAuthority, isScrubbed);
		});
		try {
			const first = await retireSessionTranscript(
				new FileSessionStorage(),
				fixture.sessionsRoot,
				fixture.transcriptPath,
				new LegacyArtifactGcFence(),
				{ managedScope: fixture.scope },
			);
			expect(attempts).toBe(1);
			expect(first.kind).toBe("kept");
			if (first.kind === "kept") expect(first.reason).toContain("injected crash after prepared v2 rebind");
			const raw = JSON.parse(await Bun.file(staged.preparedRecordPath).text());
			expect(raw.state).toBe("prepared");
			expect(raw.artifactPlan.directory.dev).toBe(staged.oldDev.toString());
			expect(fs.existsSync(staged.artifactPath)).toBe(true);
			const second = await retireSessionTranscript(
				new FileSessionStorage(),
				fixture.sessionsRoot,
				fixture.transcriptPath,
				new LegacyArtifactGcFence(),
				{ managedScope: fixture.scope },
			);
			expect(attempts).toBeGreaterThanOrEqual(2);
			if (second.kind === "kept" || second.kind === "effect_unknown")
				throw new Error(`v2 serial rebind replay was refused: ${second.reason}`);
			expect(second.kind).toBe("retired");
			const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
			expect(receipt?.artifactsRemoved).toBe(true);
			expect(receipt?.state).toBe("owner_retired");
			expect(fs.existsSync(staged.artifactPath)).toBe(false);
		} finally {
			crash.mockRestore();
			complete.mockRestore();
		}
	});

	for (const phase of ["prepared", "artifacts_removed"] as const) {
		it(`advances a legacy base-format ${phase} continuation on the same Windows volume`, async () => {
			const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
			const resolveDirectoryIdentity = (pathname: string) => {
				const stat = fs.lstatSync(pathname, { bigint: true });
				return {
					ok: true as const,
					platform: "win32" as const,
					canonicalPath: `${volumeGuid}\\${path.basename(pathname)}`,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
				};
			};
			ManagedSessionScopeTestHooks.platform = "win32";
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
			const fixture = makeFixture();
			const persisted =
				phase === "prepared" ? await publishPrepared(fixture) : await publishArtifactsRemoved(fixture);
			expect(persisted.evidence.volumeGuid).toBeUndefined();
			TaskArtifactOwnerAccessTestHooks.platform = "win32";
			TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
			const outcome = await retireSessionTranscript(
				new FileSessionStorage(),
				fixture.sessionsRoot,
				fixture.transcriptPath,
				new LegacyArtifactGcFence(),
				{ managedScope: fixture.scope },
			);
			if (outcome.kind === "kept" && outcome.reason.includes("task_artifact_owner_continuation_evidence_mismatch"))
				throw new Error(`legacy ${phase} continuation was refused: ${outcome.reason}`);
			if (
				outcome.kind === "cleanup_pending" &&
				outcome.reason.includes("task_artifact_owner_continuation_evidence_mismatch")
			)
				throw new Error(`legacy ${phase} continuation was refused: ${outcome.reason}`);
			const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
			if (!receipt) throw new Error("legacy_continuation_receipt_missing");
			expect(["owner_pending", "owner_retired"]).toContain(receipt.state);
		});

		it(`replays ${phase} through actual GC with persisted phase authority`, async () => {
			const fixture = makeFixture();
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			let evidence: TaskArtifactOwnerDeletionEvidence;
			if (phase === "prepared") {
				({ evidence } = await publishPrepared(fixture));
			} else {
				const prepared = await publishArtifactsRemoved(fixture);
				evidence = prepared.evidence;
			}
			const originalRemove = native.exactRemoveDirectoryTree;
			const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
			const ownerRemoval = vi
				.spyOn(native, "exactRemoveDirectoryTree")
				.mockImplementation((pathname, snapshot, parent) => {
					if (pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`) {
						const states = journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state);
						expect(states).toContain("artifacts_removed");
						expect(states).not.toContain("owner_retired");
					}
					return originalRemove(pathname, snapshot, parent);
				});
			const transcriptEffects = vi
				.spyOn(FileSessionStorage.prototype, "deleteSessionVerified")
				.mockImplementation(async function (this: FileSessionStorage, target, inspectProtocol) {
					const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
					if (target.artifactsRemoved === true) expect(receipt?.state).toBe("owner_retired");
					else expect(receipt?.state).toBe("prepared");
					return originalDelete.call(this, target, inspectProtocol);
				});
			try {
				const report = await runGc(fixture, true);
				const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
				const receipt = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
				expect(receipt?.taskArtifactOwnerDeletionEvidence).toEqual(evidence);
				expect(record?.reason).not.toContain("task_artifact_owner_shared_with_sibling_transcript");
				if (
					!ownerRemoval.mock.calls.some(
						([pathname]) => pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`,
					)
				)
					throw new Error(
						`GC did not reach native owner cleanup: ${record?.action}:${record?.reason}; receipt=${receipt?.state}`,
					);
				if (receipt?.state === "owner_pending") {
					expect(record?.action).toBe("reclaim_failed");
					expect(record?.phase).toBe("artifacts");
					expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
					const outcome = receipt.taskArtifactOwnerRetirementOutcome;
					if (!outcome || outcome.kind === "completed") throw new Error("Expected pending native owner proof");
					verifyTaskArtifactOwnerRetirementContinuation(
						taskArtifactOwnerStorageContextForScope(fixture.scope),
						evidence,
						outcome.continuation,
					);
					if (outcome.kind === "payload_retired") {
						expect(outcome.nativeOutcome).toMatchObject({
							ok: false,
							code: "cleanup_pending",
							payloadDurable: true,
						});
						expect(outcome.continuation.payloadDurable).toBe(true);
						expect(record?.task_artifact_owner_payload_retired).toBe(true);
						expect(record?.task_artifact_owner_namespace_retained).toBe(true);
						expect(record?.task_artifact_owner_retired).toBeUndefined();
					}
				} else {
					expect(receipt?.state).toBe("owner_retired");
					expect(record?.action).toBe("reclaimed");
					expect(receipt?.taskArtifactOwnerRetirementOutcome?.kind).toBe("completed");
				}
			} finally {
				ownerRemoval.mockRestore();
				transcriptEffects.mockRestore();
			}
		});
	}

	it.skipIf(process.platform !== "darwin")(
		"persists actual native owner-pending proof and replays the residual without a transcript",
		async () => {
			const fixture = makeFixture();
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const prepared = await publishArtifactsRemoved(fixture);
			const originalRemove = native.exactRemoveDirectoryTree;
			const nativeResults: NativeExactUnlinkResult[] = [];
			const statesBeforeNative: unknown[][] = [];
			const removeSpy = vi
				.spyOn(native, "exactRemoveDirectoryTree")
				.mockImplementation((pathname, snapshot, parent) => {
					if (pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`) {
						const states = journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state);
						statesBeforeNative.push(states);
						expect(states).toContain("artifacts_removed");
					}
					const result = originalRemove(pathname, snapshot, parent);
					if (pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`)
						nativeResults.push(result);
					return result;
				});
			try {
				const firstReport = await runGc(fixture, true);
				const first = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
				expect(
					firstReport.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)?.reason,
				).not.toContain("task_artifact_owner_shared_with_sibling_transcript");
				if (first?.state !== "owner_pending") {
					const record = firstReport.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
					throw new Error(
						`Expected actual native owner-pending receipt; GC classified ${record?.action}:${record?.reason}; receipt=${first?.state}`,
					);
				}
				expect(nativeResults).toHaveLength(1);
				expect(statesBeforeNative[0]).not.toContain("owner_pending");
				const firstOutcome = first.taskArtifactOwnerRetirementOutcome;
				if (!firstOutcome || firstOutcome.kind === "completed")
					throw new Error("actual_native_owner_pending_outcome_missing");
				expect(firstOutcome.kind).toBe("payload_retired");
				expect(firstOutcome.nativeOutcome).toEqual(nativeResults[0]);
				expect(first.taskArtifactOwnerDeletionEvidence).toEqual(prepared.evidence);
				verifyTaskArtifactOwnerRetirementContinuation(
					taskArtifactOwnerStorageContextForScope(fixture.scope),
					prepared.evidence,
					firstOutcome.continuation,
				);
				expect(
					firstReport.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath),
				).toMatchObject({
					action: "reclaim_failed",
					phase: "artifacts",
					task_artifact_owner_payload_retired: true,
					task_artifact_owner_namespace_retained: true,
				});
				expect(fs.existsSync(fixture.transcriptPath)).toBe(true);

				fs.unlinkSync(fixture.transcriptPath);
				const beforeDryRun = snapshotTree(fixture.root);
				const dryRun = await runGc(fixture, false);
				expect(dryRun.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toMatchObject({
					action: "keep",
					withheld: true,
					task_artifact_owner_payload_retired: true,
					task_artifact_owner_namespace_retained: true,
				});
				expect(snapshotTree(fixture.root)).toEqual(beforeDryRun);

				const replay = await runGc(fixture, true);
				const record = replay.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
				const after = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
				expect(nativeResults.length).toBeGreaterThanOrEqual(2);
				expect(statesBeforeNative.at(-1)).toContain("owner_pending");
				if (!after) throw new Error("Expected the immutable owner retirement receipt after GC replay");
				expect(after.taskArtifactOwnerDeletionEvidence).toEqual(prepared.evidence);
				if (after?.state === "owner_pending") {
					const outcome = after.taskArtifactOwnerRetirementOutcome;
					if (!outcome || outcome.kind === "completed")
						throw new Error("replayed_native_owner_pending_outcome_missing");
					expect(outcome.nativeOutcome).toEqual(nativeResults.at(-1));
					verifyTaskArtifactOwnerRetirementContinuation(
						taskArtifactOwnerStorageContextForScope(fixture.scope),
						prepared.evidence,
						outcome.continuation,
					);
					expect(record).toMatchObject({ action: "reclaim_failed", phase: "artifacts" });
					expect(record?.task_artifact_owner_retired).toBeUndefined();
					expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
				} else {
					expect(after?.state).toBe("owner_retired");
					expect(after?.taskArtifactOwnerRetirementOutcome?.nativeOutcome).toEqual(nativeResults.at(-1));
					expect(after?.taskArtifactOwnerPayloadRetired).toBeUndefined();
					expect(after?.taskArtifactOwnerNamespaceRetained).toBeUndefined();
					expect(after?.taskArtifactOwnerRetirementContinuation).toBeUndefined();
					expect(record).toMatchObject({ action: "reclaim_failed", phase: "transcript" });
					expect(record?.task_artifact_owner_retired).toBe(true);
					expect(record?.task_artifact_owner_payload_retired).toBeUndefined();
					expect(record?.task_artifact_owner_namespace_retained).toBeUndefined();
					expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
				}
			} finally {
				removeSpy.mockRestore();
			}
		},
	);

	for (const phase of ["prepared", "artifacts_removed"] as const) {
		it(`discovers and fails closed on transcript-less ${phase} retirement receipts`, async () => {
			const fixture = makeFixture();
			await backdate(fixture.transcriptPath, 90);
			const prepared =
				phase === "prepared" ? await publishPrepared(fixture) : await publishArtifactsRemoved(fixture);
			fs.unlinkSync(fixture.transcriptPath);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const beforeDryRun = snapshotTree(fixture.root);
			const dryRun = await runGc(fixture, false);
			expect(dryRun.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
				action: "keep",
				withheld: true,
			});
			expect(snapshotTree(fixture.root)).toEqual(beforeDryRun);

			const report = await runGc(fixture, true);
			const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
			const after = await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
			expect(record?.action).toBe("reclaim_failed");
			if (!after) throw new Error("Expected the immutable owner retirement receipt after GC replay");
			expect(after.taskArtifactOwnerDeletionEvidence).toEqual(prepared.evidence);
			expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
			if (phase === "prepared") {
				expect(after?.state).toBe("prepared");
				expect(record?.phase).toBe("transcript");
				expect(fs.existsSync(fixture.ownerPath)).toBe(true);
			} else {
				expect(["artifacts_removed", "owner_pending", "owner_retired"]).toContain(after?.state);
				if (after?.state === "owner_retired")
					expect(after.taskArtifactOwnerRetirementOutcome?.kind).toBe("completed");
			}
		});
	}

	it("preserves the orphan owner if a namespace appears after artifacts_removed", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		const { receipt } = await publishArtifactsRemoved(fixture);
		fs.unlinkSync(fixture.transcriptPath);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const marker = path.join(fixture.transcriptPath.slice(0, -6), "next-id");
		await Bun.write(marker, "counter", { mode: 0o600 });
		const before = snapshotTree(fixture.root);
		const report = await runGc(fixture, true);
		const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record?.action).toBe("reclaim_failed");
		expect(record?.reason).toContain("artifact_namespace_present");
		expect(snapshotTree(fixture.root)).toEqual(before);
		expect(await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath)).toEqual(receipt);
	});

	it("phase proof: preserves the orphan owner and journal if the transcript reappears after recheckRemoved", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		const { receipt } = await publishArtifactsRemoved(fixture);
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		fs.unlinkSync(fixture.transcriptPath);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const original = LegacyArtifactGcFence.prototype.recheckRemoved;
		let injected = false;
		const spy = vi.spyOn(LegacyArtifactGcFence.prototype, "recheckRemoved").mockImplementation(function (
			this: LegacyArtifactGcFence,
			transcriptPath: string,
		) {
			const refusal = original.call(this, transcriptPath);
			if (!injected && transcriptPath === fixture.transcriptPath) {
				injected = true;
				fs.writeFileSync(fixture.transcriptPath, transcript, { mode: 0o600 });
			}
			return refusal;
		});
		try {
			const report = await runGc(fixture, true);
			expect(injected).toBe(true);
			const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
			expect(record?.action).toBe("reclaim_failed");
			expect(record?.reason).toContain("task_artifact_owner_orphan_transcript_reappeared");
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(await readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath)).toEqual(receipt);
		} finally {
			spy.mockRestore();
		}
	});

	it("preserves a replaced owner authority during actual GC pruning", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const displaced = `${fixture.ownerPath}.captured`;
		const replacement = path.join(fixture.root, "replacement-owner");
		fs.renameSync(fixture.ownerPath, displaced);
		fs.mkdirSync(replacement, { mode: 0o700 });
		fs.writeFileSync(path.join(replacement, "foreign.bin"), "foreign payload", { mode: 0o600 });
		fs.renameSync(replacement, fixture.ownerPath);
		const replacementStat = fs.lstatSync(fixture.ownerPath, { bigint: true });

		const report = await runGc(fixture, true);

		expect(report.surfaces.sessions.records.find(record => record.path === fixture.transcriptPath)).toMatchObject({
			action: "keep",
			reason: expect.stringContaining("task_artifact_owner"),
		});
		expect(fs.readFileSync(path.join(fixture.ownerPath, "foreign.bin"), "utf8")).toBe("foreign payload");
		expect(fs.lstatSync(fixture.ownerPath, { bigint: true }).ino).toBe(replacementStat.ino);
		expect(fs.existsSync(displaced)).toBe(true);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
	});

	it("rejects persisted owner-retired flags without current native physical proof", async () => {
		const fixture = makeFixture();
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const context = taskArtifactOwnerStorageContextForScope(fixture.scope);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			context,
			fixture.sessionId,
			target.taskArtifactOwnerLocator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "artifacts_removed",
			taskArtifactOwnerDeletionEvidence: evidence,
			artifactsRemoved: true,
		});
		const forgedCompleted: TaskArtifactOwnerRetirementOutcome = {
			kind: "completed",
			evidence: evidence as TaskArtifactOwnerDeletionEvidence,
			nativeOutcome: { ok: true },
		};

		await expect(
			publishManagedGcSessionRetirementReceipt(fixture.scope, {
				...target,
				state: "owner_retired",
				taskArtifactOwnerDeletionEvidence: evidence,
				artifactsRemoved: true,
				taskArtifactOwnerRetired: true,
				taskArtifactOwnerRetirementOutcome: forgedCompleted,
			}),
		).rejects.toThrow("task_artifact_owner_physical_retirement_unverified");
		expect(fs.existsSync(fixture.ownerPath)).toBe(true);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
	});

	it("journal boundary: serializes a managed file sweep against late preparation across prune and dry-run", async () => {
		for (const [first, prune] of [
			[true, true],
			[true, false],
			[false, true],
		] as const) {
			const fixture = makeFixture(5);
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const sibling = fixture.transcriptPath.slice(0, -6);
			fs.mkdirSync(sibling, { mode: 0o700 });
			const log = path.join(sibling, "3.bash.log");
			await Bun.write(log, "old output", { mode: 0o600 });
			await Bun.write(path.join(sibling, ".artifact-id-9"), "", { mode: 0o600 });
			await backdate(log, 90);
			const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
			const evidence = captureTaskArtifactOwnerDeletionEvidence(
				taskArtifactOwnerStorageContextForScope(fixture.scope),
				fixture.sessionId,
				fixture.locator,
			);
			if (!evidence) throw new Error("Missing fixture evidence");
			const artifactPlan = captureGcArtifactPlan(
				fixture.transcriptPath,
				`.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
			);
			const publish = () =>
				publishManagedGcSessionRetirementReceipt(fixture.scope, {
					...target,
					state: "prepared",
					artifactPlan,
					taskArtifactOwnerDeletionEvidence: evidence,
				});
			if (first) {
				const locked = SessionIndex.prototype.withLocked;
				vi.spyOn(SessionIndex.prototype, "withLocked").mockImplementationOnce(async function <T>(
					this: SessionIndex,
					fn: () => Promise<T>,
				) {
					await publish();
					return locked.call(this, fn) as Promise<T>;
				});
			}
			const report = await runGc(fixture, prune, 180);
			expect(report.errors).toEqual([]);
			const artifactRecord = report.surfaces.artifacts.records.find(item => item.path === log);
			expect(artifactRecord?.action).toBe(first ? "keep" : "reclaimed");
			if (first) expect(artifactRecord?.reason).toBe("retirement_journal_protected");
			expect(fs.existsSync(log)).toBe(first || !prune);
			if (!first) await expect(publish()).rejects.toThrow("artifact_directory_changed");
			expect(
				(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath))?.artifactPlan,
			).toEqual(first ? artifactPlan : undefined);
		}
	});

	it.each([
		"prepared",
		"missing cwd",
		"unprepared",
	])("matches dry-run to prune when the profile parent is aliased (%s)", async mode => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		await Bun.write(log, "old output", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		const prepared = mode === "prepared" ? await publishPrepared(fixture) : undefined;
		if (mode === "missing cwd") fs.rmdirSync(fixture.cwd);
		const alias = path.join(fixture.root, "profile-parent-alias");
		fs.symlinkSync(fixture.root, alias, process.platform === "win32" ? "junction" : "dir");
		const aliased = { ...fixture, agentDir: path.join(alias, "profile") };
		const before = snapshotTree(fixture.root);
		const journal = journalRecords(fixture.scope.directoryPath);
		for (const prune of [false, true]) {
			const report = await runGc(aliased, prune, 180);
			const reclaim = mode === "unprepared";
			const action = (name: string) =>
				report.surfaces.artifacts.records.find(record => record.id === `${fixture.sessionId}/${name}`)?.action;
			expect(action("3.bash.log")).toBe(reclaim ? (prune ? "reclaimed" : "would_reclaim") : "keep");
			expect(action(".artifact-id-9")).toBe("keep");
			if (prune && reclaim) expect(fs.existsSync(log)).toBe(false);
			else expect(snapshotTree(fixture.root)).toEqual(before);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			if (prepared)
				expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
					prepared.receipt,
				);
		}
	});

	it("withholds a prepared transcript and its files after replacement by a locator-less v5 session", async () => {
		const fixture = makeFixture();
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		await Bun.write(log, "prepared output", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(fixture.transcriptPath, 90);
		await publishPrepared(fixture);
		writeSession(fixture.scope, fixture.sessionId, fixture.cwd, undefined, 5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const before = snapshotTree(fixture.root);
		const journal = journalRecords(fixture.scope.directoryPath);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const record = report.surfaces.sessions.records.find(item => item.id === fixture.sessionId);
			expect(record).toMatchObject({ action: "keep", reason: "retention_declined: retirement_journal_protected" });
			for (const name of ["3.bash.log", ".artifact-id-9"])
				expect(
					report.surfaces.artifacts.records.find(item => item.id === `${fixture.sessionId}/${name}`),
				).toMatchObject({ action: "keep" });
			expect(snapshotTree(fixture.root)).toEqual(before);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			await expect(
				readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath),
			).rejects.toThrow("task_artifact_owner_locator_missing");
		}
	});

	it.each([
		1, 2,
	] as const)("journal boundary: withholds a v%i prepared retirement after an ordinary managed delete leaves its quarantine", async version => {
		for (const removing of [false, true]) {
			const fixture = makeFixture();
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const sibling = fixture.transcriptPath.slice(0, -6);
			fs.mkdirSync(sibling, { mode: 0o700 });
			await Bun.write(path.join(sibling, "3.bash.log"), "managed delete payload", { mode: 0o600 });
			const prepared = await publishPrepared(fixture, version);
			const listed = listManagedCandidates(fixture.scope);
			if (listed.kind !== "complete") throw new Error(`fixture_candidate_list_failed:${listed.code}`);
			const candidate = listed.owned.find(entry => entry.path === fixture.transcriptPath);
			if (!candidate) throw new Error("fixture_candidate_missing");
			const unlink = native.exactUnlink;
			let quarantinePath: string | undefined;
			const detach = vi.spyOn(native, "exactUnlink").mockImplementation((target, expected) => {
				if (target !== sibling || !expected.directory) return unlink(target, expected);
				if (!expected.quarantineName) throw new Error("missing_artifact_quarantine_name");
				quarantinePath = path.join(path.dirname(target), expected.quarantineName);
				fs.renameSync(target, quarantinePath);
				return { ok: true, detachedPath: quarantinePath };
			});
			const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
				if (!quarantinePath || pathname !== quarantinePath) throw new Error(`unexpected_remove_target:${pathname}`);
				if (removing) {
					const retained = `${quarantinePath}.removing`;
					fs.renameSync(quarantinePath, retained);
					quarantinePath = retained;
				}
				throw new Error("interrupt_managed_delete_quarantine");
			});
			try {
				const result = await deleteManagedSessionCandidate(fixture.scope, candidate);
				if (result.kind === "deleted" || result.kind === "already_deleted")
					throw new Error("managed_delete_completed_instead_of_interrupting");
				expect(result.message).toContain("interrupt_managed_delete_quarantine");
			} finally {
				remove.mockRestore();
				detach.mockRestore();
			}
			if (!quarantinePath) throw new Error("managed_delete_never_detached_artifacts");
			const quarantineName = path.basename(quarantinePath);
			expect(quarantineName).toMatch(/^[.]gjc-delete-[0-9a-f]{64}-artifacts-[1-9][0-9]*([.]removing)?$/u);
			expect(quarantineName.endsWith(".removing")).toBe(removing);
			expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
			expect(fs.existsSync(sibling)).toBe(false);
			expect(await Bun.file(path.join(quarantinePath, "3.bash.log")).text()).toBe("managed delete payload");
			await Bun.write(path.join(quarantinePath, "next-id"), "counter", { mode: 0o600 });
			const journal = journalRecords(fixture.scope.directoryPath);
			expect(journal.find(entry => entry.record.transcriptPath === fixture.transcriptPath)?.record.state).toBe(
				"prepared",
			);
			const owner = snapshotTree(fixture.ownerPath);
			const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
			const quarantine = snapshotTree(quarantinePath);
			const before = snapshotTree(fixture.root);
			for (const prune of [false, true]) {
				const report = await runGc(fixture, prune);
				const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
				expect(record).toMatchObject({
					action: "reclaim_failed",
					phase: "artifacts",
					error: "artifact_quarantine_unattributed: prepared_artifact_effect_unknown",
				});
				expect(record?.reason).toBe(
					"retention_incomplete: artifact_quarantine_unattributed: prepared_artifact_effect_unknown",
				);
				expect(snapshotTree(fixture.root)).toEqual(before);
				expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
				expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
				expect(snapshotTree(quarantinePath)).toEqual(quarantine);
				expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
				expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
					prepared.receipt,
				);
			}
		}
	});

	it.each([
		1, 2,
	] as const)("managed delete takeover preserves a v%i prepared owner and journal when a GC quarantine remains", async version => {
		for (const suffix of ["", ".removing"] as const) {
			const fixture = makeFixture();
			await backdate(fixture.transcriptPath, 90);
			writeSession(fixture.scope, "newest-session", fixture.cwd);
			const sibling = fixture.transcriptPath.slice(0, -6);
			fs.mkdirSync(sibling, { mode: 0o700 });
			await Bun.write(path.join(sibling, "3.bash.log"), "managed delete payload", { mode: 0o600 });
			const prepared = await publishPrepared(fixture, version);
			const quarantineName =
				version === 2
					? prepared.receipt.artifactPlan?.quarantineName
					: `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`;
			if (!quarantineName) throw new Error("fixture_quarantine_missing");
			const quarantinePath = path.join(fixture.scope.directoryPath, `${quarantineName}${suffix}`);
			fs.mkdirSync(quarantinePath, { mode: 0o700 });
			await Bun.write(path.join(quarantinePath, "next-id"), "counter", { mode: 0o600 });
			const listed = listManagedCandidates(fixture.scope);
			if (listed.kind !== "complete") throw new Error(`fixture_candidate_list_failed:${listed.code}`);
			const candidate = listed.owned.find(entry => entry.path === fixture.transcriptPath);
			if (!candidate) throw new Error("fixture_candidate_missing");
			const owner = snapshotTree(fixture.ownerPath);
			const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
			const quarantine = snapshotTree(quarantinePath);
			const journal = journalRecords(fixture.scope.directoryPath);
			const result = await deleteManagedSessionCandidate(fixture.scope, candidate);
			expect(result.kind).toBe("error");
			if (result.kind === "error")
				expect(result.message).toContain(
					version === 2 ? "artifact_quarantine_retained" : "artifact_quarantine_unattributed",
				);
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(snapshotTree(quarantinePath)).toEqual(quarantine);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
				prepared.receipt,
			);
		}
	});

	it.each([
		"",
		".removing",
	] as const)("managed delete takeover preserves a v2 artifacts_removed owner and journal when its quarantine reappears (%s)", async suffix => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "managed delete payload", { mode: 0o600 });
		const prepared = await publishPrepared(fixture, 2);
		const plan = prepared.receipt.artifactPlan;
		if (!plan?.directory) throw new Error("fixture_artifact_plan_missing");
		const removal = new LegacyArtifactGcFence();
		removal.beginPreparedReplay(plan);
		const original = fs.lstatSync(sibling, { bigint: true });
		fs.rmSync(sibling, { recursive: true });
		removal.recordRemoval(fixture.transcriptPath, original);
		const artifactsRemoved = await publishManagedGcSessionRetirementReceipt(
			fixture.scope,
			{
				...prepared.target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: prepared.evidence,
				artifactsRemoved: true,
			},
			removal,
		);
		const quarantinePath = path.join(fixture.scope.directoryPath, `${plan.quarantineName}${suffix}`);
		fs.mkdirSync(quarantinePath, { mode: 0o700 });
		await Bun.write(path.join(quarantinePath, "next-id"), "counter", { mode: 0o600 });
		const listed = listManagedCandidates(fixture.scope);
		if (listed.kind !== "complete") throw new Error(`fixture_candidate_list_failed:${listed.code}`);
		const candidate = listed.owned.find(entry => entry.path === fixture.transcriptPath);
		if (!candidate) throw new Error("fixture_candidate_missing");
		const owner = snapshotTree(fixture.ownerPath);
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const quarantine = snapshotTree(quarantinePath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const result = await deleteManagedSessionCandidate(fixture.scope, candidate);
		expect(result.kind).toBe("error");
		if (result.kind === "error") expect(result.message).toContain("artifact_quarantine_retained");
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(snapshotTree(quarantinePath)).toEqual(quarantine);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			artifactsRemoved,
		);
	});

	it("managed delete takeover rejects a v2 directory:null plan after a late sibling appears", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const context = taskArtifactOwnerStorageContextForScope(fixture.scope);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			context,
			fixture.sessionId,
			target.taskArtifactOwnerLocator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const quarantineName = `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`;
		await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			artifactPlan: { quarantineName, directory: null },
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		const artifactsRemoved = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "artifacts_removed",
			taskArtifactOwnerDeletionEvidence: evidence,
			artifactsRemoved: true,
		});
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "late.log"), "late payload", { mode: 0o600 });
		const listed = listManagedCandidates(fixture.scope);
		if (listed.kind !== "complete") throw new Error(`fixture_candidate_list_failed:${listed.code}`);
		const candidate = listed.owned.find(entry => entry.path === fixture.transcriptPath);
		if (!candidate) throw new Error("fixture_candidate_missing");
		const owner = snapshotTree(fixture.ownerPath);
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const late = snapshotTree(sibling);
		const journal = journalRecords(fixture.scope.directoryPath);
		const result = await deleteManagedSessionCandidate(fixture.scope, candidate);
		expect(result.kind).toBe("error");
		if (result.kind === "error") expect(result.message).toContain("artifact_directory_changed");
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(snapshotTree(sibling)).toEqual(late);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			artifactsRemoved,
		);
	});

	it("journal boundary: protects a replacement when a later state has lost its prepared record", async () => {
		const fixture = makeFixture(5);
		await publishArtifactsRemoved(fixture);
		const prepared = journalRecords(fixture.scope.directoryPath).find(entry => entry.record.state === "prepared");
		if (!prepared) throw new Error("Missing prepared fixture");
		fs.unlinkSync(prepared.path);
		writeSession(fixture.scope, fixture.sessionId, fixture.cwd, undefined, 5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		await Bun.write(log, "keep");
		await Bun.write(path.join(sibling, ".artifact-id-9"), "");
		await backdate(log, 90);
		const before = snapshotTree(fixture.root);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)?.action).toBe(
				"keep",
			);
			expect(report.surfaces.artifacts.records.find(item => item.path === log)?.action).toBe("keep");
			expect(snapshotTree(fixture.root)).toEqual(before);
		}
	});

	it.each([
		1, 2,
	] as const)("journal boundary: refuses artifacts_removed publication while next-id remains in a v%i .removing quarantine", async version => {
		const fixture = makeFixture(5);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "prepared output", { mode: 0o600 });
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			fixture.locator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const quarantineName = `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`;
		const artifactPlan = captureGcArtifactPlan(fixture.transcriptPath, quarantineName);
		const prepared = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			...(version === 2 ? { artifactPlan } : {}),
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		const designatedRemoving = path.join(path.dirname(fixture.transcriptPath), `${quarantineName}.removing`);
		fs.renameSync(sibling, designatedRemoving);
		await Bun.write(path.join(designatedRemoving, "next-id"), "counter", { mode: 0o600 });
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const quarantine = snapshotTree(designatedRemoving);
		await expect(
			publishManagedGcSessionRetirementReceipt(fixture.scope, {
				...target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: evidence,
				artifactsRemoved: true,
			}),
		).rejects.toThrow(version === 2 ? "artifact_quarantine_retained" : "artifact_quarantine_unattributed");
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			prepared,
		);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(snapshotTree(designatedRemoving)).toEqual(quarantine);
		expect(await Bun.file(path.join(designatedRemoving, "next-id")).text()).toBe("counter");
		expect(fs.existsSync(sibling)).toBe(false);
	});

	it("journal boundary: preserves owner, session, and a reappearing quarantine across two GC passes after artifacts_removed", async () => {
		for (const orphan of [false, true]) {
			for (const suffix of ["", ".removing"] as const) {
				const fixture = makeFixture(5);
				await backdate(fixture.transcriptPath, 90);
				writeSession(fixture.scope, "newest-session", fixture.cwd);
				const sibling = fixture.transcriptPath.slice(0, -6);
				fs.mkdirSync(sibling, { mode: 0o700 });
				await Bun.write(path.join(sibling, "3.bash.log"), "old output", { mode: 0o600 });
				const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
				const evidence = captureTaskArtifactOwnerDeletionEvidence(
					taskArtifactOwnerStorageContextForScope(fixture.scope),
					fixture.sessionId,
					fixture.locator,
				);
				if (!evidence) throw new Error("fixture_owner_evidence_missing");
				const quarantineName = `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`;
				const artifactPlan = captureGcArtifactPlan(fixture.transcriptPath, quarantineName);
				const prepared = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
					...target,
					state: "prepared",
					artifactPlan,
					taskArtifactOwnerDeletionEvidence: evidence,
				});
				expect(prepared.state).toBe("prepared");
				const removal = new LegacyArtifactGcFence();
				removal.beginPreparedReplay(artifactPlan);
				const original = fs.lstatSync(sibling, { bigint: true });
				fs.rmSync(sibling, { recursive: true });
				removal.recordRemoval(fixture.transcriptPath, original);
				const removed = await publishManagedGcSessionRetirementReceipt(
					fixture.scope,
					{
						...target,
						state: "artifacts_removed",
						taskArtifactOwnerDeletionEvidence: evidence,
						artifactsRemoved: true,
					},
					removal,
				);
				expect(removed.state).toBe("artifacts_removed");
				if (orphan) fs.unlinkSync(fixture.transcriptPath);
				const quarantinePath = path.join(fixture.scope.directoryPath, `${quarantineName}${suffix}`);
				fs.mkdirSync(quarantinePath, { mode: 0o700 });
				await Bun.write(path.join(quarantinePath, "next-id"), "counter", { mode: 0o600 });
				const owner = snapshotTree(fixture.ownerPath);
				const transcript = orphan ? undefined : Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
				const before = snapshotTree(fixture.root);
				const journal = journalRecords(fixture.scope.directoryPath);
				for (const prune of [false, true]) {
					const report = await runGc(fixture, prune);
					const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
					if (prune || !orphan) {
						expect(record?.action).toBe("reclaim_failed");
						expect(record?.reason).toContain("artifact_quarantine_retained");
					} else {
						expect(record?.action).toBe("keep");
					}
					expect(snapshotTree(fixture.root)).toEqual(before);
					expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
					expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
					expect(await Bun.file(path.join(quarantinePath, "next-id")).text()).toBe("counter");
					if (transcript) expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
					expect(
						await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath),
					).toEqual(removed);
				}
			}
		}
	});

	it("journal boundary: a new directory reusing an artifacts_removed root inode is not treated as displaced", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "old output", { mode: 0o600 });
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			fixture.locator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const quarantineName = `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`;
		const artifactPlan = captureGcArtifactPlan(fixture.transcriptPath, quarantineName);
		const prepared = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			artifactPlan,
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		expect(prepared.state).toBe("prepared");
		const removal = new LegacyArtifactGcFence();
		removal.beginPreparedReplay(artifactPlan);
		const original = fs.lstatSync(sibling, { bigint: true });
		fs.rmSync(sibling, { recursive: true });
		removal.recordRemoval(fixture.transcriptPath, original);
		const removed = await publishManagedGcSessionRetirementReceipt(
			fixture.scope,
			{
				...target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: evidence,
				artifactsRemoved: true,
			},
			removal,
		);
		expect(removed.state).toBe("artifacts_removed");
		fs.unlinkSync(fixture.transcriptPath);
		const quarantinePath = path.join(fixture.scope.directoryPath, quarantineName);
		fs.mkdirSync(quarantinePath, { mode: 0o700 });
		await Bun.write(path.join(quarantinePath, "next-id"), "counter", { mode: 0o600 });
		const before = snapshotTree(fixture.root);
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const originalLstat = fs.lstatSync.bind(fs);
		for (const prune of [false, true]) {
			const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
				pathname: fs.PathLike,
				options?: fs.StatSyncOptions,
			) => {
				const result = originalLstat(pathname as never, options as never);
				if (
					options?.bigint &&
					path.resolve(String(pathname)) === path.resolve(quarantinePath) &&
					result.isDirectory()
				)
					return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
						dev: original.dev,
						ino: original.ino,
					}) as fs.BigIntStats;
				return result;
			}) as typeof fs.lstatSync);
			const report = await runGc(fixture, prune);
			lstat.mockRestore();
			const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
			if (prune) {
				expect(record?.action).toBe("reclaim_failed");
				expect(record?.reason).toContain("artifact_quarantine_retained");
			} else {
				expect(record?.action).toBe("keep");
			}
			expect(snapshotTree(fixture.root)).toEqual(before);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(await Bun.file(path.join(quarantinePath, "next-id")).text()).toBe("counter");
			expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
				removed,
			);
		}
	});

	it("journal boundary: missing-workspace discovery does not reserve an artifacts_removed root inode", async () => {
		const fixture = makeFixture(5);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "old output", { mode: 0o600 });
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			fixture.locator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const artifactPlan = captureGcArtifactPlan(
			fixture.transcriptPath,
			`.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
		);
		const prepared = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			artifactPlan,
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		expect(prepared.state).toBe("prepared");
		const removal = new LegacyArtifactGcFence();
		removal.beginPreparedReplay(artifactPlan);
		const original = fs.lstatSync(sibling, { bigint: true });
		fs.rmSync(sibling, { recursive: true });
		removal.recordRemoval(fixture.transcriptPath, original);
		const removed = await publishManagedGcSessionRetirementReceipt(
			fixture.scope,
			{
				...target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: evidence,
				artifactsRemoved: true,
			},
			removal,
		);
		expect(removed.state).toBe("artifacts_removed");
		fs.unlinkSync(fixture.transcriptPath);
		fs.rmdirSync(fixture.cwd);
		let reservations: ReadonlyMap<string, string> | undefined;
		await expect(
			discoverManagedGcSessionRetirementReceipts({
				agentDir: fixture.agentDir,
				sessionsRoot: fixture.sessionsRoot,
				onReservations: index => {
					reservations = index;
				},
			}),
		).rejects.toThrow("managed_gc_scope_authority_mismatch");
		expect(reservations).toBeDefined();
		expect([...(reservations ?? new Map())]).toEqual([]);
	});
	it.each([
		false,
		true,
	])("journal boundary: missing-workspace Windows serial rebind parses the %s journal without blocking an available sibling scope", async ownerRetired => {
		const volumeGuid = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const resolveDirectoryIdentity = windowsVolumeDirectoryResolver(volumeGuid);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = resolveDirectoryIdentity;
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const availableId = `gc-owner-free-${crypto.randomUUID()}`;
		const availableTranscript = writeSession(scopeB, availableId, cwdB);
		await backdate(availableTranscript, 90);
		writeSession(scopeB, "newest-session-b", cwdB);
		await stageV2WindowsSerialRebind(fixture, volumeGuid);
		const remove = native.exactRemoveDirectoryTree;
		const complete = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (!pathname.startsWith(fixture.root)) return remove(pathname, tree, options);
			fs.rmSync(pathname, { recursive: true, force: true });
			return { ok: true };
		});
		try {
			const outcome = await retireSessionTranscript(
				new FileSessionStorage(),
				fixture.sessionsRoot,
				fixture.transcriptPath,
				new LegacyArtifactGcFence(),
				{ managedScope: fixture.scope },
			);
			expect(outcome.kind).toBe("retired");
		} finally {
			complete.mockRestore();
		}
		if (!ownerRetired) {
			const terminal = journalRecords(fixture.scope.directoryPath).find(
				entry => entry.record.state === "owner_retired",
			);
			if (!terminal) throw new Error("fixture_owner_retired_record_missing");
			fs.unlinkSync(terminal.path);
		}
		fs.rmdirSync(fixture.cwd);
		let reservations: ReadonlyMap<string, string> | undefined;
		await expect(
			discoverManagedGcSessionRetirementReceipts({
				agentDir: fixture.agentDir,
				sessionsRoot: fixture.sessionsRoot,
				onReservations: index => {
					reservations = index;
				},
			}),
		).rejects.toThrow("managed_gc_scope_authority_mismatch");
		expect(reservations).toBeDefined();
		expect([...(reservations ?? new Map())]).toEqual([]);
		const report = await runGc(fixture, false);
		expect(report.surfaces.sessions.records.find(item => item.path === availableTranscript)?.action).toBe(
			"would_reclaim",
		);
	});

	it("journal boundary: an arbitrary directory reusing an artifacts_removed root inode is not treated as quarantine", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "old output", { mode: 0o600 });
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			fixture.locator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const artifactPlan = captureGcArtifactPlan(
			fixture.transcriptPath,
			`.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
		);
		await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			artifactPlan,
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		const removal = new LegacyArtifactGcFence();
		removal.beginPreparedReplay(artifactPlan);
		const original = fs.lstatSync(sibling, { bigint: true });
		fs.rmSync(sibling, { recursive: true });
		removal.recordRemoval(fixture.transcriptPath, original);
		const removed = await publishManagedGcSessionRetirementReceipt(
			fixture.scope,
			{
				...target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: evidence,
				artifactsRemoved: true,
			},
			removal,
		);
		expect(removed.state).toBe("artifacts_removed");
		fs.unlinkSync(fixture.transcriptPath);
		const arbitraryPath = path.join(fixture.scope.directoryPath, "reused-artifacts-root");
		fs.mkdirSync(arbitraryPath, { mode: 0o700 });
		await Bun.write(path.join(arbitraryPath, "keep.txt"), "counter", { mode: 0o600 });
		const originalLstat = fs.lstatSync.bind(fs);
		const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
			pathname: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const result = originalLstat(pathname as never, options as never);
			if (options?.bigint && path.resolve(String(pathname)) === path.resolve(arbitraryPath) && result.isDirectory())
				return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
					dev: original.dev,
					ino: original.ino,
				}) as fs.BigIntStats;
			return result;
		}) as typeof fs.lstatSync);
		const dry = await runGc(fixture, false);
		lstat.mockRestore();
		expect(dry.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)?.action).toBe("keep");
		const pruneLstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
			pathname: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const result = originalLstat(pathname as never, options as never);
			if (options?.bigint && path.resolve(String(pathname)) === path.resolve(arbitraryPath) && result.isDirectory())
				return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
					dev: original.dev,
					ino: original.ino,
				}) as fs.BigIntStats;
			return result;
		}) as typeof fs.lstatSync);
		const pruned = await runGc(fixture, true);
		pruneLstat.mockRestore();
		const record = pruned.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record?.action).toBe("reclaim_failed");
		expect(record?.reason).toContain("retention_incomplete");
		expect(record?.reason).not.toContain("artifact_quarantine_retained");
		expect(await Bun.file(path.join(arbitraryPath, "keep.txt")).text()).toBe("counter");
	});

	it("journal boundary: an unrelated live sibling reusing an artifacts_removed root inode stays reclaimable", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "old output", { mode: 0o600 });
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			fixture.locator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const artifactPlan = captureGcArtifactPlan(
			fixture.transcriptPath,
			`.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
		);
		await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			artifactPlan,
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		const removal = new LegacyArtifactGcFence();
		removal.beginPreparedReplay(artifactPlan);
		const original = fs.lstatSync(sibling, { bigint: true });
		fs.rmSync(sibling, { recursive: true });
		removal.recordRemoval(fixture.transcriptPath, original);
		await publishManagedGcSessionRetirementReceipt(
			fixture.scope,
			{
				...target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: evidence,
				artifactsRemoved: true,
			},
			removal,
		);
		fs.unlinkSync(fixture.transcriptPath);
		const liveTranscript = writeSession(fixture.scope, "new-live-session", fixture.cwd);
		await backdate(liveTranscript, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const liveSibling = liveTranscript.slice(0, -6);
		fs.mkdirSync(liveSibling, { mode: 0o700 });
		const liveLog = path.join(liveSibling, "3.bash.log");
		await Bun.write(liveLog, "old live output", { mode: 0o600 });
		await backdate(liveLog, 90);
		const originalLstat = fs.lstatSync.bind(fs);
		vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: fs.StatSyncOptions) => {
			const result = originalLstat(pathname as never, options as never);
			if (options?.bigint && path.resolve(String(pathname)) === path.resolve(liveSibling) && result.isDirectory())
				return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
					dev: original.dev,
					ino: original.ino,
				}) as fs.BigIntStats;
			return result;
		}) as typeof fs.lstatSync);
		expect(new ManagedGcArtifactJournal().isProtected(fixture.scope, liveTranscript)).toBe(false);
		const report = await runGc(fixture, false);
		vi.restoreAllMocks();
		expect(report.surfaces.sessions.records.find(item => item.path === liveTranscript)?.action).toBe("would_reclaim");
	});

	it("journal boundary: keeps a verified sibling scope's owner-free retirement and per-file cleanup working when another scope fails discovery", async () => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const freeId = `owner-free-${crypto.randomUUID()}`;
		const freeTranscript = writeSession(scopeB, freeId, cwdB);
		await backdate(freeTranscript, 90);
		const preservedId = `preserved-${crypto.randomUUID()}`;
		const preservedTranscript = writeSession(scopeB, preservedId, cwdB);
		await backdate(preservedTranscript, 5);
		const preservedArtifacts = preservedTranscript.slice(0, -6);
		fs.mkdirSync(preservedArtifacts, { mode: 0o700 });
		const preservedLog = path.join(preservedArtifacts, "3.bash.log");
		const preservedMarker = path.join(preservedArtifacts, ".artifact-id-9");
		await Bun.write(preservedLog, "old output", { mode: 0o600 });
		await Bun.write(preservedMarker, "", { mode: 0o600 });
		await backdate(preservedLog, 90);
		await backdate(preservedMarker, 90);
		const newestB = writeSession(scopeB, "newest-session", cwdB);
		await publishPrepared(fixture);
		fs.rmdirSync(fixture.cwd);
		const beforeDry = snapshotTree(fixture.root);
		const ownerA = snapshotTree(fixture.ownerPath);
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const journalA = journalRecords(fixture.scope.directoryPath);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(JSON.stringify(report.errors)).toContain("managed_gc_scope_authority_mismatch");
			expect(report.surfaces.sessions.records.find(item => item.path === freeTranscript)).toMatchObject({
				action: prune ? "reclaimed" : "would_reclaim",
			});
			expect(report.surfaces.artifacts.records.find(item => item.path === preservedLog)).toMatchObject({
				action: prune ? "reclaimed" : "would_reclaim",
			});
			expect(fs.existsSync(freeTranscript)).toBe(!prune);
			expect(fs.existsSync(preservedLog)).toBe(!prune);
			expect(fs.existsSync(preservedTranscript)).toBe(true);
			expect(fs.existsSync(newestB)).toBe(true);
			expect(fs.existsSync(preservedMarker)).toBe(true);
			expect(snapshotTree(fixture.ownerPath)).toEqual(ownerA);
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
			if (!prune) expect(snapshotTree(fixture.root)).toEqual(beforeDry);
		}
	});

	it("journal boundary: withholds a prepared transcript and its files after a case-only transcript and artifact directory rename", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		const stem = path.basename(fixture.transcriptPath, ".jsonl");
		const renamedStem = stem.charAt(0).toUpperCase() + stem.slice(1);
		if (renamedStem === stem) throw new Error("fixture_stem_has_no_case_variant");
		const originalArtifacts = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(originalArtifacts, { mode: 0o700 });
		const originalLog = path.join(originalArtifacts, "3.bash.log");
		const originalMarker = path.join(originalArtifacts, ".artifact-id-9");
		await Bun.write(originalLog, "prepared output", { mode: 0o600 });
		await Bun.write(originalMarker, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalMarker, 90);
		await publishPrepared(fixture);
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const artifactsStat = fs.lstatSync(originalArtifacts, { bigint: true });
		const directory = path.dirname(fixture.transcriptPath);
		const stagedTranscript = path.join(directory, `${stem}.journal-boundary-stage.jsonl`);
		const renamedTranscript = path.join(directory, `${renamedStem}.jsonl`);
		const stagedArtifacts = path.join(directory, `${stem}.journal-boundary-stage`);
		const renamedArtifacts = renamedTranscript.slice(0, -6);
		fs.renameSync(fixture.transcriptPath, stagedTranscript);
		fs.renameSync(stagedTranscript, renamedTranscript);
		fs.renameSync(originalArtifacts, stagedArtifacts);
		fs.renameSync(stagedArtifacts, renamedArtifacts);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).ino).toBe(transcriptStat.ino);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).dev).toBe(transcriptStat.dev);
		expect(fs.lstatSync(renamedArtifacts, { bigint: true }).ino).toBe(artifactsStat.ino);
		expect(fs.lstatSync(renamedArtifacts, { bigint: true }).dev).toBe(artifactsStat.dev);
		const oldPathPresent = fs.existsSync(fixture.transcriptPath);
		if (oldPathPresent) {
			const aliasStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
			expect(aliasStat.dev).toBe(transcriptStat.dev);
			expect(aliasStat.ino).toBe(transcriptStat.ino);
		} else {
			expect(() => fs.lstatSync(fixture.transcriptPath)).toThrow();
		}
		const renamedLog = path.join(renamedArtifacts, "3.bash.log");
		const renamedMarker = path.join(renamedArtifacts, ".artifact-id-9");
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const transcript = Buffer.from(await Bun.file(renamedTranscript).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const before = snapshotTree(fixture.root);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const sessionRecord = report.surfaces.sessions.records.find(item => item.path === renamedTranscript);
			expect(sessionRecord?.action).toBe("keep");
			expect(sessionRecord?.reason).toContain("retirement_journal_protected");
			for (const pathname of [renamedLog, renamedMarker]) {
				const record = report.surfaces.artifacts.records.find(item => item.path === pathname);
				expect(record?.action).toBe("keep");
				expect(record?.reason).toBe("retirement_journal_protected");
			}
			expect(snapshotTree(fixture.root)).toEqual(before);
			expect(Buffer.from(await Bun.file(renamedTranscript).bytes())).toEqual(transcript);
			expect(await Bun.file(renamedLog).text()).toBe("prepared output");
			expect(fs.existsSync(renamedMarker)).toBe(true);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		}
	});

	it.each([
		"managed",
		"planned",
		"planned.removing",
	] as const)("journal final: preserves an owner_retired transcript and journal when a quarantine appears before the sibling recheck (%s)", async kind => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const { receipt } = await publishPrepared(fixture, kind === "managed" ? 1 : 2);

		// Model the completed native outcome even on hosts that retain the
		// scrubbed namespace. Physical absence is verified by the real journal.
		const remove = native.exactRemoveDirectoryTree;
		const complete = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (pathname !== fixture.ownerPath) return remove(pathname, tree, options);
			fs.rmSync(fixture.ownerPath, { recursive: true });
			return { ok: true };
		});
		const canonicalTranscript = fs.realpathSync(fixture.transcriptPath);
		const originalUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === fixture.transcriptPath || pathname === canonicalTranscript)
				return { ok: false, code: "io_error" };
			return originalUnlink(pathname, identity);
		});
		const firstReport = await runGc(fixture, true);
		complete.mockRestore();
		unlink.mockRestore();
		expect(firstReport.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toMatchObject({
			action: "reclaim_failed",
			phase: "transcript",
			task_artifact_owner_retired: true,
		});
		const retired = await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath);
		if (retired?.state !== "owner_retired") throw new Error(`fixture_owner_retired_missing:${retired?.state}`);
		expect(retired.taskArtifactOwnerRetirementOutcome?.kind).toBe("completed");
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state).sort()).toEqual([
			"artifacts_removed",
			"owner_retired",
			"prepared",
		]);

		const quarantine = path.join(
			fixture.scope.directoryPath,
			kind === "managed"
				? `.gjc-delete-${crypto.randomBytes(32).toString("hex")}-artifacts-1.removing`
				: `${receipt.artifactPlan!.quarantineName}${kind === "planned" ? "" : ".removing"}`,
		);
		let insideDelete = false;
		let injected = false;
		let quarantineSnapshot: string[] | undefined;
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementation(async function (
			this: FileSessionStorage,
			...args: Parameters<typeof originalDelete>
		) {
			insideDelete = true;
			try {
				return await originalDelete.apply(this, args);
			} finally {
				insideDelete = false;
			}
		});
		const originalRecheck = LegacyArtifactGcFence.prototype.recheck;
		vi.spyOn(LegacyArtifactGcFence.prototype, "recheck").mockImplementation(function (
			this: LegacyArtifactGcFence,
			transcriptPath: string,
			requireAbsent?: boolean,
		) {
			const refusal = originalRecheck.call(this, transcriptPath, requireAbsent);
			if (insideDelete && refusal === undefined && !injected) {
				injected = true;
				fs.mkdirSync(quarantine, { mode: 0o700 });
				fs.writeFileSync(path.join(quarantine, "next-id"), "1", { mode: 0o600 });
				quarantineSnapshot = snapshotTree(quarantine);
			}
			return refusal;
		});

		const report = await runGc(fixture, true);

		expect(injected).toBe(true);
		const expectedError =
			kind === "managed"
				? "cleanup_pending_task_artifact_owner: artifact_quarantine_unattributed"
				: "gc_task_artifact_owner_continuation_failed: artifact_quarantine_retained";
		expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toMatchObject({
			action: "reclaim_failed",
			phase: "artifacts",
			reason: `retention_incomplete: ${expectedError}`,
			error: expectedError,
			task_artifact_owner_retired: true,
		});
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(await Bun.file(path.join(quarantine, "next-id")).text()).toBe("1");
		if (!quarantineSnapshot) throw new Error("Missing injected quarantine snapshot");
		expect(snapshotTree(quarantine)).toEqual(quarantineSnapshot);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			retired,
		);
	});

	it("journal final: preserves a prepared-v2 renamed transcript's expired log and highest claim across dry-run and prune", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		const originalArtifacts = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(originalArtifacts, { mode: 0o700 });
		const originalLog = path.join(originalArtifacts, "3.bash.log");
		const originalHighestClaim = path.join(originalArtifacts, ".artifact-id-9");
		await Bun.write(originalLog, "prepared output", { mode: 0o600 });
		await Bun.write(originalHighestClaim, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalHighestClaim, 90);
		await publishPrepared(fixture, 2);
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const artifactsStat = fs.lstatSync(originalArtifacts, { bigint: true });
		const stem = path.basename(fixture.transcriptPath, ".jsonl");
		const directory = path.dirname(fixture.transcriptPath);
		const renamedTranscript = path.join(directory, `${stem}.journal-final-renamed.jsonl`);
		const renamedArtifacts = renamedTranscript.slice(0, -6);
		fs.renameSync(fixture.transcriptPath, renamedTranscript);
		fs.renameSync(originalArtifacts, renamedArtifacts);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).ino).toBe(transcriptStat.ino);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).dev).toBe(transcriptStat.dev);
		expect(fs.lstatSync(renamedArtifacts, { bigint: true }).ino).toBe(artifactsStat.ino);
		expect(fs.lstatSync(renamedArtifacts, { bigint: true }).dev).toBe(artifactsStat.dev);
		await backdate(renamedTranscript, 5);
		await backdate(renamedArtifacts, 5);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const renamedLog = path.join(renamedArtifacts, "3.bash.log");
		const renamedHighestClaim = path.join(renamedArtifacts, ".artifact-id-9");
		expect(new ManagedGcArtifactJournal().isProtected(fixture.scope, renamedTranscript)).toBe(true);
		const transcript = Buffer.from(await Bun.file(renamedTranscript).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const before = snapshotTree(fixture.root);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.totals.failed).toBe(0);
			expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toBeUndefined();
			expect(report.surfaces.sessions.records.find(item => item.path === renamedTranscript)?.action).toBe("keep");
			for (const pathname of [renamedLog, renamedHighestClaim]) {
				const record = report.surfaces.artifacts.records.find(item => item.path === pathname);
				expect(record?.action).toBe("keep");
				expect(record?.reason).toBe("retirement_journal_protected");
			}
			expect(snapshotTree(fixture.root)).toEqual(before);
			expect(Buffer.from(await Bun.file(renamedTranscript).bytes())).toEqual(transcript);
			expect(await Bun.file(renamedLog).text()).toBe("prepared output");
			expect(fs.existsSync(renamedHighestClaim)).toBe(true);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		}
	});

	it("journal reappearance: keeps a prepared-v2 renamed and appended transcript's expired log and highest claim across dry-run and prune", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		const originalArtifacts = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(originalArtifacts, { mode: 0o700 });
		const originalLog = path.join(originalArtifacts, "3.bash.log");
		const originalHighestClaim = path.join(originalArtifacts, ".artifact-id-9");
		await Bun.write(originalLog, "prepared output", { mode: 0o600 });
		await Bun.write(originalHighestClaim, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalHighestClaim, 90);
		await publishPrepared(fixture, 2);
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const artifactsStat = fs.lstatSync(originalArtifacts, { bigint: true });
		const stem = path.basename(fixture.transcriptPath, ".jsonl");
		const directory = path.dirname(fixture.transcriptPath);
		const renamedTranscript = path.join(directory, `${stem}.journal-reappearance-renamed.jsonl`);
		const renamedArtifacts = renamedTranscript.slice(0, -6);
		fs.renameSync(fixture.transcriptPath, renamedTranscript);
		fs.renameSync(originalArtifacts, renamedArtifacts);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).ino).toBe(transcriptStat.ino);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).dev).toBe(transcriptStat.dev);
		expect(fs.lstatSync(renamedArtifacts, { bigint: true }).ino).toBe(artifactsStat.ino);
		expect(fs.lstatSync(renamedArtifacts, { bigint: true }).dev).toBe(artifactsStat.dev);
		fs.appendFileSync(
			renamedTranscript,
			`${JSON.stringify({ type: "message", role: "user", content: "appended after journal rename" })}\n`,
		);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).ino).toBe(transcriptStat.ino);
		expect(fs.lstatSync(renamedTranscript, { bigint: true }).size > transcriptStat.size).toBe(true);
		await backdate(renamedTranscript, 5);
		await backdate(renamedArtifacts, 5);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const renamedLog = path.join(renamedArtifacts, "3.bash.log");
		const renamedHighestClaim = path.join(renamedArtifacts, ".artifact-id-9");
		expect(new ManagedGcArtifactJournal().isProtected(fixture.scope, renamedTranscript)).toBe(true);
		const transcript = Buffer.from(await Bun.file(renamedTranscript).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const before = snapshotTree(fixture.root);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.totals.failed).toBe(0);
			expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toBeUndefined();
			expect(report.surfaces.sessions.records.find(item => item.path === renamedTranscript)?.action).toBe("keep");
			for (const pathname of [renamedLog, renamedHighestClaim]) {
				const record = report.surfaces.artifacts.records.find(item => item.path === pathname);
				expect(record?.action).toBe("keep");
				expect(record?.reason).toBe("retirement_journal_protected");
			}
			expect(snapshotTree(fixture.root)).toEqual(before);
			expect(Buffer.from(await Bun.file(renamedTranscript).bytes())).toEqual(transcript);
			expect(await Bun.file(renamedLog).text()).toBe("prepared output");
			expect(fs.existsSync(renamedHighestClaim)).toBe(true);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		}
	});

	it.each([
		30, 180,
	])("journal final: uses the verified workspace after losing only its lexical alias (age %s)", async age => {
		const fixture = makeFixture(5);
		const alias = path.join(fixture.root, "old-cwd");
		fs.symlinkSync(fixture.cwd, alias, "junction");
		writeSession(fixture.scope, fixture.sessionId, alias, undefined, 5);
		fs.unlinkSync(alias);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		await Bun.write(log, "expired log", { mode: 0o600 });
		await Bun.write(path.join(sibling, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(log, 90);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune, age);
			const records = age === 30 ? report.surfaces.sessions.records : report.surfaces.artifacts.records;
			const record = records.find(row => row.path === (age === 30 ? fixture.transcriptPath : log));
			if (prune && age === 30 && record?.action === "reclaim_failed") {
				// A native scrub may durably detach the directory but retain its
				// namespace. The transcript must then survive for recovery.
				expect(record.reason).toBe(
					"retention_incomplete: cleanup_pending_artifacts: Exact detached artifact removal rejected: cleanup_pending",
				);
				expect(fs.existsSync(sibling)).toBe(false);
				expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
				continue;
			}
			expect(record?.action).toBe(prune ? "reclaimed" : "would_reclaim");
			expect(fs.existsSync(log)).toBe(!prune);
			expect(fs.existsSync(fixture.transcriptPath)).toBe(!prune || age === 180);
		}
	});

	it("journal reappearance: preserves the v1 owner when a marker-less sibling directory reappears right after the prepared artifact phase", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		const log = path.join(sibling, "3.bash.log");
		// Start absent so native namespace retention cannot short-circuit
		// the completed artifact phase on hosts that defer cleanup.
		const prepared = await publishPrepared(fixture, 1);
		expect(prepared.receipt.state).toBe("prepared");
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		let injected = false;
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementation(async function (
			this: FileSessionStorage,
			target,
			inspector,
		) {
			const phase = await originalDelete.call(this, target, inspector);
			if (!injected && target.transcriptPath === fixture.transcriptPath && phase.kind === "artifacts_removed") {
				injected = true;
				fs.mkdirSync(sibling, { mode: 0o700 });
				await Bun.write(log, "reappeared output", { mode: 0o600 });
			}
			return phase;
		});
		const report = await runGc(fixture, true);
		expect(injected).toBe(true);
		const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record?.action).not.toBe("reclaimed");
		expect(record?.reason).toContain("artifact_directory_changed");
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(await Bun.file(log).text()).toBe("reappeared output");
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			prepared.receipt,
		);
	});

	it("journal reappearance: preserves the v1 owner when a marker-less sibling directory reappears before an artifacts_removed restart", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const removed = await publishArtifactsRemoved(fixture);
		expect(removed.receipt.state).toBe("artifacts_removed");
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		const log = path.join(sibling, "3.bash.log");
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(log, "reappeared output", { mode: 0o600 });
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		const report = await runGc(fixture, true);
		const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record).toMatchObject({ action: "reclaim_failed" });
		expect(record?.reason).toContain("artifact_directory_changed");
		expect(record?.task_artifact_owner_retired).toBeUndefined();
		expect(record?.task_artifact_owner_payload_retired).toBeUndefined();
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(await Bun.file(log).text()).toBe("reappeared output");
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			removed.receipt,
		);
	});

	it("journal reappearance: refuses ordinary delete after discovery misses a late prepared journal and a locator-less v5 replacement", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(log, "prepared output", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		const prepared = await publishPrepared(fixture, 1);
		const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
			entry => entry.record.state === "prepared" && entry.record.transcriptPath === fixture.transcriptPath,
		);
		if (!preparedRecord) throw new Error("fixture_prepared_journal_missing");
		const journal = journalRecords(fixture.scope.directoryPath);
		const owner = snapshotTree(fixture.ownerPath);
		const hiddenReceipt = path.join(fixture.root, "late-prepared-receipt.json");
		fs.renameSync(preparedRecord.path, hiddenReceipt);
		let injected = false;
		const originalRead = FileSessionStorage.prototype.readSnapshotSync;
		vi.spyOn(FileSessionStorage.prototype, "readSnapshotSync").mockImplementation(function (
			this: FileSessionStorage,
			pathname: string,
		) {
			if (!injected && pathname === fixture.transcriptPath) {
				// Global journal discovery has already run by the first prune snapshot read.
				// Restore the prepared record late, then replace the transcript in place.
				injected = true;
				fs.renameSync(hiddenReceipt, preparedRecord.path);
				writeSession(fixture.scope, fixture.sessionId, fixture.cwd, undefined, 5);
				const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
				fs.utimesSync(fixture.transcriptPath, old, old);
			}
			return originalRead.call(this, pathname);
		});
		const report = await runGc(fixture, true);
		expect(injected).toBe(true);
		const replaced = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const replacedHeader = JSON.parse(replaced.toString("utf8").split("\n")[0]!) as Record<string, unknown>;
		expect(replacedHeader).toMatchObject({
			type: "session",
			id: fixture.sessionId,
			cwd: fixture.cwd,
			version: 5,
		});
		expect(replacedHeader.taskArtifactOwner).toBeUndefined();
		const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record).toMatchObject({
			action: "keep",
			reason: "retention_declined: retirement_journal_protected",
		});
		for (const pathname of [log, marker]) {
			expect(report.surfaces.artifacts.records.find(item => item.path === pathname)).toMatchObject({
				action: "keep",
				reason: "retirement_journal_protected",
			});
		}
		expect(fs.existsSync(sibling)).toBe(true);
		expect(await Bun.file(log).text()).toBe("prepared output");
		expect(fs.existsSync(marker)).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(replaced);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(prepared.receipt.state).toBe("prepared");
		await expect(
			readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath),
		).rejects.toThrow("task_artifact_owner_locator_missing");
	});

	it("journal admission: keeps a prepared scope's artifacts after a case-only scope directory rename", async () => {
		const fixture = makeFixture();
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(log, "prepared output", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		await backdate(fixture.transcriptPath, 5);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.state).toBe("prepared");
		const scopeName = path.basename(fixture.scope.directoryPath);
		const letterIndex = scopeName.slice(3).search(/[a-z]/u) + 3;
		if (letterIndex < 3) throw new Error("fixture_scope_has_no_case_variant");
		const renamedScopeName =
			scopeName.slice(0, letterIndex) +
			scopeName.charAt(letterIndex).toUpperCase() +
			scopeName.slice(letterIndex + 1);
		const stagedScope = path.join(fixture.sessionsRoot, `${scopeName}.journal-admission-stage`);
		const renamedScopeDirectory = path.join(fixture.sessionsRoot, renamedScopeName);
		const scopeStat = fs.lstatSync(fixture.scope.directoryPath, { bigint: true });
		fs.renameSync(fixture.scope.directoryPath, stagedScope);
		fs.renameSync(stagedScope, renamedScopeDirectory);
		const renamedScopeStat = fs.lstatSync(renamedScopeDirectory, { bigint: true });
		expect(renamedScopeStat.dev).toBe(scopeStat.dev);
		expect(renamedScopeStat.ino).toBe(scopeStat.ino);
		const oldScopePathPresent = fs.existsSync(fixture.scope.directoryPath);
		if (oldScopePathPresent) {
			const aliasScopeStat = fs.lstatSync(fixture.scope.directoryPath, { bigint: true });
			expect(aliasScopeStat.dev).toBe(scopeStat.dev);
			expect(aliasScopeStat.ino).toBe(scopeStat.ino);
		} else {
			expect(() => fs.lstatSync(fixture.scope.directoryPath)).toThrow();
		}
		const renamedTranscript = path.join(renamedScopeDirectory, path.basename(fixture.transcriptPath));
		const renamedSibling = path.join(renamedScopeDirectory, path.basename(sibling));
		const renamedLog = path.join(renamedSibling, "3.bash.log");
		const renamedMarker = path.join(renamedSibling, ".artifact-id-9");
		const transcript = Buffer.from(await Bun.file(renamedTranscript).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(renamedScopeDirectory);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.surfaces.sessions.records.find(item => item.path === renamedTranscript)?.action).toBe("keep");
			expect(report.surfaces.artifacts.records.find(item => item.path === renamedLog)).toMatchObject({
				action: "keep",
				reason: "retirement_journal_protected",
			});
			expect(report.surfaces.artifacts.records.find(item => item.path === renamedMarker)?.action).toBe("keep");
			expect(await Bun.file(renamedLog).text()).toBe("prepared output");
			expect(fs.existsSync(renamedMarker)).toBe(true);
			expect(Buffer.from(await Bun.file(renamedTranscript).bytes())).toEqual(transcript);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(renamedScopeDirectory)).toEqual(journal);
		}
	});

	it.each([
		"workspace-removed",
		"binding-corrupted",
	] as const)("journal admission: preserves a locator-less v5 replacement when historical re-verification fails (%s)", async obstruction => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		await publishPrepared(fixture, 1);
		const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
			entry => entry.record.state === "prepared" && entry.record.transcriptPath === fixture.transcriptPath,
		);
		if (!preparedRecord) throw new Error("fixture_prepared_journal_missing");
		const journal = journalRecords(fixture.scope.directoryPath);
		const owner = snapshotTree(fixture.ownerPath);
		const hiddenReceipt = path.join(fixture.root, "late-prepared-historical-receipt.json");
		fs.renameSync(preparedRecord.path, hiddenReceipt);
		let injected = false;
		const originalRead = FileSessionStorage.prototype.readSnapshotSync;
		vi.spyOn(FileSessionStorage.prototype, "readSnapshotSync").mockImplementation(function (
			this: FileSessionStorage,
			pathname: string,
		) {
			if (!injected && pathname === fixture.transcriptPath) {
				// Discovery already missed the hidden journal; restore it and make the
				// historical scope impossible to re-verify before the prune plan runs.
				injected = true;
				fs.renameSync(hiddenReceipt, preparedRecord.path);
				writeSession(fixture.scope, fixture.sessionId, fixture.cwd, undefined, 5);
				const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
				fs.utimesSync(fixture.transcriptPath, old, old);
				if (obstruction === "workspace-removed") fs.rmSync(fixture.cwd, { recursive: true, force: true });
				else {
					const bindingPath = path.join(fixture.scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
					const bindingBytes = fs.readFileSync(bindingPath, "utf8");
					fs.writeFileSync(bindingPath, bindingBytes.trim(), { mode: 0o600 });
				}
			}
			return originalRead.call(this, pathname);
		});
		const report = await runGc(fixture, true);
		expect(injected).toBe(true);
		const replaced = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const replacedHeader = JSON.parse(replaced.toString("utf8").split("\n")[0]!) as Record<string, unknown>;
		expect(replacedHeader).toMatchObject({
			type: "session",
			id: fixture.sessionId,
			cwd: fixture.cwd,
			version: 5,
		});
		expect(replacedHeader.taskArtifactOwner).toBeUndefined();
		const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record?.action).toBe("keep");
		expect(record?.reason).toMatch(/^retention_declined:/);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(replaced);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
	});

	it("journal admission: reports a v1 artifacts_removed sibling reappearance as reclaim_failed in dry-run and prune", async () => {
		const fixture = makeFixture(5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const removed = await publishArtifactsRemoved(fixture);
		expect(removed.receipt.state).toBe("artifacts_removed");
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		const log = path.join(sibling, "3.bash.log");
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(log, "reappeared output", { mode: 0o600 });
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
			expect(record).toMatchObject({ action: "reclaim_failed" });
			expect(record?.reason).toContain("artifact_directory_changed");
			expect(record?.task_artifact_owner_retired).toBeUndefined();
			expect(record?.task_artifact_owner_payload_retired).toBeUndefined();
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(await Bun.file(log).text()).toBe("reappeared output");
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
				removed.receipt,
			);
		}
	});

	it("journal admission: protects an alias transcript from late prepared preview and refuses a second prepared publication for the same inode", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(log, "prepared output", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		await publishPrepared(fixture, 2);
		const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
			entry => entry.record.state === "prepared" && entry.record.transcriptPath === fixture.transcriptPath,
		);
		if (!preparedRecord) throw new Error("fixture_prepared_journal_missing");
		const journal = journalRecords(fixture.scope.directoryPath);
		const owner = snapshotTree(fixture.ownerPath);
		const hiddenReceipt = path.join(fixture.root, "late-prepared-alias-receipt.json");
		fs.renameSync(preparedRecord.path, hiddenReceipt);
		const stem = path.basename(fixture.transcriptPath, ".jsonl");
		const renamedStem = stem.charAt(0).toUpperCase() + stem.slice(1);
		if (renamedStem === stem) throw new Error("fixture_stem_has_no_case_variant");
		const directory = path.dirname(fixture.transcriptPath);
		const stagedTranscript = path.join(directory, `${stem}.journal-admission-stage.jsonl`);
		const renamedTranscript = path.join(directory, `${renamedStem}.jsonl`);
		const stagedArtifacts = path.join(directory, `${stem}.journal-admission-stage`);
		const renamedArtifacts = path.join(directory, renamedStem);
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const artifactsStat = fs.lstatSync(sibling, { bigint: true });
		fs.renameSync(fixture.transcriptPath, stagedTranscript);
		fs.renameSync(stagedTranscript, renamedTranscript);
		fs.renameSync(sibling, stagedArtifacts);
		fs.renameSync(stagedArtifacts, renamedArtifacts);
		const renamedTranscriptStat = fs.lstatSync(renamedTranscript, { bigint: true });
		const renamedArtifactsStat = fs.lstatSync(renamedArtifacts, { bigint: true });
		expect(renamedTranscriptStat.dev).toBe(transcriptStat.dev);
		expect(renamedTranscriptStat.ino).toBe(transcriptStat.ino);
		expect(renamedArtifactsStat.dev).toBe(artifactsStat.dev);
		expect(renamedArtifactsStat.ino).toBe(artifactsStat.ino);
		const oldTranscriptPathPresent = fs.existsSync(fixture.transcriptPath);
		if (oldTranscriptPathPresent) {
			const aliasTranscriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
			expect(aliasTranscriptStat.dev).toBe(transcriptStat.dev);
			expect(aliasTranscriptStat.ino).toBe(transcriptStat.ino);
		} else {
			expect(() => fs.lstatSync(fixture.transcriptPath)).toThrow();
		}
		const renamedLog = path.join(renamedArtifacts, "3.bash.log");
		const renamedMarker = path.join(renamedArtifacts, ".artifact-id-9");
		let injected = false;
		const originalRead = FileSessionStorage.prototype.readSnapshotSync;
		vi.spyOn(FileSessionStorage.prototype, "readSnapshotSync").mockImplementation(function (
			this: FileSessionStorage,
			pathname: string,
		) {
			if (!injected && pathname === renamedTranscript) {
				// Discovery missed the hidden journal; restore it before preview planning.
				injected = true;
				fs.renameSync(hiddenReceipt, preparedRecord.path);
			}
			return originalRead.call(this, pathname);
		});
		const report = await runGc(fixture, false);
		expect(injected).toBe(true);
		expect(report.surfaces.sessions.records.find(item => item.path === renamedTranscript)).toMatchObject({
			action: "keep",
			reason: "retention_declined: retirement_journal_protected",
		});
		expect(report.surfaces.artifacts.records.find(item => item.path === renamedLog)).toMatchObject({
			action: "keep",
			reason: "retirement_journal_protected",
		});
		expect(report.surfaces.artifacts.records.find(item => item.path === renamedMarker)?.action).toBe("keep");
		expect(await Bun.file(renamedLog).text()).toBe("prepared output");
		expect(fs.existsSync(renamedMarker)).toBe(true);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, renamedTranscript);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			target.taskArtifactOwnerLocator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const artifactPlan = captureGcArtifactPlan(renamedTranscript, `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`);
		await expect(
			publishManagedGcSessionRetirementReceipt(fixture.scope, {
				...target,
				state: "prepared",
				artifactPlan,
				taskArtifactOwnerDeletionEvidence: evidence,
			}),
		).rejects.toThrow("retirement_journal_protected");
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
	});

	it("journal admission: matches dry-run to prune for an expired locator-less v5 transcript through a profile-parent alias", async () => {
		const fixture = makeFixture();
		writeSession(fixture.scope, fixture.sessionId, fixture.cwd, undefined, 5);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const newestPath = path.join(fixture.scope.directoryPath, "newest-session.jsonl");
		const alias = path.join(fixture.root, "profile-parent-alias");
		fs.symlinkSync(fixture.root, alias, process.platform === "win32" ? "junction" : "dir");
		const aliased = { ...fixture, agentDir: path.join(alias, "profile") };
		const dryRun = await runGc(aliased, false, 30);
		const dryRecord = dryRun.surfaces.sessions.records.find(item => item.id === fixture.sessionId);
		const pruneReport = await runGc(aliased, true, 30);
		const pruneRecord = pruneReport.surfaces.sessions.records.find(item => item.id === fixture.sessionId);
		expect(dryRecord).toBeDefined();
		expect(pruneRecord).toBeDefined();
		if (dryRecord?.action === "would_reclaim") {
			expect(pruneRecord?.action).toBe("reclaimed");
			expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
		} else {
			expect(dryRecord?.action).toBe("keep");
			expect(pruneRecord?.action).not.toBe("reclaimed");
			expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		}
		expect(fs.existsSync(newestPath)).toBe(true);
	});

	it("journal admission: holds the retirement journal lock from sweep absence check through the first deletion", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 5);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		const log = path.join(sibling, "3.bash.log");
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(log, "old output", { mode: 0o600 });
		await Bun.write(path.join(sibling, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(log, 90);
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			target.taskArtifactOwnerLocator,
		);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const artifactPlan = captureGcArtifactPlan(
			fixture.transcriptPath,
			`.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
		);
		const { promise: sweepReached, resolve: reachSweep } = Promise.withResolvers<void>();
		const { promise: release, resolve: releaseSweep } = Promise.withResolvers<void>();
		const originalSweep = ManagedGcArtifactJournal.prototype.sweepUnjournaledGcArtifacts;
		vi.spyOn(ManagedGcArtifactJournal.prototype, "sweepUnjournaledGcArtifacts").mockImplementation(function (
			this: ManagedGcArtifactJournal,
			scope: ManagedScope,
			transcriptPath: string,
			sweep: (assertOwned: () => void) => Promise<void>,
		) {
			return originalSweep.call(this, scope, transcriptPath, async (assertOwned: () => void) => {
				reachSweep();
				await release;
				await sweep(assertOwned);
			});
		});
		const gc = runGc(fixture, true, 180);
		await Promise.race([
			sweepReached,
			gc.then(() => {
				throw new Error("GC ended before the expected sweep");
			}),
		]);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		let publishSettled = false;
		const publication = publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			artifactPlan,
			taskArtifactOwnerDeletionEvidence: evidence,
		})
			.then(
				value => ({ ok: true as const, value }),
				error => ({ ok: false as const, error }),
			)
			.finally(() => {
				publishSettled = true;
			});
		let settledBeforeRelease = true;
		try {
			await Bun.sleep(50);
			settledBeforeRelease = publishSettled;
		} finally {
			releaseSweep();
		}
		const [gcOutcome, publicationOutcome] = await Promise.allSettled([gc, publication]);
		expect(settledBeforeRelease).toBe(false);
		if (gcOutcome.status === "rejected") throw gcOutcome.reason;
		if (publicationOutcome.status === "rejected") throw publicationOutcome.reason;
		const report = gcOutcome.value;
		const published = publicationOutcome.value;
		expect(report.surfaces.artifacts.records.find(item => item.path === log)?.action).toBe("reclaimed");
		expect(fs.existsSync(log)).toBe(false);
		expect(published.ok).toBe(false);
		if (!published.ok) expect(String(published.error)).toContain("artifact_directory_changed");
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
	});

	it.each([
		5, 90,
	] as const)("journal reserved: protects a planned v2 artifact quarantine from a locator-less v5 transcript named for it (%s-day transcript)", async age => {
		const fixture = makeFixture();
		const directory = path.dirname(fixture.transcriptPath);
		const originalArtifacts = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(originalArtifacts, { mode: 0o700 });
		const originalLog = path.join(originalArtifacts, "3.bash.log");
		const originalMarker = path.join(originalArtifacts, ".artifact-id-9");
		await Bun.write(originalLog, "quarantined output", { mode: 0o600 });
		await Bun.write(originalMarker, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalMarker, 90);
		const quarantineName = `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`;
		const target = bindManagedGcSessionRetirementTarget(fixture.scope, fixture.transcriptPath);
		const context = taskArtifactOwnerStorageContextForScope(fixture.scope);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(context, fixture.sessionId, fixture.locator);
		if (!evidence) throw new Error("fixture_owner_evidence_missing");
		const prepared = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...target,
			state: "prepared",
			artifactPlan: captureGcArtifactPlan(fixture.transcriptPath, quarantineName),
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		expect(prepared.state).toBe("prepared");
		const quarantinePath = path.join(directory, quarantineName);
		fs.renameSync(originalArtifacts, quarantinePath);
		const log = path.join(quarantinePath, "3.bash.log");
		const marker = path.join(quarantinePath, ".artifact-id-9");
		const quarantineTranscript = path.join(directory, `${quarantineName}.jsonl`);
		await Bun.write(
			quarantineTranscript,
			`${JSON.stringify({ type: "session", id: quarantineName, cwd: fixture.cwd, version: 5 })}\n`,
			{ mode: 0o600 },
		);
		await backdate(quarantineTranscript, age);
		await backdate(fixture.transcriptPath, 5);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const journal = journalRecords(directory);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		const preparedTranscript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const quarantineTree = snapshotTree(quarantinePath);
		const quarantineBytes = Buffer.from(await Bun.file(quarantineTranscript).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const scopeBefore = snapshotTree(directory);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const transcriptRecord = report.surfaces.sessions.records.find(item => item.path === quarantineTranscript);
			expect(transcriptRecord?.action).toBe("keep");
			if (age === 90) expect(transcriptRecord?.reason).toContain("retirement_journal_protected");
			const logRecord = report.surfaces.artifacts.records.find(item => item.path === log);
			expect(logRecord).toMatchObject({ action: "keep", reason: "retirement_journal_protected" });
			expect(fs.existsSync(marker)).toBe(true);
			expect(Buffer.from(await Bun.file(quarantineTranscript).bytes())).toEqual(quarantineBytes);
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(preparedTranscript);
			expect(snapshotTree(quarantinePath)).toEqual(quarantineTree);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(snapshotTree(directory)).toEqual(scopeBefore);
			expect(journalRecords(directory)).toEqual(journal);
		}
	});

	it.each([
		[".gjc-managed-session-internal", ".gjc-managed-session-internal.saved"],
		[".gjc-managed-session-internal/receipts", "receipts.saved"],
		[".gjc-managed-session-internal/receipts", "saved-receipts"],
	])("journal displaced: protects a locatorless replacement when %s was renamed to %s", async (role, alias) => {
		const fixture = makeFixture();
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "protected");
		await publishPrepared(fixture, 2);
		const replacement = writeSession(fixture.scope, "new-replacement", fixture.cwd, undefined, 5);
		fs.renameSync(replacement, fixture.transcriptPath);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest", fixture.cwd);
		const directory = fixture.scope.directoryPath;
		const original = path.join(directory, role);
		fs.renameSync(original, path.join(path.dirname(original), alias));
		const before = snapshotTree(directory);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)?.action).toBe(
				"keep",
			);
			expect(snapshotTree(directory)).toEqual(before);
		}
	});

	it("journal reserved: preserves a prepared scope renamed with .old, its 5-day session log, and an expired locator-less replacement", async () => {
		const fixture = makeFixture();
		const originalSibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(originalSibling, { mode: 0o700 });
		const originalLog = path.join(originalSibling, "3.bash.log");
		const originalMarker = path.join(originalSibling, ".artifact-id-9");
		await Bun.write(originalLog, "prepared output", { mode: 0o600 });
		await Bun.write(originalMarker, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalMarker, 90);
		await publishPrepared(fixture, 2);
		await backdate(fixture.transcriptPath, 5);
		const expiredTranscript = writeSession(
			fixture.scope,
			`locatorless-expired-${crypto.randomUUID()}`,
			fixture.cwd,
			undefined,
			5,
		);
		const expiredSibling = expiredTranscript.slice(0, -".jsonl".length);
		fs.mkdirSync(expiredSibling, { mode: 0o700 });
		const expiredLog = path.join(expiredSibling, "3.bash.log");
		const expiredMarker = path.join(expiredSibling, ".artifact-id-9");
		await Bun.write(expiredLog, "expired locatorless output", { mode: 0o600 });
		await Bun.write(expiredMarker, "", { mode: 0o600 });
		await backdate(expiredLog, 90);
		await backdate(expiredMarker, 90);
		await backdate(expiredTranscript, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const scopePath = fixture.scope.directoryPath;
		const renamedScopePath = path.join(fixture.sessionsRoot, `${path.basename(scopePath)}.old`);
		fs.renameSync(scopePath, renamedScopePath);
		const renamedPreparedTranscript = path.join(renamedScopePath, path.basename(fixture.transcriptPath));
		const renamedPreparedSibling = path.join(renamedScopePath, path.basename(originalSibling));
		const renamedPreparedLog = path.join(renamedPreparedSibling, "3.bash.log");
		const renamedExpiredTranscript = path.join(renamedScopePath, path.basename(expiredTranscript));
		const renamedExpiredSibling = path.join(renamedScopePath, path.basename(expiredSibling));
		const renamedExpiredLog = path.join(renamedExpiredSibling, "3.bash.log");
		const journal = journalRecords(renamedScopePath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		const preparedTranscriptBytes = Buffer.from(await Bun.file(renamedPreparedTranscript).bytes());
		const preparedLogBytes = Buffer.from(await Bun.file(renamedPreparedLog).bytes());
		const expiredTranscriptBytes = Buffer.from(await Bun.file(renamedExpiredTranscript).bytes());
		const expiredLogBytes = Buffer.from(await Bun.file(renamedExpiredLog).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const scopeBefore = snapshotTree(renamedScopePath);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const preparedRecord = report.surfaces.sessions.records.find(item => item.path === renamedPreparedTranscript);
			expect(preparedRecord?.action).toBe("keep");
			const preparedLogRecord = report.surfaces.artifacts.records.find(item => item.path === renamedPreparedLog);
			expect(preparedLogRecord).toMatchObject({ action: "keep", reason: "retirement_journal_protected" });
			const expiredRecord = report.surfaces.sessions.records.find(item => item.path === renamedExpiredTranscript);
			expect(expiredRecord).toMatchObject({
				action: "keep",
				reason: expect.stringContaining("retirement_journal_protected"),
			});
			const expiredLogRecord = report.surfaces.artifacts.records.find(item => item.path === renamedExpiredLog);
			expect(expiredLogRecord).toMatchObject({ action: "keep", reason: "retirement_journal_protected" });
			expect(Buffer.from(await Bun.file(renamedPreparedTranscript).bytes())).toEqual(preparedTranscriptBytes);
			expect(Buffer.from(await Bun.file(renamedPreparedLog).bytes())).toEqual(preparedLogBytes);
			expect(Buffer.from(await Bun.file(renamedExpiredTranscript).bytes())).toEqual(expiredTranscriptBytes);
			expect(Buffer.from(await Bun.file(renamedExpiredLog).bytes())).toEqual(expiredLogBytes);
			expect(fs.existsSync(path.join(renamedPreparedSibling, ".artifact-id-9"))).toBe(true);
			expect(fs.existsSync(path.join(renamedExpiredSibling, ".artifact-id-9"))).toBe(true);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(snapshotTree(renamedScopePath)).toEqual(scopeBefore);
			expect(journalRecords(renamedScopePath)).toEqual(journal);
		}
	});

	it.each([
		5, 90,
	] as const)("journal reserved: keeps a renamed v2 sibling and its log when the transcript is replaced by a same-session locator-less v5 inode (%s-day replacement)", async age => {
		const fixture = makeFixture();
		const directory = path.dirname(fixture.transcriptPath);
		const originalSibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(originalSibling, { mode: 0o700 });
		const originalLog = path.join(originalSibling, "3.bash.log");
		const originalMarker = path.join(originalSibling, ".artifact-id-9");
		await Bun.write(originalLog, "prepared output", { mode: 0o600 });
		await Bun.write(originalMarker, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalMarker, 90);
		await publishPrepared(fixture, 2);
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const siblingStat = fs.lstatSync(originalSibling, { bigint: true });
		const stem = path.basename(fixture.transcriptPath, ".jsonl");
		const renamedStem = `${stem}.journal-reserved-renamed`;
		const renamedTranscript = path.join(directory, `${renamedStem}.jsonl`);
		const renamedSibling = path.join(directory, renamedStem);
		fs.renameSync(fixture.transcriptPath, renamedTranscript);
		fs.renameSync(originalSibling, renamedSibling);
		const stagedReplacement = path.join(directory, `${renamedStem}.replacement.jsonl`);
		await Bun.write(
			stagedReplacement,
			`${JSON.stringify({ type: "session", id: fixture.sessionId, cwd: fixture.cwd, version: 5 })}\n`,
			{ mode: 0o600 },
		);
		fs.unlinkSync(renamedTranscript);
		fs.renameSync(stagedReplacement, renamedTranscript);
		const replacementStat = fs.lstatSync(renamedTranscript, { bigint: true });
		const renamedSiblingStat = fs.lstatSync(renamedSibling, { bigint: true });
		expect(replacementStat.ino).not.toBe(transcriptStat.ino);
		expect(renamedSiblingStat.ino).toBe(siblingStat.ino);
		expect(renamedSiblingStat.dev).toBe(siblingStat.dev);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
		expect(fs.existsSync(originalSibling)).toBe(false);
		const header = JSON.parse((await Bun.file(renamedTranscript).text()).split("\n")[0]!) as Record<string, unknown>;
		expect(header).toMatchObject({ type: "session", id: fixture.sessionId, cwd: fixture.cwd, version: 5 });
		expect(header.taskArtifactOwner).toBeUndefined();
		await backdate(renamedTranscript, age);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const renamedLog = path.join(renamedSibling, "3.bash.log");
		const renamedMarker = path.join(renamedSibling, ".artifact-id-9");
		expect(new ManagedGcArtifactJournal().isProtected(fixture.scope, renamedTranscript)).toBe(true);
		const legacyControl = path.join(fixture.sessionsRoot, "legacy-control");
		const legacyExpired = path.join(fixture.sessionsRoot, "legacy-expired");
		fs.mkdirSync(legacyControl, { mode: 0o700 });
		fs.mkdirSync(legacyExpired, { mode: 0o700 });
		const legacyFreeTranscript = path.join(legacyControl, "free.jsonl");
		const legacyFreeSibling = path.join(legacyControl, "free");
		fs.mkdirSync(legacyFreeSibling, { mode: 0o700 });
		const legacyFreeLog = path.join(legacyFreeSibling, "3.bash.log");
		await Bun.write(
			legacyFreeTranscript,
			`${JSON.stringify({ type: "session", id: "free", cwd: fixture.cwd, version: 3 })}\n`,
			{ mode: 0o600 },
		);
		await Bun.write(legacyFreeLog, "unreferenced old output", { mode: 0o600 });
		// A claimless highest payload is itself allocator evidence, not garbage.
		await Bun.write(path.join(legacyFreeSibling, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(legacyFreeTranscript, 5);
		await backdate(legacyFreeLog, 90);
		await Bun.write(
			path.join(legacyControl, "newest.jsonl"),
			`${JSON.stringify({ type: "session", id: "newest-control", cwd: fixture.cwd, version: 3 })}\n`,
			{ mode: 0o600 },
		);
		const legacyExpiredTranscript = path.join(legacyExpired, "expired.jsonl");
		await Bun.write(
			legacyExpiredTranscript,
			`${JSON.stringify({ type: "session", id: "expired", cwd: fixture.cwd, version: 3 })}\n`,
			{ mode: 0o600 },
		);
		await backdate(legacyExpiredTranscript, 90);
		await Bun.write(
			path.join(legacyExpired, "newest.jsonl"),
			`${JSON.stringify({ type: "session", id: "newest-expired", cwd: fixture.cwd, version: 3 })}\n`,
			{ mode: 0o600 },
		);
		const journal = journalRecords(directory);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		const transcriptBytes = Buffer.from(await Bun.file(renamedTranscript).bytes());
		const logBytes = Buffer.from(await Bun.file(renamedLog).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const scopeBefore = snapshotTree(directory);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const replacementRecord = report.surfaces.sessions.records.find(item => item.path === renamedTranscript);
			expect(replacementRecord?.action).toBe("keep");
			if (age === 90) expect(replacementRecord?.reason).toContain("retirement_journal_protected");
			const logRecord = report.surfaces.artifacts.records.find(item => item.path === renamedLog);
			expect(logRecord).toMatchObject({ action: "keep", reason: "retirement_journal_protected" });
			expect(Buffer.from(await Bun.file(renamedTranscript).bytes())).toEqual(transcriptBytes);
			expect(Buffer.from(await Bun.file(renamedLog).bytes())).toEqual(logBytes);
			expect(fs.existsSync(renamedMarker)).toBe(true);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(snapshotTree(directory)).toEqual(scopeBefore);
			expect(journalRecords(directory)).toEqual(journal);
			const expiredControlRecord = report.surfaces.sessions.records.find(
				item => item.path === legacyExpiredTranscript,
			);
			if (prune) expect(expiredControlRecord?.action).toBe("reclaimed");
			else expect(expiredControlRecord?.action).not.toBe("reclaimed");
			expect(fs.existsSync(legacyExpiredTranscript)).toBe(!prune);
			const freeLogRecord = report.surfaces.artifacts.records.find(item => item.path === legacyFreeLog);
			if (prune) expect(freeLogRecord?.action).toBe("reclaimed");
			else expect(freeLogRecord?.action).not.toBe("reclaimed");
			expect(fs.existsSync(legacyFreeLog)).toBe(!prune);
			expect(fs.existsSync(path.join(legacyControl, "newest.jsonl"))).toBe(true);
			expect(fs.existsSync(path.join(legacyExpired, "newest.jsonl"))).toBe(true);
		}
	});

	it("journal displaced: reserves session staging from ordinary retirement and per-file sweep", async () => {
		const fixture = makeFixture();
		await publishPrepared(fixture);
		const stagingTranscript = writeSession(fixture.scope, ".staging", fixture.cwd);
		await backdate(stagingTranscript, 90);
		const stagingDirectory = path.join(fixture.scope.directoryPath, ".staging");
		fs.mkdirSync(stagingDirectory, { mode: 0o700 });
		const attemptId = crypto.randomUUID();
		const stagedPath = path.join(stagingDirectory, `${attemptId}.jsonl`);
		await Bun.write(
			stagedPath,
			`${JSON.stringify({ type: "session", id: `staged-${attemptId}`, cwd: fixture.cwd, version: 3 })}\n`,
			{ mode: 0o600 },
		);
		await backdate(stagedPath, 90);
		writeSession(fixture.scope, "newest", fixture.cwd);
		const stagingBytes = Buffer.from(await Bun.file(stagingTranscript).bytes());
		const stagedBytes = Buffer.from(await Bun.file(stagedPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const scopeBefore = snapshotTree(fixture.scope.directoryPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.surfaces.sessions.records.find(item => item.path === stagingTranscript)).toMatchObject({
				action: "keep",
				reason: "retention_declined: retirement_journal_protected",
			});
			expect(report.surfaces.artifacts.records.find(item => item.path === stagedPath)).toMatchObject({
				action: "keep",
				reason: "retirement_journal_protected",
			});
			expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeBefore);
			expect(Buffer.from(await Bun.file(stagingTranscript).bytes())).toEqual(stagingBytes);
			expect(Buffer.from(await Bun.file(stagedPath).bytes())).toEqual(stagedBytes);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		}
	});

	it("journal displaced: refuses artifacts_removed when a detached quarantine is renamed within the scope", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		await Bun.write(log, "prepared output", { mode: 0o600 });
		await Bun.write(path.join(sibling, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(log, 90);
		const prepared = await publishPrepared(fixture, 2);
		const artifactPlan = prepared.receipt.artifactPlan;
		if (!artifactPlan) throw new Error("prepared_artifact_plan_missing");
		const siblingStat = fs.lstatSync(sibling, { bigint: true });
		const quarantine = path.join(fixture.scope.directoryPath, artifactPlan.quarantineName);
		fs.renameSync(sibling, quarantine);
		const retained = path.join(fixture.scope.directoryPath, "retained-output");
		fs.renameSync(quarantine, retained);
		await Bun.write(path.join(retained, "next-id"), "42", { mode: 0o600 });
		const retainedStat = fs.lstatSync(retained, { bigint: true });
		expect(retainedStat.dev).toBe(siblingStat.dev);
		expect(retainedStat.ino).toBe(siblingStat.ino);
		expect(fs.existsSync(sibling)).toBe(false);
		expect(fs.existsSync(quarantine)).toBe(false);
		await expect(
			publishManagedGcSessionRetirementReceipt(fixture.scope, {
				...prepared.target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: prepared.evidence,
				artifactsRemoved: true,
			}),
		).rejects.toThrow("artifact_quarantine_retained");
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const scopeBefore = snapshotTree(fixture.scope.directoryPath);
		const retainedBefore = snapshotTree(retained);
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
			expect(record).toMatchObject({
				action: "reclaim_failed",
				phase: "artifacts",
				error: "artifact_quarantine_retained: prepared_artifact_effect_unknown",
			});
			expect(record?.reason).toBe(
				"retention_incomplete: artifact_quarantine_retained: prepared_artifact_effect_unknown",
			);
			expect(report.totals.failed).toBeGreaterThan(0);
			expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeBefore);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(snapshotTree(retained)).toEqual(retainedBefore);
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(await Bun.file(path.join(retained, "next-id")).text()).toBe("42");
			expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
				prepared.receipt,
			);
		}
	});

	it.each([
		false,
		true,
	])("journal displaced: withholds a cross-scope transcript whose sibling is another scope's prepared artifact folder (workspace missing: %s)", async missing => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const artifactsA = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "prepared cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const prepared = await publishPrepared(fixture, 2);
		if (!prepared.receipt.artifactPlan?.directory) throw new Error("prepared_artifact_plan_missing");
		const artifactsAStat = fs.lstatSync(artifactsA, { bigint: true });
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, 90);
		const artifactsB = transcriptBPath.slice(0, -6);
		fs.renameSync(artifactsA, artifactsB);
		const movedStat = fs.lstatSync(artifactsB, { bigint: true });
		expect(movedStat.dev).toBe(artifactsAStat.dev);
		expect(movedStat.ino).toBe(artifactsAStat.ino);
		writeSession(scopeB, "newest-session", cwdB);
		const movedLog = path.join(artifactsB, "3.bash.log");
		const movedMarker = path.join(artifactsB, ".artifact-id-9");
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptBBytes = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const scopeABefore = snapshotTree(fixture.scope.directoryPath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const owner = snapshotTree(fixture.ownerPath);
		const journalA = journalRecords(fixture.scope.directoryPath);
		const journalB = journalRecords(scopeB.directoryPath);
		if (missing) fs.rmdirSync(fixture.cwd);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalB).toEqual([]);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			expect(report.surfaces.sessions.records.find(item => item.path === transcriptBPath)).toMatchObject({
				action: "keep",
				reason: "retention_declined: retirement_journal_protected",
			});
			expect(report.surfaces.artifacts.records.find(item => item.path === movedLog)).toMatchObject({
				action: "keep",
				reason: "retirement_journal_protected",
			});
			expect(report.surfaces.artifacts.records.find(item => item.path === movedMarker)).toMatchObject({
				action: "keep",
				reason: "retirement_journal_protected",
			});
			expect(report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)?.action).toBe(
				"keep",
			);
			expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
			expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
			expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptBBytes);
			expect(await Bun.file(movedLog).text()).toBe("prepared cross-scope output");
			expect(fs.existsSync(movedMarker)).toBe(true);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
			expect(journalRecords(scopeB.directoryPath)).toEqual(journalB);
			const read = readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath);
			if (missing) await expect(read).rejects.toThrow("task_artifact_owner_continuation_authority_mismatch");
			else expect(await read).toEqual(prepared.receipt);
		}
	});

	it.each([
		false,
		true,
	])("journal inventory: refuses artifacts_removed when a prepared v2 tree is moved into another scope's retained-output without that scope's transcript (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "prepared cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const moved = path.join(scopeB.directoryPath, "retained-output");
		fs.renameSync(artifactsA, moved);
		await Bun.write(path.join(moved, "next-id"), "42", { mode: 0o600 });
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
		await expect(
			publishManagedGcSessionRetirementReceipt(fixture.scope, {
				...prepared.target,
				state: "artifacts_removed",
				taskArtifactOwnerDeletionEvidence: prepared.evidence,
				artifactsRemoved: true,
			}),
		).rejects.toThrow(/artifact_quarantine_retained|artifact_directory_changed/);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			prepared.receipt,
		);
		const transcriptBytes = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const movedBefore = snapshotTree(moved);
		const owner = snapshotTree(fixture.ownerPath);
		const scopeABefore = snapshotTree(fixture.scope.directoryPath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const journalA = journalRecords(fixture.scope.directoryPath);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		const report = await runGc(fixture, prune);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(sessionRecord?.action).toBe("keep");
		expect(sessionRecord?.reason).toMatch(
			/retirement_journal_protected|artifact_directory_changed|artifact_quarantine_retained/,
		);
		expect(fs.existsSync(artifactsA)).toBe(false);
		expect(snapshotTree(moved)).toEqual(movedBefore);
		expect(await Bun.file(path.join(moved, "next-id")).text()).toBe("42");
		expect(await Bun.file(path.join(moved, "3.bash.log")).text()).toBe("prepared cross-scope output");
		expect(fs.existsSync(path.join(moved, ".artifact-id-9"))).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptBytes);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
	});

	it.each([
		false,
		true,
	])("journal inventory: withholds recursive deletion of an expired session's artifacts when another scope's prepared tree is moved under its retained-output (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "prepared nested output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, 90);
		const artifactsB = transcriptBPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const ordinaryLog = path.join(artifactsB, "3.bash.log");
		await Bun.write(ordinaryLog, "ordinary expired output", { mode: 0o600 });
		await backdate(ordinaryLog, 90);
		const retained = path.join(artifactsB, "retained-output");
		fs.renameSync(artifactsA, retained);
		await Bun.write(path.join(retained, "next-id"), "42", { mode: 0o600 });
		writeSession(scopeB, "newest-session", cwdB);
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const retainedBefore = snapshotTree(retained);
		const owner = snapshotTree(fixture.ownerPath);
		const scopeABefore = snapshotTree(fixture.scope.directoryPath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const journalA = journalRecords(fixture.scope.directoryPath);
		const journalB = journalRecords(scopeB.directoryPath);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalB).toEqual([]);
		const report = await runGc(fixture, prune);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === transcriptBPath);
		expect(sessionRecord?.action).toBe("keep");
		expect(sessionRecord?.reason).toMatch(
			/retirement_journal_protected|artifact_directory_changed|artifact_quarantine_retained/,
		);
		const ordinaryRecord = report.surfaces.artifacts.records.find(item => item.path === ordinaryLog);
		expect(ordinaryRecord?.action).toBe("keep");
		expect(ordinaryRecord?.reason).toMatch(
			/retirement_journal_protected|artifact_directory_changed|artifact_quarantine_retained|unverified_entry/,
		);
		expect(fs.existsSync(transcriptBPath)).toBe(true);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(snapshotTree(retained)).toEqual(retainedBefore);
		expect(await Bun.file(path.join(retained, "next-id")).text()).toBe("42");
		expect(await Bun.file(ordinaryLog).text()).toBe("ordinary expired output");
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
		expect(journalRecords(scopeB.directoryPath)).toEqual(journalB);
	});

	it.each([
		false,
		true,
	])("journal inventory: withholds an expired log when a prepared v2 tree is moved to another session's sibling after the global reservation pass (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "prepared cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 5);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, 5);
		writeSession(scopeB, "newest-session", cwdB);
		const artifactsB = transcriptBPath.slice(0, -".jsonl".length);
		const originalStat = fs.lstatSync(artifactsA, { bigint: true });
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journalA = journalRecords(fixture.scope.directoryPath);
		const journalB = journalRecords(scopeB.directoryPath);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalB).toEqual([]);
		let moved = false;
		let scopeABefore: string[] = [];
		let scopeBBefore: string[] = [];
		const originalWithLocked = SessionIndex.prototype.withLocked;
		vi.spyOn(SessionIndex.prototype, "withLocked").mockImplementation(async function <T>(
			this: SessionIndex,
			callback: () => Promise<T>,
		) {
			if (!moved) {
				moved = true;
				fs.renameSync(artifactsA, artifactsB);
				scopeABefore = snapshotTree(fixture.scope.directoryPath);
				scopeBBefore = snapshotTree(scopeB.directoryPath);
			}
			return originalWithLocked.call(this, callback) as Promise<T>;
		});
		const report = await runGc(fixture, prune);
		expect(moved).toBe(true);
		const movedStat = fs.lstatSync(artifactsB, { bigint: true });
		expect(movedStat.dev).toBe(originalStat.dev);
		expect(movedStat.ino).toBe(originalStat.ino);
		const logRecord = report.surfaces.artifacts.records.find(
			item => item.path === path.join(artifactsB, "3.bash.log"),
		);
		expect(logRecord?.action).toBe("keep");
		expect(logRecord?.reason).toMatch(
			/artifact_directory_changed|retirement_journal_protected|artifact_quarantine_retained/,
		);
		const markerRecord = report.surfaces.artifacts.records.find(
			item => item.path === path.join(artifactsB, ".artifact-id-9"),
		);
		expect(markerRecord?.action).toBe("keep");
		expect(fs.existsSync(path.join(artifactsB, "3.bash.log"))).toBe(true);
		expect(await Bun.file(path.join(artifactsB, "3.bash.log")).text()).toBe("prepared cross-scope output");
		expect(fs.existsSync(path.join(artifactsB, ".artifact-id-9"))).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
		expect(journalRecords(scopeB.directoryPath)).toEqual(journalB);
	});

	it.each([
		false,
		true,
	])("journal budget: protects a late-published prepared tree moved to another scope from B sweep and prune (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "prepared cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 5);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, 5);
		writeSession(scopeB, "newest-session", cwdB);
		const artifactsB = transcriptBPath.slice(0, -".jsonl".length);
		const originalStat = fs.lstatSync(artifactsA, { bigint: true });
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journalB = journalRecords(scopeB.directoryPath);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		expect(journalB).toEqual([]);
		let moved = false;
		let published = false;
		let scopeABefore: string[] = [];
		let scopeBBefore: string[] = [];
		const originalWithLocked = SessionIndex.prototype.withLocked;
		vi.spyOn(SessionIndex.prototype, "withLocked").mockImplementation(async function <T>(
			this: SessionIndex,
			callback: () => Promise<T>,
		) {
			if (!moved) {
				moved = true;
				const prepared = await publishPrepared(fixture, 2);
				expect(prepared.receipt.state).toBe("prepared");
				expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
				published = true;
				fs.renameSync(artifactsA, artifactsB);
				scopeABefore = snapshotTree(fixture.scope.directoryPath);
				scopeBBefore = snapshotTree(scopeB.directoryPath);
			}
			return originalWithLocked.call(this, callback) as Promise<T>;
		});
		const report = await runGc(fixture, prune);
		expect(moved).toBe(true);
		expect(published).toBe(true);
		const movedStat = fs.lstatSync(artifactsB, { bigint: true });
		expect(movedStat.dev).toBe(originalStat.dev);
		expect(movedStat.ino).toBe(originalStat.ino);
		const logRecord = report.surfaces.artifacts.records.find(
			item => item.path === path.join(artifactsB, "3.bash.log"),
		);
		expect(logRecord?.action).toBe("keep");
		expect(logRecord?.reason).toMatch(
			/artifact_directory_changed|retirement_journal_protected|artifact_quarantine_retained/,
		);
		const markerRecord = report.surfaces.artifacts.records.find(
			item => item.path === path.join(artifactsB, ".artifact-id-9"),
		);
		expect(markerRecord?.action).toBe("keep");
		expect(fs.existsSync(path.join(artifactsB, "3.bash.log"))).toBe(true);
		expect(await Bun.file(path.join(artifactsB, "3.bash.log")).text()).toBe("prepared cross-scope output");
		expect(fs.existsSync(path.join(artifactsB, ".artifact-id-9"))).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalRecords(scopeB.directoryPath)).toEqual(journalB);
	});

	it.each([
		false,
		true,
	])("journal budget: preserves an expired owner tree before deletion when latest B exhausts the journal inventory budget (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "expired owner output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptBPath = writeSession(scopeB, "newest-b", cwdB);
		const budgetDirectory = transcriptBPath.slice(0, -".jsonl".length);
		fs.mkdirSync(budgetDirectory, { mode: 0o700 });
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const sourceLogBytes = Buffer.from(await Bun.file(sourceLog).bytes());
		const scopeABefore = snapshotTree(fixture.scope.directoryPath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const artifactsABefore = snapshotTree(artifactsA);
		const owner = snapshotTree(fixture.ownerPath);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
		const originalOpendir = fs.opendirSync.bind(fs);
		let budgetEntriesRead = 0;
		let budgetCloses = 0;
		const opendir = vi.spyOn(fs, "opendirSync").mockImplementation(pathname => {
			if (path.resolve(String(pathname)) !== path.resolve(budgetDirectory)) return originalOpendir(pathname);
			let index = 0;
			return {
				readSync: () => {
					if (index >= MANAGED_ARTIFACT_MAX_FILES + 1) return null;
					index++;
					budgetEntriesRead++;
					return {
						name: `ordinary-${index}`,
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					} as fs.Dirent;
				},
				closeSync: () => {
					budgetCloses++;
				},
			} as fs.Dir;
		});
		const report = await runGc(fixture, prune);
		opendir.mockRestore();
		expect(budgetEntriesRead).toBeGreaterThan(MANAGED_ARTIFACT_MAX_FILES - 1_000);
		expect(budgetEntriesRead).toBeLessThanOrEqual(MANAGED_ARTIFACT_MAX_FILES);
		expect(budgetCloses).toBeGreaterThanOrEqual(1);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(sessionRecord?.action).toBe("keep");
		expect(sessionRecord?.reason).toContain("managed_gc_journal_capacity_exceeded");
		expect(sessionRecord?.reason).toContain("retirement_journal_protected");
		const logRecord = report.surfaces.artifacts.records.find(item => item.path === sourceLog);
		expect(logRecord).toMatchObject({ action: "keep", reason: "retirement_journal_protected" });
		const markerRecord = report.surfaces.artifacts.records.find(item => item.path === sourceMarker);
		expect(markerRecord?.action).toBe("keep");
		expect(report.totals.failed).toBe(0);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(Buffer.from(await Bun.file(sourceLog).bytes())).toEqual(sourceLogBytes);
		expect(fs.existsSync(sourceMarker)).toBe(true);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(artifactsA)).toEqual(artifactsABefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
	});

	it.each([
		[5, false],
		[5, true],
		[90, false],
		[90, true],
	] as const)("journal budget: preserves a prepared tree moved to B and B's artifact sweep and whole-session retirement after only A scope is renamed .old (%s-day B transcript, prune: %s)", async (age, prune) => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "prepared cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 5);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, age);
		writeSession(scopeB, "newest-session", cwdB);
		const artifactsB = transcriptBPath.slice(0, -".jsonl".length);
		const originalStat = fs.lstatSync(artifactsA, { bigint: true });
		fs.renameSync(artifactsA, artifactsB);
		const scopePath = fixture.scope.directoryPath;
		const renamedScopePath = path.join(fixture.sessionsRoot, `${path.basename(scopePath)}.old`);
		fs.renameSync(scopePath, renamedScopePath);
		const movedLog = path.join(artifactsB, "3.bash.log");
		const movedMarker = path.join(artifactsB, ".artifact-id-9");
		const movedStat = fs.lstatSync(artifactsB, { bigint: true });
		expect(movedStat.dev).toBe(originalStat.dev);
		expect(movedStat.ino).toBe(originalStat.ino);
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const movedLogBytes = Buffer.from(await Bun.file(movedLog).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const scopeBefore = snapshotTree(renamedScopePath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const movedBefore = snapshotTree(artifactsB);
		const journalA = journalRecords(renamedScopePath);
		const journalB = journalRecords(scopeB.directoryPath);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalB).toEqual([]);
		const report = await runGc(fixture, prune);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === transcriptBPath);
		if (age === 90) {
			expect(sessionRecord?.action).toBe("keep");
			expect(sessionRecord?.reason).toContain("retirement_journal_protected");
		} else {
			expect(sessionRecord).toMatchObject({
				action: "keep",
				reason: "newer_than_max_age(30d)",
			});
		}
		const logRecord = report.surfaces.artifacts.records.find(item => item.path === movedLog);
		expect(logRecord).toMatchObject({ action: "keep", reason: "retirement_journal_protected" });
		const markerRecord = report.surfaces.artifacts.records.find(item => item.path === movedMarker);
		expect(markerRecord?.action).toBe("keep");
		expect(fs.existsSync(transcriptBPath)).toBe(true);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(Buffer.from(await Bun.file(movedLog).bytes())).toEqual(movedLogBytes);
		expect(fs.existsSync(movedMarker)).toBe(true);
		expect(snapshotTree(renamedScopePath)).toEqual(scopeBefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(artifactsB)).toEqual(movedBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(renamedScopePath)).toEqual(journalA);
		expect(journalRecords(scopeB.directoryPath)).toEqual(journalB);
	});

	it.each([
		false,
		true,
	])("journal combined: withholds an expired cross-scope session when a prepared tree published after reservation discovery is moved into its existing retained-output (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "late prepared cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await Bun.write(path.join(artifactsA, "next-id"), "42", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 5);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, 90);
		const artifactsB = transcriptBPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const retained = path.join(artifactsB, "retained-output");
		fs.mkdirSync(retained, { mode: 0o700 });
		const retainedSentinel = path.join(retained, "existing.txt");
		await Bun.write(retainedSentinel, "existing retained file", { mode: 0o600 });
		writeSession(scopeB, "newest-session", cwdB);
		// A missing-workspace scope forces the post-discovery realpath await; publish/move
		// inside that window leaves the already-collected reservation map stale.
		const cwdC = path.join(fixture.root, "workspace-historical");
		fs.mkdirSync(cwdC, { mode: 0o700 });
		managedScope(fixture.agentDir, fixture.sessionsRoot, cwdC);
		fs.rmSync(cwdC, { recursive: true });
		const artifactsBStat = fs.lstatSync(artifactsB, { bigint: true });
		const originalArtifactsAStat = fs.lstatSync(artifactsA, { bigint: true });
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
		let injected = false;
		const movedA = path.join(retained, "prepared-tree");
		let scopeABefore: string[] = [];
		let scopeBBefore: string[] = [];
		let movedBefore: string[] = [];
		let journalABefore: Array<{ path: string; record: Record<string, unknown> }> = [];
		const originalRealpath = fsPromises.realpath;
		const realpath = vi.spyOn(fsPromises, "realpath").mockImplementation((async (target: string) => {
			const resolved = await originalRealpath(String(target));
			if (!injected && path.resolve(String(target)) === path.resolve(fixture.sessionsRoot)) {
				injected = true;
				const publishedA = await publishPrepared(fixture, 2);
				expect(publishedA.receipt.state).toBe("prepared");
				expect(publishedA.receipt.artifactPlan?.directory).not.toBeNull();
				fs.renameSync(artifactsA, movedA);
				scopeABefore = snapshotTree(fixture.scope.directoryPath);
				scopeBBefore = snapshotTree(scopeB.directoryPath);
				movedBefore = snapshotTree(movedA);
				journalABefore = journalRecords(fixture.scope.directoryPath);
			}
			return resolved;
		}) as typeof fsPromises.realpath);
		const report = await runGc(fixture, prune);
		realpath.mockRestore();
		expect(injected).toBe(true);
		expect(journalABefore.map(entry => entry.record.state)).toEqual(["prepared"]);
		const movedStat = fs.lstatSync(movedA, { bigint: true });
		expect(movedStat.dev).toBe(originalArtifactsAStat.dev);
		expect(movedStat.ino).toBe(originalArtifactsAStat.ino);
		expect(fs.lstatSync(artifactsB, { bigint: true }).ino).toBe(artifactsBStat.ino);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === transcriptBPath);
		expect(sessionRecord?.action).toBe("keep");
		expect(sessionRecord?.reason).toMatch(
			/retirement_journal_protected|artifact_directory_changed|artifact_quarantine_retained/,
		);
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(artifactsA)).toBe(false);
		expect(snapshotTree(movedA)).toEqual(movedBefore);
		expect(fs.existsSync(path.join(movedA, ".artifact-id-9"))).toBe(true);
		expect(await Bun.file(path.join(movedA, "next-id")).text()).toBe("42");
		expect(await Bun.file(path.join(movedA, "3.bash.log")).text()).toBe("late prepared cross-scope output");
		expect(await Bun.file(retainedSentinel).text()).toBe("existing retained file");
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalABefore);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
	});

	it.each([
		false,
		true,
	])("journal combined: withholds an expired cross-scope session when reservation discovery fails with EACCES on a non-standard directory's internal lstat (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "discovery-denied cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await Bun.write(path.join(artifactsA, "next-id"), "42", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 5);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.state).toBe("prepared");
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, 90);
		const artifactsB = transcriptBPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const ordinaryLog = path.join(artifactsB, "3.bash.log");
		await Bun.write(ordinaryLog, "expired sibling output", { mode: 0o600 });
		await backdate(ordinaryLog, 90);
		const retained = path.join(artifactsB, "retained-output");
		const originalArtifactsAStat = fs.lstatSync(artifactsA, { bigint: true });
		fs.renameSync(artifactsA, retained);
		writeSession(scopeB, "newest-session", cwdB);
		const nonstandard = path.join(fixture.sessionsRoot, "renamed-scope-with-internal-protocol");
		fs.mkdirSync(nonstandard, { mode: 0o700 });
		const deniedInternal = path.resolve(path.join(nonstandard, MANAGED_INTERNAL_DIRECTORY));
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const ordinaryBytes = Buffer.from(await Bun.file(ordinaryLog).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const movedBefore = snapshotTree(retained);
		const scopeABefore = snapshotTree(fixture.scope.directoryPath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const journalA = journalRecords(fixture.scope.directoryPath);
		const journalB = journalRecords(scopeB.directoryPath);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalB).toEqual([]);
		const originalLstat = fs.lstatSync.bind(fs);
		let denied = 0;
		const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: unknown) => {
			if (path.resolve(String(pathname)) === deniedInternal) {
				denied++;
				throw Object.assign(new Error("EACCES: permission denied, lstat"), { code: "EACCES" });
			}
			return originalLstat(pathname, options as never);
		}) as typeof fs.lstatSync);
		const report = await runGc(fixture, prune);
		lstat.mockRestore();
		expect(denied).toBeGreaterThan(0);
		expect(report.errors.length).toBeGreaterThan(0);
		const movedStat = fs.lstatSync(retained, { bigint: true });
		expect(movedStat.dev).toBe(originalArtifactsAStat.dev);
		expect(movedStat.ino).toBe(originalArtifactsAStat.ino);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === transcriptBPath);
		expect(sessionRecord?.action).toBe("keep");
		expect(sessionRecord?.reason).toContain("retirement_journal_protected");
		const ordinaryRecord = report.surfaces.artifacts.records.find(item => item.path === ordinaryLog);
		expect(ordinaryRecord?.action).toBe("keep");
		expect(ordinaryRecord?.reason).toContain("retirement_journal_protected");
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(artifactsA)).toBe(false);
		expect(snapshotTree(retained)).toEqual(movedBefore);
		expect(fs.existsSync(path.join(retained, ".artifact-id-9"))).toBe(true);
		expect(await Bun.file(path.join(retained, "next-id")).text()).toBe("42");
		expect(await Bun.file(path.join(retained, "3.bash.log")).text()).toBe("discovery-denied cross-scope output");
		expect(fs.existsSync(ordinaryLog)).toBe(true);
		expect(Buffer.from(await Bun.file(ordinaryLog).bytes())).toEqual(ordinaryBytes);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
		expect(journalRecords(scopeB.directoryPath)).toEqual(journalB);
	});

	it.each([
		false,
		true,
	])("journal combined: withholds an expired cross-scope session after A's receipts role is renamed to saved-receipts and A's prepared tree is moved under B's retained-output (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "renamed-role prepared cross-scope output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await Bun.write(path.join(artifactsA, "next-id"), "42", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-source", fixture.cwd);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.state).toBe("prepared");
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const sessionBId = `gc-owner-free-${crypto.randomUUID()}`;
		const transcriptBPath = writeSession(scopeB, sessionBId, cwdB);
		await backdate(transcriptBPath, 90);
		const artifactsB = transcriptBPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const ordinaryLog = path.join(artifactsB, "3.bash.log");
		await Bun.write(ordinaryLog, "expired sibling output", { mode: 0o600 });
		await backdate(ordinaryLog, 90);
		const artifactsBStat = fs.lstatSync(artifactsB, { bigint: true });
		const retained = path.join(artifactsB, "retained-output");
		const originalArtifactsAStat = fs.lstatSync(artifactsA, { bigint: true });
		fs.renameSync(artifactsA, retained);
		writeSession(scopeB, "newest-session", cwdB);
		const internal = path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY);
		const receipts = path.join(internal, MANAGED_RECEIPTS_DIRECTORY);
		const savedReceipts = path.join(internal, "saved-receipts");
		fs.renameSync(receipts, savedReceipts);
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptB = Buffer.from(await Bun.file(transcriptBPath).bytes());
		const ordinaryBytes = Buffer.from(await Bun.file(ordinaryLog).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const movedBefore = snapshotTree(retained);
		const scopeABefore = snapshotTree(fixture.scope.directoryPath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const journalA = journalRecords(fixture.scope.directoryPath);
		const journalB = journalRecords(scopeB.directoryPath);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalB).toEqual([]);
		const report = await runGc(fixture, prune);
		const movedStat = fs.lstatSync(retained, { bigint: true });
		expect(movedStat.dev).toBe(originalArtifactsAStat.dev);
		expect(movedStat.ino).toBe(originalArtifactsAStat.ino);
		expect(fs.lstatSync(artifactsB, { bigint: true }).ino).toBe(artifactsBStat.ino);
		const sessionRecordA = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(sessionRecordA?.action).toBe("keep");
		expect(sessionRecordA?.reason).toContain("retirement_journal_protected");
		const sessionRecordB = report.surfaces.sessions.records.find(item => item.path === transcriptBPath);
		expect(sessionRecordB?.action).toBe("keep");
		expect(sessionRecordB?.reason).toContain("retirement_journal_protected");
		const ordinaryRecord = report.surfaces.artifacts.records.find(item => item.path === ordinaryLog);
		expect(ordinaryRecord?.action).toBe("keep");
		expect(ordinaryRecord?.reason).toContain("retirement_journal_protected");
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(artifactsA)).toBe(false);
		expect(snapshotTree(retained)).toEqual(movedBefore);
		expect(fs.existsSync(path.join(retained, ".artifact-id-9"))).toBe(true);
		expect(await Bun.file(path.join(retained, "next-id")).text()).toBe("42");
		expect(await Bun.file(path.join(retained, "3.bash.log")).text()).toBe("renamed-role prepared cross-scope output");
		expect(fs.existsSync(ordinaryLog)).toBe(true);
		expect(Buffer.from(await Bun.file(ordinaryLog).bytes())).toEqual(ordinaryBytes);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptBPath).bytes())).toEqual(transcriptB);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
		expect(journalRecords(scopeB.directoryPath)).toEqual(journalB);
	});
});

describe("journal closed", () => {
	it.each([
		false,
		true,
	])("role custody: refuses a pre-discovery receipt and tombstone exchange (prune: %s)", async prune => {
		const fixture = makeFixture();
		await publishPrepared(fixture, 2);
		const ordinary = writeSession(fixture.scope, `gc-ordinary-${crypto.randomUUID()}`, fixture.cwd);
		await backdate(ordinary, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const internal = path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY);
		const receipts = path.join(internal, MANAGED_RECEIPTS_DIRECTORY);
		const tombstones = path.join(internal, "tombstones");
		fs.renameSync(receipts, `${receipts}.hold`);
		fs.renameSync(tombstones, receipts);
		fs.renameSync(`${receipts}.hold`, tombstones);
		const before = snapshotTree(fixture.scope.directoryPath);
		await runGc(fixture, prune);
		expect(fs.existsSync(ordinary)).toBe(true);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(before);
	});
	it.each([
		false,
		true,
	])("journal closed: completed owner_retired receipt with an absent transcript allows ordinary collection without rescanning a large fake opendir inventory (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "completed owner output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);

		// Create the ordinary session before completing A so its inodes cannot
		// alias the retired owner's deleted transcript or artifact directory.
		const ordinaryTranscript = writeSession(fixture.scope, `gc-ordinary-${crypto.randomUUID()}`, fixture.cwd);
		const ordinaryArtifacts = ordinaryTranscript.slice(0, -".jsonl".length);
		fs.mkdirSync(ordinaryArtifacts, { mode: 0o700 });
		const ordinaryLog = path.join(ordinaryArtifacts, "3.bash.log");
		await Bun.write(ordinaryLog, "ordinary expired output", { mode: 0o600 });

		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const recycled = path.join(fixture.scope.directoryPath, "recycled-directory");
		const originalRoot = fs.lstatSync(artifactsA, { bigint: true });
		const rawStat = fs.lstatSync;
		const statSpy = vi.spyOn(fs, "lstatSync").mockImplementation(((
			target: fs.PathLike,
			opts?: fs.StatSyncOptions,
		) => {
			const stat = rawStat(target, opts);
			if (String(target) === recycled && opts?.bigint && stat)
				return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
					dev: originalRoot.dev,
					ino: originalRoot.ino,
				});
			return stat;
		}) as typeof fs.lstatSync);
		const remove = native.exactRemoveDirectoryTree;
		const complete = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (
				pathname !== fixture.ownerPath &&
				path.basename(pathname) !== prepared.receipt.artifactPlan?.quarantineName
			)
				return remove(pathname, tree, options);
			fs.rmSync(pathname, { recursive: true });
			if (path.basename(pathname) === prepared.receipt.artifactPlan?.quarantineName)
				fs.mkdirSync(recycled, { mode: 0o700 });
			return { ok: true };
		});
		const canonicalTranscript = fs.realpathSync(fixture.transcriptPath);
		const originalUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === fixture.transcriptPath || pathname === canonicalTranscript)
				return { ok: false, code: "io_error" };
			return originalUnlink(pathname, identity);
		});
		try {
			const firstReport = await runGc(fixture, true);
			expect(firstReport.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath)).toMatchObject(
				{
					action: "reclaim_failed",
					phase: "transcript",
					task_artifact_owner_retired: true,
				},
			);
		} finally {
			complete.mockRestore();
			unlink.mockRestore();
			statSpy.mockRestore();
		}
		expect(fs.existsSync(recycled)).toBe(true);
		const retired = await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath);
		if (retired?.state !== "owner_retired") throw new Error(`fixture_owner_retired_missing:${retired?.state}`);
		expect(retired.taskArtifactOwnerRetirementOutcome?.kind).toBe("completed");
		expect(fs.existsSync(artifactsA)).toBe(false);
		fs.unlinkSync(fixture.transcriptPath);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(false);

		await backdate(ordinaryTranscript, 90);
		await backdate(ordinaryLog, 90);

		const largeInventory = path.join(fixture.sessionsRoot, "synthetic-large-opendir-inventory");
		fs.mkdirSync(largeInventory, { mode: 0o700 });
		const originalOpendir = fs.opendirSync.bind(fs);
		let largeOpens = 0;
		let largeEntriesRead = 0;
		vi.spyOn(fs, "opendirSync").mockImplementation(pathname => {
			if (path.resolve(String(pathname)) !== path.resolve(largeInventory)) return originalOpendir(pathname);
			largeOpens++;
			let index = 0;
			return {
				readSync: () => {
					if (index >= MANAGED_ARTIFACT_MAX_FILES + 1) return null;
					index++;
					largeEntriesRead++;
					return {
						name: `entry-${index}`,
						isDirectory: () => false,
						isFile: () => true,
						isSymbolicLink: () => false,
					} as fs.Dirent;
				},
				closeSync: () => {},
			} as fs.Dir;
		});

		const journalBefore = journalRecords(fixture.scope.directoryPath);
		const ordinaryBytes = Buffer.from(await Bun.file(ordinaryLog).bytes());
		// Some hosts retain a scrubbed directory. Model successful removal only
		// for the same ordinary tree, independently of its random detach name.
		const ordinaryRoot = fs.lstatSync(ordinaryArtifacts, { bigint: true });
		vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			if (stat.dev !== ordinaryRoot.dev || stat.ino !== ordinaryRoot.ino) return remove(pathname, tree, options);
			fs.rmSync(pathname, { recursive: true });
			return { ok: true };
		});
		const report = await runGc(fixture, prune);
		expect(report.surfaces.sessions.records.find(item => item.path === ordinaryTranscript)).toMatchObject({
			action: prune ? "reclaimed" : "would_reclaim",
		});
		expect(largeOpens).toBe(0);
		expect(largeEntriesRead).toBe(0);
		expect(fs.existsSync(ordinaryTranscript)).toBe(!prune);
		expect(fs.existsSync(ordinaryLog)).toBe(!prune);
		if (!prune) expect(Buffer.from(await Bun.file(ordinaryLog).bytes())).toEqual(ordinaryBytes);
		expect(fs.existsSync(fixture.ownerPath)).toBe(false);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			retired,
		);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalBefore);
		expect(fs.existsSync(largeInventory)).toBe(true);
	});

	it.each([
		false,
		true,
	])("journal closed: preserves B's restored existing sibling from the per-file sweep after it moves to A, A's prepared publishes late, and it moves back to B (prune: %s)", async prune => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 5);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const siblingLog = path.join(artifactsB, "3.bash.log");
		const siblingMarker = path.join(artifactsB, ".artifact-id-9");
		await Bun.write(siblingLog, "existing sibling output", { mode: 0o600 });
		await Bun.write(siblingMarker, "", { mode: 0o600 });
		await backdate(siblingLog, 90);
		await backdate(siblingMarker, 90);
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		const siblingStat = fs.lstatSync(artifactsB, { bigint: true });
		const siblingBytes = Buffer.from(await Bun.file(siblingLog).bytes());
		const transcriptA = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const transcriptBytesB = Buffer.from(await Bun.file(transcriptB).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);

		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		let injected = false;
		let scopeABefore: string[] = [];
		let scopeBBefore: string[] = [];
		let siblingBefore: string[] = [];
		let journalBefore: Array<{ path: string; record: Record<string, unknown> }> = [];
		const originalWithLocked = SessionIndex.prototype.withLocked;
		vi.spyOn(SessionIndex.prototype, "withLocked").mockImplementation(async function <T>(
			this: SessionIndex,
			callback: () => Promise<T>,
		) {
			if (!injected) {
				injected = true;
				fs.renameSync(artifactsB, artifactsA);
				const prepared = await publishPrepared(fixture, 2);
				expect(prepared.receipt.artifactPlan?.directory).toMatchObject({
					dev: String(siblingStat.dev),
					ino: String(siblingStat.ino),
				});
				fs.renameSync(artifactsA, artifactsB);
				expect(fs.lstatSync(artifactsB, { bigint: true }).dev).toBe(siblingStat.dev);
				expect(fs.lstatSync(artifactsB, { bigint: true }).ino).toBe(siblingStat.ino);
				scopeABefore = snapshotTree(fixture.scope.directoryPath);
				scopeBBefore = snapshotTree(scopeB.directoryPath);
				siblingBefore = snapshotTree(artifactsB);
				journalBefore = journalRecords(fixture.scope.directoryPath);
			}
			return originalWithLocked.call(this, callback) as Promise<T>;
		});

		const report = await runGc(fixture, prune);
		expect(injected).toBe(true);
		expect(report.surfaces.sessions.records.find(item => item.path === transcriptB)).toMatchObject({
			action: "keep",
			reason: "newer_than_max_age(30d)",
		});
		const logRecord = report.surfaces.artifacts.records.find(item => item.path === siblingLog);
		expect(logRecord).toMatchObject({
			action: "keep",
			reason: "retirement_journal_protected",
			withheld: true,
		});
		const markerRecord = report.surfaces.artifacts.records.find(item => item.path === siblingMarker);
		expect(markerRecord?.action).toBe("keep");
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(artifactsA)).toBe(false);
		expect(Buffer.from(await Bun.file(siblingLog).bytes())).toEqual(siblingBytes);
		expect(fs.existsSync(siblingMarker)).toBe(true);
		expect(snapshotTree(artifactsB)).toEqual(siblingBefore);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptB).bytes())).toEqual(transcriptBytesB);
		expect(fs.existsSync(newestB)).toBe(true);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalBefore);
		expect(journalBefore.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
	});
});

describe("journal generation", () => {
	it("journal custody guard: preserves an ordinary transcript log when the receipts role is published and renamed after discovery", async () => {
		const fixture = makeFixture();
		const ordinaryTranscript = writeSession(fixture.scope, `gc-owner-free-${crypto.randomUUID()}`, fixture.cwd);
		await backdate(ordinaryTranscript, 90);
		const ordinaryArtifacts = ordinaryTranscript.slice(0, -".jsonl".length);
		fs.mkdirSync(ordinaryArtifacts, { mode: 0o700 });
		const log = path.join(ordinaryArtifacts, "3.bash.log");
		const marker = path.join(ordinaryArtifacts, ".artifact-id-9");
		await Bun.write(log, "custody guard protected log", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		const fixtureArtifacts = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(fixtureArtifacts, { mode: 0o700 });
		const fixtureLog = path.join(fixtureArtifacts, "3.bash.log");
		await Bun.write(fixtureLog, "late prepared output", { mode: 0o600 });
		await backdate(fixtureLog, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const internal = path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY);
		const receipts = path.join(internal, MANAGED_RECEIPTS_DIRECTORY);
		const savedReceipts = path.join(internal, "saved-receipts");
		const transcriptBytes = Buffer.from(await Bun.file(ordinaryTranscript).bytes());
		const logBytes = Buffer.from(await Bun.file(log).bytes());
		let injected = false;
		const originalSweep = ManagedGcArtifactJournal.prototype.sweepUnjournaledGcArtifacts;
		vi.spyOn(ManagedGcArtifactJournal.prototype, "sweepUnjournaledGcArtifacts").mockImplementation(async function (
			this: ManagedGcArtifactJournal,
			scope: ManagedScope,
			transcriptPath: string,
			sweep: (assertOwned: () => void) => Promise<void>,
		) {
			if (
				!injected &&
				scope.directoryPath === fixture.scope.directoryPath &&
				transcriptPath === ordinaryTranscript
			) {
				injected = true;
				const prepared = await publishPrepared(fixture, 2);
				expect(prepared.receipt.state).toBe("prepared");
				fs.renameSync(receipts, savedReceipts);
				expect(fs.existsSync(receipts)).toBe(false);
			}
			return originalSweep.call(this, scope, transcriptPath, sweep);
		});

		const report = await runGc(fixture, true);
		expect(injected).toBe(true);
		expect(report.surfaces.sessions.records.find(item => item.path === ordinaryTranscript)).toMatchObject({
			action: "keep",
			reason: expect.stringContaining("retirement_journal_protected"),
		});
		expect(report.totals.failed).toBe(0);
		// The sweep must not recreate an empty receipts role after the authenticated one moved.
		expect(fs.existsSync(receipts)).toBe(false);
		expect(fs.existsSync(ordinaryTranscript)).toBe(true);
		expect(Buffer.from(await Bun.file(ordinaryTranscript).bytes())).toEqual(transcriptBytes);
		expect(fs.existsSync(log)).toBe(true);
		expect(Buffer.from(await Bun.file(log).bytes())).toEqual(logBytes);
		expect(fs.existsSync(marker)).toBe(true);
		expect(fs.existsSync(fixtureLog)).toBe(true);
		expect(journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state)).toEqual(["prepared"]);
	});

	it.skipIf(process.platform === "win32")(
		"journal lock role effect receipt: replacing an upper role after discovery leaves the external locks directory unchanged",
		async () => {
			const fixture = makeFixture();
			const internal = path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY);
			const locks = path.join(internal, "locks");
			const locksStat = fs.lstatSync(locks, { bigint: true });
			const pin = { dev: locksStat.dev.toString(), ino: locksStat.ino.toString() };
			const externalRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-lock-role-effect-receipt-")));
			roots.push(externalRoot);
			const externalInternal = path.join(externalRoot, MANAGED_INTERNAL_DIRECTORY);
			fs.mkdirSync(externalInternal, { mode: 0o700 });
			const externalLocks = path.join(externalInternal, "locks");
			fs.mkdirSync(externalLocks, { mode: 0o700 });
			const savedInternal = path.join(fixture.scope.directoryPath, `${MANAGED_INTERNAL_DIRECTORY}.saved`);
			fs.renameSync(internal, savedInternal);
			try {
				fs.symlinkSync(externalInternal, internal, "dir");
				const externalBefore = snapshotTree(externalRoot);
				await expect(
					acquireManagedLock(locks, "effect-receipt", undefined, "default", {
						ensureDirectory: false,
						lockDirectoryPin: pin,
						waitMs: 0,
					}),
				).rejects.toThrow();
				expect(snapshotTree(externalRoot)).toEqual(externalBefore);
				expect(fs.readdirSync(externalLocks)).toEqual([]);

				// Re-linking the moved original role keeps the pinned identity but changes the
				// lexical role placement; acquisition must still fail before creating a lock.
				const savedBefore = snapshotTree(savedInternal);
				fs.unlinkSync(internal);
				fs.symlinkSync(savedInternal, internal, "dir");
				await expect(
					acquireManagedLock(locks, "effect-receipt", undefined, "default", {
						ensureDirectory: false,
						lockDirectoryPin: pin,
						waitMs: 0,
					}),
				).rejects.toThrow();
				expect(snapshotTree(savedInternal)).toEqual(savedBefore);
				expect(fs.readdirSync(path.join(savedInternal, "locks"))).toEqual([]);
			} finally {
				try {
					fs.unlinkSync(internal);
				} catch {
					/* a failed assertion may have left the restored directory in place */
				}
				if (fs.existsSync(savedInternal)) fs.renameSync(savedInternal, internal);
			}
		},
	);

	it("journal custody guard: reuses one empty journal inventory across candidates without reopening the scope directory", async () => {
		const fixture = makeFixture();
		const transcripts = [fixture.transcriptPath];
		for (let index = 0; index < 4; index++) {
			transcripts.push(writeSession(fixture.scope, `custody-guard-candidate-${index}`, fixture.cwd));
		}
		const scopePath = path.resolve(fixture.scope.directoryPath);
		const receiptsPath = path.resolve(
			fixture.scope.directoryPath,
			MANAGED_INTERNAL_DIRECTORY,
			MANAGED_RECEIPTS_DIRECTORY,
		);
		const originalOpendir = fs.opendirSync.bind(fs);
		let scopeOpens = 0;
		let receiptOpens = 0;
		vi.spyOn(fs, "opendirSync").mockImplementation(pathname => {
			const resolved = path.resolve(String(pathname));
			if (resolved === scopePath) scopeOpens++;
			if (resolved === receiptsPath) receiptOpens++;
			return originalOpendir(pathname);
		});
		const ensureDirectory = vi.spyOn(ManagedSessionDescendantStore.prototype, "ensureDirectory");
		const journal = new ManagedGcArtifactJournal();
		const swept: string[] = [];
		let receiptOpensAfterFirst = -1;
		for (const [index, transcriptPath] of transcripts.entries()) {
			expect(
				await journal.sweepUnjournaledGcArtifacts(fixture.scope, transcriptPath, async assertOwned => {
					assertOwned();
					swept.push(transcriptPath);
				}),
			).toBe(true);
			if (index === 0) {
				expect(receiptOpens).toBeGreaterThan(0);
				receiptOpensAfterFirst = receiptOpens;
			} else {
				expect(receiptOpens).toBe(receiptOpensAfterFirst);
			}
		}
		expect(swept).toEqual(transcripts);
		expect(scopeOpens).toBe(0);
		expect(ensureDirectory).not.toHaveBeenCalled();
	});

	it("journal generation: preserves B's nested subtree from verified detach after a round trip into A's sibling publishes a prepared reservation while B waits for its journal lock", async () => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 90);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		const retained = path.join(artifactsB, "retained-output");
		const nested = path.join(retained, "tree");
		fs.mkdirSync(nested, { recursive: true, mode: 0o700 });
		const nestedLog = path.join(nested, "3.bash.log");
		await Bun.write(nestedLog, "nested race output", { mode: 0o600 });
		await backdate(nestedLog, 90);
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		const nestedStat = fs.lstatSync(nested, { bigint: true });
		const transcriptBBytes = Buffer.from(await Bun.file(transcriptB).bytes());

		let injected = false;
		let nestedBefore: string[] = [];
		let scopeABefore: string[] = [];
		let journalBefore: Array<{ path: string; record: Record<string, unknown> }> = [];
		const originalSweep = ManagedGcArtifactJournal.prototype.sweepUnjournaledGcArtifacts;
		vi.spyOn(ManagedGcArtifactJournal.prototype, "sweepUnjournaledGcArtifacts").mockImplementation(async function (
			this: ManagedGcArtifactJournal,
			scope: ManagedScope,
			transcriptPath: string,
			sweep: (assertOwned: () => void) => Promise<void>,
		) {
			if (!injected && scope.directoryPath === scopeB.directoryPath && transcriptPath === transcriptB) {
				injected = true;
				fs.renameSync(nested, artifactsA);
				const prepared = await publishPrepared(fixture, 2);
				expect(prepared.receipt.artifactPlan?.directory).toMatchObject({
					dev: String(nestedStat.dev),
					ino: String(nestedStat.ino),
				});
				fs.renameSync(artifactsA, nested);
				expect(fs.lstatSync(nested, { bigint: true }).dev).toBe(nestedStat.dev);
				expect(fs.lstatSync(nested, { bigint: true }).ino).toBe(nestedStat.ino);
				nestedBefore = snapshotTree(nested);
				scopeABefore = snapshotTree(fixture.scope.directoryPath);
				journalBefore = journalRecords(fixture.scope.directoryPath);
			}
			return originalSweep.call(this, scope, transcriptPath, sweep);
		});

		const report = await runGc(fixture, true);
		expect(injected).toBe(true);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === transcriptB);
		expect(sessionRecord?.action).toBe("keep");
		expect(sessionRecord?.reason).toContain("artifact_directory_changed");
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(transcriptB)).toBe(true);
		expect(Buffer.from(await Bun.file(transcriptB).bytes())).toEqual(transcriptBBytes);
		expect(fs.existsSync(nestedLog)).toBe(true);
		expect(await Bun.file(nestedLog).text()).toBe("nested race output");
		expect(snapshotTree(nested)).toEqual(nestedBefore);
		expect(fs.existsSync(newestB)).toBe(true);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalBefore);
		expect(journalBefore.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
	});

	it.each([
		false,
		true,
	])("journal generation: blocks B's file sweep for A's prepared v1 transcript and sibling moved into B while C's workspace is lost and its journal remains (prune: %s)", async prune => {
		const fixture = makeFixture();
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsA, { mode: 0o700 });
		const sourceLog = path.join(artifactsA, "3.bash.log");
		const sourceMarker = path.join(artifactsA, ".artifact-id-9");
		await Bun.write(sourceLog, "prepared v1 output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		await backdate(fixture.transcriptPath, 5);
		const preparedA = await publishPrepared(fixture, 1);
		expect(preparedA.receipt.artifactPlan).toBeUndefined();
		const transcriptAStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const artifactsAStat = fs.lstatSync(artifactsA, { bigint: true });

		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const movedTranscriptB = path.join(scopeB.directoryPath, `${fixture.sessionId}.jsonl`);
		const movedArtifactsB = movedTranscriptB.slice(0, -".jsonl".length);
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		fs.renameSync(fixture.transcriptPath, movedTranscriptB);
		fs.renameSync(artifactsA, movedArtifactsB);
		expect(fs.lstatSync(movedTranscriptB, { bigint: true }).dev).toBe(transcriptAStat.dev);
		expect(fs.lstatSync(movedTranscriptB, { bigint: true }).ino).toBe(transcriptAStat.ino);
		expect(fs.lstatSync(movedArtifactsB, { bigint: true }).dev).toBe(artifactsAStat.dev);
		expect(fs.lstatSync(movedArtifactsB, { bigint: true }).ino).toBe(artifactsAStat.ino);

		const cwdC = path.join(fixture.root, "workspace-historical");
		fs.mkdirSync(cwdC, { mode: 0o700 });
		const scopeC = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdC);
		const contextC = taskArtifactOwnerStorageContextForScope(scopeC);
		const sessionIdC = `gc-owner-c-${crypto.randomUUID()}`;
		const ownerIdC = ownerIdForSession(sessionIdC);
		const rootStoreC = newSessionRootStore(contextC);
		let locatorC: TaskArtifactOwnerLocator | undefined;
		try {
			rootStoreC.verifyRootSecurity();
			rootStoreC.ensureDirectory(OWNER_DIRECTORY);
			const ownerDirectoryC = rootStoreC.ensureDirectory(ownerRelativePath(ownerIdC));
			locatorC = {
				schemaVersion: OWNER_SCHEMA_VERSION,
				ownerId: ownerIdC,
				directoryDev: ownerDirectoryC.dev.toString(),
				directoryIno: ownerDirectoryC.ino.toString(),
			};
			const ownerStoreC = rootStoreC.deriveSubtree(ownerRelativePath(ownerIdC));
			try {
				ownerStoreC.publishNoReplaceSync(
					OWNER_MANIFEST,
					Buffer.from(JSON.stringify({ ...locatorC, sessionId: sessionIdC }), "utf8"),
				);
				ownerStoreC.publishNoReplaceSync("payload.bin", Buffer.from("owner payload", "utf8"));
			} finally {
				ownerStoreC.close();
			}
		} finally {
			rootStoreC.close();
		}
		if (!locatorC) throw new Error("fixture_owner_locator_missing");
		const transcriptC = writeSession(scopeC, sessionIdC, cwdC, locatorC);
		const targetC = bindManagedGcSessionRetirementTarget(scopeC, transcriptC);
		const evidenceC = captureTaskArtifactOwnerDeletionEvidence(
			contextC,
			targetC.sessionId,
			targetC.taskArtifactOwnerLocator,
		);
		if (!evidenceC) throw new Error("fixture_owner_evidence_missing");
		const preparedC = await publishManagedGcSessionRetirementReceipt(scopeC, {
			...targetC,
			state: "prepared",
			taskArtifactOwnerDeletionEvidence: evidenceC,
		});
		expect(preparedC.artifactPlan).toBeUndefined();
		fs.rmSync(cwdC, { recursive: true });

		const movedLog = path.join(movedArtifactsB, "3.bash.log");
		const movedMarker = path.join(movedArtifactsB, ".artifact-id-9");
		const transcriptA = Buffer.from(await Bun.file(movedTranscriptB).bytes());
		const transcriptCBefore = Buffer.from(await Bun.file(transcriptC).bytes());
		const logBytes = Buffer.from(await Bun.file(movedLog).bytes());
		const scopeABefore = snapshotTree(fixture.scope.directoryPath);
		const scopeBBefore = snapshotTree(scopeB.directoryPath);
		const scopeCBefore = snapshotTree(scopeC.directoryPath);
		const artifactsBBefore = snapshotTree(movedArtifactsB);
		const owner = snapshotTree(fixture.ownerPath);
		const journalA = journalRecords(fixture.scope.directoryPath);
		const journalC = journalRecords(scopeC.directoryPath);
		expect(journalA.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalC.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);

		const report = await runGc(fixture, prune);
		expect(JSON.stringify(report.errors)).toContain("managed_gc_scope_authority_mismatch");
		expect(report.surfaces.sessions.records.find(item => item.path === movedTranscriptB)).toMatchObject({
			action: "keep",
			reason: "newer_than_max_age(30d)",
		});
		expect(report.surfaces.artifacts.records.find(item => item.path === movedLog)).toMatchObject({
			action: "keep",
			reason: "retirement_journal_protected",
			withheld: true,
		});
		expect(report.surfaces.artifacts.records.find(item => item.path === movedMarker)).toMatchObject({
			action: "keep",
			reason: "retirement_journal_protected",
			withheld: true,
		});
		expect(report.totals.failed).toBe(0);
		expect(Buffer.from(await Bun.file(movedTranscriptB).bytes())).toEqual(transcriptA);
		expect(Buffer.from(await Bun.file(transcriptC).bytes())).toEqual(transcriptCBefore);
		expect(Buffer.from(await Bun.file(movedLog).bytes())).toEqual(logBytes);
		expect(await Bun.file(movedLog).text()).toBe("prepared v1 output");
		expect(fs.existsSync(movedMarker)).toBe(true);
		expect(fs.existsSync(newestB)).toBe(true);
		expect(snapshotTree(movedArtifactsB)).toEqual(artifactsBBefore);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(snapshotTree(scopeB.directoryPath)).toEqual(scopeBBefore);
		expect(snapshotTree(scopeC.directoryPath)).toEqual(scopeCBefore);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalA);
		expect(journalRecords(scopeC.directoryPath)).toEqual(journalC);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
	});

	it("journal generation: preserves B's next artifact file when A publishes a prepared v2 reservation after the first per-file removal returns", async () => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 5);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const siblingLog = path.join(artifactsB, "3.bash.log");
		const siblingNext = path.join(artifactsB, "4.bash.log");
		const siblingMarker = path.join(artifactsB, ".artifact-id-9");
		await Bun.write(siblingLog, "first artifact output", { mode: 0o600 });
		await Bun.write(siblingNext, "next artifact output", { mode: 0o600 });
		await Bun.write(siblingMarker, "", { mode: 0o600 });
		await backdate(siblingLog, 90);
		await backdate(siblingNext, 90);
		await backdate(siblingMarker, 90);
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		const transcriptBBytes = Buffer.from(await Bun.file(transcriptB).bytes());
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		const firstBytes = Buffer.from(await Bun.file(siblingLog).bytes());
		const nextBytes = Buffer.from(await Bun.file(siblingNext).bytes());
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);

		let injected = false;
		let firstRemoved: string | undefined;
		let artifactsBefore: string[] = [];
		let scopeABefore: string[] = [];
		let journalBefore: Array<{ path: string; record: Record<string, unknown> }> = [];
		const originalLstat = fsPromises.lstat.bind(fsPromises);
		vi.spyOn(fsPromises, "lstat").mockImplementation((async (pathname: fs.PathLike, options?: unknown) => {
			const targetPath = String(pathname);
			if (!injected && (targetPath === siblingLog || targetPath === siblingNext)) {
				const other = targetPath === siblingLog ? siblingNext : siblingLog;
				if (!fs.existsSync(other)) {
					injected = true;
					firstRemoved = other;
					fs.renameSync(artifactsB, artifactsA);
					const prepared = await publishPrepared(fixture, 2);
					expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
					fs.renameSync(artifactsA, artifactsB);
					artifactsBefore = snapshotTree(artifactsB);
					scopeABefore = snapshotTree(fixture.scope.directoryPath);
					journalBefore = journalRecords(fixture.scope.directoryPath);
				}
			}
			return originalLstat(pathname, options as never);
		}) as typeof fsPromises.lstat);

		const report = await runGc(fixture, true);
		expect(injected).toBe(true);
		expect(firstRemoved === siblingLog || firstRemoved === siblingNext).toBe(true);
		const removedPath = firstRemoved!;
		const preservedPath = firstRemoved === siblingLog ? siblingNext : siblingLog;
		const preservedBytes = firstRemoved === siblingLog ? nextBytes : firstBytes;
		expect(fs.existsSync(removedPath)).toBe(false);
		expect(fs.existsSync(preservedPath)).toBe(true);
		expect(Buffer.from(await Bun.file(preservedPath).bytes())).toEqual(preservedBytes);
		expect(fs.existsSync(siblingMarker)).toBe(true);
		expect(report.surfaces.sessions.records.find(item => item.path === transcriptB)).toMatchObject({
			action: "keep",
			reason: "newer_than_max_age(30d)",
		});
		expect(report.surfaces.artifacts.records.find(item => item.path === removedPath)).toMatchObject({
			action: "reclaimed",
		});
		expect(report.surfaces.artifacts.records.find(item => item.path === preservedPath)).toMatchObject({
			action: "keep",
			reason: "retirement_journal_protected",
			withheld: true,
		});
		expect(report.totals.failed).toBe(0);
		expect(snapshotTree(artifactsB)).toEqual(artifactsBefore);
		expect(Buffer.from(await Bun.file(transcriptB).bytes())).toEqual(transcriptBBytes);
		expect(fs.existsSync(newestB)).toBe(true);
		expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeABefore);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journalBefore);
		expect(journalBefore.map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(journalRecords(scopeB.directoryPath)).toEqual([]);
	});
});

describe("journal arrival", () => {
	it.each([
		"absent",
		"replaced",
	] as const)("journal arrival: preserves an external flat artifact tree arriving immediately before v1 prepared deleteSessionVerified enters (%s)", async mode => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const artifactsA = fixture.transcriptPath.slice(0, -".jsonl".length);
		if (mode === "replaced") {
			fs.mkdirSync(artifactsA, { mode: 0o700 });
			await Bun.write(path.join(artifactsA, "3.bash.log"), "original output", { mode: 0o600 });
			await Bun.write(path.join(artifactsA, ".artifact-id-9"), "", { mode: 0o600 });
		}
		const prepared = await publishPrepared(fixture, 1);
		expect(prepared.receipt.state).toBe("prepared");
		expect(prepared.receipt.artifactPlan).toBeUndefined();
		const external = path.join(fixture.root, "external-flat-tree");
		fs.mkdirSync(external, { mode: 0o700 });
		await Bun.write(path.join(external, "3.bash.log"), "external flat output", { mode: 0o600 });
		await Bun.write(path.join(external, ".artifact-id-9"), "", { mode: 0o600 });
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);

		let injected = false;
		let incomingBefore: string[] = [];
		let originalBefore: string[] = [];
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		const deletion = vi
			.spyOn(FileSessionStorage.prototype, "deleteSessionVerified")
			.mockImplementation(async function (this: FileSessionStorage, ...args: Parameters<typeof originalDelete>) {
				const [target] = args;
				if (!injected && target.transcriptPath === fixture.transcriptPath) {
					injected = true;
					if (mode === "replaced") {
						const displaced = path.join(fixture.root, "displaced-original-tree");
						fs.renameSync(artifactsA, displaced);
						originalBefore = snapshotTree(displaced);
					} else if (fs.existsSync(artifactsA)) {
						throw new Error("fixture_absent_artifact_directory_present");
					}
					fs.renameSync(external, artifactsA);
					incomingBefore = snapshotTree(artifactsA);
				}
				return originalDelete.call(this, ...args);
			});

		const report = await runGc(fixture, true);
		deletion.mockRestore();
		expect(injected).toBe(true);
		const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record?.action).not.toBe("reclaimed");
		expect(fs.existsSync(artifactsA)).toBe(true);
		expect(snapshotTree(artifactsA)).toEqual(incomingBefore);
		expect(await Bun.file(path.join(artifactsA, "3.bash.log")).text()).toBe("external flat output");
		expect(fs.existsSync(path.join(artifactsA, ".artifact-id-9"))).toBe(true);
		if (mode === "replaced") {
			const displaced = path.join(fixture.root, "displaced-original-tree");
			expect(fs.existsSync(displaced)).toBe(true);
			expect(snapshotTree(displaced)).toEqual(originalBefore);
		}
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			prepared.receipt,
		);
	});

	it("journal arrival: preserves a same-path artifact file replaced immediately before exactUnlink", async () => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 5);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const artifactPath = path.join(artifactsB, "3.bash.log");
		await Bun.write(artifactPath, "original artifact output", { mode: 0o600 });
		// A higher issuance marker makes the original log eligible for collection.
		await Bun.write(path.join(artifactsB, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(artifactPath, 90);
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		const transcriptBBytes = Buffer.from(await Bun.file(transcriptB).bytes());
		const replacementBytes = Buffer.from("replacement artifact output", "utf8");
		let injected = false;
		const originalUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (!injected && pathname === artifactPath) {
				injected = true;
				const replacement = path.join(fixture.root, "replacement-artifact.tmp");
				fs.writeFileSync(replacement, replacementBytes, { mode: 0o600 });
				fs.unlinkSync(artifactPath);
				fs.renameSync(replacement, artifactPath);
			}
			return originalUnlink(pathname, identity);
		});
		const report = await runGc(fixture, true);
		unlink.mockRestore();
		expect(injected).toBe(true);
		const record = report.surfaces.artifacts.records.find(item => item.path === artifactPath);
		expect(record?.action).not.toBe("reclaimed");
		expect(record?.withheld).toBe(true);
		expect(fs.existsSync(artifactPath)).toBe(true);
		expect(Buffer.from(await Bun.file(artifactPath).bytes())).toEqual(replacementBytes);
		expect(Buffer.from(await Bun.file(transcriptB).bytes())).toEqual(transcriptBBytes);
		expect(fs.existsSync(newestB)).toBe(true);
	});
});

describe("journal sweep proof", () => {
	it("journal sweep proof: preserves same-length artifact content rewritten with its mtime restored after the initial stat", async () => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 5);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const artifactPath = path.join(artifactsB, "3.bash.log");
		const originalBytes = Buffer.from("original artifact output", "utf8");
		const replacementBytes = Buffer.from("replaced artifact output", "utf8");
		expect(replacementBytes.length).toBe(originalBytes.length);
		await Bun.write(artifactPath, originalBytes, { mode: 0o600 });
		// A higher issuance marker makes the original log eligible for collection.
		await Bun.write(path.join(artifactsB, ".artifact-id-9"), "", { mode: 0o600 });
		const artifactMtime = new Date(Math.floor((Date.now() - 90 * 24 * 60 * 60 * 1000) / 1000) * 1000);
		fs.utimesSync(artifactPath, artifactMtime, artifactMtime);
		const originalIdentity = fs.lstatSync(artifactPath, { bigint: true });
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		const transcriptBBytes = Buffer.from(await Bun.file(transcriptB).bytes());

		let candidateStatSeen = false;
		let injected = false;
		const originalLstat = fsPromises.lstat.bind(fsPromises);
		const lstat = vi.spyOn(fsPromises, "lstat").mockImplementation((async (
			pathname: fs.PathLike,
			options?: unknown,
		) => {
			const targetPath = String(pathname);
			if (
				targetPath === artifactPath &&
				options !== undefined &&
				(options as { bigint?: boolean }).bigint === true
			) {
				candidateStatSeen = true;
				return originalLstat(pathname, options as never);
			}
			if (!injected && candidateStatSeen && targetPath === artifactPath && options === undefined) {
				const stat = await originalLstat(pathname, options as never);
				await Bun.write(artifactPath, replacementBytes, { mode: 0o600 });
				fs.utimesSync(artifactPath, artifactMtime, artifactMtime);
				injected = true;
				return stat;
			}
			return originalLstat(pathname, options as never);
		}) as typeof fsPromises.lstat);

		const report = await runGc(fixture, true);
		lstat.mockRestore();
		expect(candidateStatSeen).toBe(true);
		expect(injected).toBe(true);
		const record = report.surfaces.artifacts.records.find(item => item.path === artifactPath);
		expect(record?.action).not.toBe("reclaimed");
		expect(record?.withheld).toBe(true);
		expect(fs.existsSync(artifactPath)).toBe(true);
		expect(Buffer.from(await Bun.file(artifactPath).bytes())).toEqual(replacementBytes);
		expect(fs.lstatSync(artifactPath, { bigint: true }).mtimeNs).toBe(originalIdentity.mtimeNs);
		expect(Buffer.from(await Bun.file(transcriptB).bytes())).toEqual(transcriptBBytes);
		expect(fs.existsSync(newestB)).toBe(true);
	});

	it("journal sweep proof: reports a post-exchange exactUnlink failure with its detached recovery path and preserves it on the next GC", async () => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 5);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const artifactPath = path.join(artifactsB, "3.bash.log");
		const originalBytes = Buffer.from("original artifact output", "utf8");
		await Bun.write(artifactPath, originalBytes, { mode: 0o600 });
		// A higher issuance marker makes the original log eligible for collection.
		await Bun.write(path.join(artifactsB, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(artifactPath, 90);
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		const transcriptBBytes = Buffer.from(await Bun.file(transcriptB).bytes());
		const canonicalArtifactPath = path.join(fs.realpathSync(artifactsB), path.basename(artifactPath));
		let detachedPath: string | undefined;
		const originalUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (
				!detachedPath &&
				(pathname === artifactPath || pathname === canonicalArtifactPath) &&
				identity.quarantineName?.startsWith(".gjc-artifact-sweep-")
			) {
				const quarantinePath = path.join(path.dirname(pathname), identity.quarantineName);
				const displaced = path.join(fixture.root, `exchange-${crypto.randomUUID()}.tmp`);
				// Model the native exchange: a fresh empty placeholder occupies the
				// canonical name and the payload moves to the quarantine path. The
				// scrub then fails and clears the placeholder, leaving only the
				// verified detached payload at detachedPath.
				fs.writeFileSync(quarantinePath, "", { mode: 0o600 });
				fs.renameSync(pathname, displaced);
				fs.renameSync(quarantinePath, pathname);
				fs.renameSync(displaced, quarantinePath);
				fs.unlinkSync(pathname);
				detachedPath = quarantinePath;
				return { ok: false, code: "io_error", detachedPath: quarantinePath };
			}
			return originalUnlink(pathname, identity);
		});

		const firstReport = await runGc(fixture, true);
		unlink.mockRestore();
		if (!detachedPath) throw new Error("exactUnlink_never_detached_artifact");
		const recoveryPath = detachedPath;
		const failedRecord = firstReport.surfaces.artifacts.records.find(item => item.path === artifactPath);
		expect(failedRecord).toMatchObject({
			action: "reclaim_failed",
			error: expect.stringContaining(recoveryPath),
		});
		expect(failedRecord?.reason).toContain("recovery");
		expect(failedRecord?.reason).toContain(recoveryPath);
		expect(firstReport.totals.failed).toBeGreaterThan(0);
		expect(fs.existsSync(artifactPath)).toBe(false);
		expect(fs.existsSync(recoveryPath)).toBe(true);
		expect(Buffer.from(await Bun.file(recoveryPath).bytes())).toEqual(originalBytes);
		const recoveryBefore = fs.lstatSync(recoveryPath, { bigint: true });

		const secondReport = await runGc(fixture, true);
		const detachedRecord = secondReport.surfaces.artifacts.records.find(
			item => path.basename(item.path) === path.basename(recoveryPath),
		);
		expect(detachedRecord).toMatchObject({ action: "keep", withheld: true });
		expect(fs.existsSync(recoveryPath)).toBe(true);
		expect(Buffer.from(await Bun.file(recoveryPath).bytes())).toEqual(originalBytes);
		const recoveryAfter = fs.lstatSync(recoveryPath, { bigint: true });
		expect(recoveryAfter.dev).toBe(recoveryBefore.dev);
		expect(recoveryAfter.ino).toBe(recoveryBefore.ino);
		expect(recoveryAfter.size).toBe(recoveryBefore.size);
		expect(recoveryAfter.mtimeNs).toBe(recoveryBefore.mtimeNs);
		expect(recoveryAfter.ctimeNs).toBe(recoveryBefore.ctimeNs);
		expect(Buffer.from(await Bun.file(transcriptB).bytes())).toEqual(transcriptBBytes);
		expect(fs.existsSync(newestB)).toBe(true);
	});

	it("journal sweep proof: preserves the prepared journal, owner, transcript, and moved sibling artifacts after GC replay", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		const logBytes = Buffer.from("prepared v2 sibling output", "utf8");
		await Bun.write(log, logBytes, { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.state).toBe("prepared");
		expect(prepared.receipt.artifactPlan?.directory).not.toBeNull();
		const siblingStat = fs.lstatSync(sibling, { bigint: true });
		// The prepared sibling tree is moved outside the sessions root, where no
		// discovery pass can recognize its absence as verified removal.
		const quarantine = path.join(fixture.root, "quarantine-prepared-sibling");
		fs.renameSync(sibling, quarantine);
		const movedStat = fs.lstatSync(quarantine, { bigint: true });
		expect(movedStat.dev).toBe(siblingStat.dev);
		expect(movedStat.ino).toBe(siblingStat.ino);
		expect(fs.existsSync(sibling)).toBe(false);
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const scopeBefore = snapshotTree(fixture.scope.directoryPath);
		const quarantineBefore = snapshotTree(quarantine);
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
			expect(record).toBeDefined();
			expect(record?.action).not.toBe("would_reclaim");
			expect(record?.action).not.toBe("reclaimed");
			expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
			expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(snapshotTree(quarantine)).toEqual(quarantineBefore);
			expect(Buffer.from(await Bun.file(path.join(quarantine, "3.bash.log")).bytes())).toEqual(logBytes);
			expect(fs.existsSync(path.join(quarantine, ".artifact-id-9"))).toBe(true);
			expect(snapshotTree(fixture.scope.directoryPath)).toEqual(scopeBefore);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
			expect(journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state)).toEqual(["prepared"]);
			expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
				prepared.receipt,
			);
		}
	});
});

describe("journal effect capture", () => {
	it.each([
		"unknown",
		"placeholder",
	] as const)("journal effect capture: reports every retained recovery path and preserves them on the next GC (%s)", async mode => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 5);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const artifactPath = path.join(artifactsB, "3.bash.log");
		const originalBytes = Buffer.from("original artifact output", "utf8");
		await Bun.write(artifactPath, originalBytes, { mode: 0o600 });
		// A higher issuance marker makes the original log eligible for collection.
		await Bun.write(path.join(artifactsB, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(artifactPath, 90);
		const newestB = writeSession(scopeB, "newest-b", cwdB);
		const transcriptBBytes = Buffer.from(await Bun.file(transcriptB).bytes());
		const canonicalArtifactPath = path.join(fs.realpathSync(artifactsB), path.basename(artifactPath));
		const successorBytes = Buffer.from("successor artifact output", "utf8");
		let detachedPath: string | undefined;
		let retainedPath: string | undefined;
		const originalUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (
				!detachedPath &&
				(pathname === artifactPath || pathname === canonicalArtifactPath) &&
				identity.quarantineName?.startsWith(".gjc-artifact-sweep-")
			) {
				const directory = path.dirname(pathname);
				const quarantinePath = path.join(directory, identity.quarantineName);
				const displaced = path.join(fixture.root, `exchange-${crypto.randomUUID()}.tmp`);
				// Model the native exchange: an empty placeholder occupies the
				// canonical name and the payload moves to the quarantine path, where
				// the scrub empties it.
				fs.writeFileSync(quarantinePath, "", { mode: 0o600 });
				const placeholder = fs.lstatSync(quarantinePath, { bigint: true });
				const placeholderPath = path.join(
					directory,
					`.gjc-exact-unlink-placeholder-${placeholder.dev.toString(16)}-${placeholder.ino.toString(16)}`,
				);
				fs.renameSync(pathname, displaced);
				fs.renameSync(quarantinePath, pathname);
				fs.renameSync(displaced, quarantinePath);
				fs.writeFileSync(quarantinePath, "");
				if (mode === "unknown") {
					// A successor published after the exchange owns the canonical
					// name; native retains it as an unverified cleanup path.
					fs.unlinkSync(pathname);
					const published = path.join(fixture.root, `published-${crypto.randomUUID()}.tmp`);
					fs.writeFileSync(published, successorBytes, { mode: 0o600 });
					fs.renameSync(published, pathname);
					fs.renameSync(pathname, placeholderPath);
					retainedPath = placeholderPath;
					detachedPath = quarantinePath;
					return {
						ok: false,
						code: "cleanup_pending",
						payloadDurable: true,
						detachedPath: quarantinePath,
						retainedUnknownPath: placeholderPath,
					};
				}
				// Native moves its verified empty placeholder to the cleanup name
				// and retains it when its unlink fails.
				fs.renameSync(pathname, placeholderPath);
				retainedPath = placeholderPath;
				detachedPath = quarantinePath;
				return {
					ok: false,
					code: "cleanup_pending",
					payloadDurable: true,
					detachedPath: quarantinePath,
					retainedPlaceholderPath: placeholderPath,
				};
			}
			return originalUnlink(pathname, identity);
		});

		const firstReport = await runGc(fixture, true);
		unlink.mockRestore();
		if (!detachedPath || !retainedPath) throw new Error("exactUnlink_never_retained_artifact");
		const detached = detachedPath;
		const retained = retainedPath;
		const retainedBytes = mode === "unknown" ? successorBytes : Buffer.alloc(0);
		const failedRecord = firstReport.surfaces.artifacts.records.find(item => item.path === artifactPath);
		expect(failedRecord?.action).toBe("reclaim_failed");
		expect(failedRecord?.error).toContain(detached);
		expect(failedRecord?.reason).toContain(retained);
		expect(failedRecord?.error).toContain(retained);
		expect(failedRecord?.reason).toContain(detached);
		expect(failedRecord?.reason).toContain("recovery");
		expect(firstReport.totals.failed).toBeGreaterThan(0);
		expect(fs.existsSync(artifactPath)).toBe(false);
		expect(Buffer.from(await Bun.file(detached).bytes())).toEqual(Buffer.alloc(0));
		expect(Buffer.from(await Bun.file(retained).bytes())).toEqual(retainedBytes);
		await backdate(detached, 90);
		await backdate(retained, 90);
		const artifactsBefore = snapshotTree(artifactsB);

		const secondReport = await runGc(fixture, true);
		const detachedRecord = secondReport.surfaces.artifacts.records.find(
			item => path.basename(item.path) === path.basename(detached),
		);
		const retainedRecord = secondReport.surfaces.artifacts.records.find(
			item => path.basename(item.path) === path.basename(retained),
		);
		expect(detachedRecord).toMatchObject({
			action: "keep",
			reason: "artifact_sweep_recovery_pending",
			withheld: true,
		});
		expect(retainedRecord).toMatchObject({
			action: "keep",
			reason: "artifact_sweep_recovery_pending",
			withheld: true,
		});
		expect(secondReport.totals.failed).toBe(0);
		expect(snapshotTree(artifactsB)).toEqual(artifactsBefore);
		expect(Buffer.from(await Bun.file(detached).bytes())).toEqual(Buffer.alloc(0));
		expect(Buffer.from(await Bun.file(retained).bytes())).toEqual(retainedBytes);
		expect(Buffer.from(await Bun.file(transcriptB).bytes())).toEqual(transcriptBBytes);
		expect(fs.existsSync(newestB)).toBe(true);
	});

	it("journal effect capture: rejects a flat sibling tree swapped after the last recheck and before prepared plan capture", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const originalLog = path.join(sibling, "3.bash.log");
		const originalMarker = path.join(sibling, ".artifact-id-9");
		const originalLogBytes = Buffer.from("prepared sibling output", "utf8");
		await Bun.write(originalLog, originalLogBytes, { mode: 0o600 });
		await Bun.write(originalMarker, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalMarker, 90);
		const transcriptBytes = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const displaced = path.join(fixture.root, "original-flat-sibling");
		const staged = path.join(fixture.root, "replacement-flat-sibling");
		fs.mkdirSync(staged, { mode: 0o700 });
		const foreignBytes = Buffer.from("replacement flat tree payload", "utf8");
		await Bun.write(path.join(staged, "foreign.bin"), foreignBytes, { mode: 0o600 });
		const stagedStat = fs.lstatSync(staged, { bigint: true });
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);

		let snapshotRead = false;
		const originalReadSnapshot = FileSessionStorage.prototype.readSnapshotSync;
		vi.spyOn(FileSessionStorage.prototype, "readSnapshotSync").mockImplementation(function (
			this: FileSessionStorage,
			pathname: string,
		) {
			if (pathname === fixture.transcriptPath) snapshotRead = true;
			return originalReadSnapshot.call(this, pathname);
		});
		let injected = false;
		const originalProtect = LegacyArtifactGcFence.prototype.protectRetirementFiles;
		vi.spyOn(LegacyArtifactGcFence.prototype, "protectRetirementFiles").mockImplementation(function (
			this: LegacyArtifactGcFence,
		) {
			if (!injected && snapshotRead) {
				injected = true;
				fs.renameSync(sibling, displaced);
				fs.renameSync(staged, sibling);
			}
			return originalProtect.call(this);
		});

		const report = await runGc(fixture, true);
		expect(snapshotRead).toBe(true);
		expect(injected).toBe(true);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(sessionRecord).toMatchObject({
			action: "keep",
			reason: expect.stringContaining("artifact_directory_changed"),
		});
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcriptBytes);
		const currentSibling = fs.lstatSync(sibling, { bigint: true });
		expect(currentSibling.dev).toBe(stagedStat.dev);
		expect(currentSibling.ino).toBe(stagedStat.ino);
		expect(fs.readdirSync(sibling)).toEqual(["foreign.bin"]);
		expect(Buffer.from(await Bun.file(path.join(sibling, "foreign.bin")).bytes())).toEqual(foreignBytes);
		expect(fs.existsSync(displaced)).toBe(true);
		expect(Buffer.from(await Bun.file(path.join(displaced, "3.bash.log")).bytes())).toEqual(originalLogBytes);
		expect(fs.existsSync(path.join(displaced, ".artifact-id-9"))).toBe(true);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual([]);
		expect(
			await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath),
		).toBeUndefined();
	});

	it("journal effect capture: protects a v1 prepared transcript and sibling renamed and rewritten on the same inode", async () => {
		const fixture = makeFixture();
		const directory = path.dirname(fixture.transcriptPath);
		const originalSibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(originalSibling, { mode: 0o700 });
		const originalLog = path.join(originalSibling, "3.bash.log");
		const originalMarker = path.join(originalSibling, ".artifact-id-9");
		const logBytes = Buffer.from("v1 prepared sibling output", "utf8");
		await Bun.write(originalLog, logBytes, { mode: 0o600 });
		await Bun.write(originalMarker, "", { mode: 0o600 });
		await backdate(originalLog, 90);
		await backdate(originalMarker, 90);
		const prepared = await publishPrepared(fixture, 1);
		expect(prepared.receipt.artifactPlan).toBeUndefined();
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const siblingStat = fs.lstatSync(originalSibling, { bigint: true });
		const stem = path.basename(fixture.transcriptPath, ".jsonl");
		const renamedStem = `${stem}.journal-effect-renamed`;
		const renamedTranscript = path.join(directory, `${renamedStem}.jsonl`);
		const renamedSibling = path.join(directory, renamedStem);
		fs.renameSync(fixture.transcriptPath, renamedTranscript);
		fs.renameSync(originalSibling, renamedSibling);
		const rewrittenHeader = `${JSON.stringify({ type: "session", id: fixture.sessionId, cwd: fixture.cwd, version: 5 })}\n`;
		await Bun.write(renamedTranscript, rewrittenHeader, { mode: 0o600 });
		const rewrittenStat = fs.lstatSync(renamedTranscript, { bigint: true });
		expect(rewrittenStat.ino).toBe(transcriptStat.ino);
		expect(rewrittenStat.dev).toBe(transcriptStat.dev);
		expect(fs.lstatSync(renamedSibling, { bigint: true }).ino).toBe(siblingStat.ino);
		expect(fs.lstatSync(renamedSibling, { bigint: true }).dev).toBe(siblingStat.dev);
		const header = JSON.parse((await Bun.file(renamedTranscript).text()).split("\n")[0]!) as Record<string, unknown>;
		expect(header).toMatchObject({ type: "session", id: fixture.sessionId, cwd: fixture.cwd, version: 5 });
		expect(header.taskArtifactOwner).toBeUndefined();
		expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
		expect(fs.existsSync(originalSibling)).toBe(false);
		await backdate(renamedTranscript, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const renamedLog = path.join(renamedSibling, "3.bash.log");
		const renamedMarker = path.join(renamedSibling, ".artifact-id-9");
		expect(new ManagedGcArtifactJournal().isProtected(fixture.scope, renamedTranscript)).toBe(true);
		const transcriptBytes = Buffer.from(await Bun.file(renamedTranscript).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const siblingBefore = snapshotTree(renamedSibling);
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		for (const prune of [false, true]) {
			const report = await runGc(fixture, prune);
			const sessionRecord = report.surfaces.sessions.records.find(item => item.path === renamedTranscript);
			expect(sessionRecord).toBeDefined();
			expect(sessionRecord?.action).toBe("keep");
			expect(sessionRecord?.reason).toContain("retirement_journal_protected");
			for (const pathname of [renamedLog, renamedMarker]) {
				const record = report.surfaces.artifacts.records.find(item => item.path === pathname);
				expect(record).toMatchObject({
					action: "keep",
					reason: "retirement_journal_protected",
					withheld: true,
				});
			}
			expect(report.totals.failed).toBe(0);
			expect(fs.existsSync(renamedTranscript)).toBe(true);
			expect(Buffer.from(await Bun.file(renamedTranscript).bytes())).toEqual(transcriptBytes);
			expect(snapshotTree(renamedSibling)).toEqual(siblingBefore);
			expect(Buffer.from(await Bun.file(renamedLog).bytes())).toEqual(logBytes);
			expect(fs.existsSync(renamedMarker)).toBe(true);
			expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
			expect(fs.existsSync(originalSibling)).toBe(false);
			expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
			expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		}
	});

	it.each([
		false,
		true,
	])("journal effect capture: preserves a transcript and sibling atomically replaced after expired discovery (prune: %s)", async prune => {
		const fixture = makeFixture();
		const directory = path.dirname(fixture.transcriptPath);
		const transcriptPath = path.join(directory, `ordinary-${crypto.randomUUID()}.jsonl`);
		await Bun.write(
			transcriptPath,
			`${JSON.stringify({ type: "session", id: `ordinary-${crypto.randomUUID()}`, cwd: fixture.cwd, version: 3 })}\n`,
			{ mode: 0o600 },
		);
		const originalSibling = transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(originalSibling, { mode: 0o700 });
		const oldLog = path.join(originalSibling, "3.bash.log");
		await Bun.write(oldLog, "original expired output", { mode: 0o600 });
		await Bun.write(path.join(originalSibling, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(oldLog, 90);
		await backdate(path.join(originalSibling, ".artifact-id-9"), 90);
		await backdate(transcriptPath, 90);
		const freshId = `fresh-${crypto.randomUUID()}`;
		const freshTranscriptBytes = Buffer.from(
			`${JSON.stringify({ type: "session", id: freshId, cwd: fixture.cwd, version: 5 })}\n`,
		);
		const stagedTranscript = path.join(fixture.root, "fresh-session.staged");
		await Bun.write(stagedTranscript, freshTranscriptBytes, { mode: 0o600 });
		const stagedSibling = path.join(fixture.root, "fresh-sibling.staged");
		fs.mkdirSync(stagedSibling, { mode: 0o700 });
		const freshLogBytes = Buffer.from("fresh sibling output", "utf8");
		await Bun.write(path.join(stagedSibling, "3.bash.log"), freshLogBytes, { mode: 0o600 });
		await Bun.write(path.join(stagedSibling, ".artifact-id-9"), "", { mode: 0o600 });
		await backdate(path.join(stagedSibling, "3.bash.log"), 90);
		await backdate(path.join(stagedSibling, ".artifact-id-9"), 90);
		const displaced = path.join(fixture.root, "displaced-expired-sibling");
		const fixtureTranscriptBytes = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());

		let injected = false;
		const originalLstat = fsPromises.lstat.bind(fsPromises);
		const lstat = vi.spyOn(fsPromises, "lstat").mockImplementation((async (
			pathname: fs.PathLike,
			options?: unknown,
		) => {
			const targetPath = String(pathname);
			if (!injected && targetPath === transcriptPath && options === undefined) {
				const stat = await originalLstat(pathname, options as never);
				fs.renameSync(stagedTranscript, transcriptPath);
				fs.renameSync(originalSibling, displaced);
				fs.renameSync(stagedSibling, originalSibling);
				injected = true;
				return stat;
			}
			return originalLstat(pathname, options as never);
		}) as typeof fsPromises.lstat);

		const report = await runGc(fixture, prune);
		lstat.mockRestore();
		expect(injected).toBe(true);
		const sessionRecord = report.surfaces.sessions.records.find(item => item.path === transcriptPath);
		expect(sessionRecord).toMatchObject({
			action: "keep",
			reason: expect.stringContaining("retirement_journal_protected"),
		});
		for (const pathname of [path.join(originalSibling, "3.bash.log"), path.join(originalSibling, ".artifact-id-9")]) {
			const record = report.surfaces.artifacts.records.find(item => item.path === pathname);
			expect(record).toMatchObject({
				action: "keep",
				reason: "retirement_journal_protected",
				withheld: true,
			});
		}
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(Buffer.from(await Bun.file(transcriptPath).bytes())).toEqual(freshTranscriptBytes);
		expect(Buffer.from(await Bun.file(path.join(originalSibling, "3.bash.log")).bytes())).toEqual(freshLogBytes);
		expect(fs.existsSync(path.join(originalSibling, ".artifact-id-9"))).toBe(true);
		expect(fs.existsSync(displaced)).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(fixtureTranscriptBytes);
	});
});

describe("artifact root settlement proof", () => {
	function displaceAfterRootDiscovery(root: string, displaced: string): () => boolean {
		let injected = false;
		const original = LegacyArtifactGcFence.prototype.bindInitialRoot;
		vi.spyOn(LegacyArtifactGcFence.prototype, "bindInitialRoot").mockImplementation(function (
			this: LegacyArtifactGcFence,
			pathname: string,
		) {
			original.call(this, pathname);
			if (!injected && pathname === root) {
				injected = true;
				fs.renameSync(root, displaced);
			}
		});
		return () => injected;
	}

	it.each([
		false,
		true,
	])("settlement proof: withholds an ordinary expired transcript when its initially present artifact root is renamed after discovery (prune: %s)", async prune => {
		const fixture = makeFixture();
		const directory = path.dirname(fixture.transcriptPath);
		const sessionId = `ordinary-${crypto.randomUUID()}`;
		const transcriptPath = path.join(directory, `${sessionId}.jsonl`);
		await Bun.write(
			transcriptPath,
			`${JSON.stringify({ type: "session", id: sessionId, cwd: fixture.cwd, version: 3 })}\n`,
			{ mode: 0o600 },
		);
		const sibling = transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		await Bun.write(log, "ordinary expired output", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		await backdate(transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const transcriptBytes = Buffer.from(await Bun.file(transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const displaced = path.join(fixture.root, "displaced-ordinary-root");
		const injected = displaceAfterRootDiscovery(sibling, displaced);

		const report = await runGc(fixture, prune);

		expect(injected()).toBe(true);
		const record = report.surfaces.sessions.records.find(item => item.path === transcriptPath);
		expect(record).toMatchObject({
			action: "keep",
			reason: expect.stringContaining("artifact_directory_changed"),
		});
		expect(report.totals.failed).toBe(0);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(Buffer.from(await Bun.file(transcriptPath).bytes())).toEqual(transcriptBytes);
		expect(fs.existsSync(sibling)).toBe(false);
		expect(fs.existsSync(displaced)).toBe(true);
		expect(await Bun.file(path.join(displaced, "3.bash.log")).text()).toBe("ordinary expired output");
		expect(fs.existsSync(path.join(displaced, ".artifact-id-9"))).toBe(true);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
	});

	it.each([
		false,
		true,
	])("settlement proof: withholds a v1 prepared transcript when its initially present artifact root is renamed after discovery (prune: %s)", async prune => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		const sibling = fixture.transcriptPath.slice(0, -".jsonl".length);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const log = path.join(sibling, "3.bash.log");
		const marker = path.join(sibling, ".artifact-id-9");
		await Bun.write(log, "v1 prepared output", { mode: 0o600 });
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(log, 90);
		await backdate(marker, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const prepared = await publishPrepared(fixture, 1);
		expect(prepared.receipt.state).toBe("prepared");
		expect(prepared.receipt.artifactPlan).toBeUndefined();
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		const displaced = path.join(fixture.root, "displaced-v1-prepared-root");
		const injected = displaceAfterRootDiscovery(sibling, displaced);

		const report = await runGc(fixture, prune);

		expect(injected()).toBe(true);
		const record = report.surfaces.sessions.records.find(item => item.path === fixture.transcriptPath);
		expect(record).toMatchObject({
			action: "reclaim_failed",
			phase: "artifacts",
			reason: "retention_incomplete: artifact_directory_changed: prepared_artifact_effect_unknown",
			error: "artifact_directory_changed: prepared_artifact_effect_unknown",
		});
		expect(report.totals.failed).toBeGreaterThan(0);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(fs.existsSync(sibling)).toBe(false);
		expect(fs.existsSync(displaced)).toBe(true);
		expect(await Bun.file(path.join(displaced, "3.bash.log")).text()).toBe("v1 prepared output");
		expect(fs.existsSync(path.join(displaced, ".artifact-id-9"))).toBe(true);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			prepared.receipt,
		);
	});

	it.each([
		false,
		true,
	])("settlement proof: reports artifact_hash_budget_exceeded for a sparse artifact larger than 64 MiB in dry and prune (prune: %s)", async prune => {
		const fixture = makeFixture();
		const cwdB = path.join(fixture.root, "workspace-b");
		fs.mkdirSync(cwdB, { mode: 0o700 });
		const scopeB = managedScope(fixture.agentDir, fixture.sessionsRoot, cwdB);
		const transcriptB = writeSession(scopeB, `gc-owner-free-${crypto.randomUUID()}`, cwdB);
		await backdate(transcriptB, 5);
		const artifactsB = transcriptB.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsB, { mode: 0o700 });
		const sparsePath = path.join(artifactsB, "3.bash.log");
		const sparseSize = 64 * 1024 * 1024 + 1;
		const fd = fs.openSync(sparsePath, "w", 0o600);
		try {
			fs.ftruncateSync(fd, sparseSize);
		} finally {
			fs.closeSync(fd);
		}
		const marker = path.join(artifactsB, ".artifact-id-9");
		await Bun.write(marker, "", { mode: 0o600 });
		await backdate(sparsePath, 90);
		await backdate(marker, 90);
		writeSession(scopeB, "newest-b", cwdB);

		const report = await runGc(fixture, prune);
		const record = report.surfaces.artifacts.records.find(item => item.path === sparsePath);
		expect(record).toMatchObject({
			action: "keep",
			reason: "artifact_hash_budget_exceeded",
			withheld: true,
			bytes: sparseSize,
		});
		expect(fs.existsSync(sparsePath)).toBe(true);
		expect(fs.lstatSync(sparsePath, { bigint: true }).size).toBe(BigInt(sparseSize));
	});
});

describe("custody proof", () => {
	it("custody proof: withholds v2 prepared takeover when the planned artifact tree moved outside the sessions root", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "3.bash.log"), "custody proof payload", { mode: 0o600 });
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.artifactPlan?.directory).toBeDefined();
		const displaced = path.join(fixture.root, "custody-proof-displaced-tree");
		fs.renameSync(sibling, displaced);
		const displacedBefore = snapshotTree(displaced);
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const journal = journalRecords(fixture.scope.directoryPath);
		expect(journal.map(entry => entry.record.state)).toEqual(["prepared"]);
		const listed = listManagedCandidates(fixture.scope);
		if (listed.kind !== "complete") throw new Error(`fixture_candidate_list_failed:${listed.code}`);
		const candidate = listed.owned.find(entry => entry.path === fixture.transcriptPath);
		if (!candidate) throw new Error("fixture_candidate_missing");

		const result = await deleteManagedSessionCandidate(fixture.scope, candidate);
		expect(result.kind).not.toBe("deleted");
		expect(result.kind).not.toBe("already_deleted");
		if (!("message" in result)) throw new Error(`Unexpected takeover: ${result.kind}`);
		expect(result.message).toContain("artifact_removal_effect_unknown");
		expect(fs.existsSync(sibling)).toBe(false);
		expect(snapshotTree(displaced)).toEqual(displacedBefore);
		expect(await Bun.file(path.join(displaced, "3.bash.log")).text()).toBe("custody proof payload");
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
		expect(journalRecords(fixture.scope.directoryPath)).toEqual(journal);
		expect(await readManagedGcSessionRetirementReceiptReadOnly(fixture.scope, fixture.transcriptPath)).toEqual(
			prepared.receipt,
		);
	});

	it("custody proof: rejects a receipt moved into tombstones after the placement scan and before the initial receipt capture", async () => {
		const fixture = makeFixture();
		await backdate(fixture.transcriptPath, 90);
		const sibling = fixture.transcriptPath.slice(0, -6);
		fs.mkdirSync(sibling, { mode: 0o700 });
		const sourceLog = path.join(sibling, "3.bash.log");
		const sourceMarker = path.join(sibling, ".artifact-id-9");
		await Bun.write(sourceLog, "custody proof output", { mode: 0o600 });
		await Bun.write(sourceMarker, "", { mode: 0o600 });
		await backdate(sourceLog, 90);
		await backdate(sourceMarker, 90);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.state).toBe("prepared");
		writeSession(fixture.scope, "newest-session", fixture.cwd);
		const transcript = Buffer.from(await Bun.file(fixture.transcriptPath).bytes());
		const owner = snapshotTree(fixture.ownerPath);
		const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
			entry => entry.record.state === "prepared",
		);
		if (!preparedRecord) throw new Error("fixture_prepared_journal_missing");
		const tombstones = path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY, "tombstones");
		const tombstoneTarget = path.join(tombstones, path.basename(preparedRecord.path));
		const originalOpendir = fs.opendirSync.bind(fs);
		const originalLstat = fs.lstatSync.bind(fs);
		let tombstoneOpens = 0;
		let injected = false;
		vi.spyOn(fs, "opendirSync").mockImplementation(((pathname: fs.PathLike, options?: fs.OpenDirOptions) => {
			if (path.resolve(String(pathname)) === path.resolve(tombstones)) tombstoneOpens++;
			return options === undefined ? originalOpendir(pathname) : originalOpendir(pathname, options);
		}) as typeof fs.opendirSync);
		vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: fs.StatSyncOptions) => {
			const result = originalLstat(pathname as never, options as never);
			if (!injected && path.resolve(String(pathname)) === path.resolve(tombstones) && tombstoneOpens >= 2) {
				injected = true;
				fs.renameSync(preparedRecord.path, tombstoneTarget);
			}
			return result;
		}) as typeof fs.lstatSync);

		const report = await runGc(fixture, true);
		expect(injected).toBe(true);
		expect(JSON.stringify(report.errors)).toContain("managed_gc_scope_authority_mismatch");
		expect(fs.existsSync(tombstoneTarget)).toBe(true);
		expect(fs.existsSync(preparedRecord.path)).toBe(false);
		expect(journalRecords(fixture.scope.directoryPath).map(entry => entry.record.state)).toEqual(["prepared"]);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(Buffer.from(await Bun.file(fixture.transcriptPath).bytes())).toEqual(transcript);
		expect(fs.existsSync(sourceLog)).toBe(true);
		expect(fs.existsSync(sourceMarker)).toBe(true);
		expect(snapshotTree(fixture.ownerPath)).toEqual(owner);
	});

	it("custody proof: withholds the locked sweep when a prepared receipt is displaced between discovery roles and the sweep assertion", async () => {
		const fixture = makeFixture();
		const ordinaryTranscript = writeSession(fixture.scope, `gc-owner-free-${crypto.randomUUID()}`, fixture.cwd);
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.state).toBe("prepared");
		const preparedRecord = journalRecords(fixture.scope.directoryPath).find(
			entry => entry.record.state === "prepared",
		);
		if (!preparedRecord) throw new Error("fixture_prepared_journal_missing");
		fs.mkdirSync(path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY, "locks"), {
			recursive: true,
			mode: 0o700,
		});
		const journal = new ManagedGcArtifactJournal();
		await discoverManagedGcSessionRetirementReceipts({
			agentDir: fixture.agentDir,
			sessionsRoot: fixture.sessionsRoot,
			onScopeRolePins: pins => {
				for (const pin of pins) journal.pinScopeRole(pin);
			},
		});
		const tombstones = path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY, "tombstones");
		let displaced = false;
		await expect(
			journal.sweepUnjournaledGcArtifacts(fixture.scope, ordinaryTranscript, async assertOwned => {
				fs.renameSync(preparedRecord.path, path.join(tombstones, path.basename(preparedRecord.path)));
				displaced = true;
				assertOwned();
			}),
		).rejects.toThrow("managed_gc_scope_authority_mismatch");
		expect(displaced).toBe(true);
		expect(fs.existsSync(preparedRecord.path)).toBe(false);
		const preserved = journalRecords(fixture.scope.directoryPath);
		expect(preserved.map(entry => entry.record.state)).toEqual(["prepared"]);
	});

	it("custody proof: reuses the receipt placement result across repeated checks of unchanged role evidence", async () => {
		const fixture = makeFixture();
		const prepared = await publishPrepared(fixture, 2);
		expect(prepared.receipt.state).toBe("prepared");
		fs.mkdirSync(path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY, "locks"), {
			recursive: true,
			mode: 0o700,
		});
		const journal = new ManagedGcArtifactJournal();
		await discoverManagedGcSessionRetirementReceipts({
			agentDir: fixture.agentDir,
			sessionsRoot: fixture.sessionsRoot,
			onScopeRolePins: pins => {
				for (const pin of pins) journal.pinScopeRole(pin);
			},
		});
		const tombstones = path.join(fixture.scope.directoryPath, MANAGED_INTERNAL_DIRECTORY, "tombstones");
		const originalOpendir = fs.opendirSync.bind(fs);
		let tombstoneOpens = 0;
		vi.spyOn(fs, "opendirSync").mockImplementation(((pathname: fs.PathLike, options?: fs.OpenDirOptions) => {
			if (path.resolve(String(pathname)) === path.resolve(tombstones)) tombstoneOpens++;
			return options === undefined ? originalOpendir(pathname) : originalOpendir(pathname, options);
		}) as typeof fs.opendirSync);
		expect(journal.isProtected(fixture.scope, fixture.transcriptPath)).toBe(true);
		const firstOpens = tombstoneOpens;
		expect(firstOpens).toBeGreaterThan(0);
		for (let index = 0; index < 20; index++)
			expect(journal.isProtected(fixture.scope, fixture.transcriptPath)).toBe(true);
		expect(tombstoneOpens).toBe(firstOpens);
	});
});
