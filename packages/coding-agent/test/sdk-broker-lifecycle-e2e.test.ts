import { afterEach, expect, test, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as syncFs from "node:fs";
import { renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { NotificationServer } from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import type { Args as ParsedArgs } from "../src/cli/args";
import {
	lifecycleArgs,
	openLifecycleSessionManager,
	runSessionHost,
	watchSessionHostBrokerLiveness,
} from "../src/commands/sdk";
import { acquireFileLock } from "../src/config/file-lock";
import { Settings } from "../src/config/settings";
import { canonicalJson } from "../src/coordinator-mcp/canonical-json";
import { planLaunchWorktree } from "../src/gjc-runtime/launch-worktree";
import { AcpAgent } from "../src/modes/acp/acp-agent";
import { Broker, type BrokerCleanupEvidence, type BrokerResponse } from "../src/sdk/broker/broker";
import { endpointIncarnation } from "../src/sdk/broker/endpoint-authority";
import {
	brokerOwnerForTest,
	ensureBroker,
	type StartedFixtureBroker,
	startFixtureBrokerWithLeaseForTest,
} from "../src/sdk/broker/ensure";
import { deriveIdempotencyIdentity } from "../src/sdk/broker/identity";
import {
	canonicalDeleteLocatorPath,
	classifyLateAdmissionSpawnFailure,
	deriveLifecycleDeadlines,
	executeLifecycle,
	hasSessionLifecycleStartupCommit,
	hasValidLifecycleDeadlines,
	LifecycleFailurePublicationCleanupError,
	LifecycleReadinessCleanupError,
	lifecycleFailureMessage,
	parseDarwinProcessIncarnation,
	processIncarnation,
	readSessionLifecycleFailure,
	reapDeadLifecycleMarkers,
	reapDeadSessionRegistrations,
	type SessionLifecycleLaunchRequest,
	setLifecycleCleanupHookForTest,
	setLifecycleCommandResolverForTest,
	setLifecycleTimingForTest,
	setProcessIncarnationForTest,
	writeSessionLifecycleFailure,
	writeSessionLifecycleReady,
	writeSessionLifecycleStartupCommit,
} from "../src/sdk/broker/lifecycle";
import { parseLifecycleJson } from "../src/sdk/broker/lifecycle-codec";
import { LifecycleLedger } from "../src/sdk/broker/lifecycle-ledger";
import { observeProcess } from "../src/sdk/broker/process-incarnation";
import { SessionIndex, type SessionIndexEvent, sessionIndexChecksum } from "../src/sdk/broker/session-index";
import { runSdkSessionCli } from "../src/sdk/cli";
import { SdkClient } from "../src/sdk/client";
import { readSdkBrokerDiscovery } from "../src/sdk/client/discovery";
import type { CreateLifecycleAgentSessionResult } from "../src/sdk/lifecycle-session";
import { createSdkMcpServer } from "../src/sdk/mcp";
import { SessionRouter } from "../src/sdk/router";
import { listManagedSessionCandidates, resolveManagedSessionScope } from "../src/sdk/session-directory";
import { sanitizeSdkStartupMessage } from "../src/sdk/startup-capability";
import { type AgentSession, SessionDisposalIncompleteError } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";

const cliEntrypoint = path.resolve(import.meta.dir, "../src/cli.ts");
const spawned: Array<ReturnType<typeof Bun.spawn>> = [];
const brokerDirs: string[] = [];
const lifecycleDirectoryDurabilityAvailable = process.platform !== "win32";

function expectedDurableRollbackReceipt(endpointGeneration: number | null) {
	return {
		endpointGeneration,
		fenced: lifecycleDirectoryDurabilityAvailable,
		runtimeRemoved: lifecycleDirectoryDurabilityAvailable,
		hostStopped: lifecycleDirectoryDurabilityAvailable,
		brokerRegistrationReleased: lifecycleDirectoryDurabilityAvailable,
	};
}

afterEach(async () => {
	for (const process of spawned.splice(0)) {
		if (process.exitCode === null) process.kill("SIGTERM");
		await process.exited;
	}
	for (const agentDir of brokerDirs.splice(0)) await brokerOwnerForTest(agentDir)?.stop();
});

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const result = await read();
		if (result !== undefined) return result;
		await Bun.sleep(25);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

async function createSessionHostFixture(
	sessionId: string,
	effectMarker: string,
	mcpServers: { type: "stdio"; name: string; command: string; args: string[] }[] = [],
) {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-host-fixture-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	await fs.writeFile(
		path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
		JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
	);
	process.env.GJC_AGENT_DIR = agentDir;
	process.env.GJC_STATE_ROOT = stateRoot;
	process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
	process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
	process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify({
		operation: "session.create",
		sessionId,
		cwd: root,
		stateRoot,
		effectMarker,
		...(mcpServers.length > 0 ? { mcpServers } : {}),
		...deadlines,
	});
	return {
		root,
		sessionId,
		effectMarker,
		failurePath: path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`),
		readyPath: path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`),
		restore: async () => {
			names.forEach((name, index) => {
				const value = previous[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

test("formats cause-bearing diagnostics for children that started and exited", () => {
	const child = { exitCode: 23, signalCode: null } as never;
	expect(lifecycleFailureMessage("Session exited before readiness.", child)).toBe(
		"Session exited before readiness. (exit=23)",
	);
});

test("lifecycle ready publication revokes its marker when cutoff wins during directory sync", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-ready-cutoff-"));
	const sessionId = "ready-cutoff-race";
	const effectMarker = "ready-cutoff-race-effect";
	const readyPath = path.join(root, "sdk", `${sessionId}.lifecycle.ready.json`);
	let cutoffChecks = 0;
	try {
		await expect(writeSessionLifecycleReady(root, sessionId, effectMarker, () => ++cutoffChecks < 3)).rejects.toThrow(
			"Lifecycle readiness cutoff passed during publication.",
		);
		expect(cutoffChecks).toBe(3);
		await expect(fs.stat(readyPath)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

async function incarnation(pid: number): Promise<string> {
	const value = processIncarnation(pid);
	if (!value) throw new Error(`Process ${pid} has no readable incarnation.`);
	return value;
}

function spawnDisposableHost() {
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1_000_000)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	if (!child.pid) throw new Error("fixture child has no pid");
	spawned.push(child);
	return child;
}
async function settleRetainedTranscriptForTest(
	broker: Broker,
	input: { sessionId: string; sessionPath: string; cwd: string; stateRoot?: string },
	key: string,
	response: BrokerResponse,
	fallbackExactUnlink?: typeof native.exactUnlink,
): Promise<BrokerResponse> {
	let current = response;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		if (current.ok || current.error.code !== "cleanup_pending" || current.error.cleanup?.phase !== "transcript")
			return current;
		const cleanup = current.error.cleanup;
		if (cleanup.retainedTranscriptPlaceholderPath && syncFs.existsSync(cleanup.retainedTranscriptPlaceholderPath)) {
			const placeholder = syncFs.lstatSync(cleanup.retainedTranscriptPlaceholderPath, { bigint: true });
			const parent = syncFs.lstatSync(path.dirname(cleanup.retainedTranscriptPlaceholderPath), { bigint: true });
			if (
				!placeholder.isFile() ||
				placeholder.nlink !== 1n ||
				placeholder.size !== 0n ||
				!cleanup.transcriptParentIdentity ||
				parent.dev.toString() !== cleanup.transcriptParentIdentity.dev ||
				parent.ino.toString() !== cleanup.transcriptParentIdentity.ino
			)
				throw new Error("Lifecycle test placeholder lacks exact native authority");
			syncFs.rmSync(cleanup.retainedTranscriptPlaceholderPath);
		}
		const previousExactUnlink = fallbackExactUnlink ?? native.exactUnlink.bind(native);
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (path.dirname(pathname) !== path.dirname(input.sessionPath)) return previousExactUnlink(pathname, identity);
			const parent = syncFs.lstatSync(path.dirname(pathname), { bigint: true });
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			if (
				identity.parentDev === undefined ||
				identity.parentIno === undefined ||
				parent.dev !== identity.parentDev ||
				parent.ino !== identity.parentIno ||
				stat.dev !== identity.dev ||
				stat.ino !== identity.ino ||
				(identity.nlink !== undefined && stat.nlink !== identity.nlink) ||
				stat.size > identity.size
			)
				throw new Error("Lifecycle test cleanup lacks exact native authority");
			if (identity.sha256 && stat.size !== 0n) {
				const digest = createHash("sha256").update(syncFs.readFileSync(pathname)).digest("hex");
				if (digest !== identity.sha256) throw new Error("Lifecycle test cleanup digest changed");
			}
			syncFs.rmSync(pathname, { force: true });
			return { ok: true };
		});
		try {
			current = await broker.handleRequest("session.delete", input, key);
		} finally {
			unlinkSpy.mockRestore();
		}
	}
	return current;
}
function deleteRequestHash(request: Record<string, unknown>): string {
	const cwd = canonicalDeleteLocatorPath(String(request.cwd));
	const input = { ...request, cwd, stateRoot: path.join(cwd, ".gjc", "state") };
	return createHash("sha256")
		.update(canonicalJson({ operation: "session.delete", input }))
		.digest("hex");
}

async function snapshotDeleteSurface(
	sessionPath: string,
): Promise<{ transcript: Buffer; artifacts: string | undefined }> {
	const artifactsPath = sessionPath.slice(0, -6);
	const digestTree = async (directory: string): Promise<string> => {
		const entries = await fs.readdir(directory, { withFileTypes: true });
		const parts = await Promise.all(
			entries
				.sort((left, right) => left.name.localeCompare(right.name))
				.map(async entry => {
					const entryPath = path.join(directory, entry.name);
					if (entry.isDirectory()) return `d:${entry.name}:${await digestTree(entryPath)}`;
					if (entry.isFile())
						return `f:${entry.name}:${createHash("sha256")
							.update(await fs.readFile(entryPath))
							.digest("hex")}`;

					return `other:${entry.name}`;
				}),
		);
		return createHash("sha256").update(parts.join("\n")).digest("hex");
	};
	return {
		transcript: await fs.readFile(sessionPath),
		artifacts: await digestTree(artifactsPath).catch(error => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}),
	};
}

test("startup diagnostics redact identifier-prefixed assignment secrets before bounded truncation", () => {
	const secret = "credential-value";
	const message = sanitizeSdkStartupMessage(
		`OPENAI_API_KEY=${secret} GJC_NOTIFICATIONS_TOKEN=${secret} SERVICE-password=${secret} ${"x".repeat(600)}０`,
	);
	expect(message).not.toContain(secret);
	expect(message.match(/\[redacted-secret\]/g)?.length).toBe(3);
	expect(new TextEncoder().encode(message).byteLength).toBeLessThanOrEqual(512);
});

test("ledger restart quarantines terminal response and durable-effect digest corruption", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-ledger-digest-"));
	try {
		const ledger = await new LifecycleLedger(agentDir).open();
		const responseIdentity = "response-digest-corruption";
		await ledger.begin(responseIdentity, "response-request");
		const response = { ok: true, result: { sessionId: responseIdentity } };
		await ledger.transition(responseIdentity, "terminal_ok", { response, responseDigest: "corrupt" });
		const effectsIdentity = "effects-digest-corruption";
		await ledger.begin(effectsIdentity, "effects-request");
		await ledger.transition(effectsIdentity, "terminal_ok", {
			response,
			responseDigest: createHash("sha256").update(canonicalJson(response)).digest("hex"),
			durableEffects: {
				worktree: { cwdDigest: "a", created: true, reused: false, createdBranch: true },
				digest: "corrupt",
			},
		});
		const pendingIdentity = "pending-response-digest-corruption";
		await ledger.begin(pendingIdentity, "pending-request");
		await ledger.transition(pendingIdentity, "effect_started", {
			intendedSessionId: pendingIdentity,
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "pending",
					cleanup: {
						phase: "artifacts",
						sessionId: pendingIdentity,
						sessionsRoot: "/sessions",
						transcriptPath: `/sessions/${pendingIdentity}.jsonl`,
					},
				},
			},
		});
		const ledgerPath = path.join(agentDir, "sdk", "lifecycle-ledger.jsonl");
		const persistedRows = (await fs.readFile(ledgerPath, "utf8"))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const pendingRow = persistedRows.findLast(row => row.identity === pendingIdentity);
		if (!pendingRow) throw new Error("Expected persisted pending cleanup row");
		pendingRow.responseDigest = "corrupt";
		await fs.writeFile(ledgerPath, `${persistedRows.map(row => JSON.stringify(row)).join("\n")}\n`);
		const reopened = await new LifecycleLedger(agentDir).open();
		expect(await reopened.begin(responseIdentity, "response-request")).toMatchObject({ kind: "terminal_uncertain" });
		expect(await reopened.begin(effectsIdentity, "effects-request")).toMatchObject({ kind: "terminal_uncertain" });
		expect(await reopened.begin(pendingIdentity, "pending-request")).toMatchObject({ kind: "terminal_uncertain" });
		expect(reopened.hasUncertainCleanupForSession(pendingIdentity, "other-delete")).toBe(true);
		expect(await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl.corrupt"), "utf8")).toContain(
			"digest-corruption",
		);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("fatal lifecycle JSON decoding rejects malformed UTF-8 without mutating valid non-ASCII data", () => {
	const valid = Buffer.from('{"message":"résumé"}', "utf8");
	expect(parseLifecycleJson(valid)).toEqual({ message: "résumé" });
	const malformed = Buffer.concat([Buffer.from('{"message":"ok'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]);
	expect(() => parseLifecycleJson(malformed)).toThrow();
	expect(valid.equals(Buffer.from('{"message":"résumé"}', "utf8"))).toBe(true);
});

test("ledger reopen bounds malformed persisted rows before they gain cleanup authority", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-ledger-bounds-"));
	const ledgerPath = path.join(agentDir, "sdk", "lifecycle-ledger.jsonl");
	const corruptPath = `${ledgerPath}.corrupt`;
	const cleanupSentinel = path.join(agentDir, "cleanup-sentinel");
	try {
		const ledger = await new LifecycleLedger(agentDir).open();
		await ledger.begin("safe", "request");
		await fs.writeFile(cleanupSentinel, "preserve");
		const validRow = JSON.parse((await fs.readFile(ledgerPath, "utf8")).trim()) as Record<string, unknown>;
		const malformedUtf8 = Buffer.concat([
			Buffer.from(`${JSON.stringify({ ...validRow, identity: "malformed" }).slice(0, -2)}"`),
			Buffer.from([0xc3, 0x28]),
			Buffer.from("}\n"),
		]);
		await fs.appendFile(ledgerPath, malformedUtf8);
		const malformedBroker = new Broker({ agentDir });
		await malformedBroker.start();
		expect((await malformedBroker.ledger.begin("safe", "request")).kind).toBe("terminal_uncertain");
		await malformedBroker.stop();
		expect(await fs.readFile(cleanupSentinel, "utf8")).toBe("preserve");
		expect((await fs.readFile(corruptPath)).includes(Buffer.from([0xc3, 0x28]))).toBe(true);

		for (const [identity, response] of [
			[
				"deep",
				{
					nested: Array.from({ length: 66 }, () => ({ value: "x" })).reduce(
						(value, _next) => ({ next: value }),
						{},
					),
				},
			],
			[
				"wide",
				{ fields: Object.fromEntries(Array.from({ length: 1_025 }, (_, index) => [`field-${index}`, index])) },
			],
		] as const) {
			await fs.appendFile(ledgerPath, `${JSON.stringify({ ...validRow, identity, response })}\n`);
		}
		const boundedBroker = new Broker({ agentDir });
		await boundedBroker.start();
		expect((await boundedBroker.ledger.begin("safe", "request")).kind).toBe("terminal_uncertain");
		await boundedBroker.stop();
		expect(await fs.readFile(cleanupSentinel, "utf8")).toBe("preserve");
		const quarantined = await fs.readFile(corruptPath, "utf8");
		expect(quarantined).toContain('"identity":"deep"');
		expect(quarantined).toContain('"identity":"wide"');

		const expectOpenFailure = async (name: string, content: string, message: string) => {
			const boundedAgentDir = path.join(agentDir, name);
			const boundedLedgerPath = path.join(boundedAgentDir, "sdk", "lifecycle-ledger.jsonl");
			await fs.mkdir(path.dirname(boundedLedgerPath), { recursive: true });
			await fs.writeFile(boundedLedgerPath, content);
			await expect(
				new LifecycleLedger(boundedAgentDir, {
					maxLineBytes: 64 * 1024,
					maxBytes: 512 * 1024,
					maxRows: 100,
				}).open(),
			).rejects.toThrow(message);
		};
		await expectOpenFailure("line-bound", "x".repeat(64 * 1024 + 1), "maximum byte length");
		await expectOpenFailure("row-bound", "{}\n".repeat(101), "maximum row count");
		await expectOpenFailure("file-bound", "x".repeat(512 * 1024 + 1), "maximum file byte length");
		expect(await fs.readFile(cleanupSentinel, "utf8")).toBe("preserve");
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
}, 30_000);

test("rejects oversized lifecycle idempotency keys before create admission", async () => {
	if (process.platform !== "linux") return;
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-key-bound-"));
	const broker = new Broker({ agentDir: path.join(root, "agent") });
	try {
		await broker.start();
		await expect(broker.handleRequest("session.create", { cwd: root }, "x".repeat(257))).resolves.toMatchObject({
			ok: false,
			error: { code: "invalid_input" },
		});
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("legacy metadata cleanup rejects mixed lifecycle and arbitrary receipt keys before mutation", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-legacy-metadata-allowlist-"));
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "legacy-allowlist";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const marker = canonicalJson({ pid: process.pid, effectMarker: "legacy", incarnation: "legacy" });
	try {
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(markerPath, marker);
		await fs.writeFile(readyPath, marker);
		const [stat, bytes] = await Promise.all([fs.stat(markerPath, { bigint: true }), fs.readFile(markerPath)]);
		const cleanup: BrokerCleanupEvidence = {
			phase: "metadata",
			sessionId,
			metadataRoot: stateRoot,
			metadataPath: markerPath,
			metadataIdentity: {
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs.toString(),
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
			plannedMetadataPath: path.join(stateRoot, "sdk", `.gjc-delete-${sessionId}.lifecycle.json`),
		};
		for (const extra of [{ lifecycleFiles: [] }, { lifecycleDeleteMetadata: true }, { arbitrary: true }]) {
			const outcome = await executeLifecycle(
				new Broker({ agentDir: path.join(root, "agent") }),
				"session.delete",
				{},
				"legacy-allowlist",
				{ ...cleanup, ...extra } as BrokerCleanupEvidence,
			);
			expect(outcome.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(await fs.readFile(markerPath, "utf8")).toBe(marker);
			expect(await fs.readFile(readyPath, "utf8")).toBe(marker);
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

async function liveLifecycleSession(root: string, agentDir: string, sessionId: string, staleMarkerFirst = false) {
	const stateRoot = path.join(root, ".gjc", "state");
	const request = {
		operation: "session.create",
		sessionId,
		cwd: root,
		stateRoot,
		effectMarker: "subprocess-proof",
		...deriveLifecycleDeadlines(Date.now(), 10_000),
	} as const;
	const child = Bun.spawn([process.execPath, "run", cliEntrypoint, "sdk", "session-host-internal"], {
		cwd: root,
		env: {
			...process.env,
			HOME: root,
			GJC_AGENT_DIR: agentDir,
			GJC_CODING_AGENT_DIR: agentDir,
			GJC_SESSION_ID: sessionId,
			GJC_STATE_ROOT: stateRoot,
			GJC_LIFECYCLE_REQUEST_ID: "subprocess-proof",
			GJC_SDK_LIFECYCLE_REQUEST: JSON.stringify(request),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	spawned.push(child);
	if (!child.pid) throw new Error("session host has no pid");
	const childIncarnation = await incarnation(child.pid);
	await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
	if (staleMarkerFirst) {
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: child.pid, effectMarker: "stale-effect", incarnation: childIncarnation }),
		);
		await Bun.sleep(25);
	}
	await fs.writeFile(
		path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
		JSON.stringify({ pid: child.pid, effectMarker: "subprocess-proof", incarnation: childIncarnation }),
	);
	try {
		const endpoint = await waitFor(async () => {
			try {
				return JSON.parse(await fs.readFile(path.join(stateRoot, "sdk", `${sessionId}.json`), "utf8")) as {
					url: string;
					token: string;
				};
			} catch {
				return undefined;
			}
		}, "session endpoint");
		return { child, endpoint };
	} catch (error) {
		if (child.exitCode === null) child.kill("SIGTERM");
		await child.exited;
		throw new Error(
			`${error instanceof Error ? error.message : String(error)}; child exit=${child.exitCode}; stdout=${await new Response(child.stdout).text()}; stderr=${await new Response(child.stderr).text()}`,
		);
	}
}

test("readiness polling avoids repeated heartbeat checkpoints and full index refreshes", async () => {
	if (process.platform !== "linux") return;
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-ready-poll-cost-"));
	const agentDir = path.join(root, "agent");
	const fixture = path.join(root, "ready-poll-cost.ts");
	const pollingStartedPath = path.join(root, "polling-started");
	const broker = new Broker({ agentDir, heartbeatTtlMs: 60_000 });
	let nowMs = 1_000;
	await fs.writeFile(
		fixture,
		`const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST ?? "{}");
const stateRoot = request.stateRoot;
const sessionId = request.sessionId;
const marker = JSON.stringify({ pid: process.pid, effectMarker: request.effectMarker, incarnation: "fixture-incarnation" });
await Bun.write(stateRoot + "/sdk/" + sessionId + ".lifecycle.json", marker);
const readyPath = stateRoot + "/sdk/" + sessionId + ".lifecycle.ready.json";
const endpointPath = stateRoot + "/sdk/" + sessionId + ".json";
await Bun.write(readyPath, marker);
await Bun.write(endpointPath, JSON.stringify({ sessionId, url: "ws://127.0.0.1:1", token: "fixture-token", pid: process.pid }));
await Bun.write(${JSON.stringify(pollingStartedPath)}, "ready");
setInterval(() => {}, 1_000_000);
`,
	);
	const heartbeatSpy = vi.spyOn(Broker.prototype, "heartbeatSessions");
	const refreshSpy = vi.spyOn(SessionIndex.prototype, "refresh");
	const pollingStarted = Promise.withResolvers<void>();
	const watcher = syncFs.watch(root, (_event, filename) => {
		if (filename?.toString() === path.basename(pollingStartedPath)) pollingStarted.resolve();
	});
	setProcessIncarnationForTest(broker, () => "fixture-incarnation");
	setLifecycleCommandResolverForTest(broker, () => ({ file: process.execPath, args: ["run", fixture] }));
	setLifecycleTimingForTest(broker, {
		now: () => nowMs,
		sleep: async ms => {
			nowMs += Math.max(ms, 1);
			await Bun.sleep(0);
		},
	});
	try {
		await broker.start();
		const responsePromise = broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: 4_000 },
			"ready-poll-cost",
		);
		await pollingStarted.promise;
		heartbeatSpy.mockClear();
		refreshSpy.mockClear();
		const response = await responsePromise;
		expect(response).toMatchObject({ ok: false });
		expect(heartbeatSpy.mock.calls.length).toBeLessThanOrEqual(1);
		expect(refreshSpy.mock.calls.length).toBeLessThanOrEqual(2);
	} finally {
		watcher.close();
		setLifecycleTimingForTest(broker, undefined);
		setLifecycleCommandResolverForTest(broker, undefined);
		setProcessIncarnationForTest(broker, undefined);
		heartbeatSpy.mockRestore();
		refreshSpy.mockRestore();
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("lifecycle child ignores a stale marker until its current effect marker replaces it", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-stale-marker-"));
	const agentDir = path.join(root, "agent");
	try {
		const { child, endpoint } = await liveLifecycleSession(root, agentDir, "stale-marker", true);
		expect(endpoint.url).toStartWith("ws://");
		child.kill("SIGTERM");
		await child.exited;
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("lifecycle host rejects a transcript replaced after strict authorization before it can be consumed", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-transcript-race-"));
	const agentDir = path.join(root, "agent");
	const session = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
	try {
		await session.ensureOnDisk();
		const sessionPath = session.getSessionFile();
		if (!sessionPath) throw new Error("Expected saved session path.");
		const inventory = SessionManager.inventorySessionsStrict(root, {
			sessionDir: SessionManager.getDefaultSessionDir(root, agentDir),
		});
		if (inventory.kind !== "complete") throw new Error("Expected strict session inventory.");
		const candidate = inventory.candidates.find(item => item.path === sessionPath);
		if (!candidate) throw new Error("Expected strict session candidate.");
		const replacementPath = `${sessionPath}.replacement`;
		await fs.writeFile(replacementPath, `${await fs.readFile(sessionPath, "utf8")}\n`, { mode: 0o600 });
		const originalCapture = SessionManager.captureTranscriptStrict;
		let replaced = false;
		const replaceAfterAuthorization: typeof SessionManager.captureTranscriptStrict = (filePath, storage) => {
			const result = originalCapture(filePath, storage);
			if (!replaced) {
				replaced = true;
				renameSync(replacementPath, sessionPath);
			}
			return result;
		};
		SessionManager.captureTranscriptStrict = replaceAfterAuthorization;
		const authorizedDigest = createHash("sha256")
			.update(await fs.readFile(sessionPath))
			.digest("hex");
		try {
			await expect(
				openLifecycleSessionManager(
					{
						operation: "session.resume",
						sessionId: candidate.id,
						cwd: root,
						stateRoot: path.join(root, ".gjc", "state"),
						sessionPath,
						...deriveLifecycleDeadlines(Date.now(), 4_000),
						sessionIdentity: {
							dev: candidate.identity.dev.toString(),
							ino: candidate.identity.ino.toString(),
							size: candidate.identity.size,
							mtimeMs: candidate.identity.mtimeMs,
							mtimeNs: candidate.identity.mtimeNs.toString(),
							sha256: authorizedDigest,
						},
					},
					root,
					agentDir,
				),
			).rejects.toThrow("Lifecycle saved session authority changed while the session host opened it.");
			expect(replaced).toBe(true);
		} finally {
			SessionManager.captureTranscriptStrict = originalCapture;
		}
	} finally {
		await session.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("lifecycle fork rejects a source replaced after capture without destination residue", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-fork-race-"));
	const agentDir = path.join(root, "agent");
	const sourceCwd = path.join(root, "source");
	const targetCwd = path.join(root, "target");
	await fs.mkdir(sourceCwd, { recursive: true });
	await fs.mkdir(targetCwd, { recursive: true });
	const source = SessionManager.create(sourceCwd, SessionManager.managedDestination(sourceCwd, agentDir));
	try {
		await source.ensureOnDisk();
		const sourcePath = source.getSessionFile();
		if (!sourcePath) throw new Error("Expected saved source session path.");
		const inventory = SessionManager.inventorySessionsStrict(sourceCwd, {
			sessionDir: SessionManager.getDefaultSessionDir(sourceCwd, agentDir),
		});
		if (inventory.kind !== "complete") throw new Error("Expected strict source session inventory.");
		const candidate = inventory.candidates.find(item => item.path === sourcePath);
		if (!candidate) throw new Error("Expected strict source session candidate.");
		const replacementPath = `${sourcePath}.replacement`;
		await fs.writeFile(replacementPath, await fs.readFile(sourcePath));
		const destinationSessionDir = SessionManager.getDefaultSessionDirReadOnly(targetCwd, agentDir);
		const originalCapture = SessionManager.captureTranscriptStrict;
		let replaced = false;
		const replaceAfterCapture: typeof SessionManager.captureTranscriptStrict = (filePath, storage) => {
			const captured = originalCapture(filePath, storage);
			if (!replaced && filePath === sourcePath && captured.kind === "captured") {
				replaced = true;
				renameSync(replacementPath, sourcePath);
			}
			return captured;
		};
		SessionManager.captureTranscriptStrict = replaceAfterCapture;
		const sourceDigest = createHash("sha256")
			.update(await fs.readFile(sourcePath))
			.digest("hex");
		try {
			await expect(
				openLifecycleSessionManager(
					{
						operation: "session.fork",
						sessionId: "fork-destination",
						cwd: targetCwd,
						stateRoot: path.join(targetCwd, ".gjc", "state"),
						...deriveLifecycleDeadlines(Date.now(), 4_000),
						sourceCwd,
						sourceSessionId: candidate.id,
						sourceSessionPath: sourcePath,
						sourceSessionIdentity: {
							dev: candidate.identity.dev.toString(),
							ino: candidate.identity.ino.toString(),
							size: candidate.identity.size,
							mtimeMs: candidate.identity.mtimeMs,
							mtimeNs: candidate.identity.mtimeNs.toString(),
							sha256: sourceDigest,
						},
					},
					targetCwd,
					agentDir,
				),
			).rejects.toThrow("Lifecycle saved session authority changed while the session host forked it.");
			expect(replaced).toBe(true);
			const initializedEntries = await fs.readdir(destinationSessionDir);
			expect(initializedEntries).toContain(".gjc-managed-session-scope.v2.json");
			expect(initializedEntries.filter(entry => entry.endsWith(".jsonl"))).toEqual([]);
		} finally {
			SessionManager.captureTranscriptStrict = originalCapture;
		}
	} finally {
		await source.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker derives and validates the exact five-timestamp lifecycle windows", () => {
	const receivedAt = 1_000_000;
	const deadlines = deriveLifecycleDeadlines(receivedAt, 4_000);
	expect(deadlines).toEqual({
		receivedAt,
		requestedReadinessTimeoutMs: 4_000,
		semanticReadyDeadlineAt: receivedAt + 2_000,
		terminationStartDeadlineAt: receivedAt + 3_000,
		lifecycleCleanupDeadlineAt: receivedAt + 4_000,
	});
	expect(hasValidLifecycleDeadlines(deadlines, receivedAt)).toBe(true);
	expect(
		hasValidLifecycleDeadlines(
			{ ...deadlines, terminationStartDeadlineAt: deadlines.terminationStartDeadlineAt - 1 },
			receivedAt,
		),
	).toBe(false);
	expect(() => deriveLifecycleDeadlines(receivedAt, 3_999)).toThrow();
	expect(() => deriveLifecycleDeadlines(Number.MAX_SAFE_INTEGER, 4_000)).toThrow("overflow");
	expect(
		hasValidLifecycleDeadlines({ ...deadlines, lifecycleCleanupDeadlineAt: Number.MAX_SAFE_INTEGER }, receivedAt),
	).toBe(false);
});

test("session host exact cutoff writes proven pre-session absence", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-exact-cutoff-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "exact-cutoff";
	const effectMarker = "exact-cutoff-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 4_000);
	const names = ["GJC_AGENT_DIR", "GJC_STATE_ROOT", "GJC_LIFECYCLE_REQUEST_ID", "GJC_SDK_LIFECYCLE_REQUEST"] as const;
	const previous = names.map(name => process.env[name]);
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify({
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		});
		await expect(
			runSessionHost({
				now: () => deadlines.semanticReadyDeadlineAt,
				sleep: async () => {},
				cwd: root,
				processIncarnation: () => "test-incarnation",
			}),
		).resolves.toBeUndefined();
		const artifact = JSON.parse(
			await fs.readFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`), "utf8"),
		) as { rollback: Record<string, unknown>; reason: string };
		expect(artifact.reason).toBe("pending");
		expect(artifact.rollback).toEqual(expectedDurableRollbackReceipt(null));
	} finally {
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("shipped session host exits promptly after publishing a cutoff receipt", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-process-cutoff-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "process-cutoff";
	const effectMarker = "process-cutoff-marker";
	const deadlines = deriveLifecycleDeadlines(Date.now() - 10_000, 4_000);
	const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
	let child: ReturnType<typeof Bun.spawn> | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		child = Bun.spawn([process.execPath, "run", cliEntrypoint, "sdk", "session-host-internal"], {
			cwd: root,
			env: {
				...process.env,
				HOME: root,
				GJC_AGENT_DIR: agentDir,
				GJC_CODING_AGENT_DIR: agentDir,
				GJC_SESSION_ID: sessionId,
				GJC_STATE_ROOT: stateRoot,
				GJC_LIFECYCLE_REQUEST_ID: effectMarker,
				GJC_SDK_LIFECYCLE_REQUEST: JSON.stringify({
					operation: "session.create",
					sessionId,
					cwd: root,
					stateRoot,
					effectMarker,
					...deadlines,
				}),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		if (!child.pid) throw new Error("session host has no pid");
		const childIncarnation = await incarnation(child.pid);
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: child.pid, effectMarker, incarnation: childIncarnation }),
		);
		await waitFor(async () => ((await Bun.file(failurePath).exists()) ? true : undefined), "cutoff receipt");
		const receiptPublishedAt = performance.now();
		const outcome = await Promise.race([
			child.exited.then(code => ({ code, latencyMs: performance.now() - receiptPublishedAt })),
			Bun.sleep(1_500).then(() => undefined),
		]);
		expect(outcome).toBeDefined();
		if (!outcome) throw new Error("Session host did not exit within 1500 ms of cutoff marker publication.");
		console.log(`process cutoff exit latency ms=${outcome.latencyMs.toFixed(1)} exit=${outcome.code}`);
		expect(outcome.code).toBe(0);
		expect(outcome.latencyMs).toBeLessThan(1_500);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback?: Record<string, unknown>;
		};
		expect(failure.rollback).toMatchObject({
			fenced: true,
			runtimeRemoved: true,
			hostStopped: true,
			brokerRegistrationReleased: true,
		});
	} finally {
		if (child && child.exitCode === null) child.kill("SIGTERM");
		if (child) await child.exited;
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);

test("session host joins and cleans a session completing after readiness cutoff", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-construction-cutoff-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "construction-cutoff";
	const effectMarker = "construction-cutoff-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let nowMs = 1_000;
	let cutoffArmed = false;
	let cutoffArmedAtConstruction = false;
	let signalCoveredAtConstruction = false;
	let sessionDisposed = false;
	let managerClosedBeforeReceipt = false;
	const deadlineSignal = Promise.withResolvers<void>();
	const disposalJoinStarted = Promise.withResolvers<void>();
	const disposalJoinRelease = Promise.withResolvers<void>();
	const initialSigtermListeners = process.listenerCount("SIGTERM");
	let sessionManager: SessionManager | undefined;
	let restoreCloseSpy: (() => void) | undefined;
	let host: Promise<void> | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const closeSpy = vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			managerClosedBeforeReceipt = true;
			expect(sessionDisposed).toBe(true);
			expect(await Bun.file(failurePath).exists()).toBe(false);
		});
		restoreCloseSpy = () => closeSpy.mockRestore();
		const lateSession = {
			dispose: async () => {
				expect(await Bun.file(failurePath).exists()).toBe(false);
				throw new SessionDisposalIncompleteError("controlled incomplete late disposal");
			},
			awaitDisposeCompletion: async () => {
				disposalJoinStarted.resolve();
				await disposalJoinRelease.promise;
				sessionDisposed = true;
			},
		} as unknown as AgentSession;
		const pendingHost = runSessionHost({
			cwd: root,
			now: () => nowMs,
			sleep: async ms => {
				if (ms <= 0) return;
				cutoffArmed = true;
				await deadlineSignal.promise;
			},
			processIncarnation: () => "test-incarnation",
			openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
			createLifecycleAgentSession: async (_options, owner) => {
				if (!owner) throw new Error("Expected lifecycle startup owner.");
				cutoffArmedAtConstruction = cutoffArmed;
				signalCoveredAtConstruction = process.listenerCount("SIGTERM") > initialSigtermListeners;
				// Inject the reporter's 734 ms overrun past the eight-second semantic cutoff.
				nowMs = deadlines.semanticReadyDeadlineAt + 734;
				deadlineSignal.resolve();
				return {
					session: lateSession,
					startDeferredMemoryBackend: async () => {},
					capability: owner.capability,
					rollback: owner.rollback,
				};
			},
		});
		host = pendingHost;
		const joinOutcome = await Promise.race([
			disposalJoinStarted.promise.then(() => "join" as const),
			pendingHost.then(
				() => "host-settled" as const,
				() => "host-settled" as const,
			),
		]);
		expect(joinOutcome).toBe("join");
		expect(sessionDisposed).toBe(false);
		expect(managerClosedBeforeReceipt).toBe(false);
		expect(await Bun.file(failurePath).exists()).toBe(false);
		disposalJoinRelease.resolve();
		await expect(host).rejects.toMatchObject({ phase: "startup", reason: "pending" });
		expect(cutoffArmedAtConstruction).toBe(true);
		expect(signalCoveredAtConstruction).toBe(true);
		expect(sessionDisposed).toBe(true);
		expect(managerClosedBeforeReceipt).toBe(true);
		const failure = JSON.parse(
			await fs.readFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`), "utf8"),
		) as { rollback: Record<string, unknown>; reason: string };
		expect(failure.reason).toBe("pending");
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
	} finally {
		disposalJoinRelease.resolve();
		await host?.catch(() => {});
		restoreCloseSpy?.();
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);

test("session host publishes SIGTERM failure without waiting for hung construction", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-hung-construction-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "hung-construction";
	const effectMarker = "hung-construction-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	const previousSigtermListeners = process.listeners("SIGTERM");
	const stageStarted = Promise.withResolvers<void>();
	const neverDeadline = Promise.withResolvers<void>();
	let releaseLateResult: (() => void) | undefined;
	let startup: Promise<void> | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify({
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		});
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		startup = runSessionHost({
			cwd: root,
			now: () => 1_000,
			sleep: async ms => {
				if (ms > 0) await neverDeadline.promise;
			},
			processIncarnation: () => "test-incarnation",
			createLifecycleAgentSession: async (_options, owner) => {
				if (!owner) throw new Error("Expected lifecycle startup owner.");
				const lateResult = Promise.withResolvers<CreateLifecycleAgentSessionResult>();
				releaseLateResult = () => {
					const result = owner.capability.result;
					lateResult.resolve({
						capability: owner.capability,
						rollback: owner.rollback,
						failure:
							result?.status === "failed"
								? result.failure
								: owner.capability.normalizeFailure("startup", "failed", "late construction fixture"),
						cleanupComplete: false,
					});
				};
				const startupSignal = process
					.listeners("SIGTERM")
					.find(listener => !previousSigtermListeners.includes(listener));
				if (!startupSignal) throw new Error("Construction has no owner-bound SIGTERM handler.");
				stageStarted.resolve();
				startupSignal.call(process, "SIGTERM");
				return await lateResult.promise;
			},
		});

		await stageStarted.promise;
		const outcome = await Promise.race([
			startup.then(
				() => ({ kind: "resolved" as const }),
				error => ({ kind: "rejected" as const, error }),
			),
			Bun.sleep(1_500).then(() => ({ kind: "timed_out" as const })),
		]);
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected") return;
		expect(outcome.error).toMatchObject({ phase: "startup", reason: "failed" });
		expect(await Bun.file(failurePath).exists()).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			message: string;
			rollback: Record<string, unknown>;
		};
		expect(failure.message).toBe("SDK lifecycle host terminated.");
		expect(failure.rollback).toEqual({
			endpointGeneration: null,
			fenced: false,
			runtimeRemoved: false,
			hostStopped: false,
			brokerRegistrationReleased: false,
		});
	} finally {
		releaseLateResult?.();
		await startup?.catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);

test("session host publishes SIGTERM failure without waiting for hung readiness publication", async () => {
	const fixture = await createSessionHostFixture("hung-readiness", "hung-readiness-marker");
	const { root, sessionId, effectMarker, failurePath, readyPath } = fixture;
	const previousSigtermListeners = process.listeners("SIGTERM");
	const readinessStarted = Promise.withResolvers<void>();
	const releaseLateReadiness = Promise.withResolvers<void>();
	let readinessMarkerRevoked = false;
	let startup: Promise<void> | undefined;
	try {
		startup = runSessionHost({
			cwd: root,
			now: () => 1_000,
			sleep: async () => await new Promise<void>(() => {}),
			processIncarnation: () => "test-incarnation",
			applyStartupModelProfiles: async () => {},
			createLifecycleAgentSession: async (options, owner) => {
				if (!owner) throw new Error("Expected lifecycle startup owner.");
				const openedSessionManager = options?.sessionManager;
				if (!openedSessionManager) throw new Error("Expected an opened lifecycle session manager.");
				const sessionManager = {
					getSessionId: () => sessionId,
					ensureOnDisk: async () => await openedSessionManager.ensureOnDisk(),
					getSessionFile: () => openedSessionManager.getSessionFile(),
				} as unknown as SessionManager;
				const session = {
					sessionManager,
					settings: {},
					modelRegistry: {},
					registerToolSessionTransitionCleanup: (_cleanup: () => Promise<void>) => {},
					dispose: async () => await openedSessionManager.close(),
					awaitDisposeCompletion: async () => {},
				} as unknown as AgentSession;
				owner.capability.settleStarted();
				return {
					session,
					capability: owner.capability,
					rollback: owner.rollback,
					startDeferredMemoryBackend: async () => {},
				};
			},
			writeSessionLifecycleReady: async (_root, _id, _effectMarker, canPublish, onPublishing, onPublished) => {
				if (!canPublish) throw new Error("Readiness publication has no owner-bound cutoff guard.");
				if (!onPublishing) throw new Error("Readiness publication has no revocation callback.");
				await fs.writeFile(readyPath, JSON.stringify({ pid: process.pid, effectMarker }));
				readinessStarted.resolve();
				const startupSignal = process
					.listeners("SIGTERM")
					.find(listener => !previousSigtermListeners.includes(listener));
				if (!startupSignal) throw new Error("Readiness publication has no owner-bound SIGTERM handler.");
				startupSignal.call(process, "SIGTERM");
				onPublishing(async () => {
					await fs.rm(readyPath, { force: true });
					readinessMarkerRevoked = !(await Bun.file(readyPath).exists());
					return readinessMarkerRevoked;
				});
				await releaseLateReadiness.promise;
				if (!canPublish()) throw new Error("Lifecycle readiness cutoff passed before publication.");
				onPublished?.();
			},
		});

		const reachedReadiness = await Promise.race([
			readinessStarted.promise.then(() => true),
			startup.then(
				() => false,
				() => false,
			),
			Bun.sleep(1_500).then(() => false),
		]);
		expect(reachedReadiness).toBe(true);
		const outcome = await Promise.race([
			startup.then(
				() => ({ kind: "resolved" as const }),
				error => ({ kind: "rejected" as const, error }),
			),
			Bun.sleep(1_500).then(() => ({ kind: "timed_out" as const })),
		]);
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected") return;
		expect(outcome.error).toMatchObject({ phase: "startup", reason: "failed" });
		expect(readinessMarkerRevoked).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
		};
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
		await expect(fs.stat(readyPath)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		releaseLateReadiness.resolve();
		await startup?.catch(() => {});
		await fixture.restore();
	}
}, 10_000);

/** A minimal lifecycle session over the host's opened session manager. */
function startupCommitHostSession(sessionId: string, openedSessionManager: SessionManager | undefined): AgentSession {
	if (!openedSessionManager) throw new Error("Expected an opened lifecycle session manager.");
	const sessionManager = {
		getSessionId: () => sessionId,
		ensureOnDisk: async () => await openedSessionManager.ensureOnDisk(),
		getSessionFile: () => openedSessionManager.getSessionFile(),
	} as unknown as SessionManager;
	return {
		sessionManager,
		settings: {},
		modelRegistry: {},
		registerToolSessionTransitionCleanup: (_cleanup: () => Promise<void>) => {},
		dispose: async () => await openedSessionManager.close(),
		awaitDisposeCompletion: async () => {},
	} as unknown as AgentSession;
}

for (const race of ["post-publication check", "post-stage check"] as const) {
	test(`session host never publishes its startup commit when it loses the cutoff race after readiness was visible (${race})`, async () => {
		const fixture = await createSessionHostFixture(`commit-cutoff-${race.split(" ")[0]}`, "commit-cutoff-marker");
		const { root, sessionId, failurePath, readyPath } = fixture;
		const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
		let nowMs = 1_000;
		const commits: string[] = [];
		let readyVisible = false;
		let startup: Promise<void> | undefined;
		try {
			startup = runSessionHost({
				cwd: root,
				now: () => nowMs,
				sleep: async () => await new Promise<void>(() => {}),
				processIncarnation: () => "test-incarnation",
				applyStartupModelProfiles: async () => {},
				createLifecycleAgentSession: async (options, owner) => {
					if (!owner) throw new Error("Expected lifecycle startup owner.");
					const session = startupCommitHostSession(sessionId, options?.sessionManager);
					owner.capability.settleStarted();
					return {
						session,
						capability: owner.capability,
						rollback: owner.rollback,
						startDeferredMemoryBackend: async () => {},
					};
				},
				writeSessionLifecycleReady: async (_root, _id, effectMarker, canPublish, onPublishing, onPublished) => {
					if (!canPublish) throw new Error("Readiness publication has no owner-bound cutoff guard.");
					await fs.writeFile(readyPath, JSON.stringify({ pid: process.pid, effectMarker }));
					readyVisible = true;
					onPublishing?.(async () => {
						await fs.rm(readyPath, { force: true });
						return true;
					});
					// The host stalls with readiness visible until past its deadline.
					nowMs = deadlines.semanticReadyDeadlineAt + 1;
					if (race === "post-publication check" && !canPublish())
						throw new Error("Lifecycle readiness cutoff passed during publication.");
					onPublished?.();
				},
				writeSessionLifecycleStartupCommit: async (_root, _id, effectMarker) => {
					commits.push(effectMarker);
				},
			});
			const outcome = await Promise.race([
				startup.then(
					() => ({ kind: "resolved" as const }),
					error => ({ kind: "rejected" as const, error }),
				),
				Bun.sleep(3_000).then(() => ({ kind: "timed_out" as const })),
			]);
			expect(readyVisible).toBe(true);
			expect(outcome.kind).toBe("rejected");
			if (outcome.kind !== "rejected") return;
			expect(outcome.error).toMatchObject({ phase: "startup", reason: "pending" });
			expect(commits).toEqual([]);
			expect(await Bun.file(failurePath).exists()).toBe(true);
			await expect(fs.stat(readyPath)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await startup?.catch(() => {});
			await fixture.restore();
		}
	}, 10_000);
}

test("session host publishes its startup commit only after startup completed", async () => {
	const fixture = await createSessionHostFixture("commit-after-startup", "commit-after-startup-marker");
	const { root, sessionId, effectMarker, failurePath } = fixture;
	const stateRoot = path.join(root, ".gjc", "state");
	const previousSigtermListeners = process.listeners("SIGTERM");
	const originalSleep = Bun.sleep.bind(Bun);
	// The post-startup watchers poll every 15 s or more; stop the host there.
	const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(async (ms: number | Date) => {
		const delay = typeof ms === "number" ? ms : ms.getTime() - Date.now();
		if (delay >= 15_000) throw new Error("stop-watchers");
		return originalSleep(ms);
	});
	const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		throw new Error(`process.exit:${code ?? ""}`);
	}) as typeof process.exit);
	let startupSignalArmedAtCommit: boolean | undefined;
	let startup: Promise<void> | undefined;
	try {
		startup = runSessionHost({
			cwd: root,
			now: () => 1_000,
			sleep: async () => await new Promise<void>(() => {}),
			processIncarnation: () => "test-incarnation",
			applyStartupModelProfiles: async () => {},
			createLifecycleAgentSession: async (options, owner) => {
				if (!owner) throw new Error("Expected lifecycle startup owner.");
				const session = startupCommitHostSession(sessionId, options?.sessionManager);
				owner.capability.settleStarted();
				return {
					session,
					capability: owner.capability,
					rollback: owner.rollback,
					startDeferredMemoryBackend: async () => {},
				};
			},
			writeSessionLifecycleReady: async (_root, _id, _effectMarker, canPublish, onPublishing, onPublished) => {
				if (canPublish && !canPublish()) throw new Error("cannot-publish");
				onPublishing?.(async () => true);
				onPublished?.();
			},
			writeSessionLifecycleStartupCommit: async (commitRoot, id, marker) => {
				// Startup rollback is armed through the owner-bound SIGTERM handler;
				// it must already be gone when the commit is written.
				startupSignalArmedAtCommit = process
					.listeners("SIGTERM")
					.some(listener => !previousSigtermListeners.includes(listener));
				await writeSessionLifecycleStartupCommit(commitRoot, id, marker);
			},
		});
		const outcome = await startup.then(
			() => ({ error: undefined as unknown }),
			(error: unknown) => ({ error }),
		);
		expect((outcome.error as Error).message).toBe("stop-watchers");
		expect(startupSignalArmedAtCommit).toBe(false);
		const incarnation = processIncarnation(process.pid);
		if (!incarnation) throw new Error("test process incarnation is unavailable");
		expect(
			hasSessionLifecycleStartupCommit(stateRoot, sessionId, { pid: process.pid, incarnation, effectMarker }),
		).toBe(true);
		expect(await Bun.file(failurePath).exists()).toBe(false);
		expect(exitSpy).not.toHaveBeenCalled();
	} finally {
		sleepSpy.mockRestore();
		exitSpy.mockRestore();
		await startup?.catch(() => {});
		await fixture.restore();
	}
}, 10_000);

test("session host publishes SIGTERM failure without waiting for hung MCP configuration write", async () => {
	const fixture = await createSessionHostFixture("hung-mcp-config", "hung-mcp-config-marker", [
		{ type: "stdio", name: "fixture", command: process.execPath, args: [] },
	]);
	const { root, failurePath, readyPath } = fixture;
	const previousSigtermListeners = process.listeners("SIGTERM");
	const configWriteStarted = Promise.withResolvers<void>();
	const releaseLateConfigWrite = Promise.withResolvers<void>();
	let configDirectory: string | undefined;
	let startup: Promise<void> | undefined;
	try {
		startup = runSessionHost({
			cwd: root,
			now: () => 1_000,
			sleep: async () => await new Promise<void>(() => {}),
			processIncarnation: () => "test-incarnation",
			writeMcpConfig: async filePath => {
				configDirectory = path.dirname(filePath);
				configWriteStarted.resolve();
				const startupSignal = process
					.listeners("SIGTERM")
					.find(listener => !previousSigtermListeners.includes(listener));
				if (!startupSignal) throw new Error("MCP configuration write has no owner-bound SIGTERM handler.");
				startupSignal.call(process, "SIGTERM");
				await releaseLateConfigWrite.promise;
				return 0;
			},
		});

		const reachedConfigWrite = await Promise.race([
			configWriteStarted.promise.then(() => true),
			startup.then(
				() => false,
				() => false,
			),
			Bun.sleep(1_500).then(() => false),
		]);
		expect(reachedConfigWrite).toBe(true);
		const outcome = await Promise.race([
			startup.then(
				() => ({ kind: "resolved" as const }),
				error => ({ kind: "rejected" as const, error }),
			),
			Bun.sleep(1_500).then(() => ({ kind: "timed_out" as const })),
		]);
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected") return;
		expect(outcome.error).toMatchObject({ phase: "startup", reason: "failed" });
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
		};
		expect(failure.rollback).toEqual({
			endpointGeneration: null,
			fenced: false,
			runtimeRemoved: false,
			hostStopped: false,
			brokerRegistrationReleased: false,
		});
		await expect(fs.stat(readyPath)).rejects.toMatchObject({ code: "ENOENT" });
		if (!configDirectory) throw new Error("MCP configuration directory was not observed.");
		await expect(fs.stat(configDirectory)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		releaseLateConfigWrite.resolve();
		await startup?.catch(() => {});
		await fixture.restore();
	}
}, 10_000);

test.each([
	"success",
	"failure",
] as const)("session host leaves a timed-out MCP cleanup running and handles its eventual %s", async outcome => {
	const fixture = await createSessionHostFixture(`slow-mcp-${outcome}`, `slow-mcp-${outcome}-marker`, [
		{ type: "stdio", name: "fixture", command: process.execPath, args: [] },
	]);
	const manager = SessionManager.inMemory(fixture.root);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const originalLstat = fs.lstat.bind(fs);
	let directory: string | undefined;
	let host: Promise<void> | undefined;
	let attempts = 0;
	const warn = vi.spyOn(logger, "warn");
	const lstat = vi.spyOn(fs, "lstat").mockImplementation((async (target: unknown, options: unknown) => {
		if (typeof target === "string" && target === directory) {
			attempts++;
			started.resolve();
			await release.promise;
			if (outcome === "failure") throw new Error("controlled late cleanup failure");
		}
		return await originalLstat(target as string, options as { bigint: true });
	}) as typeof fs.lstat);
	try {
		const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST!) as SessionLifecycleLaunchRequest;
		const parsed = await lifecycleArgs(request, fixture.root, process.env.GJC_AGENT_DIR!);
		host = runSessionHost({
			cwd: fixture.root,
			now: () => 1_000,
			sleep: async () => await new Promise<void>(() => {}),
			processIncarnation: () => "test-incarnation",
			openLifecycleSessionManager: async () => ({ parsed, sessionManager: manager }),
			createLifecycleAgentSession: async (options, owner) => {
				if (!owner || !options?.mcpConfigPath) throw new Error("Expected owned MCP config.");
				directory = path.dirname(options.mcpConfigPath);
				return {
					capability: owner.capability,
					rollback: owner.rollback,
					failure: owner.capability.normalizeFailure("registration", "failed", "controlled startup failure"),
					cleanupComplete: true,
				};
			},
		});
		const settled = host.then(
			() => undefined,
			error => error,
		);
		await started.promise;
		const failure = await Promise.race([settled, Bun.sleep(1_500).then(() => "timed out")]);
		expect(failure).toMatchObject({ message: "controlled startup failure" });
		expect((await originalLstat(directory!)).isDirectory()).toBe(true);
		expect(attempts).toBe(1);
		expect(warn.mock.calls.some(call => String(call[0]).includes("continuing in the background"))).toBe(true);
		const receipt = JSON.parse(await fs.readFile(fixture.failurePath, "utf8"));
		expect(receipt.message).toBe("controlled startup failure");
		expect(receipt.rollback.fenced).toBe(false);
		release.resolve();
		if (outcome === "success") {
			await waitFor(async () => ((await Bun.file(directory!).exists()) ? undefined : true), "deferred MCP cleanup");
		} else {
			await waitFor(
				async () => (warn.mock.calls.some(call => String(call[0]).includes("cleanup failed")) ? true : undefined),
				"late MCP failure warning",
			);
			expect((await originalLstat(directory!)).isDirectory()).toBe(true);
		}
	} finally {
		release.resolve();
		await host?.catch(() => {});
		lstat.mockRestore();
		warn.mockRestore();
		await manager.close().catch(() => {});
		if (directory) await fs.rm(directory, { recursive: true, force: true });
		await fixture.restore();
	}
}, 10_000);

test("session host disposes a constructed session and publishes an MCP authority failure", async () => {
	const fixture = await createSessionHostFixture("mcp-authority-failure", "mcp-authority-failure-marker", [
		{ type: "stdio", name: "fixture", command: process.execPath, args: [] },
	]);
	const manager = SessionManager.inMemory(fixture.root);
	let directory: string | undefined;
	let disposed = false;
	const originalRemove = native.exactRemoveDirectoryTree.bind(native);
	const remove = vi
		.spyOn(native, "exactRemoveDirectoryTree")
		.mockImplementation((target, snapshot, parent, detachOnly) => {
			if (target === directory) return { ok: false, code: "controlled_authority_failure" };
			return originalRemove(target, snapshot, parent, detachOnly);
		});
	try {
		const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST!) as SessionLifecycleLaunchRequest;
		const parsed = await lifecycleArgs(request, fixture.root, process.env.GJC_AGENT_DIR!);
		await expect(
			runSessionHost({
				cwd: fixture.root,
				now: () => 1_000,
				sleep: async () => await new Promise<void>(() => {}),
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager: manager }),
				createLifecycleAgentSession: async (options, owner) => {
					if (!owner || !options?.mcpConfigPath) throw new Error("Expected owned MCP config.");
					directory = path.dirname(options.mcpConfigPath);
					return {
						session: {
							dispose: async () => {
								disposed = true;
							},
						} as unknown as AgentSession,
						capability: owner.capability,
						rollback: owner.rollback,
						startDeferredMemoryBackend: async () => {},
					};
				},
			}),
		).rejects.toThrow("controlled_authority_failure");
		expect(disposed).toBe(true);
		const receipt = JSON.parse(await fs.readFile(fixture.failurePath, "utf8"));
		expect(receipt.message).toContain("controlled_authority_failure");
		expect(receipt.rollback.fenced).toBe(false);
	} finally {
		remove.mockRestore();
		await manager.close().catch(() => {});
		if (directory) await fs.rm(directory, { recursive: true, force: true });
		await fixture.restore();
	}
}, 10_000);

test("session host proceeds to the next startup stage while MCP cleanup is still pending", async () => {
	const fixture = await createSessionHostFixture("slow-mcp-proceed", "slow-mcp-proceed-marker", [
		{ type: "stdio", name: "fixture", command: process.execPath, args: [] },
	]);
	const manager = SessionManager.inMemory(fixture.root);
	const release = Promise.withResolvers<void>();
	const originalLstat = fs.lstat.bind(fs);
	let directory: string | undefined;
	let disposed = false;
	const lstat = vi.spyOn(fs, "lstat").mockImplementation((async (target: unknown, options: unknown) => {
		if (typeof target === "string" && target === directory) await release.promise;
		return await originalLstat(target as string, options as { bigint: true });
	}) as typeof fs.lstat);
	try {
		const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST!) as SessionLifecycleLaunchRequest;
		const parsed = await lifecycleArgs(request, fixture.root, process.env.GJC_AGENT_DIR!);
		await expect(
			runSessionHost({
				cwd: fixture.root,
				now: () => 1_000,
				sleep: async () => await new Promise<void>(() => {}),
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager: manager }),
				createLifecycleAgentSession: async (options, owner) => {
					if (!owner || !options?.mcpConfigPath) throw new Error("Expected owned MCP config.");
					directory = path.dirname(options.mcpConfigPath);
					return {
						session: {
							registerToolSessionTransitionCleanup: () => {},
							dispose: async () => {
								disposed = true;
							},
						} as unknown as AgentSession,
						capability: owner.capability,
						rollback: owner.rollback,
						startDeferredMemoryBackend: async () => {},
					};
				},
				applyStartupModelProfiles: async () => {
					throw new Error("reached next startup stage");
				},
			}),
		).rejects.toThrow("reached next startup stage");
		expect(disposed).toBe(true);
		expect((await originalLstat(directory!)).isDirectory()).toBe(true);
		const receipt = JSON.parse(await fs.readFile(fixture.failurePath, "utf8"));
		expect(receipt.message).toBe("reached next startup stage");
		release.resolve();
		await waitFor(async () => ((await Bun.file(directory!).exists()) ? undefined : true), "deferred MCP cleanup");
	} finally {
		release.resolve();
		lstat.mockRestore();
		await manager.close().catch(() => {});
		if (directory) await fs.rm(directory, { recursive: true, force: true });
		await fixture.restore();
	}
}, 10_000);

test("private session-host CLI catches startup errors without an uncaught exception", async () => {
	const child = Bun.spawn([process.execPath, cliEntrypoint, "sdk", "session-host-internal"], {
		env: { ...process.env, GJC_SDK_LIFECYCLE_REQUEST: "invalid" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	expect(exitCode).toBe(1);
	expect(stderr).toContain("SDK session host failed.");
	expect(stderr).not.toContain("Uncaught Exception");
	expect(stderr).not.toContain("unhandled rejection");
}, 15_000);

test("session host preserves pre-session absence when theme initialization is interrupted", async () => {
	const fixture = await createSessionHostFixture("theme-interruption", "theme-interruption-marker");
	const { root, failurePath, readyPath } = fixture;
	const previousSigtermListeners = process.listeners("SIGTERM");
	const themeStarted = Promise.withResolvers<void>();
	const releaseLateTheme = Promise.withResolvers<void>();
	const neverDeadline = Promise.withResolvers<void>();
	let startup: Promise<void> | undefined;
	try {
		startup = runSessionHost({
			cwd: root,
			now: () => 1_000,
			sleep: async () => await neverDeadline.promise,
			processIncarnation: () => "test-incarnation",
			initTheme: async () => {
				themeStarted.resolve();
				const startupSignal = process
					.listeners("SIGTERM")
					.find(listener => !previousSigtermListeners.includes(listener));
				if (!startupSignal) throw new Error("Theme initialization has no owner-bound SIGTERM handler.");
				startupSignal.call(process, "SIGTERM");
				await releaseLateTheme.promise;
			},
		});

		const reachedTheme = await Promise.race([
			themeStarted.promise.then(() => true),
			startup.then(
				() => false,
				() => false,
			),
			Bun.sleep(1_500).then(() => false),
		]);
		expect(reachedTheme).toBe(true);
		const outcome = await Promise.race([
			startup.then(
				() => ({ kind: "resolved" as const }),
				error => ({ kind: "rejected" as const, error }),
			),
			Bun.sleep(1_500).then(() => ({ kind: "timed_out" as const })),
		]);
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected") return;
		expect(outcome.error).toMatchObject({ phase: "startup", reason: "failed" });
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
		};
		expect(failure.rollback).toEqual({
			endpointGeneration: null,
			fenced: true,
			runtimeRemoved: true,
			hostStopped: true,
			brokerRegistrationReleased: true,
		});
		await expect(fs.stat(readyPath)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		releaseLateTheme.resolve();
		await startup?.catch(() => {});
		await fixture.restore();
	}
}, 10_000);

test("session host keeps startup signal ownership until rollback disposal and receipt finish", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-rollback-signal-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "rollback-signal";
	const effectMarker = "rollback-signal-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	const disposeStarted = Promise.withResolvers<void>();
	const disposeRelease = Promise.withResolvers<void>();
	const priorSigtermListeners = process.listeners("SIGTERM");
	let sessionManager: SessionManager | undefined;
	let host: Promise<void> | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const session = {
			settings: undefined,
			modelRegistry: undefined,
			sessionManager,
			registerToolSessionTransitionCleanup: () => {},
			dispose: async () => {
				disposeStarted.resolve();
				expect(await Bun.file(failurePath).exists()).toBe(false);
				await disposeRelease.promise;
				await sessionManager?.close();
			},
			awaitDisposeCompletion: async () => {},
		} as unknown as AgentSession;
		host = runSessionHost({
			cwd: root,
			now: () => 1_000,
			sleep: async ms => {
				if (ms > 0) await new Promise<void>(() => {});
			},
			processIncarnation: () => "test-incarnation",
			openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
			createLifecycleAgentSession: async (_options, owner) => {
				if (!owner) throw new Error("Expected lifecycle startup owner.");
				owner.capability.settleStarted();
				return {
					session,
					capability: owner.capability,
					rollback: owner.rollback,
					startDeferredMemoryBackend: async () => {},
				};
			},
			applyStartupModelProfiles: async () => {
				throw new Error("controlled model profile startup failure");
			},
		});
		await disposeStarted.promise;
		const startupSignal = process.listeners("SIGTERM").find(listener => !priorSigtermListeners.includes(listener));
		expect(startupSignal).toBeDefined();
		startupSignal?.call(process, "SIGTERM");
		disposeRelease.resolve();
		await expect(host).rejects.toThrow("controlled model profile startup failure");
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
		};
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
		expect(process.listeners("SIGTERM")).not.toContain(startupSignal);
	} finally {
		disposeRelease.resolve();
		await host?.catch(() => {});
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("profile-stage cutoff joins late work before session rollback evidence", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-profile-join-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "profile-stage-join";
	const effectMarker = "profile-stage-join-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let nowMs = 1_000;
	let sessionDisposeStarted = false;
	let managerClosed = false;
	const cutoff = Promise.withResolvers<void>();
	const cutoffArmed = Promise.withResolvers<void>();
	const profileStarted = Promise.withResolvers<void>();
	const profileRelease = Promise.withResolvers<void>();
	const disposalRelease = Promise.withResolvers<void>();
	const sessionDisposeEntered = Promise.withResolvers<void>();
	let sessionManager: SessionManager | undefined;
	let host: Promise<void> | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const session = {
			settings: undefined,
			modelRegistry: undefined,
			sessionManager,
			registerToolSessionTransitionCleanup: () => {},
			dispose: async () => {
				sessionDisposeStarted = true;
				sessionDisposeEntered.resolve();
				expect(await Bun.file(failurePath).exists()).toBe(false);
				await disposalRelease.promise;
				await sessionManager?.close();
				managerClosed = true;
			},
			awaitDisposeCompletion: async () => {},
		} as unknown as AgentSession;
		host = runSessionHost({
			cwd: root,
			now: () => nowMs,
			sleep: async ms => {
				if (ms > 0) {
					cutoffArmed.resolve();
					await cutoff.promise;
				}
			},
			processIncarnation: () => "test-incarnation",
			openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
			createLifecycleAgentSession: async (_options, owner) => {
				if (!owner) throw new Error("Expected lifecycle startup owner.");
				owner.capability.settleStarted();
				return {
					session,
					capability: owner.capability,
					rollback: owner.rollback,
					startDeferredMemoryBackend: async () => {},
				};
			},
			applyStartupModelProfiles: async () => {
				profileStarted.resolve();
				await profileRelease.promise;
			},
		});
		await cutoffArmed.promise;
		await profileStarted.promise;
		nowMs = deadlines.semanticReadyDeadlineAt + 1;
		cutoff.resolve();
		for (let turn = 0; turn < 8; turn++) await Promise.resolve();
		expect(sessionDisposeStarted).toBe(false);
		expect(await Bun.file(failurePath).exists()).toBe(false);
		profileRelease.resolve();
		await sessionDisposeEntered.promise;
		expect(sessionDisposeStarted).toBe(true);
		expect(await Bun.file(failurePath).exists()).toBe(false);
		disposalRelease.resolve();
		await expect(host).rejects.toMatchObject({ phase: "startup", reason: "pending" });
		expect(managerClosed).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
		};
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
	} finally {
		cutoff.resolve();
		profileRelease.resolve();
		disposalRelease.resolve();
		await host?.catch(() => {});
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("extension-stage cutoff joins initialization before rollback evidence", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-extension-join-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "extension-stage-join";
	const effectMarker = "extension-stage-join-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let nowMs = 1_000;
	let sessionDisposeStarted = false;
	let managerClosed = false;
	const cutoff = Promise.withResolvers<void>();
	const cutoffArmed = Promise.withResolvers<void>();
	const extensionStarted = Promise.withResolvers<void>();
	const extensionRelease = Promise.withResolvers<void>();
	const disposalRelease = Promise.withResolvers<void>();
	const sessionDisposeEntered = Promise.withResolvers<void>();
	let sessionManager: SessionManager | undefined;
	let host: Promise<void> | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const session = {
			settings: undefined,
			modelRegistry: undefined,
			sessionManager,
			registerToolSessionTransitionCleanup: () => {},
			dispose: async () => {
				sessionDisposeStarted = true;
				sessionDisposeEntered.resolve();
				expect(await Bun.file(failurePath).exists()).toBe(false);
				await disposalRelease.promise;
				await sessionManager?.close();
				managerClosed = true;
			},
			awaitDisposeCompletion: async () => {},
		} as unknown as AgentSession;
		host = runSessionHost({
			cwd: root,
			now: () => nowMs,
			sleep: async ms => {
				if (ms > 0) {
					cutoffArmed.resolve();
					await cutoff.promise;
				}
			},
			processIncarnation: () => "test-incarnation",
			openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
			createLifecycleAgentSession: async (_options, owner) => {
				if (!owner) throw new Error("Expected lifecycle startup owner.");
				owner.capability.settleStarted();
				return {
					session,
					capability: owner.capability,
					rollback: owner.rollback,
					startDeferredMemoryBackend: async () => {},
				};
			},
			applyStartupModelProfiles: async () => {},
			initializeLifecycleExtensions: async () => {
				extensionStarted.resolve();
				await extensionRelease.promise;
			},
		});
		await cutoffArmed.promise;
		await extensionStarted.promise;
		nowMs = deadlines.semanticReadyDeadlineAt + 1;
		cutoff.resolve();
		for (let turn = 0; turn < 8; turn++) await Promise.resolve();
		expect(sessionDisposeStarted).toBe(false);
		expect(await Bun.file(failurePath).exists()).toBe(false);
		extensionRelease.resolve();
		await sessionDisposeEntered.promise;
		expect(sessionDisposeStarted).toBe(true);
		expect(await Bun.file(failurePath).exists()).toBe(false);
		disposalRelease.resolve();
		await expect(host).rejects.toMatchObject({ phase: "startup", reason: "pending" });
		expect(managerClosed).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
		};
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
	} finally {
		cutoff.resolve();
		extensionRelease.resolve();
		disposalRelease.resolve();
		await host?.catch(() => {});
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host closes a late manager before writing rollback evidence", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-late-manager-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "late-manager";
	const effectMarker = "late-manager-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let nowMs = 1_000;
	let managerClosedBeforeReceipt = false;
	const deadlineSignal = Promise.withResolvers<void>();
	const openStarted = Promise.withResolvers<void>();
	const lateOpen = Promise.withResolvers<{ parsed: ParsedArgs; sessionManager: SessionManager }>();
	let sessionManager: SessionManager | undefined;
	let restoreCloseSpy: (() => void) | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const closeManager = sessionManager.close.bind(sessionManager);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const closeSpy = vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			expect(await Bun.file(failurePath).exists()).toBe(false);
			await closeManager();
			managerClosedBeforeReceipt = true;
		});
		restoreCloseSpy = () => closeSpy.mockRestore();
		const host = runSessionHost({
			cwd: root,
			now: () => nowMs,
			sleep: async ms => {
				if (ms > 0) await deadlineSignal.promise;
			},
			processIncarnation: () => "test-incarnation",
			openLifecycleSessionManager: async () => {
				openStarted.resolve();
				return await lateOpen.promise;
			},
		});
		await openStarted.promise;
		nowMs = deadlines.semanticReadyDeadlineAt + 1;
		deadlineSignal.resolve();
		lateOpen.resolve({ parsed, sessionManager });
		await expect(host).rejects.toMatchObject({ phase: "startup", reason: "pending" });
		expect(managerClosedBeforeReceipt).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
			reason: string;
		};
		expect(failure.reason).toBe("pending");
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
	} finally {
		restoreCloseSpy?.();
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host keeps absence unproven when manager or MCP cleanup fails", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-manager-cleanup-failure-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "manager-cleanup-failure";
	const effectMarker = "manager-cleanup-failure-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let sessionManager: SessionManager | undefined;
	let mcpDirectory: string | undefined;
	let managerCloseAttempted = false;
	let restoreCloseSpy: (() => void) | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			mcpServers: [
				{
					type: "http",
					name: "fixture",
					url: "https://example.invalid/mcp",
					headers: { authorization: "fixture" },
				},
			],
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const closeSpy = vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			managerCloseAttempted = true;
			expect(mcpDirectory).toBeDefined();
			expect(await Bun.file(mcpDirectory!).exists()).toBe(false);
			if (process.platform === "win32")
				await expect(fs.stat(`${mcpDirectory}.removing`)).rejects.toMatchObject({ code: "ENOENT" });
			else expect(await fs.readFile(`${mcpDirectory}.removing/mcp.json`)).toEqual(Buffer.alloc(0));
			expect(await Bun.file(failurePath).exists()).toBe(false);
			throw new Error("controlled manager close failure");
		});
		restoreCloseSpy = () => closeSpy.mockRestore();
		await expect(
			runSessionHost({
				cwd: root,
				now: () => 1_000,
				sleep: async ms => {
					if (ms > 0) await new Promise<void>(() => {});
				},
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
				createLifecycleAgentSession: async (options, owner) => {
					if (!owner) throw new Error("Expected lifecycle startup owner.");
					if (!options?.mcpConfigPath) throw new Error("Expected temporary MCP config.");
					mcpDirectory = path.dirname(options.mcpConfigPath);
					expect(await Bun.file(options.mcpConfigPath).exists()).toBe(true);
					const parent = await fs.lstat(path.dirname(mcpDirectory), { bigint: true }).then(stat => ({
						dev: stat.dev,
						ino: stat.ino,
					}));
					const snapshot = native.snapshotDirectoryTree(mcpDirectory);
					if (!snapshot.ok || !snapshot.snapshot) throw new Error("Expected an owned MCP directory snapshot.");
					const detached = native.exactRemoveDirectoryTree(mcpDirectory, snapshot.snapshot, parent, true);
					expect(detached).toMatchObject({ ok: true, detachedPath: `${mcpDirectory}.removing` });
					expect(await fs.readFile(`${mcpDirectory}.removing/mcp.json`, "utf8")).toContain('"fixture"');
					return {
						capability: owner.capability,
						rollback: owner.rollback,
						failure: owner.capability.normalizeFailure(
							"registration",
							"failed",
							"controlled construction failure",
						),
						cleanupComplete: true,
					};
				},
			}),
		).rejects.toMatchObject({ phase: "registration", reason: "failed" });
		expect(managerCloseAttempted).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
			reason: string;
		};
		expect(failure.reason).toBe("failed");
		expect(failure.rollback).toEqual({
			endpointGeneration: null,
			fenced: false,
			runtimeRemoved: false,
			hostStopped: false,
			brokerRegistrationReleased: false,
		});
	} finally {
		restoreCloseSpy?.();
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host retries MCP cleanup while retaining exact directory authority", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-mcp-cleanup-retry-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "mcp-cleanup-retry";
	const effectMarker = "mcp-cleanup-retry-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let sessionManager: SessionManager | undefined;
	let mcpDirectory: string | undefined;
	let cleanupAttempts = 0;
	let restoreRemoveSpy: (() => void) | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			mcpServers: [{ type: "http", name: "fixture", url: "https://example.invalid/mcp" }],
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const originalExactRemove = native.exactRemoveDirectoryTree.bind(native);
		const removeSpy = vi
			.spyOn(native, "exactRemoveDirectoryTree")
			.mockImplementation((target, snapshot, parent, detachOnly) => {
				if (mcpDirectory !== undefined && path.resolve(target) === path.resolve(mcpDirectory)) {
					cleanupAttempts++;
					if (cleanupAttempts === 1) return { ok: false, code: "controlled transient MCP tree removal" };
				}
				return originalExactRemove(target, snapshot, parent, detachOnly);
			});
		restoreRemoveSpy = () => removeSpy.mockRestore();
		await expect(
			runSessionHost({
				cwd: root,
				now: () => 1_000,
				sleep: async ms => {
					if (ms > 0) await new Promise<void>(() => {});
				},
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
				createLifecycleAgentSession: async (_options, owner) => {
					if (!owner) throw new Error("Expected lifecycle startup owner.");
					if (!_options?.mcpConfigPath) throw new Error("Expected temporary MCP config.");
					mcpDirectory = path.dirname(_options.mcpConfigPath);
					return {
						capability: owner.capability,
						rollback: owner.rollback,
						failure: owner.capability.normalizeFailure(
							"registration",
							"failed",
							"controlled startup failure after MCP config write",
						),
						cleanupComplete: true,
					};
				},
			}),
		).rejects.toThrow("controlled transient MCP tree removal");

		expect(cleanupAttempts).toBeGreaterThan(1);
		expect(mcpDirectory).toBeDefined();
		await expect(fs.stat(mcpDirectory!)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		restoreRemoveSpy?.();
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);

test("session host keeps rollback unproven when MCP data moves beyond its exact replay path", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-mcp-retained-authority-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "mcp-retained-authority";
	const effectMarker = "mcp-retained-authority-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let sessionManager: SessionManager | undefined;
	let movedDirectory: string | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			mcpServers: [
				{
					type: "http",
					name: "fixture",
					url: "https://example.invalid/mcp",
					headers: { authorization: "fixture" },
				},
			],
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		await expect(
			runSessionHost({
				cwd: root,
				now: () => 1_000,
				sleep: async ms => {
					if (ms > 0) await new Promise<void>(() => {});
				},
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
				createLifecycleAgentSession: async (options, owner) => {
					if (!owner) throw new Error("Expected lifecycle startup owner.");
					if (!options?.mcpConfigPath) throw new Error("Expected temporary MCP config.");
					const directory = path.dirname(options.mcpConfigPath);
					const parent = await fs.lstat(path.dirname(directory), { bigint: true });
					const snapshot = native.snapshotDirectoryTree(directory);
					if (!snapshot.ok || !snapshot.snapshot) throw new Error("Expected an owned MCP directory snapshot.");
					const detached = native.exactRemoveDirectoryTree(
						directory,
						snapshot.snapshot,
						{ dev: parent.dev, ino: parent.ino },
						true,
					);
					if (!detached.ok || !detached.detachedPath)
						throw new Error("Expected to detach the MCP tree without deleting its contents.");
					movedDirectory = `${directory}.moved`;
					renameSync(detached.detachedPath, movedDirectory);
					expect(await fs.readFile(path.join(movedDirectory, "mcp.json"), "utf8")).toContain(
						'"authorization":"fixture"',
					);
					return {
						capability: owner.capability,
						rollback: owner.rollback,
						failure: owner.capability.normalizeFailure("registration", "failed", "controlled MCP relocation"),
						cleanupComplete: true,
					};
				},
			}),
		).rejects.toThrow();

		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as { rollback: Record<string, unknown> };
		expect(failure.rollback).toEqual({
			endpointGeneration: null,
			fenced: false,
			runtimeRemoved: false,
			hostStopped: false,
			brokerRegistrationReleased: false,
		});
		expect(await fs.readFile(path.join(movedDirectory!, "mcp.json"), "utf8")).toContain('"authorization":"fixture"');
	} finally {
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"session host canonicalizes a symlinked TMPDIR before capturing MCP ownership",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-mcp-tmpdir-symlink-"));
		const agentDir = path.join(root, "agent");
		const stateRoot = path.join(root, ".gjc", "state");
		const realTempDirectory = path.join(root, "temp-real");
		const linkedTempDirectory = path.join(root, "temp-link");
		const sessionId = "mcp-tmpdir-symlink";
		const effectMarker = "mcp-tmpdir-symlink-marker";
		const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
		const names = [
			"TMPDIR",
			"GJC_AGENT_DIR",
			"GJC_STATE_ROOT",
			"GJC_LIFECYCLE_REQUEST_ID",
			"GJC_SDK_LIFECYCLE_REQUEST",
			"GJC_SDK_TEST_IN_MEMORY_SESSION",
		] as const;
		const previous = names.map(name => process.env[name]);
		let sessionManager: SessionManager | undefined;
		let mcpConfigPath: string | undefined;
		try {
			await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
			await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
			await fs.mkdir(realTempDirectory);
			await fs.symlink(realTempDirectory, linkedTempDirectory, "dir");
			await fs.writeFile(
				path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
				JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
			);
			process.env.TMPDIR = linkedTempDirectory;
			process.env.GJC_AGENT_DIR = agentDir;
			process.env.GJC_STATE_ROOT = stateRoot;
			process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
			process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
			const request: SessionLifecycleLaunchRequest = {
				operation: "session.create",
				sessionId,
				cwd: root,
				stateRoot,
				effectMarker,
				mcpServers: [{ type: "http", name: "fixture", url: "https://example.invalid/mcp" }],
				...deadlines,
			};
			process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
			const parsed = await lifecycleArgs(request, root, agentDir);
			sessionManager = SessionManager.inMemory(root);
			const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);

			await expect(
				runSessionHost({
					cwd: root,
					now: () => 1_000,
					sleep: async ms => {
						if (ms > 0) await new Promise<void>(() => {});
					},
					processIncarnation: () => "test-incarnation",
					openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
					createLifecycleAgentSession: async (options, owner) => {
						if (!owner) throw new Error("Expected lifecycle startup owner.");
						if (!options?.mcpConfigPath) throw new Error("Expected temporary MCP config.");
						mcpConfigPath = options.mcpConfigPath;
						return {
							capability: owner.capability,
							rollback: owner.rollback,
							failure: owner.capability.normalizeFailure(
								"registration",
								"failed",
								"controlled startup failure after canonical MCP path",
							),
							cleanupComplete: true,
						};
					},
				}),
			).rejects.toThrow("controlled startup failure after canonical MCP path");

			expect(mcpConfigPath).toBeDefined();
			expect(path.dirname(path.dirname(mcpConfigPath!))).toBe(realTempDirectory);
			await expect(fs.stat(path.dirname(mcpConfigPath!))).rejects.toMatchObject({ code: "ENOENT" });
			expect(await Bun.file(failurePath).exists()).toBe(true);
		} finally {
			await sessionManager?.close().catch(() => {});
			names.forEach((name, index) => {
				const value = previous[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test("session host snapshots and removes a partial MCP config after write failure", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-mcp-partial-write-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "mcp-partial-write";
	const effectMarker = "mcp-partial-write-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let sessionManager: SessionManager | undefined;
	let mcpConfigPath: string | undefined;
	let restoreWriteSpy: (() => void) | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			mcpServers: [
				{
					type: "http",
					name: "fixture",
					url: "https://example.invalid/mcp",
					headers: { authorization: "partial-write-secret" },
				},
			],
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const writeSpy = vi.spyOn(Bun, "write").mockImplementationOnce(async destination => {
			if (typeof destination !== "string" || !destination.endsWith("mcp.json"))
				throw new Error("Expected the temporary MCP config destination.");
			mcpConfigPath = destination;
			await fs.writeFile(
				destination,
				'{"mcpServers":{"fixture":{"headers":{"authorization":"partial-write-secret"}}}',
			);
			throw new Error("controlled partial MCP config write failure");
		});
		restoreWriteSpy = () => writeSpy.mockRestore();
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);

		await expect(
			runSessionHost({
				cwd: root,
				now: () => 1_000,
				sleep: async ms => {
					if (ms > 0) await new Promise<void>(() => {});
				},
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
			}),
		).rejects.toThrow("controlled partial MCP config write failure");

		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(mcpConfigPath).toBeDefined();
		await expect(fs.stat(path.dirname(mcpConfigPath!))).rejects.toMatchObject({ code: "ENOENT" });
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			message: string;
			rollback: Record<string, unknown>;
		};
		expect(failure.message).toContain("controlled partial MCP config write failure");
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
	} finally {
		restoreWriteSpy?.();
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host removes the raw MCP temp directory when realpath fails", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-mcp-realpath-failure-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "mcp-realpath-failure";
	const effectMarker = "mcp-realpath-failure-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let sessionManager: SessionManager | undefined;
	let managerClosedBeforeReceipt = false;
	let restoreCloseSpy: (() => void) | undefined;
	let restoreRealpathSpy: (() => void) | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			mcpServers: [{ type: "http", name: "fixture", url: "https://example.invalid/mcp" }],
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const closeManager = sessionManager.close.bind(sessionManager);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		let readRealpathTarget = (): string | undefined => undefined;
		const closeSpy = vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			const mcpDirectory = readRealpathTarget();
			expect(mcpDirectory).toBeDefined();
			await expect(fs.stat(mcpDirectory!)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await Bun.file(failurePath).exists()).toBe(false);
			await closeManager();
			managerClosedBeforeReceipt = true;
		});
		restoreCloseSpy = () => closeSpy.mockRestore();
		const originalRealpath = fs.realpath.bind(fs);
		const realpathImplementation = async (pathname: unknown): Promise<string> => {
			if (typeof pathname === "string" && pathname.includes("gjc-acp-mcp-")) {
				readRealpathTarget = () => pathname;
				throw new Error("controlled MCP realpath failure");
			}
			return await originalRealpath(pathname as string);
		};
		const realpathSpy = vi
			.spyOn(fs, "realpath")
			.mockImplementation(realpathImplementation as unknown as typeof fs.realpath);
		restoreRealpathSpy = () => realpathSpy.mockRestore();
		await expect(
			runSessionHost({
				cwd: root,
				now: () => 1_000,
				sleep: async ms => {
					if (ms > 0) await new Promise<void>(() => {});
				},
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
			}),
		).rejects.toThrow("controlled MCP realpath failure");
		expect(managerClosedBeforeReceipt).toBe(true);
		expect(readRealpathTarget()).toContain("gjc-acp-mcp-");
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
			rollback: Record<string, unknown>;
			message: string;
		};
		expect(failure.message).toContain("controlled MCP realpath failure");
		expect(failure.rollback).toEqual(expectedDurableRollbackReceipt(null));
	} finally {
		restoreRealpathSpy?.();
		restoreCloseSpy?.();
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session manager open preserves failed manager-close evidence", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-open-cleanup-failure-"));
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	// Use in-memory session to avoid file system dependencies
	const previous = process.env.GJC_SDK_TEST_IN_MEMORY_SESSION;
	process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const request: SessionLifecycleLaunchRequest = {
		operation: "session.create",
		sessionId: "open-cleanup-failure",
		cwd,
		stateRoot,
		...deadlines,
	};
	const settings = Settings.isolated();
	const settingsClose = vi.spyOn(settings, "close").mockRejectedValue(new Error("settings close failed"));
	const settingsLoad = vi.spyOn(Settings, "loadForScope").mockResolvedValue(settings);
	let manager: SessionManager | undefined;
	const managerClose = vi.spyOn(SessionManager.prototype, "close").mockImplementation(async function (
		this: SessionManager,
	) {
		manager = this;
		throw new Error("session manager close failed");
	});
	try {
		await expect(openLifecycleSessionManager(request, cwd, agentDir)).rejects.toMatchObject({
			name: "LifecycleSessionManagerCleanupError",
			message: "Lifecycle session manager cleanup could not be proven.",
		});
		expect(managerClose).toHaveBeenCalledTimes(1);
	} finally {
		managerClose.mockRestore();
		settingsLoad.mockRestore();
		settingsClose.mockRestore();
		if (previous === undefined) delete process.env.GJC_SDK_TEST_IN_MEMORY_SESSION;
		else process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = previous;
		await manager?.close().catch(() => {});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host keeps absence unproven when settings close fails after manager close", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-settings-close-failure-"));
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(cwd, ".gjc", "state");
	const sessionId = "settings-close-failure";
	const effectMarker = "settings-close-failure-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	const settings = Settings.isolated();
	const settingsClose = vi.spyOn(settings, "close").mockRejectedValue(new Error("controlled settings close failure"));
	const settingsLoad = vi.spyOn(Settings, "loadForScope").mockResolvedValue(settings);
	const originalManagerClose = SessionManager.prototype.close;
	let openedManager: SessionManager | undefined;
	let managerClosedBeforeReceipt = false;
	let sessionConstructionStarted = false;
	const managerClose = vi.spyOn(SessionManager.prototype, "close").mockImplementation(async function (
		this: SessionManager,
	) {
		openedManager = this;
		await originalManagerClose.call(this);
		managerClosedBeforeReceipt = true;
	});
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd,
			stateRoot,
			effectMarker,
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const host = runSessionHost({
			cwd,
			now: () => 1_000,
			sleep: async ms => {
				if (ms > 0) await new Promise<void>(() => {});
			},
			processIncarnation: () => "test-incarnation",
			createLifecycleAgentSession: async () => {
				sessionConstructionStarted = true;
				throw new Error("Session construction should not begin after settings-close failure.");
			},
		});
		await expect(host).rejects.toMatchObject({ name: "LifecycleSessionManagerCleanupError" });
		expect(sessionConstructionStarted).toBe(false);
		expect(managerClosedBeforeReceipt).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as { rollback: Record<string, unknown> };
		expect(failure.rollback).toEqual({
			endpointGeneration: null,
			fenced: false,
			runtimeRemoved: false,
			hostStopped: false,
			brokerRegistrationReleased: false,
		});
	} finally {
		managerClose.mockRestore();
		settingsLoad.mockRestore();
		settingsClose.mockRestore();
		await openedManager?.close().catch(() => {});
		if (previous[4] === undefined) delete process.env.GJC_SDK_TEST_IN_MEMORY_SESSION;
		else process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = previous[4];
		names.forEach((name, index) => {
			if (index === 4) return;
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host does not claim absence when factory cleanup is incomplete", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-factory-cleanup-incomplete-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "factory-cleanup-incomplete";
	const effectMarker = "factory-cleanup-incomplete-marker";
	const deadlines = deriveLifecycleDeadlines(1_000, 10_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let sessionManager: SessionManager | undefined;
	let managerClosed = false;
	let restoreCloseSpy: (() => void) | undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		};
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify(request);
		const parsed = await lifecycleArgs(request, root, agentDir);
		sessionManager = SessionManager.inMemory(root);
		const closeManager = sessionManager.close.bind(sessionManager);
		const failurePath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const closeSpy = vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			expect(await Bun.file(failurePath).exists()).toBe(false);
			await closeManager();
			managerClosed = true;
		});
		restoreCloseSpy = () => closeSpy.mockRestore();
		await expect(
			runSessionHost({
				cwd: root,
				now: () => 1_000,
				sleep: async ms => {
					if (ms > 0) await new Promise<void>(() => {});
				},
				processIncarnation: () => "test-incarnation",
				openLifecycleSessionManager: async () => ({ parsed, sessionManager }),
				createLifecycleAgentSession: async (_options, owner) => {
					if (!owner) throw new Error("Expected lifecycle startup owner.");
					return {
						capability: owner.capability,
						rollback: owner.rollback,
						failure: owner.capability.normalizeFailure("startup", "pending"),
						cleanupComplete: false,
					};
				},
			}),
		).rejects.toMatchObject({ phase: "startup", reason: "pending" });
		expect(managerClosed).toBe(true);
		const failure = JSON.parse(await fs.readFile(failurePath, "utf8")) as { rollback: Record<string, unknown> };
		expect(failure.rollback).toEqual({
			endpointGeneration: null,
			fenced: false,
			runtimeRemoved: false,
			hostStopped: false,
			brokerRegistrationReleased: false,
		});
	} finally {
		restoreCloseSpy?.();
		await sessionManager?.close().catch(() => {});
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session manager open preserves close failure when scoped settings also fail", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-session-manager-open-cleanup-"));
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "open-cleanup-failure";
	const deadlines = deriveLifecycleDeadlines(Date.now(), 10_000);
	const previousInMemorySession = process.env.GJC_SDK_TEST_IN_MEMORY_SESSION;
	let manager: SessionManager | undefined;
	const settings = Settings.isolated();
	const settingsClose = vi.spyOn(settings, "close").mockRejectedValue(new Error("settings close failed"));
	const settingsLoad = vi.spyOn(Settings, "loadForScope").mockResolvedValue(settings);
	const managerClose = vi.spyOn(SessionManager.prototype, "close").mockImplementation(async function (
		this: SessionManager,
	) {
		manager = this;
		throw new Error("session manager close failed");
	});
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		// Use in-memory session to avoid file system dependencies
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		const request: SessionLifecycleLaunchRequest = {
			operation: "session.create",
			sessionId,
			cwd,
			stateRoot,
			...deadlines,
		};
		await expect(openLifecycleSessionManager(request, cwd, agentDir)).rejects.toMatchObject({
			name: "LifecycleSessionManagerCleanupError",
			message: "Lifecycle session manager cleanup could not be proven.",
		});
		expect(managerClose).toHaveBeenCalledTimes(1);
	} finally {
		managerClose.mockRestore();
		settingsLoad.mockRestore();
		settingsClose.mockRestore();
		await manager?.close().catch(() => {});
		if (previousInMemorySession === undefined) delete process.env.GJC_SDK_TEST_IN_MEMORY_SESSION;
		else process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = previousInMemorySession;
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("ready marker is revoked when owner cancellation wins after atomic publication", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-ready-revoke-"));
	const sessionId = "ready-revoke";
	let checks = 0;
	try {
		await expect(
			writeSessionLifecycleReady(root, sessionId, "ready-revoke-marker", () => ++checks < 3),
		).rejects.toThrow("cutoff");
		expect(checks).toBe(3);
		await expect(fs.stat(path.join(root, "sdk", `${sessionId}.lifecycle.ready.json`))).rejects.toMatchObject({
			code: "ENOENT",
		});
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("ready-marker cancellation preserves a replacement published by another owner", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-ready-replacement-"));
	const sessionId = "ready-replacement";
	const readyPath = path.join(root, "sdk", `${sessionId}.lifecycle.ready.json`);
	let checks = 0;
	try {
		await expect(
			writeSessionLifecycleReady(root, sessionId, "ready-replacement-marker", () => {
				checks++;
				if (checks !== 3) return true;
				const replacement = path.join(path.dirname(readyPath), ".replacement-ready-marker.tmp");
				writeFileSync(replacement, syncFs.readFileSync(readyPath));
				syncFs.unlinkSync(readyPath);
				syncFs.renameSync(replacement, readyPath);
				return false;
			}),
		).rejects.toBeInstanceOf(LifecycleReadinessCleanupError);
		expect(checks).toBe(3);
		expect(await Bun.file(readyPath).exists()).toBe(true);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("ready publication refuses a swapped sdk parent and retains unproven cleanup", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-ready-parent-swap-"));
	const sessionId = "ready-parent-swap";
	const directory = path.join(root, "sdk");
	const displaced = path.join(root, "sdk-displaced");
	const readyPath = path.join(directory, `${sessionId}.lifecycle.ready.json`);
	let replacedParent = false;
	try {
		await expect(
			writeSessionLifecycleReady(root, sessionId, "ready-parent-swap-marker", () => {
				if (!replacedParent) {
					replacedParent = true;
					syncFs.renameSync(directory, displaced);
					syncFs.mkdirSync(directory, { mode: 0o700 });
				}
				return true;
			}),
		).rejects.toBeInstanceOf(LifecycleReadinessCleanupError);
		expect(replacedParent).toBe(true);
		await expect(fs.stat(readyPath)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await fs.readdir(displaced)).some(name => name.endsWith(".tmp"))).toBe(true);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

for (const failurePoint of ["write", "sync", "close", "remove"] as const) {
	test(`readiness temp ${failurePoint} failure never publishes a marker`, async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", `gjc-ready-temp-${failurePoint}-`));
		const sessionId = `ready-temp-${failurePoint}`;
		const readyPath = path.join(root, "sdk", `${sessionId}.lifecycle.ready.json`);
		const originalOpen = fs.open.bind(fs);
		const originalRemove = fs.rm.bind(fs);
		const originalExactUnlink = native.exactUnlinkDirect.bind(native);
		let temporaryPath: string | undefined;
		let faultHandle: fs.FileHandle | undefined;
		let restoreOpenSpy: (() => void) | undefined;
		let restoreMethodSpy: (() => void) | undefined;
		try {
			if (failurePoint === "remove") {
				const unlinkSpy = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((target, identity) => {
					if (target === temporaryPath) return { ok: false, code: "controlled ready temp unlink failure" };
					return originalExactUnlink(target, identity);
				});
				restoreMethodSpy = () => unlinkSpy.mockRestore();
			}
			const openSpy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await originalOpen(file, flags, mode);
				if (typeof file !== "string" || !file.includes(".lifecycle.ready.") || !file.endsWith(".tmp"))
					return handle;
				temporaryPath = file;
				faultHandle = handle;
				if (failurePoint === "write") {
					const writeSpy = vi
						.spyOn(handle, "writeFile")
						.mockRejectedValue(new Error("controlled ready write failure"));
					restoreMethodSpy = () => writeSpy.mockRestore();
				} else if (failurePoint === "sync") {
					const syncSpy = vi.spyOn(handle, "sync").mockRejectedValue(new Error("controlled ready sync failure"));
					restoreMethodSpy = () => syncSpy.mockRestore();
				} else if (failurePoint === "close") {
					const closeSpy = vi
						.spyOn(handle, "close")
						.mockRejectedValue(new Error("controlled ready close failure"));
					restoreMethodSpy = () => closeSpy.mockRestore();
				}
				return handle;
			});
			restoreOpenSpy = () => openSpy.mockRestore();
			const writing = writeSessionLifecycleReady(root, sessionId, `ready-temp-${failurePoint}-marker`, () => false);
			if (failurePoint === "close" || failurePoint === "remove")
				await expect(writing).rejects.toBeInstanceOf(LifecycleReadinessCleanupError);
			else await expect(writing).rejects.toThrow(`controlled ready ${failurePoint} failure`);
			expect(await Bun.file(readyPath).exists()).toBe(false);
		} finally {
			restoreMethodSpy?.();
			restoreOpenSpy?.();
			await faultHandle?.close().catch(() => {});
			if (temporaryPath) await originalRemove(temporaryPath, { force: true });
			await fs.rm(root, { recursive: true, force: true });
		}
	});
}

test("failed atomic readiness replacement removes only its empty placeholder", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-ready-replace-failure-"));
	const sessionId = "ready-replace-failure";
	const readyPath = path.join(root, "sdk", `${sessionId}.lifecycle.ready.json`);
	const originalExactReplace = native.exactReplacePath.bind(native);
	let restoreReplaceSpy: (() => void) | undefined;
	try {
		const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((source, destination, from, to) => {
			if (path.resolve(destination) === path.resolve(readyPath))
				return { ok: false, code: "controlled readiness replacement failure" };
			return originalExactReplace(source, destination, from, to);
		});
		restoreReplaceSpy = () => replaceSpy.mockRestore();
		await expect(writeSessionLifecycleReady(root, sessionId, "ready-replace-failure-marker")).rejects.toThrow(
			"controlled readiness replacement failure",
		);
		expect(await Bun.file(readyPath).exists()).toBe(false);
		expect((await fs.readdir(path.join(root, "sdk"))).filter(name => name.endsWith(".tmp"))).toEqual([]);
	} finally {
		restoreReplaceSpy?.();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"failure receipt is revoked when its directory durability barrier fails",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-sync-"));
		const directory = path.join(root, "sdk");
		const sessionId = "receipt-sync-failure";
		const effectMarker = "receipt-sync-failure-marker";
		const failurePath = path.join(directory, `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const originalOpen = fs.open.bind(fs);
		let directorySyncInjected = false;
		let restoreOpenSpy: (() => void) | undefined;
		let restoreSyncSpy: (() => void) | undefined;
		try {
			const openImplementation = async (target: unknown, flags: unknown, mode?: unknown): Promise<fs.FileHandle> => {
				const handle = await originalOpen(target as string, flags as number, mode as number | undefined);
				if (
					!directorySyncInjected &&
					typeof target === "string" &&
					path.resolve(target) === path.resolve(directory)
				) {
					directorySyncInjected = true;
					const syncSpy = vi
						.spyOn(handle, "sync")
						.mockRejectedValueOnce(new Error("controlled directory sync failure"));
					restoreSyncSpy = () => syncSpy.mockRestore();
				}
				return handle;
			};
			const openSpy = vi.spyOn(fs, "open").mockImplementation(openImplementation as unknown as typeof fs.open);
			restoreOpenSpy = () => openSpy.mockRestore();
			await expect(
				writeSessionLifecycleFailure(
					root,
					sessionId,
					effectMarker,
					{ phase: "startup", reason: "pending", message: "controlled directory sync failure" },
					{
						endpointGeneration: null,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
				),
			).rejects.toThrow("controlled directory sync failure");
			expect(directorySyncInjected).toBe(true);
			expect(await Bun.file(failurePath).exists()).toBe(false);
		} finally {
			restoreSyncSpy?.();
			restoreOpenSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"post-promotion durability failure downgrades a complete rollback receipt",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-post-sync-"));
		const directory = path.join(root, "sdk");
		const sessionId = "receipt-post-sync-failure";
		const effectMarker = "receipt-post-sync-failure-marker";
		const failurePath = path.join(directory, `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const originalOpen = fs.open.bind(fs);
		let directorySyncCalls = 0;
		let sawAllTrueReceiptBeforeFailure = false;
		const restoreSyncSpies: Array<() => void> = [];
		let restoreOpenSpy: (() => void) | undefined;
		try {
			const openImplementation = async (target: unknown, flags: unknown, mode?: unknown): Promise<fs.FileHandle> => {
				const handle = await originalOpen(target as string, flags as number, mode as number | undefined);
				if (typeof target !== "string" || path.resolve(target) !== path.resolve(directory)) return handle;
				directorySyncCalls++;
				if (directorySyncCalls === 3) {
					const syncSpy = vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
						const promoted = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
							rollback: {
								fenced: boolean;
								runtimeRemoved: boolean;
								hostStopped: boolean;
								brokerRegistrationReleased: boolean;
							};
						};
						sawAllTrueReceiptBeforeFailure =
							promoted.rollback.fenced &&
							promoted.rollback.runtimeRemoved &&
							promoted.rollback.hostStopped &&
							promoted.rollback.brokerRegistrationReleased;
						throw new Error("controlled post-promotion directory sync failure");
					});
					restoreSyncSpies.push(() => syncSpy.mockRestore());
				}
				return handle;
			};
			const openSpy = vi.spyOn(fs, "open").mockImplementation(openImplementation as unknown as typeof fs.open);
			restoreOpenSpy = () => openSpy.mockRestore();
			await expect(
				writeSessionLifecycleFailure(
					root,
					sessionId,
					effectMarker,
					{ phase: "startup", reason: "pending", message: "controlled post-promotion directory sync failure" },
					{
						endpointGeneration: 5,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
				),
			).rejects.toThrow("controlled post-promotion directory sync failure");
			expect(sawAllTrueReceiptBeforeFailure).toBe(true);
			expect(directorySyncCalls).toBeGreaterThanOrEqual(6);
			const remaining = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
				rollback: {
					endpointGeneration: number | null;
					fenced: boolean;
					runtimeRemoved: boolean;
					hostStopped: boolean;
					brokerRegistrationReleased: boolean;
				};
			};
			expect(remaining.rollback).toEqual({
				endpointGeneration: 5,
				fenced: false,
				runtimeRemoved: false,
				hostStopped: false,
				brokerRegistrationReleased: false,
			});
		} finally {
			for (const restore of restoreSyncSpies) restore();
			restoreOpenSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"failed complete rollback promotion leaves no all-true failure receipt",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-promotion-"));
		const sessionId = "receipt-promotion-failure";
		const effectMarker = "receipt-promotion-failure-marker";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const originalExactReplace = native.exactReplacePath.bind(native);
		const originalExactUnlink = native.exactUnlinkDirect.bind(native);
		let restoreReplaceSpy: (() => void) | undefined;
		let restoreUnlinkSpy: (() => void) | undefined;
		try {
			const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((source, destination, from, to) => {
				if (path.resolve(destination) === path.resolve(failurePath))
					return { ok: false, code: "controlled receipt promotion failure" };
				return originalExactReplace(source, destination, from, to);
			});
			restoreReplaceSpy = () => replaceSpy.mockRestore();
			const unlinkSpy = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((target, identity) => {
				if (path.resolve(target) === path.resolve(failurePath))
					return { ok: false, code: "controlled receipt revoke failure" };
				return originalExactUnlink(target, identity);
			});
			restoreUnlinkSpy = () => unlinkSpy.mockRestore();

			await expect(
				writeSessionLifecycleFailure(
					root,
					sessionId,
					effectMarker,
					{ phase: "startup", reason: "pending", message: "controlled receipt promotion failure" },
					{
						endpointGeneration: 4,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
				),
			).rejects.toThrow();

			const remaining = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
				rollback: {
					endpointGeneration: number | null;
					fenced: boolean;
					runtimeRemoved: boolean;
					hostStopped: boolean;
					brokerRegistrationReleased: boolean;
				};
			};
			expect(remaining.rollback).toEqual({
				endpointGeneration: 4,
				fenced: false,
				runtimeRemoved: false,
				hostStopped: false,
				brokerRegistrationReleased: false,
			});
		} finally {
			restoreUnlinkSpy?.();
			restoreReplaceSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"promotion fence cleanup failure is reported and keeps the receipt unreadable",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-fence-cleanup-"));
		const sessionId = "receipt-fence-cleanup-failure";
		const effectMarker = "receipt-fence-cleanup-failure-marker";
		const incarnation = "receipt-fence-cleanup-failure-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;
		const originalOpen = fs.open.bind(fs);
		const originalExactUnlink = native.exactUnlinkDirect.bind(native);
		const restoreSyncSpies: Array<() => void> = [];
		let restoreOpenSpy: (() => void) | undefined;
		let restoreUnlinkSpy: (() => void) | undefined;
		try {
			const openImplementation = async (target: unknown, flags: unknown, mode?: unknown): Promise<fs.FileHandle> => {
				const handle = await originalOpen(target as string, flags as number, mode as number | undefined);
				if (typeof target === "string" && path.resolve(target) === path.resolve(promotionFencePath)) {
					const syncSpy = vi
						.spyOn(handle, "sync")
						.mockRejectedValueOnce(new Error("controlled promotion fence sync failure"));
					restoreSyncSpies.push(() => syncSpy.mockRestore());
				}
				return handle;
			};
			const openSpy = vi.spyOn(fs, "open").mockImplementation(openImplementation as unknown as typeof fs.open);
			restoreOpenSpy = () => openSpy.mockRestore();
			const unlinkSpy = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((target, identity) => {
				if (path.resolve(target) === path.resolve(promotionFencePath))
					return { ok: false, code: "controlled promotion fence unlink failure" };
				return originalExactUnlink(target, identity);
			});
			restoreUnlinkSpy = () => unlinkSpy.mockRestore();

			await expect(
				writeSessionLifecycleFailure(
					root,
					sessionId,
					effectMarker,
					{ phase: "startup", reason: "pending", message: "promotion fence cleanup fixture" },
					{
						endpointGeneration: 7,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
					undefined,
					incarnation,
					process.pid,
				),
			).rejects.toBeInstanceOf(LifecycleFailurePublicationCleanupError);

			expect(await Bun.file(promotionFencePath).exists()).toBe(true);
			expect(
				await readSessionLifecycleFailure(root, sessionId, { pid: process.pid, effectMarker, incarnation }),
			).toBeUndefined();
		} finally {
			for (const restore of restoreSyncSpies) restore();
			restoreUnlinkSpy?.();
			restoreOpenSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"promotion fence cleanup failure is surfaced and keeps the receipt unreadable",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-fence-cleanup-"));
		const sessionId = "receipt-fence-cleanup-failure";
		const effectMarker = "receipt-fence-cleanup-failure-marker";
		const incarnation = "receipt-fence-cleanup-failure-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;
		const originalOpen = fs.open.bind(fs);
		const originalExactUnlink = native.exactUnlinkDirect.bind(native);
		const restoreSyncSpies: Array<() => void> = [];
		let restoreOpenSpy: (() => void) | undefined;
		let restoreUnlinkSpy: (() => void) | undefined;
		try {
			const openImplementation = async (target: unknown, flags: unknown, mode?: unknown): Promise<fs.FileHandle> => {
				const handle = await originalOpen(target as string, flags as number, mode as number | undefined);
				if (typeof target === "string" && path.resolve(target) === path.resolve(promotionFencePath)) {
					const syncSpy = vi
						.spyOn(handle, "sync")
						.mockRejectedValueOnce(new Error("controlled promotion fence sync failure"));
					restoreSyncSpies.push(() => syncSpy.mockRestore());
				}
				return handle;
			};
			const openSpy = vi.spyOn(fs, "open").mockImplementation(openImplementation as unknown as typeof fs.open);
			restoreOpenSpy = () => openSpy.mockRestore();
			const unlinkSpy = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((target, identity) => {
				if (path.resolve(target) === path.resolve(promotionFencePath))
					return { ok: false, code: "controlled promotion fence unlink failure" };
				return originalExactUnlink(target, identity);
			});
			restoreUnlinkSpy = () => unlinkSpy.mockRestore();

			await expect(
				writeSessionLifecycleFailure(
					root,
					sessionId,
					effectMarker,
					{ phase: "startup", reason: "pending", message: "promotion fence cleanup fixture" },
					{
						endpointGeneration: 7,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
					undefined,
					incarnation,
					process.pid,
				),
			).rejects.toBeInstanceOf(LifecycleFailurePublicationCleanupError);

			expect(await Bun.file(promotionFencePath).exists()).toBe(true);
			expect(
				await readSessionLifecycleFailure(root, sessionId, { pid: process.pid, effectMarker, incarnation }),
			).toBeUndefined();
		} finally {
			for (const restore of restoreSyncSpies) restore();
			restoreUnlinkSpy?.();
			restoreOpenSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"retained native replacement paths keep the promotion fence and stay unreadable",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-retained-replace-"));
		const sessionId = "receipt-retained-replace";
		const effectMarker = "receipt-retained-replace-marker";
		const incarnation = "receipt-retained-replace-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;
		const retainedPath = path.join(path.dirname(failurePath), ".retained-replacement-unknown");
		const originalExactReplace = native.exactReplacePath.bind(native);
		let replacementCalls = 0;
		let restoreReplaceSpy: (() => void) | undefined;
		try {
			const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((source, destination, from, to) => {
				if (path.resolve(destination) !== path.resolve(failurePath))
					return originalExactReplace(source, destination, from, to);
				replacementCalls++;
				if (replacementCalls === 1) {
					const replaced = originalExactReplace(source, destination, from, to);
					if (!replaced.ok) return replaced;
					writeFileSync(retainedPath, "retained replacement authority");
					return {
						ok: false,
						code: "controlled post-replacement retention",
						retainedUnknownPath: retainedPath,
					};
				}
				return originalExactReplace(source, destination, from, to);
			});
			restoreReplaceSpy = () => replaceSpy.mockRestore();

			const thrown = await writeSessionLifecycleFailure(
				root,
				sessionId,
				effectMarker,
				{ phase: "startup", reason: "pending", message: "controlled retained replacement" },
				{
					endpointGeneration: 8,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
				undefined,
				incarnation,
				process.pid,
			).then(
				() => undefined,
				error => error,
			);
			expect(thrown).toBeInstanceOf(LifecycleFailurePublicationCleanupError);
			if (!(thrown instanceof LifecycleFailurePublicationCleanupError)) return;
			expect(thrown.unresolvedPaths).toContain(retainedPath);
			expect(replacementCalls).toBeGreaterThanOrEqual(2);
			expect(await Bun.file(promotionFencePath).exists()).toBe(true);
			expect(await Bun.file(retainedPath).exists()).toBe(true);
			expect(
				await readSessionLifecycleFailure(root, sessionId, { pid: process.pid, effectMarker, incarnation }),
			).toBeUndefined();
		} finally {
			restoreReplaceSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"post-exchange durability failure keeps all-true receipt fenced from readers",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-exchange-failure-"));
		const sessionId = "receipt-exchange-failure";
		const effectMarker = "receipt-exchange-failure-marker";
		const incarnation = "receipt-exchange-failure-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;
		const originalExactReplace = native.exactReplacePath.bind(native);
		const originalExactUnlink = native.exactUnlinkDirect.bind(native);
		let replacementCalls = 0;
		let restoreReplaceSpy: (() => void) | undefined;
		let restoreUnlinkSpy: (() => void) | undefined;
		try {
			const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((source, destination, from, to) => {
				if (path.resolve(destination) !== path.resolve(failurePath))
					return originalExactReplace(source, destination, from, to);
				replacementCalls++;
				if (replacementCalls === 1) {
					const replaced = originalExactReplace(source, destination, from, to);
					if (replaced.ok) return { ok: false, code: "controlled post-exchange durability failure" };
					return replaced;
				}
				return { ok: false, code: "controlled downgrade failure" };
			});
			restoreReplaceSpy = () => replaceSpy.mockRestore();
			const unlinkSpy = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((target, identity) => {
				if (path.resolve(target) === path.resolve(failurePath))
					return { ok: false, code: "controlled receipt revoke failure" };
				return originalExactUnlink(target, identity);
			});
			restoreUnlinkSpy = () => unlinkSpy.mockRestore();

			await expect(
				writeSessionLifecycleFailure(
					root,
					sessionId,
					effectMarker,
					{ phase: "startup", reason: "pending", message: "controlled post-exchange durability failure" },
					{
						endpointGeneration: 6,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
					undefined,
					incarnation,
					process.pid,
				),
			).rejects.toThrow();

			expect(replacementCalls).toBeGreaterThanOrEqual(2);
			expect(await Bun.file(promotionFencePath).exists()).toBe(true);
			const remaining = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
				rollback: {
					endpointGeneration: number | null;
					fenced: boolean;
					runtimeRemoved: boolean;
					hostStopped: boolean;
					brokerRegistrationReleased: boolean;
				};
			};
			expect(remaining.rollback).toEqual({
				endpointGeneration: 6,
				fenced: true,
				runtimeRemoved: true,
				hostStopped: true,
				brokerRegistrationReleased: true,
			});
			expect(
				await readSessionLifecycleFailure(root, sessionId, {
					pid: process.pid,
					effectMarker,
					incarnation,
				}),
			).toBeUndefined();
		} finally {
			restoreUnlinkSpy?.();
			restoreReplaceSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"failure reader rejects a receipt when its parent changes before fence inspection",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-parent-race-"));
		const directory = path.join(root, "sdk");
		const displaced = path.join(root, "sdk-displaced");
		const sessionId = "receipt-parent-race";
		const effectMarker = "receipt-parent-race-marker";
		const incarnation = "receipt-parent-race-incarnation";
		const failurePath = path.join(directory, `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;
		const originalLstatSync = syncFs.lstatSync;
		let parentReplaced = false;
		let restoreLstatSpy: (() => void) | undefined;
		try {
			await writeSessionLifecycleFailure(
				root,
				sessionId,
				effectMarker,
				{ phase: "startup", reason: "pending", message: "parent identity race fixture" },
				{
					endpointGeneration: 7,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
				undefined,
				incarnation,
				process.pid,
			);
			await fs.writeFile(promotionFencePath, "pending promotion fixture");
			const lstatSpy = vi.spyOn(syncFs, "lstatSync").mockImplementation(((target, options) => {
				if (
					!parentReplaced &&
					typeof target === "string" &&
					path.resolve(target) === path.resolve(promotionFencePath)
				) {
					parentReplaced = true;
					syncFs.renameSync(directory, displaced);
					syncFs.mkdirSync(directory, { mode: 0o700 });
				}
				return originalLstatSync(target, options as never);
			}) as typeof syncFs.lstatSync);
			restoreLstatSpy = () => lstatSpy.mockRestore();

			expect(
				await readSessionLifecycleFailure(root, sessionId, {
					pid: process.pid,
					effectMarker,
					incarnation,
				}),
			).toBeUndefined();
			expect(parentReplaced).toBe(true);
			expect(await Bun.file(path.join(displaced, path.basename(failurePath))).exists()).toBe(true);
		} finally {
			restoreLstatSpy?.();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "win32")(
	"Windows keeps complete rollback receipts untrusted without directory durability",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-failure-receipt-windows-"));
		const sessionId = "receipt-windows-durability";
		const effectMarker = "receipt-windows-durability-marker";
		const incarnation = "receipt-windows-durability-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		try {
			await writeSessionLifecycleFailure(
				root,
				sessionId,
				effectMarker,
				{ phase: "startup", reason: "pending", message: "windows durability boundary" },
				{
					endpointGeneration: null,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
				undefined,
				incarnation,
				process.pid,
			);
			const staged = JSON.parse(await fs.readFile(failurePath, "utf8")) as {
				rollback: Record<string, unknown>;
				[key: string]: unknown;
			};
			expect(staged.rollback).toEqual(expectedDurableRollbackReceipt(null));
			expect(
				await readSessionLifecycleFailure(root, sessionId, { pid: process.pid, effectMarker, incarnation }),
			).toMatchObject({ rollback: expectedDurableRollbackReceipt(null) });

			const legacyComplete = {
				...staged,
				rollback: {
					...staged.rollback,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
			};
			await fs.writeFile(failurePath, JSON.stringify(legacyComplete));
			expect(
				await readSessionLifecycleFailure(root, sessionId, { pid: process.pid, effectMarker, incarnation }),
			).toBeUndefined();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"promotion fence reconciliation removes fence when final receipt matches on restart",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-fence-reconciliation-final-match-"));
		const sessionId = "fence-reconciliation-final-match";
		const effectMarker = "fence-reconciliation-final-match-marker";
		const incarnation = "fence-reconciliation-final-match-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;

		try {
			// Write the final (promoted) receipt
			await writeSessionLifecycleFailure(
				root,
				sessionId,
				effectMarker,
				{ phase: "startup", reason: "pending", message: "final receipt" },
				{
					endpointGeneration: 7,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
				undefined,
				incarnation,
				process.pid,
			);

			// Simulate crash: write a fence with the correct digest
			const finalReceipt = JSON.parse(await fs.readFile(failurePath, "utf8"));
			const finalBytes = Buffer.from(JSON.stringify(finalReceipt), "utf8");
			const fenceContent = {
				pid: process.pid,
				effectMarker,
				incarnation,
				artifactDigest: (await import("node:crypto")).createHash("sha256").update(finalBytes).digest("hex"),
			};
			await fs.writeFile(promotionFencePath, JSON.stringify(fenceContent));

			// Fence should prevent reading without reconciliation
			const withoutReconciliation = await readSessionLifecycleFailure(root, sessionId, {
				pid: process.pid,
				effectMarker,
				incarnation,
			});
			expect(withoutReconciliation).toBeUndefined();

			// On restart (with attemptFenceReconciliation=true), the fence should be reconciled and removed
			const { readSessionLifecycleFailureWithReconciliation } = await import("../src/sdk/broker/lifecycle.js");
			const readWithReconciliation = await readSessionLifecycleFailureWithReconciliation(root, sessionId, {
				pid: process.pid,
				effectMarker,
				incarnation,
			});
			expect(readWithReconciliation).toBeDefined();
			expect(readWithReconciliation?.phase).toBe("startup");

			// Fence should be removed after reconciliation
			expect(await Bun.file(promotionFencePath).exists()).toBe(false);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"promotion fence reconciliation keeps fence when only staged receipt exists",
	async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-fence-reconciliation-staged-only-"));
		const sessionId = "fence-reconciliation-staged-only";
		const effectMarker = "fence-reconciliation-staged-only-marker";
		const incarnation = "fence-reconciliation-staged-only-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;

		try {
			await fs.mkdir(path.dirname(failurePath), { recursive: true });

			// Write only a staged receipt (incomplete rollback)
			const stagedReceipt = {
				pid: process.pid,
				effectMarker,
				incarnation,
				phase: "startup",
				reason: "pending",
				message: "staged only",
				rollback: {
					endpointGeneration: 7,
					fenced: true,
					runtimeRemoved: false,
					hostStopped: false,
					brokerRegistrationReleased: false,
				},
			};
			await fs.writeFile(failurePath, JSON.stringify(stagedReceipt));

			// Write a fence pointing to the final receipt that doesn't exist
			const fenceContent = {
				pid: process.pid,
				effectMarker,
				incarnation,
				artifactDigest: (await import("node:crypto"))
					.createHash("sha256")
					.update("final receipt that doesn't exist")
					.digest("hex"),
			};
			await fs.writeFile(promotionFencePath, JSON.stringify(fenceContent));

			// Fence should prevent reading
			const read = await readSessionLifecycleFailure(root, sessionId, {
				pid: process.pid,
				effectMarker,
				incarnation,
			});
			expect(read).toBeUndefined();

			// Fence should remain after reconciliation attempt (fail-closed)
			expect(await Bun.file(promotionFencePath).exists()).toBe(true);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"promotion fence reconciliation keeps fence when digest mismatches",
	async () => {
		const root = await fs.mkdtemp(
			path.join(process.env.TMPDIR ?? "/tmp", "gjc-fence-reconciliation-digest-mismatch-"),
		);
		const sessionId = "fence-reconciliation-digest-mismatch";
		const effectMarker = "fence-reconciliation-digest-mismatch-marker";
		const incarnation = "fence-reconciliation-digest-mismatch-incarnation";
		const failurePath = path.join(root, "sdk", `${sessionId}.lifecycle.failure.${effectMarker}.json`);
		const promotionFencePath = `${failurePath}.promoting`;

		try {
			await fs.mkdir(path.dirname(failurePath), { recursive: true });

			// Write a receipt
			const receipt = {
				pid: process.pid,
				effectMarker,
				incarnation,
				phase: "startup",
				reason: "pending",
				message: "receipt",
				rollback: {
					endpointGeneration: 7,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
			};
			await fs.writeFile(failurePath, JSON.stringify(receipt));

			// Write a fence with wrong digest
			const fenceContent = {
				pid: process.pid,
				effectMarker,
				incarnation,
				artifactDigest: (await import("node:crypto")).createHash("sha256").update("wrong content").digest("hex"),
			};
			await fs.writeFile(promotionFencePath, JSON.stringify(fenceContent));

			// Fence should prevent reading
			const read = await readSessionLifecycleFailure(root, sessionId, {
				pid: process.pid,
				effectMarker,
				incarnation,
			});
			expect(read).toBeUndefined();

			// Fence should remain after reconciliation attempt (fail-closed)
			expect(await Bun.file(promotionFencePath).exists()).toBe(true);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

test("session host opts cached default profiles into lifecycle startup only", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-cached-default-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "cached-default-policy";
	const effectMarker = "cached-default-policy-marker";
	const deadlines = deriveLifecycleDeadlines(Date.now(), 60_000);
	const names = [
		"GJC_AGENT_DIR",
		"GJC_STATE_ROOT",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_SDK_TEST_IN_MEMORY_SESSION",
	] as const;
	const previous = names.map(name => process.env[name]);
	let captured:
		| {
				preferCachedModels: boolean | undefined;
				preferCachedDefaultProfile: boolean | undefined;
		  }
		| undefined;
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION = "1";
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify({
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		});
		await expect(
			runSessionHost({
				cwd: root,
				processIncarnation: () => "test-incarnation",
				applyStartupModelProfiles: async options => {
					captured = {
						preferCachedModels: options.preferCachedModels,
						preferCachedDefaultProfile: options.preferCachedDefaultProfile,
					};
					throw new Error("stop-after-profile-policy-capture");
				},
			}),
		).rejects.toThrow("stop-after-profile-policy-capture");
		expect(captured).toEqual({ preferCachedModels: true, preferCachedDefaultProfile: true });
	} finally {
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host fails closed when its lifecycle effect marker is corrupt", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-corrupt-marker-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "corrupt-marker";
	const effectMarker = "corrupt-marker-effect";
	const deadlines = deriveLifecycleDeadlines(1_000, 4_000);
	const names = ["GJC_AGENT_DIR", "GJC_STATE_ROOT", "GJC_LIFECYCLE_REQUEST_ID", "GJC_SDK_LIFECYCLE_REQUEST"] as const;
	const previous = names.map(name => process.env[name]);
	try {
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`), "{");
		process.env.GJC_AGENT_DIR = agentDir;
		process.env.GJC_STATE_ROOT = stateRoot;
		process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
		process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify({
			operation: "session.create",
			sessionId,
			cwd: root,
			stateRoot,
			effectMarker,
			...deadlines,
		});
		await expect(
			runSessionHost({
				now: () => deadlines.semanticReadyDeadlineAt,
				sleep: async () => {},
				cwd: root,
				processIncarnation: () => "test-incarnation",
			}),
		).rejects.toThrow("marker authority was not published");
		await expect(fs.stat(path.join(stateRoot, "sdk", `${sessionId}.json`))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session host orphan watchdog resolves only after no broker is observable for the full grace window", async () => {
	let nowMs = 0;
	const observations: (Record<string, unknown> | null | Error)[] = [
		{ ownerId: "owner", pid: 1, incarnation: "a" }, // live broker
		null, // broker vanishes: absence window opens
		new Error("EACCES"), // unreadable publication accrues against the same bound
		{ ownerId: "owner", pid: 1, incarnation: "a" }, // the same broker returns: window resets
		null, // broker vanishes again
		null,
		null, // grace elapses here
	];
	let reads = 0;
	await watchSessionHostBrokerLiveness({
		agentDir: "/unused",
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		readDiscovery: async () => {
			const observation = observations[reads];
			reads += 1;
			if (observation instanceof Error) throw observation;
			return observation ?? null;
		},
		readWorkLease: () => false,
		graceMs: 20,
		pollMs: 10,
	});
	// One live read, then two accruing polls, then the broker's return at
	// read 4 resets the window, then three consecutive absent polls whose third
	// crosses the 20ms grace: 7 reads total, never fewer.
	expect(reads).toBe(7);
	expect(nowMs).toBe(60);
});

test("session host orphan watchdog lets a replacement broker reset the absence window (#7998)", async () => {
	let nowMs = 0;
	// A killed broker is succeeded by a replacement, including one that reuses the
	// pid with a new incarnation. The replacement routes through the shared session
	// index, so it keeps the host alive just like the original.
	const observations: (Record<string, unknown> | null)[] = [
		{ ownerId: "owner", pid: 1, incarnation: "a" },
		null, // original killed: window opens
		null,
		{ ownerId: "owner", pid: 2, incarnation: "b" }, // replacement: window resets
		{ ownerId: "owner", pid: 2, incarnation: "b" },
		null, // replacement killed
		{ ownerId: "owner", pid: 2, incarnation: "c" }, // pid-reusing successor: resets again
		null,
		null,
		null, // grace elapses here
	];
	let reads = 0;
	await watchSessionHostBrokerLiveness({
		agentDir: "/unused",
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		readDiscovery: async () => {
			const observation = observations[reads];
			reads += 1;
			return observation ?? null;
		},
		readWorkLease: () => false,
		graceMs: 20,
		pollMs: 10,
	});
	expect(reads).toBe(10);
	expect(nowMs).toBe(90);
});

test("session host orphan watchdog does not exit while a turn holds the work lease (#7998)", async () => {
	let nowMs = 0;
	let reads = 0;
	// The broker is gone for good from the first read. The lease is held for the
	// first 6 polls (a long turn), so the 20ms grace is crossed mid-turn but the
	// host only exits on the first poll after the lease is released.
	const leaseHeldUntilRead = 6;
	await watchSessionHostBrokerLiveness({
		agentDir: "/unused",
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		readDiscovery: async () => {
			reads += 1;
			return null;
		},
		readWorkLease: () => reads <= leaseHeldUntilRead,
		graceMs: 20,
		pollMs: 10,
	});
	expect(reads).toBe(7);
	expect(nowMs).toBe(60);
});

test("session host orphan watchdog exits at the grace bound when no work lease is held", async () => {
	let nowMs = 0;
	let reads = 0;
	await watchSessionHostBrokerLiveness({
		agentDir: "/unused",
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		readDiscovery: async () => {
			reads += 1;
			return null;
		},
		readWorkLease: () => false,
		graceMs: 20,
		pollMs: 10,
	});
	// Absent from read 1 (t=0); the grace is crossed at read 3 (t=20).
	expect(reads).toBe(3);
	expect(nowMs).toBe(20);
});

test("startup failure artifacts reject symlink and oversize collisions while accepting byte-identical owner evidence", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-artifact-"));
	const id = "artifact-session";
	const marker = "artifact-marker";
	const artifactPath = path.join(root, "sdk", `${id}.lifecycle.failure.${marker}.json`);
	const rollback = {
		endpointGeneration: 1,
		fenced: true,
		runtimeRemoved: true,
		hostStopped: true,
		brokerRegistrationReleased: true,
	};
	try {
		await writeSessionLifecycleFailure(
			root,
			id,
			marker,
			{ phase: "startup", reason: "failed", message: "owned startup failure" },
			rollback,
		);
		expect(await Bun.file(`${artifactPath}.promoting`).exists()).toBe(false);

		const original = await fs.readFile(artifactPath);
		await writeSessionLifecycleFailure(
			root,
			id,
			marker,
			{ phase: "startup", reason: "failed", message: "owned startup failure" },
			rollback,
		);

		expect(await fs.readFile(artifactPath)).toEqual(original);
		expect(await Bun.file(`${artifactPath}.promoting`).exists()).toBe(false);
		expect((await fs.stat(artifactPath)).mode & 0o777).toBe(0o600);

		await fs.rm(artifactPath);
		await fs.symlink(path.join(root, "missing"), artifactPath);
		await expect(
			writeSessionLifecycleFailure(
				root,
				id,
				marker,
				{ phase: "startup", reason: "failed", message: "owned startup failure" },
				rollback,
			),
		).rejects.toThrow();

		await fs.rm(artifactPath);
		await fs.writeFile(artifactPath, "x".repeat(4097));
		await expect(
			writeSessionLifecycleFailure(
				root,
				id,
				marker,
				{ phase: "startup", reason: "failed", message: "owned startup failure" },
				rollback,
			),
		).rejects.toThrow();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker parses Darwin kernel process start timestamps with microsecond precision", () => {
	const bsdInfo = new Uint8Array(136);
	const view = new DataView(bsdInfo.buffer);
	view.setBigUint64(120, 1_700_000_000n, true);
	view.setBigUint64(128, 123_456n, true);
	const sameSecondSuccessor = new Uint8Array(bsdInfo);
	new DataView(sameSecondSuccessor.buffer).setBigUint64(128, 123_457n, true);
	expect(parseDarwinProcessIncarnation(bsdInfo)).toBe("darwin:1700000000:123456");
	expect(parseDarwinProcessIncarnation(sameSecondSuccessor)).toBe("darwin:1700000000:123457");
});
test("broker reads Windows process incarnations as canonical FILETIME ticks with 100ns continuity", () => {
	let invoked = false;
	const result = processIncarnation(4_242, {
		platform: "win32",
		runCommand(command, args) {
			invoked = true;
			expect(command).toBe("powershell.exe");
			expect(args).toEqual([
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"$ErrorActionPreference = 'Stop'; $OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $process = Get-Process -Id 4242 -ErrorAction Stop; $filetime = [UInt64]($process.StartTime.ToUniversalTime().ToFileTimeUtc()); [Console]::Out.WriteLine((\"{0}`t{1}\" -f $process.Id, $filetime))",
			]);
			return { exitCode: 0, stdout: "4242\t133830291061234567\r\n" };
		},
	});
	expect(invoked).toBe(true);
	expect(result).toBe("windows:133830291061234567");
	expect(
		processIncarnation(4_242, {
			platform: "win32",
			runCommand: () => ({ exitCode: 0, stdout: "4242\t133830291061234568\n" }),
		}),
	).toBe("windows:133830291061234568");
});
test("Windows lifecycle readiness uses the native process handle instead of signal-zero", () => {
	const originalPlatform = process.platform;
	const originalKill = process.kill;
	const processRef = {
		incarnation: "windows:133830291061234567",
		status: () => "running" as const,
	};
	const fromPid = vi.spyOn(native.Process, "fromPid").mockReturnValue(processRef as never);
	process.kill = (() => {
		throw Object.assign(new Error("signal zero unavailable"), { code: "EINVAL" });
	}) as typeof process.kill;
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	try {
		expect(observeProcess(4_242, processRef.incarnation, () => processRef.incarnation)).toBe("alive");
		fromPid.mockReturnValue(null);
		expect(observeProcess(4_242, processRef.incarnation, () => processRef.incarnation)).toBe("exited");
		fromPid.mockReturnValue({ ...processRef, status: () => "exited" as const } as never);
		expect(observeProcess(4_242, processRef.incarnation, () => processRef.incarnation)).toBe("exited");
	} finally {
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		process.kill = originalKill;
		fromPid.mockRestore();
	}
});
test("native absent-process null skips PowerShell on native Windows without repeated spawns (#4362, #4367)", () => {
	// The native binding returns null as the authoritative absent-process result.
	// processIncarnation must return undefined without spawning powershell.exe —
	// spawning it only allocates a console that Windows Terminal renders as a
	// visible window flash, and Get-Process cannot recover an incarnation either
	// because it uses the same OpenProcess path.  The test proves:
	//   1. A single absent-pid call never spawns.
	//   2. Repeated calls (simulating the broker's ~5s liveness poll) never spawn.
	//   3. The null check fires on every platform, not just win32.
	const originalPlatform = process.platform;
	const fromPid = vi.spyOn(native.Process, "fromPid").mockReturnValue(null);
	const spawnSync = vi.spyOn(Bun, "spawnSync");
	try {
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		// Single call: no spawn
		expect(processIncarnation(4_242)).toBeUndefined();
		expect(spawnSync).not.toHaveBeenCalled();
		// Repeated calls simulating liveness polling: still no spawn
		for (let i = 0; i < 5; i++) expect(processIncarnation(4_242)).toBeUndefined();
		expect(spawnSync).not.toHaveBeenCalled();
	} finally {
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		fromPid.mockRestore();
		spawnSync.mockRestore();
	}
});

test("native absent-process null returns undefined on every native platform", () => {
	// The null check is platform-agnostic: it fires on linux, darwin, and win32
	// because null is always the native binding's "process does not exist" result.
	const fromPid = vi.spyOn(native.Process, "fromPid").mockReturnValue(null);
	try {
		expect(processIncarnation(process.pid)).toBeUndefined();
	} finally {
		fromPid.mockRestore();
	}
});

test("native throw preserves PowerShell fallback on native Windows", () => {
	// When the native binding throws (addon not loaded, unexpected error),
	// the PowerShell fallback must be preserved — throwing does not mean absent.
	const originalPlatform = process.platform;
	const fromPid = vi.spyOn(native.Process, "fromPid").mockImplementation(() => {
		throw new Error("native binding error");
	});
	const spawnSync = vi.spyOn(Bun, "spawnSync").mockReturnValue({
		exitCode: 0,
		stdout: Buffer.from("4242\t133830291061234567\r\n", "utf8"),
		stderr: Buffer.alloc(0),
		success: true,
		signalCode: null,
		resourceUsage: undefined,
	} as unknown as Bun.SyncSubprocess<"pipe", "ignore">);
	try {
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		expect(processIncarnation(4_242)).toBe("windows:133830291061234567");
		expect(spawnSync).toHaveBeenCalledTimes(1);
	} finally {
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		fromPid.mockRestore();
		spawnSync.mockRestore();
	}
});

test("native non-canonical incarnation preserves PowerShell fallback on native Windows", () => {
	// When the native binding returns a non-null Process whose incarnation is
	// malformed (should not happen in practice but is defensively handled),
	// the PowerShell fallback must be preserved.
	const originalPlatform = process.platform;
	const fromPid = vi
		.spyOn(native.Process, "fromPid")
		.mockReturnValue({ incarnation: "garbage:not-canonical" } as unknown as native.Process);
	const spawnSync = vi.spyOn(Bun, "spawnSync").mockReturnValue({
		exitCode: 0,
		stdout: Buffer.from("4242\t133830291061234567\r\n", "utf8"),
		stderr: Buffer.alloc(0),
		success: true,
		signalCode: null,
		resourceUsage: undefined,
	} as unknown as Bun.SyncSubprocess<"pipe", "ignore">);
	try {
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		expect(processIncarnation(4_242)).toBe("windows:133830291061234567");
		expect(spawnSync).toHaveBeenCalledTimes(1);
	} finally {
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		fromPid.mockRestore();
		spawnSync.mockRestore();
	}
});

test("cross-platform win32 simulation still spawns PowerShell with windowsHide", () => {
	// When simulating win32 from another host (e.g. Linux CI), the PowerShell
	// contract is preserved for test-injected / cross-platform simulation.
	// windowsHide must still be set so the contract is never weakened.
	const fromPid = vi.spyOn(native.Process, "fromPid").mockReturnValue(null);
	const spawnSync = vi.spyOn(Bun, "spawnSync").mockReturnValue({
		exitCode: 0,
		stdout: Buffer.from("4242\t133830291061234567\r\n", "utf8"),
		stderr: Buffer.alloc(0),
		success: true,
		signalCode: null,
		resourceUsage: undefined,
	} as unknown as Bun.SyncSubprocess<"pipe", "ignore">);
	try {
		// On Linux, platform !== process.platform, so the native null check
		// does not fire even when fromPid returns null — the PowerShell path runs.
		expect(processIncarnation(4_242, { platform: "win32" })).toBe("windows:133830291061234567");
		expect(spawnSync).toHaveBeenCalledTimes(1);
		const options = spawnSync.mock.calls[0]?.[1] as { windowsHide?: boolean } | undefined;
		expect(options?.windowsHide).toBe(true);
	} finally {
		spawnSync.mockRestore();
		fromPid.mockRestore();
	}
});

test("broker fails closed for failed or malformed Windows FILETIME process-incarnation output", () => {
	const options = {
		platform: "win32" as const,
		runCommand: () => ({ exitCode: 1, stdout: "4242\t133830291061234567\n" }),
	};
	expect(processIncarnation(4_242, options)).toBeUndefined();
	expect(
		processIncarnation(4_242, {
			platform: "win32",
			runCommand() {
				throw new Error("PowerShell unavailable");
			},
		}),
	).toBeUndefined();
	for (const stdout of [
		"",
		"4242\t-1\n",
		"4242\t0133830291061234567\n",
		"4242\t18446744073709551616\n",
		"4243\t133830291061234567\n",
		"4242\t133830291061234567\r",
		"4242\t133830291061234567\n\n",
	]) {
		expect(
			processIncarnation(4_242, {
				platform: "win32",
				runCommand: () => ({ exitCode: 0, stdout }),
			}),
		).toBeUndefined();
	}
});

test("broker bounds a hanging WebSocket upgrade by the lifecycle deadline and cleans its child", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-hanging-upgrade-"));
	const stateRoot = path.join(agentDir, ".gjc", "state");
	const fixture = path.join(agentDir, "hanging-upgrade.js");
	const fixturePidPath = path.join(agentDir, "hanging-upgrade.pid");
	const fixtureRequestPath = path.join(agentDir, "hanging-upgrade.request.json");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const previousUrl = process.env.GJC_HANGING_UPGRADE_URL;
	const hangingUpgrade = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return Promise.withResolvers<Response>().promise;
		},
	});
	const broker = new Broker({ agentDir });
	let fixturePid: number | undefined;
	try {
		await fs.writeFile(
			fixture,
			`
const fs=require('fs'), path=require('path'), crypto=require('crypto');
const root=process.env.GJC_STATE_ROOT, id=process.env.GJC_SESSION_ID, agent=process.env.GJC_AGENT_DIR;
fs.mkdirSync(path.join(root,'sdk'),{recursive:true});
fs.writeFileSync(${JSON.stringify(fixturePidPath)},String(process.pid));
fs.writeFileSync(${JSON.stringify(fixtureRequestPath)},process.env.GJC_SDK_LIFECYCLE_REQUEST);
const endpoint=path.join(root,'sdk',id+'.json');
fs.writeFileSync(endpoint,JSON.stringify({sessionId:id,pid:process.pid,url:process.env.GJC_HANGING_UPGRADE_URL,token:'hang'}));
const m=fs.statSync(endpoint).mtimeMs;
const log=path.join(agent,'sdk','sessions','index.jsonl');fs.mkdirSync(path.dirname(log),{recursive:true});const indexSeq=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').filter(Boolean).length+1:1;
const event={type:'host_registered',sessionId:id,locator: { cwd: agent, worktreeRoot: null, stateRoot: root },endpointGeneration:1,pid:process.pid,endpointMtimeMs:m,version:1,indexSeq,ts:Date.now()};
event.checksum=crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');fs.appendFileSync(log,JSON.stringify(event)+'\\n');
setInterval(()=>{},1000);
`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
		process.env.GJC_HANGING_UPGRADE_URL = `ws://127.0.0.1:${hangingUpgrade.port}`;
		await broker.start();
		const started = Date.now();
		const lifecycle = broker.handleRequest(
			"session.create",
			{ cwd: agentDir, stateRoot, readinessTimeoutMs: 4_000 },
			"hanging-upgrade",
		);
		const request = await waitFor(async () => {
			try {
				return JSON.parse(await fs.readFile(fixtureRequestPath, "utf8")) as {
					effectMarker?: string;
					sessionId?: string;
				};
			} catch {
				return undefined;
			}
		}, "hanging-upgrade lifecycle request");
		fixturePid = Number(await fs.readFile(fixturePidPath, "utf8"));
		const incarnation = processIncarnation(fixturePid);
		if (!incarnation || !request.effectMarker || !request.sessionId)
			throw new Error("Expected a durable lifecycle child identity.");
		await fs.writeFile(
			path.join(stateRoot, "sdk", `${request.sessionId}.lifecycle.ready.json`),
			JSON.stringify({ pid: fixturePid, effectMarker: request.effectMarker, incarnation }),
		);
		expect(await lifecycle).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(() => process.kill(fixturePid!, 0)).toThrow();
	} finally {
		if (fixturePid) {
			try {
				process.kill(fixturePid, "SIGKILL");
			} catch {}
		}
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		if (previousUrl === undefined) delete process.env.GJC_HANGING_UPGRADE_URL;
		else process.env.GJC_HANGING_UPGRADE_URL = previousUrl;
		hangingUpgrade.stop(true);
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
}, 10_000);

test("broker rejects an endpoint-only lifecycle child that never authenticates session_ready", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-life-"));
	const stateRoot = path.join(agentDir, ".gjc", "state");
	const fixture = path.join(agentDir, "fixture.js");
	await fs.writeFile(
		fixture,
		`
const fs=require('fs'), path=require('path'), crypto=require('crypto');
const root=process.env.GJC_STATE_ROOT, id=process.env.GJC_SESSION_ID, agent=process.env.GJC_AGENT_DIR;
fs.mkdirSync(path.join(root,'sdk'),{recursive:true});
fs.writeFileSync(path.join(agent,'fixture.pid'),String(process.pid));
fs.writeFileSync(path.join(agent,'fixture.request.json'),process.env.GJC_SDK_LIFECYCLE_REQUEST);

fs.writeFileSync(path.join(root,'sdk',id+'.json'),JSON.stringify({sessionId:id,pid:process.pid,url:'ws://127.0.0.1:1',token:'fake'}));
const m=fs.statSync(path.join(root,'sdk',id+'.json')).mtimeMs;
const log=path.join(agent,'sdk','sessions','index.jsonl');fs.mkdirSync(path.dirname(log),{recursive:true});const indexSeq=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').filter(Boolean).length+1:1;
const event={type:'host_registered',sessionId:id,locator: { cwd: 'fixture', worktreeRoot: null, stateRoot: root },endpointGeneration:1,pid:process.pid,endpointMtimeMs:m,version:1,indexSeq,ts:Date.now()};
event.checksum=crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');fs.appendFileSync(log,JSON.stringify(event)+'\\n');
setInterval(()=>{},1000);
`,
	);
	const previous = process.env.GJC_SDK_SESSION_COMMAND;
	process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
	const broker = new Broker({ agentDir });
	await broker.start();
	try {
		const started = Date.now();
		const [first, second] = await Promise.all([
			broker.handleRequest(
				"session.create",
				{ stateRoot, cwd: agentDir, readinessTimeoutMs: 4_000, modelPreset: "codex-eco" },
				"create-1",
			),
			broker.handleRequest(
				"session.create",
				{ stateRoot, cwd: agentDir, readinessTimeoutMs: 4_000, modelPreset: "codex-eco" },
				"create-2",
			),
		]);
		expect(first).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect(second).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect(Date.now() - started).toBeGreaterThanOrEqual(500);
		const fixturePid = Number(await fs.readFile(path.join(agentDir, "fixture.pid"), "utf8"));
		expect(() => process.kill(fixturePid, 0)).toThrow();
		expect(JSON.parse(await fs.readFile(path.join(agentDir, "fixture.request.json"), "utf8"))).toMatchObject({
			cwd: agentDir,
			modelPreset: "codex-eco",
		});
		expect(
			(await fs.readdir(path.join(stateRoot, "sdk"))).filter(name => name.endsWith(".json")).length,
		).toBeGreaterThan(0);
		const listed = await broker.handleRequest("session.list", {});
		expect(listed.ok).toBe(true);
		if (!listed.ok) throw new Error(listed.error.message);
		expect(JSON.stringify(listed.result)).toContain('"terminalUncertain":true');
	} finally {
		await broker.stop();
		if (previous === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previous;
		await fs.rm(agentDir, { recursive: true, force: true });
	}
}, 15_000);

test("broker rejects a cross-workspace cold fork source before spawning", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-cross-workspace-"));
	const agentDir = path.join(root, "agent");
	const sourceCwd = path.join(root, "source");
	const targetCwd = path.join(root, "target");
	const fixture = path.join(root, "spawned.js");
	const spawnedPath = path.join(root, "spawned");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const broker = new Broker({ agentDir });
	try {
		await fs.mkdir(sourceCwd, { recursive: true });
		await fs.mkdir(targetCwd, { recursive: true });
		const source = SessionManager.create(sourceCwd, SessionManager.managedDestination(sourceCwd, agentDir));
		await source.ensureOnDisk();
		const sourcePath = source.getSessionFile();
		if (!sourcePath) throw new Error("Expected source session path.");
		await fs.writeFile(
			fixture,
			`require("fs").writeFileSync(${JSON.stringify(spawnedPath)}, "spawned"); setInterval(() => {}, 1000);`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
		await broker.start();
		expect(
			await broker.handleRequest(
				"session.fork",
				{
					cwd: targetCwd,
					stateRoot: path.join(targetCwd, ".gjc", "state"),
					sourceSessionId: source.getSessionId(),
					sourceSessionPath: sourcePath,
				},
				"cross-workspace-fork",
			),
		).toEqual({
			ok: false,
			error: {
				code: "invalid_input",
				message: "Source saved session does not match the requested workspace and session id.",
			},
		});
		await expect(fs.stat(spawnedPath)).rejects.toThrow();
	} finally {
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker rejects duplicate owned source candidates before spawning", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-duplicate-owned-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const spawnedPath = path.join(root, "spawned");
	const command = path.join(root, "spawned.js");
	const broker = new Broker({ agentDir });
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const previousRequestId = process.env.GJC_LIFECYCLE_REQUEST_ID;
	const previousSessionId = process.env.GJC_SESSION_ID;
	try {
		const scopeResult = await resolveManagedSessionScope({ cwd: root, agentDir });
		expect(scopeResult.kind).toBe("resolved");
		if (scopeResult.kind !== "resolved") throw new Error(scopeResult.message);
		const createDuplicate = async (suffix: string) => {
			process.env.GJC_LIFECYCLE_REQUEST_ID = `duplicate-prepare-${suffix}`;
			process.env.GJC_SESSION_ID = "duplicate-owned-source";
			const session = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
			await session.ensureOnDisk();
			const sourcePath = session.getSessionFile();
			if (!sourcePath) throw new Error("Expected duplicate owned source path.");
			const duplicatePath = path.join(scopeResult.scope.directoryPath, `duplicate-${suffix}.jsonl`);
			await fs.rename(sourcePath, duplicatePath);
			return { path: duplicatePath, bytes: await fs.readFile(duplicatePath) };
		};
		const first = await createDuplicate("a");
		const second = await createDuplicate("b");
		delete process.env.GJC_LIFECYCLE_REQUEST_ID;
		delete process.env.GJC_SESSION_ID;
		const inventory = await listManagedSessionCandidates({ scope: scopeResult.scope });
		expect(inventory.kind).toBe("complete");
		if (inventory.kind !== "complete") throw new Error(inventory.message);
		expect(inventory.owned.filter(candidate => candidate.sessionId === "duplicate-owned-source")).toHaveLength(2);
		const candidatePathsBefore = inventory.owned.map(candidate => candidate.path).sort();
		const ledgerRowsBefore = (
			await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8").catch(() => "")
		)
			.split("\n")
			.filter(Boolean);
		await fs.writeFile(
			command,
			`require("fs").writeFileSync(${JSON.stringify(spawnedPath)}, "spawned"); setInterval(() => {}, 1000);`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${command}`;
		await broker.start();
		expect(
			await broker.handleRequest(
				"session.fork",
				{ cwd: root, stateRoot, sourceSessionId: "duplicate-owned-source" },
				"duplicate-owned-source-request",
			),
		).toEqual({
			ok: false,
			error: {
				code: "invalid_input",
				message: "Source saved session does not match the requested workspace and session id.",
			},
		});
		await expect(fs.access(spawnedPath)).rejects.toThrow();
		expect(await fs.readFile(first.path)).toEqual(first.bytes);
		expect(await fs.readFile(second.path)).toEqual(second.bytes);
		await expect(fs.access(path.join(stateRoot, "sdk", "duplicate-owned-source.json"))).rejects.toThrow();
		await expect(fs.access(path.join(stateRoot, "sdk", "duplicate-owned-source.lifecycle.json"))).rejects.toThrow();
		const afterInventory = await listManagedSessionCandidates({ scope: scopeResult.scope });
		expect(afterInventory.kind).toBe("complete");
		if (afterInventory.kind !== "complete") throw new Error(afterInventory.message);
		expect(afterInventory.owned.map(candidate => candidate.path).sort()).toEqual(candidatePathsBefore);
		const ledgerRowsAfter = (
			await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8").catch(() => "")
		)
			.split("\n")
			.filter(Boolean)
			.slice(ledgerRowsBefore.length)
			.map(line => JSON.parse(line) as { state?: string });
		expect(ledgerRowsAfter.some(row => row.state === "effect_started")).toBe(false);
		const registrations = (await new SessionIndex(agentDir).open())
			.listSessions()
			.sessions.filter(session => session.sessionId === "duplicate-owned-source");
		expect(registrations).toHaveLength(0);
	} finally {
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		if (previousRequestId === undefined) delete process.env.GJC_LIFECYCLE_REQUEST_ID;
		else process.env.GJC_LIFECYCLE_REQUEST_ID = previousRequestId;
		if (previousSessionId === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = previousSessionId;
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker directly resumes and forks a canonical cold saved session with scoped cleanup", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-canonical-cold-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const broker = new Broker({ agentDir });
	try {
		const scopeResult = await resolveManagedSessionScope({ cwd: root, agentDir });
		expect(scopeResult.kind).toBe("resolved");
		if (scopeResult.kind !== "resolved") throw new Error(scopeResult.message);
		const sourceDir = SessionManager.getDefaultSessionDir(root, agentDir);
		expect(sourceDir).toBe(scopeResult.scope.directoryPath);
		const source = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
		await source.ensureOnDisk();
		const sourceId = source.getSessionId();
		const sourcePath = source.getSessionFile();
		if (!sourcePath) throw new Error("Expected canonical saved source path.");
		const assertCanonicalSource = async () => {
			const inventory = await listManagedSessionCandidates({ scope: scopeResult.scope });
			expect(inventory.kind).toBe("complete");
			if (inventory.kind !== "complete") throw new Error(inventory.message);
			const candidates = inventory.owned.filter(
				candidate => candidate.sessionId === sourceId && candidate.path === sourcePath,
			);
			expect(candidates).toHaveLength(1);
			expect(path.dirname(candidates[0]!.path)).toBe(scopeResult.scope.directoryPath);
			return candidates[0]!;
		};
		const sourceCandidate = await assertCanonicalSource();
		await broker.start();
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, stateRoot, sessionId: sourceId, sessionPath: sourcePath, readinessTimeoutMs: 20_000 },
			"canonical-cold-resume",
		);
		expect(resumed).toMatchObject({ ok: true, result: { sessionId: sourceId } });
		if (!resumed.ok) throw new Error(resumed.error.message);
		const resumedGeneration = broker.index
			.listSessions()
			.sessions.find(session => session.sessionId === sourceId)?.endpointGeneration;
		if (resumedGeneration === undefined) throw new Error("Expected indexed resumed endpoint generation.");
		const proofRouter = new SessionRouter({ agentDir });
		const resumedSourceCandidate = await assertCanonicalSource();
		expect(resumedSourceCandidate.identity).toMatchObject({ canonicalPath: sourcePath, sessionId: sourceId });
		expect(resumedSourceCandidate.identity).not.toEqual(sourceCandidate.identity);
		expect(
			await broker.handleRequest("session.close", { sessionId: sourceId }, "canonical-cold-resume-close"),
		).toMatchObject({
			ok: true,
			result: { sessionId: sourceId },
		});
		expect(await proofRouter.generationStatus(sourceId, resumedGeneration)).toMatchObject({
			status: "retired",
			evidence: { source: "session_index", event: "host_unregistered" },
		});
		await waitFor(
			async () =>
				(await fs.access(path.join(stateRoot, "sdk", `${sourceId}.json`)).then(
					() => false,
					() => true,
				))
					? true
					: undefined,
			"canonical resume endpoint cleanup",
		);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${sourceId}.lifecycle.json`)).then(
				() => true,
				() => false,
			),
		).toBe(true);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${sourceId}.lifecycle.ready.json`)).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(await broker.handleRequest("session.get_endpoint", { sessionId: sourceId })).toMatchObject({
			ok: false,
			error: { code: "resource_gone" },
		});
		const resumedSourceBytes = await fs.readFile(sourcePath);

		const forkSourceCandidate = await assertCanonicalSource();

		const forked = await broker.handleRequest(
			"session.fork",
			{
				cwd: root,
				stateRoot,
				sourceSessionId: sourceId,
				sourceSessionPath: sourcePath,
				readinessTimeoutMs: 20_000,
			},
			"canonical-cold-fork",
		);
		expect(forked).toMatchObject({ ok: true });
		if (!forked.ok) throw new Error(forked.error.message);
		const forkResult = forked.result as { sessionId?: unknown };
		const forkId = String(forkResult.sessionId);
		const forkGeneration = broker.index
			.listSessions()
			.sessions.find(session => session.sessionId === forkId)?.endpointGeneration;
		if (forkGeneration === undefined) throw new Error("Expected indexed forked endpoint generation.");
		expect(forkId).not.toBe(sourceId);
		const inventory = await listManagedSessionCandidates({ scope: scopeResult.scope });
		expect(inventory.kind).toBe("complete");
		if (inventory.kind !== "complete") throw new Error(inventory.message);
		const forkCandidates = inventory.owned.filter(candidate => candidate.sessionId === forkId);
		expect(forkCandidates).toHaveLength(1);
		const forkCandidate = forkCandidates[0]!;
		expect(path.dirname(forkCandidate.path)).toBe(scopeResult.scope.directoryPath);
		expect(forkCandidate.identity.sessionId).toBe(forkId);
		expect(
			await broker.handleRequest("session.close", { sessionId: forkId }, "canonical-cold-fork-close"),
		).toMatchObject({
			ok: true,
			result: { sessionId: forkId },
		});
		expect(await proofRouter.generationStatus(forkId, forkGeneration)).toMatchObject({
			status: "retired",
			evidence: { source: "session_index", event: "host_unregistered" },
		});
		await waitFor(
			async () =>
				(await fs.access(path.join(stateRoot, "sdk", `${forkId}.json`)).then(
					() => false,
					() => true,
				))
					? true
					: undefined,
			"canonical fork endpoint cleanup",
		);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${forkId}.lifecycle.json`)).then(
				() => true,
				() => false,
			),
		).toBe(true);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${forkId}.lifecycle.ready.json`)).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(await broker.handleRequest("session.get_endpoint", { sessionId: forkId })).toMatchObject({
			ok: false,
			error: { code: "resource_gone" },
		});
		const forkDeleteInput = { cwd: root, stateRoot, sessionId: forkId, sessionPath: forkCandidate.path };
		expect(
			await settleRetainedTranscriptForTest(
				broker,
				forkDeleteInput,
				"canonical-cold-fork-delete",
				await broker.handleRequest("session.delete", forkDeleteInput, "canonical-cold-fork-delete"),
			),
		).toEqual({ ok: true, result: { sessionId: forkId } });
		expect(await proofRouter.generationStatus(forkId, forkGeneration)).toMatchObject({
			status: "retired",
			evidence: { source: "session_index", event: "session_deleted" },
		});
		expect(await broker.handleRequest("session.list", {})).toMatchObject({
			ok: true,
			result: { sessions: expect.not.arrayContaining([expect.objectContaining({ sessionId: forkId })]) },
		});
		expect(
			(await fs.readFile(path.join(agentDir, "sdk", "sessions", "index.jsonl"), "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as { sessionId?: string; type?: string })
				.findLast(event => event.sessionId === forkId),
		).toMatchObject({ type: "session_deleted", sessionId: forkId });
		expect(
			await fs.access(forkCandidate.path).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${forkId}.lifecycle.json`)).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${forkId}.lifecycle.ready.json`)).then(
				() => true,
				() => false,
			),
		).toBe(false);
		const afterDelete = await listManagedSessionCandidates({ scope: scopeResult.scope });
		expect(afterDelete.kind).toBe("complete");
		if (afterDelete.kind !== "complete") throw new Error(afterDelete.message);
		expect(afterDelete.owned.some(candidate => candidate.sessionId === forkId)).toBe(false);
		expect(await fs.readFile(sourcePath)).toEqual(resumedSourceBytes);
		expect((await assertCanonicalSource()).identity).toEqual(forkSourceCandidate.identity);
		const sourceDeleteInput = { cwd: root, stateRoot, sessionId: sourceId, sessionPath: sourcePath };
		expect(
			await settleRetainedTranscriptForTest(
				broker,
				sourceDeleteInput,
				"canonical-cold-resume-delete",
				await broker.handleRequest("session.delete", sourceDeleteInput, "canonical-cold-resume-delete"),
			),
		).toEqual({ ok: true, result: { sessionId: sourceId } });
		expect(await proofRouter.generationStatus(sourceId, resumedGeneration)).toMatchObject({
			status: "retired",
			evidence: { source: "session_index", event: "session_deleted" },
		});
		expect(
			await fs.access(sourcePath).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${sourceId}.lifecycle.json`)).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(
			await fs.access(path.join(stateRoot, "sdk", `${sourceId}.lifecycle.ready.json`)).then(
				() => true,
				() => false,
			),
		).toBe(false);
		await proofRouter.stop();
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 50_000);

test("broker replays one identity-bound lifecycle metadata cleanup plan after the first delete detach", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-delete-metadata-crash-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const saved = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
	let crashing: Broker | undefined;
	let reopened: Broker | undefined;
	try {
		await saved.ensureOnDisk();
		const sessionId = saved.getSessionId();
		const sessionPath = saved.getSessionFile();
		if (!sessionPath) throw new Error("Expected persisted delete transcript.");
		await saved.close();

		crashing = new Broker({ agentDir });
		await crashing.start();
		await expect(
			crashing.handleRequest(
				"session.resume",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"delete-metadata-resume",
			),
		).resolves.toMatchObject({ ok: true, result: { sessionId } });
		await expect(
			crashing.handleRequest("session.close", { sessionId }, "delete-metadata-close"),
		).resolves.toMatchObject({
			ok: true,
			result: { sessionId },
		});
		await waitFor(
			async () =>
				(await fs.access(path.join(stateRoot, "sdk", `${sessionId}.json`)).then(
					() => false,
					() => true,
				))
					? true
					: undefined,
			"delete metadata endpoint cleanup",
		);
		const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
		const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
		await expect(fs.stat(markerPath)).resolves.toBeDefined();
		await expect(fs.stat(readyPath)).rejects.toThrow();
		setLifecycleCleanupHookForTest(crashing, () => {});
		const deleteInput = { cwd: root, stateRoot, sessionId, sessionPath };
		await expect(
			settleRetainedTranscriptForTest(
				crashing,
				deleteInput,
				"delete-metadata-crash",
				await crashing.handleRequest("session.delete", deleteInput, "delete-metadata-crash"),
			),
		).resolves.toMatchObject({ ok: true, result: { sessionId } });
		await expect(fs.stat(markerPath)).rejects.toThrow();
		await expect(fs.stat(readyPath)).rejects.toThrow();
		await crashing.stop();
		crashing = undefined;
		reopened = new Broker({ agentDir });
		await reopened.start();
		await expect(
			reopened.handleRequest("session.delete", deleteInput, "delete-metadata-crash"),
		).resolves.toMatchObject({
			ok: true,
			result: { sessionId },
		});
		await expect(fs.stat(markerPath)).rejects.toThrow();
		await expect(fs.stat(readyPath)).rejects.toThrow();
	} finally {
		await crashing?.stop();
		await reopened?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("broker uses incarnation-aware observations before fresh lifecycle metadata cleanup", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-delete-incarnation-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const broker = new Broker({ agentDir });
	try {
		await broker.start();
		for (const [name, observedIncarnation, expectedOk] of [
			["reused", "replacement-incarnation", true],
			["matching", "closed-incarnation", false],
			["unreadable", undefined, false],
		] as const) {
			const saved = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
			await saved.ensureOnDisk();
			const sessionId = saved.getSessionId();
			const sessionPath = saved.getSessionFile();
			if (!sessionPath) throw new Error("Expected persisted delete transcript.");
			await saved.close();
			const marker = {
				pid: process.pid,
				effectMarker: `closed-${name}`,
				incarnation: "closed-incarnation",
			};
			const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
			const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
			await fs.mkdir(path.dirname(markerPath), { recursive: true });
			await Promise.all([
				fs.writeFile(markerPath, canonicalJson(marker)),
				fs.writeFile(readyPath, canonicalJson(marker)),
			]);
			expect(() => process.kill(marker.pid, 0)).not.toThrow();
			const surfaceBeforeDelete = await snapshotDeleteSurface(sessionPath);
			setProcessIncarnationForTest(broker, () => observedIncarnation);
			const deleteInput = { cwd: root, stateRoot, sessionId, sessionPath };
			const result = await settleRetainedTranscriptForTest(
				broker,
				deleteInput,
				`delete-incarnation-${name}`,
				await broker.handleRequest("session.delete", deleteInput, `delete-incarnation-${name}`),
			);
			if (expectedOk) {
				expect(result).toMatchObject({ ok: true, result: { sessionId } });
				await expect(fs.stat(sessionPath)).rejects.toThrow();
				await expect(fs.stat(markerPath)).rejects.toThrow();
				await expect(fs.stat(readyPath)).rejects.toThrow();
			} else {
				expect(result).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
				expect(await snapshotDeleteSurface(sessionPath)).toEqual(surfaceBeforeDelete);
				await expect(fs.readFile(markerPath, "utf8")).resolves.toBe(canonicalJson(marker));
				await expect(fs.readFile(readyPath, "utf8")).resolves.toBe(canonicalJson(marker));
			}
		}
	} finally {
		setProcessIncarnationForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);
test("broker refuses fresh lifecycle cleanup when ready sibling has a different owner marker", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-mismatched-ready-cleanup-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const saved = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
	const broker = new Broker({ agentDir });
	try {
		await saved.ensureOnDisk();
		const sessionId = saved.getSessionId();
		const sessionPath = saved.getSessionFile();
		if (!sessionPath) throw new Error("Expected persisted delete transcript.");
		await saved.close();
		const artifactsPath = sessionPath.slice(0, -6);
		await fs.mkdir(path.join(artifactsPath, "nested"), { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(artifactsPath, "nested", "preserve.txt"), "preserve mismatch artifacts", {
			mode: 0o600,
		});

		await broker.start();
		await expect(
			broker.handleRequest(
				"session.resume",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"mismatched-ready-resume",
			),
		).resolves.toMatchObject({ ok: true, result: { sessionId } });
		await expect(
			broker.handleRequest("session.close", { sessionId }, "mismatched-ready-close"),
		).resolves.toMatchObject({
			ok: true,
			result: { sessionId },
		});
		await waitFor(
			async () =>
				(await fs.access(path.join(stateRoot, "sdk", `${sessionId}.json`)).then(
					() => false,
					() => true,
				))
					? true
					: undefined,
			"mismatched ready endpoint cleanup",
		);
		const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
		const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
		const marker = JSON.parse(await fs.readFile(markerPath, "utf8")) as {
			pid: number;
			effectMarker: string;
			incarnation: string;
		};
		await fs.writeFile(readyPath, JSON.stringify({ ...marker, effectMarker: "different-ready-owner" }));
		const surfaceBeforeDelete = await snapshotDeleteSurface(sessionPath);

		await expect(
			broker.handleRequest(
				"session.delete",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"mismatched-ready-delete",
			),
		).resolves.toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		await expect(fs.stat(markerPath)).resolves.toBeDefined();
		await expect(fs.stat(readyPath)).resolves.toBeDefined();
		expect(await snapshotDeleteSurface(sessionPath)).toEqual(surfaceBeforeDelete);

		const rows = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(
			rows.some(
				row =>
					((row.response as { error?: { cleanup?: { phase?: unknown } } } | undefined)?.error?.cleanup?.phase ??
						null) === "lifecycle",
			),
		).toBe(false);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("broker preserves ready-only lifecycle metadata without canonical marker authority during fresh delete", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-ready-only-cleanup-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const saved = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
	const broker = new Broker({ agentDir });
	try {
		await saved.ensureOnDisk();
		const sessionId = saved.getSessionId();
		const sessionPath = saved.getSessionFile();
		if (!sessionPath) throw new Error("Expected persisted delete transcript.");
		await saved.close();
		const artifactsPath = sessionPath.slice(0, -6);
		await fs.mkdir(path.join(artifactsPath, "nested"), { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(artifactsPath, "nested", "preserve.txt"), "preserve ready-only artifacts", {
			mode: 0o600,
		});

		const deadOwner = Bun.spawn([process.execPath, "-e", ""]);
		await deadOwner.exited;
		const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
		const readyMarker = {
			pid: deadOwner.pid,
			effectMarker: "ready-only-dead-owner",
			incarnation: "ready-only-dead-incarnation",
		};
		await fs.mkdir(path.dirname(readyPath), { recursive: true });
		await fs.writeFile(readyPath, canonicalJson(readyMarker));
		const surfaceBeforeDelete = await snapshotDeleteSurface(sessionPath);

		await broker.start();
		await expect(
			broker.handleRequest(
				"session.delete",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"ready-only-fresh-delete",
			),
		).resolves.toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		await expect(fs.readFile(readyPath, "utf8")).resolves.toBe(canonicalJson(readyMarker));
		expect(await snapshotDeleteSurface(sessionPath)).toEqual(surfaceBeforeDelete);
		const rows = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(
			rows.some(
				row =>
					((row.response as { error?: { cleanup?: { phase?: unknown } } } | undefined)?.error?.cleanup?.phase ??
						null) === "lifecycle",
			),
		).toBe(false);
		expect(rows.some(row => (row.response as { ok?: unknown } | undefined)?.ok === true)).toBe(false);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("broker replays an unmarked base metadata cleanup receipt and rejects a replaced ready sibling after marker loss", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-legacy-metadata-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "legacy-metadata-replay";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const plannedPath = path.join(stateRoot, "sdk", `.gjc-delete-base-${sessionId}.lifecycle.json`);
	const request = { cwd: root, stateRoot, sessionId };
	const key = "base-metadata-cleanup-replay";
	let broker: Broker | undefined;
	try {
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		const marker = { pid: process.pid, effectMarker: "base", incarnation: "base" };
		await fs.writeFile(markerPath, canonicalJson(marker));
		await fs.writeFile(readyPath, canonicalJson(marker));
		const [stat, bytes] = await Promise.all([fs.stat(markerPath, { bigint: true }), fs.readFile(markerPath)]);
		const target = createHash("sha256").update(canonicalJson({ sessionId })).digest("hex");
		const identity = await deriveIdempotencyIdentity(agentDir, "session.delete", key, target);
		const requestHash = deleteRequestHash(request);
		const ledger = await new LifecycleLedger(agentDir).open();
		await ledger.begin(identity, requestHash);
		await ledger.transition(identity, "effect_started", {
			intendedSessionId: sessionId,
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "Base metadata cleanup is pending.",
					cleanup: {
						phase: "metadata",
						sessionId,
						metadataRoot: stateRoot,
						metadataPath: markerPath,
						metadataIdentity: {
							dev: stat.dev.toString(),
							ino: stat.ino.toString(),
							size: Number(stat.size),
							mtimeNs: stat.mtimeNs.toString(),
							sha256: createHash("sha256").update(bytes).digest("hex"),
						},
						metadataAttempt: 1,
						plannedMetadataPath: plannedPath,
					},
				},
			},
		});
		await fs.unlink(markerPath);

		broker = new Broker({ agentDir });
		await broker.start();
		setLifecycleCleanupHookForTest(broker, () => {
			throw new Error("simulated crash after legacy ready cleanup");
		});
		await expect(broker.handleRequest("session.delete", request, key)).rejects.toThrow(
			"simulated crash after legacy ready cleanup",
		);
		await expect(fs.stat(markerPath)).rejects.toThrow();
		await expect(fs.stat(readyPath)).rejects.toThrow();
		const rows = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const preUnlinkPlan = rows.some(row => {
			const cleanup = (
				row.response as
					| {
							error?: {
								cleanup?: { phase?: unknown; lifecycleFiles?: Array<{ path?: unknown; completed?: unknown }> };
							};
					  }
					| undefined
			)?.error?.cleanup;
			return (
				cleanup?.phase === "lifecycle" &&
				cleanup.lifecycleFiles?.some(file => file.path === readyPath && file.completed === undefined) === true
			);
		});
		expect(preUnlinkPlan).toBe(true);
		const migrated = rows.findLast(row => row.state === "effect_started" && row.response);
		expect((migrated?.response as { error?: { cleanup?: unknown } } | undefined)?.error?.cleanup).toMatchObject({
			phase: "lifecycle",
			sessionId,
			lifecycleFiles: [
				expect.objectContaining({ path: markerPath, plannedPath, completed: true }),
				expect.objectContaining({ path: readyPath, identity: expect.any(Object), completed: true }),
			],
		});
		await broker.stop();
		broker = new Broker({ agentDir });
		await broker.start();
		await expect(broker.handleRequest("session.delete", request, key)).resolves.toEqual({
			ok: true,
			result: { sessionId },
		});
		await expect(fs.stat(readyPath)).rejects.toThrow();
		await broker.stop();
		broker = undefined;

		const mismatchedSessionId = "legacy-metadata-mismatched-ready";
		const mismatchedMarkerPath = path.join(stateRoot, "sdk", `${mismatchedSessionId}.lifecycle.json`);
		const mismatchedReadyPath = path.join(stateRoot, "sdk", `${mismatchedSessionId}.lifecycle.ready.json`);
		const mismatchedPlannedPath = path.join(
			stateRoot,
			"sdk",
			`.gjc-delete-base-${mismatchedSessionId}.lifecycle.json`,
		);
		const replacedReady = {
			pid: process.pid + 1,
			effectMarker: "replaced-ready-owner",
			incarnation: "replaced-ready-incarnation",
		};
		await fs.writeFile(mismatchedMarkerPath, canonicalJson(marker));
		await fs.writeFile(mismatchedReadyPath, canonicalJson(replacedReady));
		const [mismatchedStat, mismatchedBytes] = await Promise.all([
			fs.stat(mismatchedMarkerPath, { bigint: true }),
			fs.readFile(mismatchedMarkerPath),
		]);
		const mismatchedRequest = { sessionId: mismatchedSessionId };
		const mismatchedKey = "base-metadata-mismatched-ready";
		const mismatchedIdentity = await deriveIdempotencyIdentity(
			agentDir,
			"session.delete",
			mismatchedKey,
			createHash("sha256").update(canonicalJson(mismatchedRequest)).digest("hex"),
		);
		const mismatchedLedger = await new LifecycleLedger(agentDir).open();
		await mismatchedLedger.begin(
			mismatchedIdentity,
			createHash("sha256")
				.update(canonicalJson({ operation: "session.delete", input: mismatchedRequest }))
				.digest("hex"),
		);
		await mismatchedLedger.transition(mismatchedIdentity, "effect_started", {
			intendedSessionId: mismatchedSessionId,
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "Base metadata cleanup is pending.",
					cleanup: {
						phase: "metadata",
						sessionId: mismatchedSessionId,
						metadataRoot: stateRoot,
						metadataPath: mismatchedMarkerPath,
						metadataIdentity: {
							dev: mismatchedStat.dev.toString(),
							ino: mismatchedStat.ino.toString(),
							size: Number(mismatchedStat.size),
							mtimeNs: mismatchedStat.mtimeNs.toString(),
							sha256: createHash("sha256").update(mismatchedBytes).digest("hex"),
						},
						plannedMetadataPath: mismatchedPlannedPath,
					},
				},
			},
		});
		await fs.unlink(mismatchedMarkerPath);
		broker = new Broker({ agentDir });
		await broker.start();
		await expect(broker.handleRequest("session.delete", mismatchedRequest, mismatchedKey)).resolves.toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		await expect(fs.stat(mismatchedMarkerPath)).rejects.toThrow();
		await expect(fs.readFile(mismatchedReadyPath, "utf8")).resolves.toBe(canonicalJson(replacedReady));
	} finally {
		await broker?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("broker rejects a corrupt completed lifecycle cleanup receipt when its ready sibling remains", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-completed-lifecycle-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "completed-lifecycle-replay";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const request = { cwd: root, stateRoot, sessionId };
	const key = "completed-lifecycle-replay";
	let broker: Broker | undefined;
	try {
		const marker = {
			pid: process.pid,
			effectMarker: "completed-replay",
			incarnation: "completed-replay",
		};

		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(markerPath, canonicalJson(marker));
		await fs.writeFile(readyPath, canonicalJson(marker));
		const [markerStat, markerBytes, readyBytes, parentStat] = await Promise.all([
			fs.stat(markerPath, { bigint: true }),
			fs.readFile(markerPath),
			fs.readFile(readyPath),
			fs.stat(path.dirname(markerPath), { bigint: true }),
		]);
		const target = createHash("sha256").update(canonicalJson({ sessionId })).digest("hex");
		const identity = await deriveIdempotencyIdentity(agentDir, "session.delete", key, target);
		const requestHash = deleteRequestHash(request);
		const ledger = await new LifecycleLedger(agentDir).open();
		await ledger.begin(identity, requestHash);
		await ledger.transition(identity, "effect_started", {
			intendedSessionId: sessionId,
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "Lifecycle cleanup is pending.",
					cleanup: {
						phase: "lifecycle",
						sessionId,
						metadataRoot: stateRoot,
						lifecycleParentIdentity: {
							dev: parentStat.dev.toString(),
							ino: parentStat.ino.toString(),
						},
						lifecycleFiles: [
							{
								path: markerPath,
								identity: {
									dev: markerStat.dev.toString(),
									ino: markerStat.ino.toString(),
									size: Number(markerStat.size),
									mtimeNs: markerStat.mtimeNs.toString(),
									sha256: createHash("sha256").update(markerBytes).digest("hex"),
								},
								attempt: 1,
								plannedPath: path.join(
									path.dirname(markerPath),
									`.gjc-delete-marker-${sessionId}.lifecycle.json`,
								),

								completed: true,
							},
						],
					},
				},
			},
		});
		await fs.unlink(markerPath);
		broker = new Broker({ agentDir });
		await broker.start();
		await expect(broker.handleRequest("session.delete", request, key)).resolves.toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		await expect(fs.stat(markerPath)).rejects.toThrow();
		await expect(fs.readFile(readyPath)).resolves.toEqual(readyBytes);
	} finally {
		await broker?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("broker rejects malformed lifecycle cleanup receipts without mutating metadata", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-malformed-lifecycle-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "malformed-lifecycle-replay";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const request = { cwd: root, stateRoot, sessionId };
	const marker = canonicalJson({
		pid: process.pid,
		effectMarker: "malformed-replay",
		incarnation: "malformed-replay",
	});
	const broker = new Broker({ agentDir });
	try {
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(markerPath, marker);
		await fs.writeFile(readyPath, marker);
		await broker.start();
		const identity = {
			dev: "1",
			ino: "1",
			size: 1,
			mtimeNs: "1",
			sha256: "a".repeat(64),
		};
		const validFile = {
			path: markerPath,
			identity,
			attempt: 1,
			plannedPath: path.join(stateRoot, "sdk", ".gjc-delete-malformed-marker"),
		};
		const malformed = [
			{ lifecycleFiles: [null] },
			{ lifecycleFiles: [{}] },
			{ lifecycleFiles: [validFile], lifecycleDeleteMetadata: false },
			{ lifecycleFiles: [{ ...validFile, completed: "true" }] },
			{ lifecycleFiles: [{ ...validFile, metadataPath: markerPath }] },
		] as const;
		for (const [index, fragment] of malformed.entries()) {
			const response = await executeLifecycle(
				broker,
				"session.delete",
				request,
				`malformed-lifecycle-replay-${index}`,
				{
					phase: "lifecycle",
					sessionId,
					metadataRoot: stateRoot,
					...fragment,
				} as unknown as BrokerCleanupEvidence,
			);
			expect(response.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		}
		expect(await fs.readFile(markerPath, "utf8")).toBe(marker);
		expect(await fs.readFile(readyPath, "utf8")).toBe(marker);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker rejects oversized lifecycle marker and readiness receipts before hashing or unlinking", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-oversized-lifecycle-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "oversized-lifecycle-replay";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const request = { cwd: root, stateRoot, sessionId };
	const broker = new Broker({ agentDir });
	const capture = async (file: string) => {
		const [stat, bytes] = await Promise.all([fs.stat(file, { bigint: true }), fs.readFile(file)]);
		return {
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
			nlink: stat.nlink.toString(),
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs.toString(),
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
	};
	const cleanup = async (): Promise<BrokerCleanupEvidence> => ({
		phase: "lifecycle",
		sessionId,
		metadataRoot: stateRoot,
		lifecycleParentIdentity: await fs.stat(path.dirname(markerPath), { bigint: true }).then(stat => ({
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
		})),
		lifecycleDeleteMetadata: true,
		lifecycleFiles: [
			{
				path: markerPath,
				identity: await capture(markerPath),
				attempt: 1,
				plannedPath: path.join(stateRoot, "sdk", ".gjc-delete-oversized-marker"),
			},
			{
				path: readyPath,
				identity: await capture(readyPath),
				attempt: 1,
				plannedPath: path.join(stateRoot, "sdk", ".gjc-delete-oversized-ready"),
			},
		],
	});
	try {
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		const valid = canonicalJson({
			pid: process.pid,
			effectMarker: "oversized-replay",
			incarnation: "oversized-replay",
		});
		await fs.writeFile(markerPath, `${valid}${" ".repeat(4096)}`);
		await fs.writeFile(readyPath, valid);
		await broker.start();
		let response = await executeLifecycle(broker, "session.delete", request, "oversized-marker", await cleanup());
		expect(response.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect((await fs.stat(markerPath)).size).toBeGreaterThan(4096);
		await fs.writeFile(markerPath, valid);
		await fs.writeFile(readyPath, `${valid}${" ".repeat(4096)}`);
		response = await executeLifecycle(broker, "session.delete", request, "oversized-ready", await cleanup());
		expect(response.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect((await fs.stat(readyPath)).size).toBeGreaterThan(4096);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker rejects duplicate lifecycle marker replay authorities without unlinking siblings", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-duplicate-lifecycle-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "duplicate-lifecycle-replay";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const request = { cwd: root, stateRoot, sessionId };
	const key = "duplicate-lifecycle-replay";
	let broker: Broker | undefined;
	try {
		const marker = { pid: process.pid, effectMarker: "duplicate-replay", incarnation: "duplicate-replay" };
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(markerPath, canonicalJson(marker));
		await fs.writeFile(readyPath, canonicalJson(marker));
		const [markerStat, markerBytes, readyBytes] = await Promise.all([
			fs.stat(markerPath, { bigint: true }),
			fs.readFile(markerPath),
			fs.readFile(readyPath),
		]);
		const identity = await deriveIdempotencyIdentity(
			agentDir,
			"session.delete",
			key,
			createHash("sha256").update(canonicalJson({ sessionId })).digest("hex"),
		);
		const ledger = await new LifecycleLedger(agentDir).open();
		await ledger.begin(identity, deleteRequestHash(request));
		const cleanupFile = (plannedPath: string) => ({
			path: markerPath,
			identity: {
				dev: markerStat.dev.toString(),
				ino: markerStat.ino.toString(),
				size: Number(markerStat.size),
				mtimeNs: markerStat.mtimeNs.toString(),
				sha256: createHash("sha256").update(markerBytes).digest("hex"),
			},
			attempt: 1,
			plannedPath,
		});
		await ledger.transition(identity, "effect_started", {
			intendedSessionId: sessionId,
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "Lifecycle cleanup is pending.",
					cleanup: {
						phase: "lifecycle",
						lifecycleDeleteMetadata: true,
						sessionId,
						metadataRoot: stateRoot,
						lifecycleFiles: [
							cleanupFile(path.join(stateRoot, "sdk", ".gjc-delete-one")),
							cleanupFile(path.join(stateRoot, "sdk", ".gjc-delete-two")),
						],
					},
				},
			},
		});
		broker = new Broker({ agentDir });
		await broker.start();
		await expect(broker.handleRequest("session.delete", request, key)).resolves.toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		await expect(fs.readFile(markerPath)).resolves.toEqual(markerBytes);
		await expect(fs.readFile(readyPath)).resolves.toEqual(readyBytes);
	} finally {
		await broker?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);
test("broker rejects a ready-only lifecycle replay entry without marker authority", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-ready-only-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "ready-only-lifecycle-replay";
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const request = { cwd: root, stateRoot, sessionId };
	const key = "ready-only-lifecycle-replay";
	let broker: Broker | undefined;
	try {
		const marker = { pid: process.pid, effectMarker: "ready-only-replay", incarnation: "ready-only-replay" };
		await fs.mkdir(path.dirname(readyPath), { recursive: true });
		await fs.writeFile(readyPath, canonicalJson(marker));
		const [readyStat, readyBytes] = await Promise.all([fs.stat(readyPath, { bigint: true }), fs.readFile(readyPath)]);
		const identity = await deriveIdempotencyIdentity(
			agentDir,
			"session.delete",
			key,
			createHash("sha256").update(canonicalJson({ sessionId })).digest("hex"),
		);
		const ledger = await new LifecycleLedger(agentDir).open();
		await ledger.begin(identity, deleteRequestHash(request));
		await ledger.transition(identity, "effect_started", {
			intendedSessionId: sessionId,
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "Lifecycle cleanup is pending.",
					cleanup: {
						phase: "lifecycle",
						lifecycleDeleteMetadata: true,
						sessionId,
						metadataRoot: stateRoot,
						lifecycleFiles: [
							{
								path: readyPath,
								identity: {
									dev: readyStat.dev.toString(),
									ino: readyStat.ino.toString(),
									size: Number(readyStat.size),
									mtimeNs: readyStat.mtimeNs.toString(),
									sha256: createHash("sha256").update(readyBytes).digest("hex"),
								},
								attempt: 1,
								plannedPath: path.join(stateRoot, "sdk", ".gjc-delete-ready-only"),
							},
						],
					},
				},
			},
		});
		broker = new Broker({ agentDir });
		await broker.start();
		await expect(broker.handleRequest("session.delete", request, key)).resolves.toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		await expect(fs.readFile(readyPath)).resolves.toEqual(readyBytes);
	} finally {
		await broker?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);
test("broker fails closed when a lifecycle ready sibling is swapped after marker reconciliation", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-lifecycle-swap-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "lifecycle-swap-replay";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const preservePath = path.join(root, "preserve-ready-user-data");
	const request = { cwd: root, stateRoot, sessionId };
	const key = "lifecycle-swap-replay";
	let broker: Broker | undefined;
	try {
		const marker = { pid: process.pid, effectMarker: "swap-replay", incarnation: "swap-replay" };
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(markerPath, canonicalJson(marker));
		await fs.writeFile(readyPath, canonicalJson(marker));
		await fs.writeFile(preservePath, "preserve this user data");
		const captures = await Promise.all(
			[markerPath, readyPath].map(async file => ({
				path: file,
				stat: await fs.stat(file, { bigint: true }),
				bytes: await fs.readFile(file),
			})),
		);
		const lifecycleParent = await fs.stat(path.dirname(markerPath), { bigint: true });
		const identity = await deriveIdempotencyIdentity(
			agentDir,
			"session.delete",
			key,
			createHash("sha256").update(canonicalJson({ sessionId })).digest("hex"),
		);
		const ledger = await new LifecycleLedger(agentDir).open();
		await ledger.begin(identity, deleteRequestHash(request));
		await ledger.transition(identity, "effect_started", {
			intendedSessionId: sessionId,
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "Lifecycle cleanup is pending.",
					cleanup: {
						phase: "lifecycle",
						lifecycleDeleteMetadata: true,
						sessionId,
						metadataRoot: stateRoot,
						lifecycleParentIdentity: {
							dev: lifecycleParent.dev.toString(),
							ino: lifecycleParent.ino.toString(),
						},
						lifecycleFiles: captures.map(({ path: file, stat, bytes }) => ({
							path: file,
							identity: {
								dev: stat.dev.toString(),
								ino: stat.ino.toString(),
								nlink: stat.nlink.toString(),
								size: Number(stat.size),
								mtimeNs: stat.mtimeNs.toString(),
								sha256: createHash("sha256").update(bytes).digest("hex"),
							},
							attempt: 1,
							plannedPath: path.join(stateRoot, "sdk", `.gjc-delete-swap-${path.basename(file)}`),
						})),
					},
				},
			},
		});
		broker = new Broker({ agentDir });
		await broker.start();
		setLifecycleCleanupHookForTest(broker, () => {
			writeFileSync(readyPath, "replaced before unlink");
			renameSync(preservePath, `${preservePath}.moved`);
			writeFileSync(preservePath, "preserve this user data");
		});
		await expect(broker.handleRequest("session.delete", request, key)).resolves.toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		await expect(fs.readFile(readyPath, "utf8")).resolves.toBe("replaced before unlink");
		await expect(fs.readFile(preservePath, "utf8")).resolves.toBe("preserve this user data");
	} finally {
		await broker?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);
test("broker terminalizes default command resolver failures", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-resolver-failure-"));
	const agentDir = path.join(root, "agent");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const broker = new Broker({ agentDir });
	try {
		delete process.env.GJC_SDK_SESSION_COMMAND;
		setLifecycleCommandResolverForTest(broker, () => {
			throw new Error("SDK internal launch refused: compiled-runtime marker evidence is inconsistent.");
		});
		await broker.start();
		const requestId = "resolver-failure-terminal-receipt";
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: root, stateRoot: path.join(root, ".gjc", "state") },
			requestId,
		);
		expect(response).toEqual({
			ok: false,
			error: {
				code: "spawn_failed",
				message:
					"Unable to spawn session: SDK internal launch refused: compiled-runtime marker evidence is inconsistent.",
			},
		});
		expect(
			await broker.handleRequest(
				"session.create",
				{ cwd: root, stateRoot: path.join(root, ".gjc", "state") },
				requestId,
			),
		).toEqual(response);
		const terminal = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>)
			.findLast(row => row.state === "terminal_error");
		expect(terminal?.response).toEqual(response);
	} finally {
		setLifecycleCommandResolverForTest(broker, undefined);
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker preserves spawn_failed when the ChildProcess emits an error before PID ownership", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-child-error-"));
	const broker = new Broker({ agentDir: path.join(root, "agent") });
	try {
		setLifecycleCommandResolverForTest(broker, () => ({ file: path.join(root, "missing-gjc"), args: [] }));
		await broker.start();
		await expect(
			broker.handleRequest("session.create", { cwd: root }, "child-error-before-pid"),
		).resolves.toMatchObject({
			ok: false,
			error: { code: "spawn_failed", message: expect.stringContaining("ENOENT") },
		});
	} finally {
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker reports child exit status without publishing detached-host stderr", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-child-diagnostic-"));
	const broker = new Broker({ agentDir: path.join(root, "agent") });
	try {
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["-e", "process.stderr.write('child-startup-failed' + 'x'.repeat(64 * 1024)); process.exit(23)"],
		}));
		await broker.start();
		await expect(
			broker.handleRequest(
				"session.create",
				{ cwd: root, readinessTimeoutMs: 4_000 },
				"child-diagnostic-before-readiness",
			),
		).resolves.toMatchObject({
			ok: false,
			error: {
				code: "spawn_failed",
				message: expect.stringContaining("exit=23"),
			},
		});
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: 4_000 },
			"child-diagnostic-before-readiness",
		);
		expect(response).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining("exit=23") },
		});
		expect(JSON.stringify(response)).not.toContain("child-startup-failed");
		const sdkDirectory = path.join(root, ".gjc", "state", "sdk");
		const names = await fs.readdir(sdkDirectory).catch(() => [] as string[]);
		expect(names.some(name => name.includes(".lifecycle.stderr.") && name.endsWith(".log"))).toBe(false);
	} finally {
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("reaps only lifecycle markers whose exact owner is proven dead", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-marker-reap-"));
	const sdk = path.join(root, ".gjc", "state", "sdk");
	const deadId = "dead-session";
	const liveId = "live-session";
	const unreadableId = "unreadable-session";
	try {
		await fs.mkdir(sdk, { recursive: true });
		const dead = { pid: 999_999_999, effectMarker: "dead", incarnation: "linux:1" };
		const live = { pid: process.pid, effectMarker: "live", incarnation: await incarnation(process.pid) };
		await Bun.write(path.join(sdk, `${deadId}.lifecycle.json`), JSON.stringify(dead));
		await Bun.write(path.join(sdk, `${deadId}.lifecycle.ready.json`), JSON.stringify(dead));
		await Bun.write(path.join(sdk, `${liveId}.lifecycle.json`), JSON.stringify(live));
		await Bun.write(path.join(sdk, `${unreadableId}.lifecycle.json`), "not lifecycle JSON");
		const expiredAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await fs.utimes(path.join(sdk, `${deadId}.lifecycle.json`), expiredAt, expiredAt);

		expect(await reapDeadLifecycleMarkers(path.dirname(sdk))).toBe(1);
		await expect(Bun.file(path.join(sdk, `${deadId}.lifecycle.json`)).exists()).resolves.toBe(false);
		await expect(Bun.file(path.join(sdk, `${deadId}.lifecycle.ready.json`)).exists()).resolves.toBe(false);
		await expect(Bun.file(path.join(sdk, `${liveId}.lifecycle.json`)).exists()).resolves.toBe(true);
		await expect(Bun.file(path.join(sdk, `${unreadableId}.lifecycle.json`)).exists()).resolves.toBe(true);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a zero-byte lifecycle marker does not abort the dead-marker sweep", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-marker-zero-"));
	const stateRoot = path.join(root, ".gjc", "state");
	const sdk = path.join(stateRoot, "sdk");
	const dead = { pid: 999_999_999, effectMarker: "dead", incarnation: "linux:1" };
	try {
		await fs.mkdir(sdk, { recursive: true });
		const expiredAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
		const zeroPrimaryPath = path.join(sdk, "zero-primary.lifecycle.json");
		const zeroReadyPrimaryPath = path.join(sdk, "zero-ready.lifecycle.json");
		const zeroReadyPath = path.join(sdk, "zero-ready.lifecycle.ready.json");
		const validId = "valid-dead";
		const validMarkerPath = path.join(sdk, `${validId}.lifecycle.json`);
		const validReadyPath = path.join(sdk, `${validId}.lifecycle.ready.json`);
		await Bun.write(zeroPrimaryPath, "");
		await Bun.write(zeroReadyPrimaryPath, JSON.stringify(dead));
		await Bun.write(zeroReadyPath, "");
		await Bun.write(validMarkerPath, JSON.stringify(dead));
		await Bun.write(validReadyPath, JSON.stringify(dead));
		for (const file of [zeroReadyPrimaryPath, validMarkerPath]) await fs.utimes(file, expiredAt, expiredAt);

		expect(await reapDeadLifecycleMarkers(stateRoot)).toBe(1);
		await expect(Bun.file(validMarkerPath).exists()).resolves.toBe(false);
		await expect(Bun.file(validReadyPath).exists()).resolves.toBe(false);
		await expect(Bun.file(zeroPrimaryPath).exists()).resolves.toBe(true);
		await expect(Bun.file(zeroReadyPrimaryPath).exists()).resolves.toBe(true);
		await expect(Bun.file(zeroReadyPath).exists()).resolves.toBe(true);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("bounds stale lifecycle marker inspection even when candidates are not reapable", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-marker-limit-"));
	const stateRoot = path.join(root, ".gjc", "state");
	const sdk = path.join(stateRoot, "sdk");
	const originalKill = process.kill;
	let observations = 0;
	try {
		await fs.mkdir(sdk, { recursive: true });
		const live = { pid: process.pid, effectMarker: "live", incarnation: await incarnation(process.pid) };
		for (let index = 0; index < 5; index += 1)
			await Bun.write(path.join(sdk, `live-${index}.lifecycle.json`), JSON.stringify(live));
		process.kill = ((pid, signal) => {
			observations += 1;
			return originalKill.call(process, pid, signal);
		}) as typeof process.kill;

		expect(await reapDeadLifecycleMarkers(stateRoot, 2)).toBe(0);
		expect(observations).toBe(2);
	} finally {
		process.kill = originalKill;
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("does not follow lifecycle sdk symlinks or partially reap an unsafe ready sibling", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-marker-safety-"));
	const stateRoot = path.join(root, ".gjc", "state");
	const redirectedSdk = path.join(root, "redirected-sdk");
	const dead = { pid: 999_999_999, effectMarker: "dead", incarnation: "linux:1" };
	try {
		await fs.mkdir(redirectedSdk, { recursive: true });
		await fs.mkdir(stateRoot, { recursive: true });
		await fs.symlink(redirectedSdk, path.join(stateRoot, "sdk"));
		await Bun.write(path.join(redirectedSdk, "redirected.lifecycle.json"), JSON.stringify(dead));
		expect(await reapDeadLifecycleMarkers(stateRoot)).toBe(0);
		await expect(Bun.file(path.join(redirectedSdk, "redirected.lifecycle.json")).exists()).resolves.toBe(true);

		await fs.rm(path.join(stateRoot, "sdk"));
		await fs.mkdir(path.join(stateRoot, "sdk"));
		const markerPath = path.join(stateRoot, "sdk", "unsafe-ready.lifecycle.json");
		await Bun.write(markerPath, JSON.stringify(dead));
		await Bun.write(path.join(stateRoot, "sdk", "unsafe-ready.lifecycle.ready.json"), "unsafe ready sibling");
		const expiredAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await fs.utimes(markerPath, expiredAt, expiredAt);
		expect(await reapDeadLifecycleMarkers(stateRoot)).toBe(0);
		await expect(Bun.file(markerPath).exists()).resolves.toBe(true);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("retains the concrete spawn failure when cleanup proof is unavailable", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-spawn-failure-cause-"));
	const agentDir = path.join(root, "agent");
	const broker = new Broker({ agentDir });
	try {
		setLifecycleCommandResolverForTest(broker, () => {
			throw new Error("runtime executable is not a readable regular file.");
		});
		await broker.start();
		const response = await broker.handleRequest("session.create", { cwd: root }, "concrete-spawn-failure");
		expect(response).toEqual({
			ok: false,
			error: {
				code: "spawn_failed",
				message: "Unable to spawn session: runtime executable is not a readable regular file.",
			},
		});
	} finally {
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker rejects invalid and oversized readiness timeouts before spawning", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-timeout-"));
	const fixture = path.join(agentDir, "spawned.js");
	const spawnedPath = path.join(agentDir, "spawned");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const broker = new Broker({ agentDir });
	try {
		await fs.writeFile(
			fixture,
			`require("fs").writeFileSync(${JSON.stringify(spawnedPath)}, "spawned"); setInterval(() => {}, 1000);`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
		await broker.start();
		for (const readinessTimeoutMs of [0, 60_001]) {
			expect(
				await broker.handleRequest(
					"session.create",
					{ cwd: agentDir, readinessTimeoutMs },
					`invalid-timeout-${readinessTimeoutMs}`,
				),
			).toEqual({
				ok: false,
				error: {
					code: "invalid_input",
					message: "readinessTimeoutMs must be an integer between 4000 and 60000.",
				},
			});
		}
		await expect(fs.stat(spawnedPath)).rejects.toThrow();
	} finally {
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("broker propagates an owned lifecycle startup failure without semantic readiness or endpoint survivors", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-child-exit-"));
	const fixture = path.join(agentDir, "exit.js");
	const sessionIdPath = path.join(agentDir, "session-id");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const broker = new Broker({ agentDir });
	try {
		await fs.writeFile(
			fixture,
			`require('fs').writeFileSync(${JSON.stringify(sessionIdPath)}, process.env.GJC_SESSION_ID); setTimeout(() => process.exit(0), 100);`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
		await broker.start();
		const started = Date.now();
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: agentDir, readinessTimeoutMs: 4_000 },
			"child-exits",
		);
		expect(response).toMatchObject({ ok: false, error: { code: "terminal_uncertain", message: expect.any(String) } });
		expect(response).not.toMatchObject({ error: { code: "readiness_timeout" } });
		expect(Date.now() - started).toBeLessThan(1_000);
		const sessionId = await fs.readFile(sessionIdPath, "utf8");
		await expect(
			fs.stat(path.join(agentDir, ".gjc", "state", "sdk", `${sessionId}.lifecycle.ready.json`)),
		).rejects.toThrow();
		await expect(fs.stat(path.join(agentDir, ".gjc", "state", "sdk", `${sessionId}.json`))).rejects.toThrow();
		expect(await broker.handleRequest("session.list", {})).toMatchObject({
			ok: true,
			result: { sessions: [{ sessionId, terminalUncertain: true }] },
		});
	} finally {
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("broker preserves a code-less lifecycle startup failure message", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-startup-message-"));
	const agentDir = path.join(root, "agent");
	const fixture = path.join(root, "startup-failure.ts");
	const requestPath = path.join(root, "child-request.json");
	const pidPath = path.join(root, "child.pid");
	const exitPath = path.join(root, "child-exit");
	const deadlines = deriveLifecycleDeadlines(1_000, 4_000);
	let nowMs = deadlines.receivedAt;
	let publishedAt: number | undefined;
	const broker = new Broker({ agentDir });
	try {
		await fs.writeFile(
			fixture,
			`await Bun.write(${JSON.stringify(requestPath)}, process.env.GJC_SDK_LIFECYCLE_REQUEST!);
await Bun.write(${JSON.stringify(pidPath)}, String(process.pid));
const deadline = Date.now() + 15_000;
while (!(await Bun.file(${JSON.stringify(exitPath)}).exists()) && Date.now() < deadline) await Bun.sleep(1);
`,
		);
		setLifecycleCommandResolverForTest(broker, () => ({ file: process.execPath, args: ["run", fixture] }));
		setLifecycleTimingForTest(broker, {
			now: () => nowMs,
			sleep: async ms => {
				if (!(await Bun.file(pidPath).exists())) {
					await Bun.sleep(1);
					return;
				}
				nowMs += ms;
				if (publishedAt === undefined) {
					const request = (await Bun.file(requestPath).json()) as SessionLifecycleLaunchRequest;
					if (!request.stateRoot || !request.sessionId || !request.effectMarker)
						throw new Error("Expected the real startup fixture locator and effect marker.");
					const pid = Number(await Bun.file(pidPath).text());
					const incarnation = processIncarnation(pid);
					if (!incarnation) throw new Error("Expected the real startup fixture child incarnation.");
					await writeSessionLifecycleFailure(
						request.stateRoot,
						request.sessionId,
						request.effectMarker,
						{ phase: "startup", reason: "failed", message: "owned synthetic startup failure" },
						{
							endpointGeneration: null,
							fenced: true,
							runtimeRemoved: true,
							hostStopped: true,
							brokerRegistrationReleased: true,
						},
						undefined,
						incarnation,
						pid,
					);
					publishedAt = nowMs;
					await Bun.write(exitPath, "exit\n");
				}
				await Bun.sleep(1);
			},
		});
		await broker.start();
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: 4_000 },
			"code-less-startup-failure",
		);
		expect(response).toMatchObject({
			ok: false,
			error: { code: "spawn_failed", message: "owned synthetic startup failure" },
			startupFailure: {
				message: "owned synthetic startup failure",
				cleanupProof: { processExited: true, endpointRemoved: true, hostUnregistered: { state: "not_registered" } },
			},
		});
		expect(publishedAt).toBeDefined();
		expect(publishedAt!).toBeLessThan(deadlines.semanticReadyDeadlineAt);
		expect(nowMs).toBeLessThan(deadlines.lifecycleCleanupDeadlineAt);
	} finally {
		setLifecycleTimingForTest(broker, undefined);
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker replays immutable lifecycle cleanup after a crash immediately after an exact detach", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-ledger-crash-"));
	const agentDir = path.join(root, "agent");
	const fixture = path.join(root, "owned-startup-failure.ts");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	let crashing: Broker | undefined;
	let reopened: Broker | undefined;
	let normal: Broker | undefined;
	try {
		await fs.writeFile(
			fixture,
			`import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionIndex } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/sdk/broker/session-index.ts"))};
import { writeSessionLifecycleFailure } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/sdk/broker/lifecycle.ts"))};
const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST!);
const endpoint = path.join(request.stateRoot, "sdk", request.sessionId + ".json");
await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
await fs.writeFile(endpoint, JSON.stringify({ sessionId: request.sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "owned-startup-failure" }), { mode: 0o600 });
const index = await new SessionIndex(process.env.GJC_AGENT_DIR!).open();
const endpointGeneration = 1;
await index.append({ type: "host_registered", sessionId: request.sessionId, locator: { cwd: request.cwd, worktreeRoot: null, stateRoot: request.stateRoot }, endpointGeneration, pid: process.pid, endpointMtimeMs: (await fs.stat(endpoint)).mtimeMs, lifecycleRequestId: request.effectMarker });
const source = await fs.readFile(request.sessionPath);
const stat = await fs.stat(request.sessionPath, { bigint: true });
await writeSessionLifecycleFailure(request.stateRoot, request.sessionId, request.effectMarker, { phase: "startup", reason: "failed", message: "owned synthetic startup failure" }, { endpointGeneration, fenced: true, runtimeRemoved: true, hostStopped: true, brokerRegistrationReleased: true }, { digest: createHash("sha256").update(source).digest("hex"), identity: { dev: stat.dev.toString(), ino: stat.ino.toString(), size: Number(stat.size), mtimeMs: Number(stat.mtimeMs), mtimeNs: stat.mtimeNs.toString(), sha256: createHash("sha256").update(source).digest("hex") } });

await index.append({ type: "host_unregistered", sessionId: request.sessionId, locator: { cwd: request.cwd, worktreeRoot: null, stateRoot: request.stateRoot }, endpointGeneration, pid: process.pid, lifecycleRequestId: request.effectMarker });
await fs.rm(endpoint);
`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
		const saved = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
		await saved.ensureOnDisk();
		const sessionId = saved.getSessionId();
		const sessionPath = saved.getSessionFile();
		if (!sessionPath) throw new Error("Expected persisted resume transcript.");
		await saved.close();
		const request = { cwd: root, sessionId, sessionPath };

		crashing = new Broker({ agentDir });
		await crashing.start();
		setLifecycleCleanupHookForTest(crashing, () => {
			throw new Error("simulated crash after lifecycle exact detach");
		});
		await expect(crashing.handleRequest("session.resume", request, "post-fsync-crash")).rejects.toThrow(
			"simulated crash after lifecycle exact detach",
		);
		const crashRows = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const persisted = crashRows.findLast(row => row.state === "effect_started");
		if (!persisted?.response || typeof persisted.effectMarker !== "string")
			throw new Error("Expected persisted lifecycle cleanup intent.");
		const persistedResponse = persisted.response as BrokerResponse;
		expect(persistedResponse).toMatchObject({
			ok: false,
			error: {
				code: "cleanup_pending",
				cleanup: {
					phase: "lifecycle",
					lifecycleFiles: expect.arrayContaining([
						expect.objectContaining({
							path: expect.stringContaining(`${sessionId}.lifecycle.failure.`),
							identity: expect.objectContaining({ sha256: expect.any(String) }),
							plannedPath: expect.stringContaining(".gjc-delete-"),
						}),
					]),
				},
			},
		});
		const stateRoot = path.join(root, ".gjc", "state", "sdk");
		const artifact = path.join(stateRoot, `${sessionId}.lifecycle.failure.${persisted.effectMarker}.json`);
		const marker = path.join(stateRoot, `${sessionId}.lifecycle.json`);
		await expect(fs.stat(artifact)).rejects.toThrow();
		await expect(fs.stat(marker)).resolves.toBeDefined();

		await crashing.stop();
		crashing = undefined;
		reopened = new Broker({ agentDir });
		await reopened.start();
		setLifecycleCleanupHookForTest(reopened, () => {
			throw new Error("simulated repeated lifecycle cleanup failure");
		});
		await expect(reopened.handleRequest("session.resume", request, "post-fsync-crash")).rejects.toThrow(
			"simulated repeated lifecycle cleanup failure",
		);
		await reopened.stop();
		reopened = new Broker({ agentDir });
		await reopened.start();
		const replayed = await reopened.handleRequest("session.resume", request, "post-fsync-crash");
		expect(replayed).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
		await expect(fs.stat(artifact)).rejects.toThrow();
		await expect(fs.stat(marker)).rejects.toThrow();
		await reopened.stop();
		reopened = undefined;

		const normalRoot = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-ledger-normal-"));
		const normalAgentDir = path.join(normalRoot, "agent");
		const normalSaved = SessionManager.create(
			normalRoot,
			SessionManager.managedDestination(normalRoot, normalAgentDir),
		);
		try {
			await normalSaved.ensureOnDisk();
			const normalSessionPath = normalSaved.getSessionFile();
			if (!normalSessionPath) throw new Error("Expected persisted normal resume transcript.");
			const normalSessionId = normalSaved.getSessionId();
			await normalSaved.close();
			await fs.copyFile(fixture, path.join(normalRoot, "owned-startup-failure.ts"));
			process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${path.join(normalRoot, "owned-startup-failure.ts")}`;
			normal = new Broker({ agentDir: normalAgentDir });
			await normal.start();
			const normalResponse = await normal.handleRequest(
				"session.resume",
				{ cwd: normalRoot, sessionId: normalSessionId, sessionPath: normalSessionPath },
				"normal-after-verification",
			);
			expect(normalResponse).toMatchObject({
				ok: false,
				error: { code: "spawn_failed", message: "owned synthetic startup failure" },
			});
			const normalTerminal = (await fs.readFile(path.join(normalAgentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>)
				.findLast(row => row.state === "terminal_error");
			if (!normalTerminal || typeof normalTerminal.effectMarker !== "string")
				throw new Error("Expected normal terminal lifecycle record.");
			expect(normalTerminal.response).toEqual(normalResponse);
			expect(normalTerminal.responseDigest).toBe(
				createHash("sha256").update(canonicalJson(normalResponse)).digest("hex"),
			);
			await expect(
				fs.stat(
					path.join(
						normalRoot,
						".gjc",
						"state",
						"sdk",
						`${normalSessionId}.lifecycle.failure.${normalTerminal.effectMarker}.json`,
					),
				),
			).rejects.toThrow();
			await expect(
				fs.stat(path.join(normalRoot, ".gjc", "state", "sdk", `${normalSessionId}.lifecycle.json`)),
			).rejects.toThrow();
			expect({
				crashAfterDetachRecovered: await Promise.all([
					fs.stat(artifact).then(
						() => false,
						() => true,
					),
					fs.stat(marker).then(
						() => false,
						() => true,
					),
				]).then(values => values.every(Boolean)),
				normalPathEvidenceCleaned: await Promise.all([
					fs.stat(
						path.join(
							normalRoot,
							".gjc",
							"state",
							"sdk",
							`${normalSessionId}.lifecycle.failure.${normalTerminal.effectMarker}.json`,
						),
					),
					fs.stat(path.join(normalRoot, ".gjc", "state", "sdk", `${normalSessionId}.lifecycle.json`)),
				]).then(
					() => false,
					() => true,
				),
			}).toEqual({ crashAfterDetachRecovered: true, normalPathEvidenceCleaned: true });
		} finally {
			await normal?.stop();
			await normalSaved.close();
			await fs.rm(normalRoot, { recursive: true, force: true });
		}
	} finally {
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		await reopened?.stop();
		await crashing?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("session index rejects a stale unregister from an earlier matching PID-generation registration", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-session-index-unregister-"));
	const index = await new SessionIndex(agentDir).open();
	const host = spawnDisposableHost();
	const shared = {
		sessionId: "reused-registration",
		locator: { cwd: "fixture", worktreeRoot: null, stateRoot: path.join(agentDir, "state") },
		endpointGeneration: 5,
		pid: host.pid,
		lifecycleRequestId: "same-marker",
	};
	try {
		const first = await index.append({ type: "host_registered", ...shared });
		await index.append({ type: "host_unregistered", ...shared });
		const replacement = await index.append({ type: "host_registered", ...shared });
		expect(index.hostUnregisteredAfter(first)).toMatchObject({
			lifecycleRequestId: "same-marker",
		});
		expect(index.hostUnregisteredAfter(replacement)).toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("session index proves ordinary host unregistration using a newer matching registration sequence", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-session-index-ordinary-close-"));
	const index = await new SessionIndex(agentDir).open();
	const host = spawnDisposableHost();
	const shared = {
		sessionId: "ordinary-host",
		locator: { cwd: "fixture", worktreeRoot: null, stateRoot: path.join(agentDir, "state") },
		endpointGeneration: 6,
		pid: host.pid,
	};
	try {
		const registration = await index.append({ type: "host_registered", ...shared });
		await index.append({ type: "host_unregistered", ...shared });
		expect(index.hostUnregisteredAfter(registration)).toEqual({ indexSeq: registration.indexSeq + 1 });
		const replacement = await index.append({ type: "host_registered", ...shared });
		expect(index.hostUnregisteredAfter(replacement)).toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("broker records the resolved worktree state root and preserves pre-child preparation failures", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-lifecycle-worktree-prechild-"));
	const repo = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const worktreeName = "conflict";
	let worktreeRoot = "";
	const broker = new Broker({ agentDir });
	try {
		await fs.mkdir(repo, { recursive: true });
		for (const args of [
			["init"],
			["config", "user.email", "lifecycle@example.test"],
			["config", "user.name", "Lifecycle Test"],
		]) {
			const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		}
		await fs.writeFile(path.join(repo, "README"), "fixture\n");
		await fs.writeFile(path.join(repo, ".gitignore"), "/.worktrees\n");
		const committed = Bun.spawnSync(["git", "add", "README", ".gitignore"], {
			cwd: repo,
			stdout: "pipe",
			stderr: "pipe",
		});
		if (committed.exitCode !== 0) throw new Error(committed.stderr.toString());
		const commit = Bun.spawnSync(["git", "commit", "-m", "fixture"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
		if (commit.exitCode !== 0) throw new Error(commit.stderr.toString());
		const plannedWorktree = planLaunchWorktree(repo, { enabled: true, detached: false, name: worktreeName });
		if (!plannedWorktree.enabled) throw new Error("Expected enabled worktree plan");
		worktreeRoot = plannedWorktree.worktreePath;
		await fs.mkdir(worktreeRoot, { recursive: true });
		await fs.writeFile(path.join(worktreeRoot, "occupied"), "conflict\n");
		await broker.start();

		const response = await broker.handleRequest(
			"session.create",
			{
				cwd: repo,
				stateRoot: path.join(repo, ".gjc", "state"),
				target: { worktree: { enabled: true, name: worktreeName } },
			},
			"pre-child-worktree-conflict",
		);
		expect(response).toMatchObject({
			ok: false,
			error: { code: "spawn_failed", message: expect.stringContaining("worktree_path_conflict") },
		});
		const rows = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const terminal = rows.findLast(row => row.state === "terminal_error");
		expect(terminal).toMatchObject({
			response,
			effectIntent: {
				stateRoot: path.join(worktreeRoot, ".gjc", "state"),
				childOwnershipEstablished: false,
			},
		});

		const baseline = await broker.index.append({
			type: "host_registered",
			sessionId: "unrelated-session",
			locator: { cwd: repo, worktreeRoot: null, stateRoot: path.join(repo, ".gjc", "state") },
			endpointGeneration: 1,
			pid: process.pid,
		});
		const { checksum: _baselineChecksum, ...baselineEvent } = baseline;
		const pendingRegistration: Omit<SessionIndexEvent, "checksum"> = {
			...baselineEvent,
			indexSeq: baseline.indexSeq + 1,
			sessionId: "concurrent-worktree-owner",
			locator: {
				cwd: worktreeRoot,
				worktreeRoot,
				stateRoot: path.join(worktreeRoot, ".gjc", "state"),
			},
			ts: Date.now(),
		};
		const registration = { ...pendingRegistration, checksum: sessionIndexChecksum(pendingRegistration) };
		const indexPath = path.join(agentDir, "sdk", "sessions", "index.jsonl");
		const releaseIndexLock = await acquireFileLock(indexPath);
		const refreshSpy = vi.spyOn(broker.index, "refresh");
		let concurrentCreate: Promise<BrokerResponse> | undefined;
		try {
			concurrentCreate = broker.handleRequest(
				"session.create",
				{
					cwd: repo,
					stateRoot: path.join(repo, ".gjc", "state"),
					target: { worktree: { enabled: true, name: worktreeName } },
				},
				"concurrent-worktree-registration",
			);
			await waitFor(async () => (refreshSpy.mock.calls.length > 0 ? true : undefined), "locked worktree refresh");
			await fs.appendFile(indexPath, `${JSON.stringify(registration)}\n`);
		} finally {
			await releaseIndexLock();
			refreshSpy.mockRestore();
		}
		if (!concurrentCreate) throw new Error("Expected concurrent worktree creation request");
		expect(await concurrentCreate).toMatchObject({
			ok: false,
			error: {
				code: "worktree_in_use",
				message: expect.stringContaining("concurrent-worktree-owner"),
			},
		});
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);
test("broker preserves a settled response when terminal persistence read-back is unavailable", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-ledger-mismatch-"));
	const broker = new Broker({ agentDir });
	const originalReadTerminal = LifecycleLedger.prototype.readTerminal;
	try {
		await broker.start();
		LifecycleLedger.prototype.readTerminal = async () => ({ kind: "absent" });
		const response = await broker.handleRequest(
			"session.unknown",
			{ sessionId: "ledger-mismatch" },
			"ledger-mismatch",
		);
		expect(response).toEqual({
			ok: false,
			error: {
				code: "invalid_input",
				message: "Unknown lifecycle operation.",
			},
		});
		const rows = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(rows.findLast(row => row.operationKey === "session.unknown\0ledger-mismatch")).toMatchObject({
			state: "terminal_error",
			response,
		});
	} finally {
		LifecycleLedger.prototype.readTerminal = originalReadTerminal;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("successful create stays settled when terminal read-back is unavailable and the next create proceeds", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-terminal-readback-create-"));
	const agentDir = path.join(root, "agent");
	const broker = new Broker({ agentDir });
	const originalReadTerminal = LifecycleLedger.prototype.readTerminal;
	let firstSessionId: string | undefined;
	let secondSessionId: string | undefined;
	try {
		await broker.start();
		LifecycleLedger.prototype.readTerminal = async () => ({ kind: "absent" });
		const first = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: 10_000 },
			"terminal-readback-first",
		);
		expect(first.ok).toBe(true);
		if (!first.ok || typeof (first.result as { sessionId?: unknown }).sessionId !== "string")
			throw new Error("Expected the first create to succeed.");
		firstSessionId = (first.result as { sessionId: string }).sessionId;

		const firstRows = (await fs.readFile(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(firstRows.findLast(row => row.operationKey === "session.create\0terminal-readback-first")).toMatchObject({
			state: "terminal_ok",
			response: { ok: true, result: { sessionId: firstSessionId } },
		});

		LifecycleLedger.prototype.readTerminal = originalReadTerminal;
		const second = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: 10_000 },
			"terminal-readback-second",
		);
		expect(second.ok).toBe(true);
		if (!second.ok || typeof (second.result as { sessionId?: unknown }).sessionId !== "string")
			throw new Error("Expected the second create to succeed.");
		secondSessionId = (second.result as { sessionId: string }).sessionId;
	} finally {
		LifecycleLedger.prototype.readTerminal = originalReadTerminal;
		for (const [sessionId, key] of [
			[firstSessionId, "terminal-readback-close-first"],
			[secondSessionId, "terminal-readback-close-second"],
		] as const) {
			if (sessionId) await broker.handleRequest("session.close", { sessionId }, key).catch(() => undefined);
		}
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("broker distinguishes an absent ledger from a damaged ledger during create read-back", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-terminal-readback-source-"));
	const agentDir = path.join(root, "agent");
	const ledgerPath = path.join(agentDir, "sdk", "lifecycle-ledger.jsonl");
	const broker = new Broker({ agentDir });
	const originalReadTerminal = LifecycleLedger.prototype.readTerminal;
	const absentKey = "terminal-readback-source-absent";
	const damagedKey = "terminal-readback-source-damaged";
	let absentSessionId: string | undefined;
	let damagedSessionId: string | undefined;
	try {
		await broker.start();
		const readBackMode = new Map<string, "absent" | "damaged">([
			[await deriveIdempotencyIdentity(agentDir, "session.create", absentKey), "absent"],
			[await deriveIdempotencyIdentity(agentDir, "session.create", damagedKey), "damaged"],
		]);
		LifecycleLedger.prototype.readTerminal = async function (identity, requestHash) {
			const mode = readBackMode.get(identity);
			if (!mode) return originalReadTerminal.call(this, identity, requestHash);
			const displacedPath = `${ledgerPath}.${mode}`;
			let displaced = false;
			let damaged = false;
			try {
				await fs.rename(ledgerPath, displacedPath);
				displaced = true;
				if (mode === "damaged") {
					await fs.mkdir(ledgerPath);
					damaged = true;
				}
				return await originalReadTerminal.call(this, identity, requestHash);
			} finally {
				try {
					if (damaged) await fs.rm(ledgerPath, { recursive: true, force: true });
				} finally {
					if (displaced) await fs.rename(displacedPath, ledgerPath);
				}
			}
		};

		const absent = await broker.handleRequest("session.create", { cwd: root, readinessTimeoutMs: 10_000 }, absentKey);
		expect(absent.ok).toBe(true);
		if (!absent.ok || typeof (absent.result as { sessionId?: unknown }).sessionId !== "string")
			throw new Error("Expected the absent-source create to succeed.");
		absentSessionId = (absent.result as { sessionId: string }).sessionId;
		const absentIdentity = await deriveIdempotencyIdentity(agentDir, "session.create", absentKey);
		const absentRows = (await fs.readFile(ledgerPath, "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const absentOperationRows = absentRows.filter(row => row.identity === absentIdentity);
		expect(absentOperationRows.findLast(row => row.operationKey === `session.create\0${absentKey}`)).toMatchObject({
			state: "terminal_ok",
			response: { ok: true, result: { sessionId: absentSessionId } },
		});
		expect(absentOperationRows.some(row => row.state === "terminal_uncertain")).toBe(false);

		const damaged = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: 10_000 },
			damagedKey,
		);
		expect(damaged).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		const damagedIdentity = await deriveIdempotencyIdentity(agentDir, "session.create", damagedKey);
		const damagedRows = (await fs.readFile(ledgerPath, "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const damagedOperationRows = damagedRows.filter(row => row.identity === damagedIdentity);
		// The broker writes its terminal row before verifying persistence. A damaged
		// read-back makes the caller's answer conservative (`terminal_uncertain`), but
		// the ledger keeps the proven terminal row: proven terminal records admit no
		// successor, so the identity still replays the real create result on reopen.
		const damagedTerminal = damagedOperationRows.findLast(
			row => row.operationKey === `session.create\0${damagedKey}`,
		);
		expect(damagedTerminal).toMatchObject({ state: "terminal_ok" });
		expect(damagedOperationRows.some(row => row.state === "terminal_uncertain")).toBe(false);
		const damagedSessionIdFromLedger = (damagedTerminal?.response as { result?: { sessionId?: unknown } } | undefined)
			?.result?.sessionId;
		if (typeof damagedSessionIdFromLedger === "string") damagedSessionId = damagedSessionIdFromLedger;
	} finally {
		LifecycleLedger.prototype.readTerminal = originalReadTerminal;
		for (const [sessionId, key] of [
			[absentSessionId, "terminal-readback-source-close-absent"],
			[damagedSessionId, "terminal-readback-source-close-damaged"],
		] as const) {
			if (sessionId) await broker.handleRequest("session.close", { sessionId }, key).catch(() => undefined);
		}
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("broker marks a terminal outcome uncertain only when readable evidence conflicts", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-terminal-conflict-"));
	const broker = new Broker({ agentDir });
	const originalReadTerminal = LifecycleLedger.prototype.readTerminal;
	try {
		await broker.start();
		LifecycleLedger.prototype.readTerminal = async function (identity, requestHash) {
			const readBack = await originalReadTerminal.call(this, identity, requestHash);
			// Only a *readable* row is tampered with here: the point of this case is that a
			// decodable row whose contents disagree goes uncertain, which is a different
			// path from an absent read-back and from a rejected one.
			return readBack.kind === "terminal"
				? {
						kind: "terminal" as const,
						entry: {
							...readBack.entry,
							response: { ok: false, error: { code: "tampered", message: "readable conflict" } },
						},
					}
				: readBack;
		};
		const response = await broker.handleRequest(
			"session.unknown",
			{ sessionId: "terminal-conflict" },
			"terminal-conflict",
		);
		expect(response).toMatchObject({
			ok: false,
			error: {
				code: "terminal_uncertain",
				message:
					"Lifecycle terminal evidence could not be verified after persistence; retained artifacts require reconciliation.",
			},
		});
	} finally {
		LifecycleLedger.prototype.readTerminal = originalReadTerminal;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("broker rejects a ready foreign host for the spawned session id", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-foreign-ready-"));
	const stateRoot = path.join(agentDir, ".gjc", "state");
	const fixture = path.join(agentDir, "foreign.js");
	const foreignIdPath = path.join(agentDir, "foreign-session-id");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const previousEndpoint = process.env.GJC_FOREIGN_ENDPOINT_URL;
	let replayRequests = 0;
	const foreign = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request)) return;
			return new Response("WebSocket required", { status: 426 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "hello", connectionId: "foreign" }));
			},
			message(socket, message) {
				const frame = JSON.parse(String(message)) as { id?: string; type?: string };
				if (frame.type !== "event_replay" || !frame.id) return;
				replayRequests++;
				void fs.readFile(foreignIdPath, "utf8").then(sessionId =>
					socket.send(
						JSON.stringify({
							type: "event_replay_result",
							id: frame.id,
							ok: true,
							events: [{ type: "event", name: "session_ready", sessionId, generation: 1 }],
						}),
					),
				);
			},
		},
	});
	const broker = new Broker({ agentDir });
	try {
		await fs.writeFile(
			fixture,
			`
const fs=require('fs'), path=require('path'), crypto=require('crypto');
const root=process.env.GJC_STATE_ROOT, id=process.env.GJC_SESSION_ID, agent=process.env.GJC_AGENT_DIR;
fs.mkdirSync(path.join(root,'sdk'),{recursive:true});
fs.writeFileSync(path.join(agent,'foreign-session-id'),id);
const endpoint=path.join(root,'sdk',id+'.json');
fs.writeFileSync(endpoint,JSON.stringify({sessionId:id,pid:process.ppid,url:process.env.GJC_FOREIGN_ENDPOINT_URL,token:'foreign'}));
const m=fs.statSync(endpoint).mtimeMs;
const log=path.join(agent,'sdk','sessions','index.jsonl');fs.mkdirSync(path.dirname(log),{recursive:true});const indexSeq=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').filter(Boolean).length+1:1;
const event={type:'host_registered',sessionId:id,locator: { cwd: 'foreign', worktreeRoot: null, stateRoot: root },endpointGeneration:1,pid:process.ppid,endpointMtimeMs:m,version:1,indexSeq,ts:Date.now()};
event.checksum=crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');fs.appendFileSync(log,JSON.stringify(event)+'\\n');
setInterval(()=>{},1000);
`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
		process.env.GJC_FOREIGN_ENDPOINT_URL = `ws://127.0.0.1:${foreign.port}`;
		await broker.start();
		expect(
			await broker.handleRequest(
				"session.create",
				{ cwd: agentDir, stateRoot, readinessTimeoutMs: 4_000 },
				"foreign-ready",
			),
		).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect((await fs.readFile(foreignIdPath, "utf8")).length).toBeGreaterThan(0);
		expect(replayRequests).toBe(0);
	} finally {
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		if (previousEndpoint === undefined) delete process.env.GJC_FOREIGN_ENDPOINT_URL;
		else process.env.GJC_FOREIGN_ENDPOINT_URL = previousEndpoint;
		foreign.stop(true);
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("broker fences ambiguous state roots from checkpoint, endpoint, and resume authority until one resolves", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-ambiguous-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const alternateStateRoot = path.join(root, ".gjc", "alternate-state");
	const broker = new Broker({ agentDir });
	const source = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
	await source.ensureOnDisk();
	const sessionId = source.getSessionId();
	const sessionPath = source.getSessionFile();
	if (!sessionPath) throw new Error("Expected a saved session path.");
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	let launchAttempts = 0;
	try {
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "current-token" }),
		);
		const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		await broker.start();
		setLifecycleCommandResolverForTest(broker, () => {
			launchAttempts += 1;
			return { file: "/bin/false", args: [] };
		});
		const alternate = await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot: alternateStateRoot },
			endpointGeneration: 1,
			pid: process.pid,
			endpointMtimeMs: 1,
		});
		const current = await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 2,
			pid: process.pid,
			endpointMtimeMs,
		});
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({
				sessionId,
				endpointGeneration: current.endpointGeneration,
				ambiguous: true,
				live: false,
			}),
		]);
		const ambiguousSeq = broker.index.indexSeq;
		expect(await broker.heartbeatSessions()).toBe(0);
		expect(broker.index.indexSeq).toBe(ambiguousSeq);
		expect(await reapDeadSessionRegistrations({ index: broker.index })).toEqual([]);
		expect(broker.index.indexSeq).toBe(ambiguousSeq);
		expect(await broker.handleRequest("session.get_endpoint", { sessionId })).toEqual({
			ok: false,
			error: { code: "resource_gone", message: "session endpoint record is gone" },
		});
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"ambiguous-resume",
			),
		).toEqual({
			ok: false,
			error: { code: "endpoint_stale", message: "Session authority is ambiguous and cannot be resumed safely." },
		});
		expect(launchAttempts).toBe(0);

		await broker.index.append({
			type: "host_unregistered",
			sessionId,
			locator: alternate.locator,
			endpointGeneration: alternate.endpointGeneration,
			pid: alternate.pid,
			...(alternate.processIncarnation === undefined ? {} : { processIncarnation: alternate.processIncarnation }),
			...(alternate.hostIncarnation === undefined ? {} : { hostIncarnation: alternate.hostIncarnation }),
		});
		expect(await broker.heartbeatSessions()).toBe(1);
		expect(await broker.handleRequest("session.get_endpoint", { sessionId })).toMatchObject({
			ok: true,
			result: { sessionId, pid: process.pid, token: "current-token" },
		});
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"resolved-resume",
			),
		).toMatchObject({
			ok: true,
			result: {
				sessionId,
				endpointGeneration: current.endpointGeneration,
				reused: true,
				endpoint: { token: "current-token" },
			},
		});

		const originalHandleRequest = broker.handleRequest.bind(broker);
		let racingOwner: SessionIndexEvent | undefined;
		broker.handleRequest = async (operation, input, idempotencyKey) => {
			const response = await originalHandleRequest(operation, input, idempotencyKey);
			if (operation === "session.get_endpoint" && input.sessionId === sessionId && racingOwner === undefined) {
				racingOwner = await broker.index.append({
					type: "host_registered",
					sessionId,
					locator: { cwd: root, worktreeRoot: null, stateRoot: alternateStateRoot },
					endpointGeneration: alternate.endpointGeneration,
					pid: process.pid,
					endpointMtimeMs: 1,
				});
			}
			return response;
		};
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"racing-owner-resume",
			),
		).toEqual({
			ok: false,
			error: {
				code: "endpoint_stale",
				message: "Session authority became ambiguous while it was being verified.",
			},
		});
		broker.handleRequest = originalHandleRequest;
		if (!racingOwner) throw new Error("Expected the competing live owner to be registered.");
		await broker.index.append({
			type: "host_unregistered",
			sessionId,
			locator: racingOwner.locator,
			endpointGeneration: racingOwner.endpointGeneration,
			pid: racingOwner.pid,
			...(racingOwner.processIncarnation === undefined
				? {}
				: { processIncarnation: racingOwner.processIncarnation }),
			...(racingOwner.hostIncarnation === undefined ? {} : { hostIncarnation: racingOwner.hostIncarnation }),
		});

		const replayAlternate = await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot: alternateStateRoot },
			endpointGeneration: alternate.endpointGeneration,
			pid: process.pid,
			endpointMtimeMs: 1,
		});
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: root, stateRoot, sessionId, sessionPath },
				"resolved-resume",
			),
		).toEqual({
			ok: false,
			error: { code: "resource_gone", message: "session endpoint record is gone" },
		});
		await broker.index.append({
			type: "host_unregistered",
			sessionId,
			locator: replayAlternate.locator,
			endpointGeneration: replayAlternate.endpointGeneration,
			pid: replayAlternate.pid,
			...(replayAlternate.processIncarnation === undefined
				? {}
				: { processIncarnation: replayAlternate.processIncarnation }),
			...(replayAlternate.hostIncarnation === undefined ? {} : { hostIncarnation: replayAlternate.hostIncarnation }),
		});
	} finally {
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});
test("broker promotes the lower-generation root after the higher-generation root terminates", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-ambiguous-reverse-"));
	const agentDir = path.join(root, "agent");
	const currentStateRoot = path.join(root, ".gjc", "state");
	const alternateRepo = path.join(root, "alternate-worktree");
	const alternateStateRoot = path.join(alternateRepo, ".gjc", "state");
	const broker = new Broker({ agentDir });
	const sessionId = "reverse-root";
	const endpointPath = path.join(alternateStateRoot, "sdk", `${sessionId}.json`);
	try {
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "alternate-token" }),
		);
		const alternateEndpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		await broker.start();
		const alternate = await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: alternateRepo, worktreeRoot: null, stateRoot: alternateStateRoot },
			endpointGeneration: 1,
			pid: process.pid,
			endpointMtimeMs: alternateEndpointMtimeMs,
		});
		const current = await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot: currentStateRoot },
			endpointGeneration: 2,
			pid: process.pid,
			endpointMtimeMs: 1,
		});
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId, endpointGeneration: current.endpointGeneration, ambiguous: true }),
		]);

		await broker.index.append({
			type: "host_unregistered",
			sessionId,
			locator: current.locator,
			endpointGeneration: current.endpointGeneration,
			pid: current.pid,
			...(current.processIncarnation === undefined ? {} : { processIncarnation: current.processIncarnation }),
			...(current.hostIncarnation === undefined ? {} : { hostIncarnation: current.hostIncarnation }),
		});
		expect(await broker.heartbeatSessions()).toBe(1);
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({
				sessionId,
				locator: alternate.locator,
				endpointGeneration: alternate.endpointGeneration,
				ambiguous: false,
				live: true,
			}),
		]);
		expect(await broker.handleRequest("session.get_endpoint", { sessionId })).toMatchObject({
			ok: true,
			result: { sessionId, pid: process.pid, token: "alternate-token" },
		});
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});
test("broker refuses a stale registered PID when no durable effect marker proves ownership", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-stale-"));
	const stateRoot = path.join(agentDir, "state");
	const broker = new Broker({ agentDir });
	const host = spawnDisposableHost();
	try {
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId: "stale",
			locator: { cwd: "fixture", worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: host.pid,
		});
		expect(await broker.handleRequest("session.close", { sessionId: "stale" }, "stale-close")).toEqual({
			ok: false,
			error: { code: "endpoint_stale", message: "session endpoint is stale" },
		});

		expect(host.exitCode).toBeNull();
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("broker closes a live host whose workspace state root is gone using its registered incarnation", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-lost-workspace-"));
	// The workspace — and with it the spawn-time lifecycle marker and endpoint —
	// was deleted while the host kept running, which is exactly how an orphan that
	// still serves its original source outlives every later close attempt.
	const stateRoot = path.join(agentDir, "deleted-workspace", ".gjc", "state");
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	const pid = child.pid;
	const broker = new Broker({ agentDir });
	try {
		await broker.start();
		const incarnation = processIncarnation(pid);
		expect(incarnation).toBeString();

		await broker.index.append({
			type: "host_registered",
			sessionId: "wrong-incarnation",
			locator: { cwd: "fixture", worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid,
			processIncarnation: `${incarnation}-recycled`,
			lifecycleRequestId: "wrong-incarnation-request",
		});
		expect(await broker.handleRequest("session.close", { sessionId: "wrong-incarnation" }, "recycled-close")).toEqual(
			{
				ok: false,
				error: {
					code: "terminal_uncertain",
					message:
						"Session did not close after SIGTERM and its durable process identity could not be verified for SIGKILL.",
				},
			},
		);
		expect(child.exitCode).toBeNull();

		await broker.index.append({
			type: "host_registered",
			sessionId: "orphan",
			locator: { cwd: "fixture", worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid,
			processIncarnation: incarnation,
			lifecycleRequestId: "orphan-request",
		});
		const closed = await broker.handleRequest("session.close", { sessionId: "orphan" }, "orphan-close");
		expect(closed).toMatchObject({ ok: true, result: { sessionId: "orphan" } });
		expect(await child.exited).toBe(143);
		// The killed host never withdrew its own registration, so the broker owes the
		// index that retirement; leaving it open would keep advertising a dead session.
		expect(await broker.handleRequest("session.list", {})).toMatchObject({
			ok: true,
			result: {
				sessions: [
					expect.objectContaining({ sessionId: "wrong-incarnation" }),
					expect.objectContaining({ sessionId: "orphan", terminal: true, live: false }),
				],
			},
		});
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
}, 15_000);

test("broker refuses same-generation close authority from a prior endpoint incarnation", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-close-incarnation-"));
	const stateRoot = path.join(agentDir, "state");
	const sessionId = "successor";
	const endpoint = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const broker = new Broker({ agentDir });
	const host = spawnDisposableHost();
	try {
		await broker.start();
		await fs.mkdir(path.dirname(endpoint), { recursive: true });
		await fs.writeFile(
			endpoint,
			JSON.stringify({ sessionId, pid: host.pid, url: "ws://127.0.0.1:1", token: "successor-token" }),
		);
		const endpointMtimeMs = (await fs.stat(endpoint)).mtimeMs;
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: "fixture", worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: host.pid,
			endpointMtimeMs,
		});
		const staleEndpointIncarnation = createHash("sha256")
			.update(
				JSON.stringify({
					endpointGeneration: 1,
					endpointMtimeMs: endpointMtimeMs - 1,
					pid: host.pid,
					sessionId,
				}),
			)
			.digest("hex");
		expect(
			await broker.handleRequest(
				"session.close",
				{ sessionId, endpointGeneration: 1, endpointIncarnation: staleEndpointIncarnation },
				"stale-incarnation-close",
			),
		).toEqual({ ok: false, error: { code: "endpoint_stale", message: "session endpoint is stale" } });
		expect(await fs.readFile(endpoint, "utf8")).toContain("successor-token");
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("dead endpoint cleanup preserves a successor rebound between capture and native unlink", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-dead-endpoint-rebind-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "dead-endpoint-rebind";
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const successorPath = path.join(stateRoot, "sdk", `${sessionId}.successor.json`);
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);

	const child = Bun.spawn(["/bin/sleep", "30"]);
	const broker = new Broker({ agentDir });
	const originalExactUnlink = native.exactUnlink.bind(native);
	let intercepted = false;
	const originalHandleRequest = broker.handleRequest.bind(broker);

	try {
		const childIncarnation = await waitFor(
			async () => processIncarnation(child.pid) ?? undefined,
			"child incarnation",
		);

		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: child.pid, url: "ws://127.0.0.1:1", token: "retired-token" }),
		);
		await fs.utimes(endpointPath, 1_700_000_000, 1_700_000_000);
		await fs.writeFile(
			markerPath,
			canonicalJson({ pid: child.pid, effectMarker: "dead-endpoint-rebind-request", incarnation: childIncarnation }),
		);

		const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: child.pid,
			endpointMtimeMs,
			lifecycleRequestId: "dead-endpoint-rebind-request",
			processIncarnation: childIncarnation,
		});
		broker.handleRequest = async (operation, input, idempotencyKey) => {
			if (operation === "session.get_endpoint" && input.sessionId === sessionId)
				return { ok: false, error: { code: "resource_gone", message: "session endpoint record is gone" } };
			return originalHandleRequest(operation, input, idempotencyKey);
		};

		child.kill("SIGKILL");
		await child.exited;
		await fs.writeFile(
			successorPath,
			JSON.stringify({ sessionId, pid: process.pid, url: "ws://127.0.0.1:2", token: "successor-token" }),
		);
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === endpointPath && !intercepted) {
				intercepted = true;
				syncFs.renameSync(successorPath, endpointPath);
			}
			return originalExactUnlink(pathname, identity);
		});
		try {
			await expect(
				broker.handleRequest("session.close", { sessionId }, "dead-endpoint-rebind-close"),
			).resolves.toMatchObject({
				ok: false,
				error: { code: "terminal_uncertain" },
			});
		} finally {
			unlinkSpy.mockRestore();
		}
		expect(intercepted).toBe(true);
		expect(await fs.readFile(endpointPath, "utf8")).toContain("successor-token");
		const registration = broker.index.listSessions().sessions.find(session => session.sessionId === sessionId);
		expect(registration).toMatchObject({ endpointGeneration: 1, pid: child.pid });
		broker.handleRequest = originalHandleRequest;
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);
test("broker rebinds implicit close only for a matching non-empty lifecycle request id", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-close-rebind-"));
	const stateRoot = path.join(agentDir, "state");
	const broker = new Broker({ agentDir });
	const originalHandleRequest = broker.handleRequest.bind(broker);
	try {
		await broker.start();
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		for (const [label, initialRequestId, replacementRequestId, successor, expectedCode] of [
			["same", "request-a", "request-a", false, "close_refused"],
			["absent", undefined, undefined, false, "endpoint_stale"],
			["empty", "", "", false, "endpoint_stale"],
			["different", "request-a", "request-b", false, "endpoint_stale"],
			["successor", "request-a", "request-a", true, "endpoint_stale"],
		] as const) {
			const host = spawnDisposableHost();
			const processIdentity = await waitFor(
				async () => processIncarnation(host.pid) ?? undefined,
				`${label} fixture host incarnation`,
			);
			const replacementIncarnation = successor ? `${processIdentity}:successor` : processIdentity;
			const sessionId = `close-rebind-${label}`;
			const locator = { cwd: "fixture", worktreeRoot: null, stateRoot };
			await fs.writeFile(
				path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
				JSON.stringify({
					pid: host.pid,
					effectMarker: "fixture-mismatched-request",
					incarnation: processIdentity,
				}),
			);
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: host.pid,
				endpointMtimeMs: 1,
				processIncarnation: processIdentity,
				...(initialRequestId === undefined ? {} : { lifecycleRequestId: initialRequestId }),
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: host.pid,
			});
			let injected = false;
			broker.handleRequest = async (operation, input, idempotencyKey) => {
				if (operation === "session.get_endpoint" && input.sessionId === sessionId) {
					if (!injected) {
						injected = true;
						await broker.index.append({
							type: "host_registered",
							sessionId,
							locator,
							endpointGeneration: 2,
							pid: host.pid,
							endpointMtimeMs: 2,
							processIncarnation: replacementIncarnation,
							...(replacementRequestId === undefined ? {} : { lifecycleRequestId: replacementRequestId }),
						});
						return { ok: false, error: { code: "endpoint_stale", message: "session endpoint is stale" } };
					}
					return { ok: false, error: { code: "resource_gone", message: "session endpoint record is gone" } };
				}
				return originalHandleRequest(operation, input, idempotencyKey);
			};
			const result = await broker.handleRequest("session.close", { sessionId }, `close-rebind-${label}`);
			expect(injected).toBe(true);
			expect(result).toMatchObject({ ok: false, error: { code: expectedCode } });
			expect(host.exitCode).toBeNull();
		}
	} finally {
		broker.handleRequest = originalHandleRequest;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("broker atomically reuses the indexed live owner for distinct resume keys", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-resume-live-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const savedSession = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
	await savedSession.ensureOnDisk();
	const sessionId = savedSession.getSessionId();
	const sessionPath = savedSession.getSessionFile();
	if (!sessionPath) throw new Error("Expected saved session path.");
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const broker = new Broker({ agentDir });
	const host = spawnDisposableHost();
	try {
		await broker.start();
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: host.pid, url: "ws://127.0.0.1:1", token: "live-owner-token" }),
		);
		const hostIncarnation = await incarnation(host.pid);
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 17,
			pid: host.pid,
			endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
			processIncarnation: hostIncarnation,
			hostIncarnation,
		});
		await broker.index.append({
			type: "host_heartbeat",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 17,
			pid: host.pid,
			processIncarnation: hostIncarnation,
			hostIncarnation,
		});

		const [first, second] = await Promise.all([
			broker.handleRequest("session.resume", { sessionId, sessionPath, cwd: root }, "resume-first"),
			broker.handleRequest("session.resume", { sessionId, sessionPath, cwd: root }, "resume-second"),
		]);

		for (const resumed of [first, second]) {
			expect(resumed).toMatchObject({
				ok: true,
				result: {
					sessionId,
					endpointGeneration: 17,
					reused: true,
					endpoint: { token: "live-owner-token" },
				},
			});
		}
		expect(await broker.handleRequest("session.list", {})).toMatchObject({
			ok: true,
			result: { sessions: [expect.objectContaining({ sessionId, endpointGeneration: 17 })] },
		});
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});
test("session.create rejects a forged effective host incarnation during readiness", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-forged-host-incarnation-"));
	const workspace = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(workspace, ".gjc", "state");
	const broker = new Broker({ agentDir });
	try {
		await fs.mkdir(workspace, { recursive: true });
		await broker.start();
		const index = await new SessionIndex(agentDir).open();
		const forgeOwner = (async () => {
			const row = await waitFor(async () => {
				await index.refresh();
				return index
					.listSessionIdentities()
					.find(session => session.endpointGeneration > 0 && session.lifecycleRequestId !== undefined);
			}, "lifecycle host registration");
			const actualIncarnation = row.hostIncarnation ?? row.processIncarnation;
			if (!actualIncarnation) throw new Error("Expected lifecycle host incarnation.");
			const forgedIncarnation = `${actualIncarnation}:forged`;
			await index.append({
				type: "host_registered",
				sessionId: row.sessionId,
				locator: row.locator,
				endpointGeneration: row.endpointGeneration,
				pid: row.pid,
				endpointMtimeMs: row.endpointMtimeMs,
				...(row.endpointFileId === undefined ? {} : { endpointFileId: row.endpointFileId }),
				lifecycleRequestId: row.lifecycleRequestId,
				processIncarnation: actualIncarnation,
				hostIncarnation: forgedIncarnation,
			});
		})();
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: workspace, stateRoot, readinessTimeoutMs: 7_000 },
			"forged-host-incarnation",
		);
		await forgeOwner;
		expect(response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);
test("broker never signals a PID reused after its lifecycle marker was written", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-reused-"));
	const stateRoot = path.join(agentDir, "state");
	const sessionId = "reused";
	const endpoint = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const marker = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const broker = new Broker({ agentDir });
	const host = spawnDisposableHost();
	try {
		await broker.start();
		await fs.mkdir(path.dirname(endpoint), { recursive: true });
		await fs.writeFile(
			endpoint,
			JSON.stringify({ sessionId, pid: host.pid, url: "ws://127.0.0.1:1", token: "stale" }),
		);
		await fs.writeFile(
			marker,
			JSON.stringify({ pid: host.pid, effectMarker: "old-effect", incarnation: "reused-process-incarnation" }),
		);
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: "fixture", worktreeRoot: null, stateRoot },
			endpointGeneration: 7,
			pid: host.pid,
			endpointMtimeMs: (await fs.stat(endpoint)).mtimeMs,
		});
		expect(await broker.handleRequest("session.close", { sessionId }, "reused-close")).toEqual({
			ok: false,
			error: {
				code: "close_refused",
				message: "Session endpoint is unavailable and its durable process identity could not be verified.",
				// The stale endpoint never accepted a connection, so no close was sent (#8207).
				details: { closeDispatched: false },
			},
		});
		expect(await fs.readFile(endpoint, "utf8")).toContain("stale");
		expect(await fs.readFile(marker, "utf8")).toContain("reused-process-incarnation");
		expect(host.exitCode).toBeNull();
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("broker binds close-escalation terminal uncertainty to the indexed reused-pid incarnation", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-reused-terminal-"));
	const stateRoot = path.join(agentDir, "state");
	const sessionId = "reused-terminal";
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
		stdout: "ignore",
		stderr: "ignore",
	});
	const endpointServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request)) return;
			return new Response("WebSocket required", { status: 426 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "hello", connectionId: "reused-terminal" }));
			},
			message(socket, message) {
				const frame = JSON.parse(String(message)) as { id?: string; type?: string };
				if (frame.type === "control_request" && frame.id) socket.send(JSON.stringify({ id: frame.id, ok: true }));
			},
		},
	});
	const broker = new Broker({ agentDir });
	const originalHandleRequest = broker.handleRequest.bind(broker);
	const indexedIncarnation = "reused-indexed-incarnation";
	let now = 0;
	try {
		if (!child.pid) throw new Error("fixture child has no pid");
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		const endpoint = {
			sessionId,
			pid: child.pid,
			url: `ws://127.0.0.1:${endpointServer.port}`,
			token: "reused-terminal-token",
		};
		await fs.writeFile(endpointPath, JSON.stringify(endpoint));
		await fs.writeFile(
			markerPath,
			JSON.stringify({ pid: child.pid, effectMarker: "reused-terminal-effect", incarnation: indexedIncarnation }),
		);
		await broker.start();
		setLifecycleTimingForTest(broker, {
			now: () => now,
			sleep: async milliseconds => {
				now += milliseconds;
			},
		});
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: child.pid,
			endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
			lifecycleRequestId: "reused-terminal-effect",
			processIncarnation: indexedIncarnation,
			hostIncarnation: indexedIncarnation,
		});
		broker.handleRequest = async (operation, input, idempotencyKey) => {
			if (operation === "session.get_endpoint" && input.sessionId === sessionId)
				return { ok: true, result: endpoint };
			return await originalHandleRequest(operation, input, idempotencyKey);
		};

		expect(await broker.handleRequest("session.close", { sessionId }, "reused-terminal-close")).toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		const terminal = (await fs.readFile(path.join(agentDir, "sdk", "sessions", "index.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>)
			.findLast(event => event.type === "lifecycle_terminal");
		expect(terminal).toMatchObject({
			type: "lifecycle_terminal",
			sessionId,
			processIncarnation: indexedIncarnation,
			hostIncarnation: indexedIncarnation,
			terminalUncertain: true,
		});
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId, terminalUncertain: true }),
		]);
		expect(await broker.handleRequest("session.delete", { sessionId }, "reused-terminal-delete")).toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
	} finally {
		broker.handleRequest = originalHandleRequest;
		setLifecycleTimingForTest(broker, undefined);
		endpointServer.stop(true);
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("broker records terminal uncertainty when SIGKILL re-verification fails after SIGTERM", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-uncertain-"));
	const stateRoot = path.join(agentDir, "state");
	const sessionId = "unkillable";
	const endpoint = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const marker = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
		stdout: "ignore",
		stderr: "ignore",
	});
	const originalKill = process.kill;
	const broker = new Broker({ agentDir });
	let signalRootSpy: { mockRestore(): void } | undefined;
	try {
		if (!child.pid) throw new Error("fixture child has no pid");
		await broker.start();
		await fs.mkdir(path.dirname(endpoint), { recursive: true });
		await fs.writeFile(
			endpoint,
			JSON.stringify({ sessionId, pid: child.pid, url: "ws://127.0.0.1:1", token: "unreachable" }),
		);
		await fs.writeFile(
			marker,
			JSON.stringify({ pid: child.pid, effectMarker: "fixture", incarnation: await incarnation(child.pid) }),
		);
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: "fixture", worktreeRoot: null, stateRoot },
			endpointGeneration: 9,
			pid: child.pid,
			endpointMtimeMs: (await fs.stat(endpoint)).mtimeMs,
		});
		let signalRootCalls = 0;
		signalRootSpy = vi.spyOn(native.Process.prototype, "signalRoot").mockImplementation((signal: number) => {
			signalRootCalls += 1;
			if (signal === os.constants.signals.SIGTERM)
				writeFileSync(marker, JSON.stringify({ pid: child.pid, effectMarker: "fixture", incarnation: "replaced" }));
			return true;
		});
		const isTerminatingSignal = (signal: NodeJS.Signals | number | undefined): boolean =>
			signal === "SIGTERM" ||
			signal === "SIGKILL" ||
			signal === os.constants.signals.SIGTERM ||
			signal === os.constants.signals.SIGKILL;
		process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
			if (isTerminatingSignal(signal)) {
				if (process.platform !== "darwin") throw new Error("Test requires identity-bound signal delivery");
				if (signal === "SIGTERM" || signal === os.constants.signals.SIGTERM)
					writeFileSync(
						marker,
						JSON.stringify({ pid: child.pid, effectMarker: "fixture", incarnation: "replaced" }),
					);
				return undefined;
			}
			return signal === 0 || signal === undefined ? originalKill(pid, signal) : undefined;
		}) as typeof process.kill;
		expect(await broker.handleRequest("session.close", { sessionId }, "unkillable-close")).toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		if (process.platform !== "darwin") expect(signalRootCalls).toBe(1);
		expect(await fs.readFile(endpoint, "utf8")).toContain("unreachable");
		expect(await fs.readFile(marker, "utf8")).toContain('"fixture"');
		expect(await broker.handleRequest("session.list", {})).toMatchObject({
			ok: true,
			result: { sessions: [expect.objectContaining({ sessionId, terminalUncertain: true })] },
		});
	} finally {
		signalRootSpy?.mockRestore();
		process.kill = originalKill;
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
}, 10_000);

test("reconcile_uncertain retires one dead create identity and refuses live hosts", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-reconcile-"));
	const stateRoot = path.join(agentDir, ".gjc", "state");
	const sessionId = "reconcile-proof";
	const child = spawnDisposableHost();
	const broker = new Broker({ agentDir });
	try {
		const processIdentity = await incarnation(child.pid!);
		await broker.start();
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		const marker = { pid: child.pid!, effectMarker: "reconcile-effect", incarnation: processIdentity };
		await fs.writeFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`), canonicalJson(marker));
		await fs.writeFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`), canonicalJson(marker));
		await broker.index.append({
			type: "lifecycle_terminal",
			sessionId,
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: 4,
			pid: child.pid!,
			endpointMtimeMs: 1,
			endpointFileId: "1:100",
			lifecycleRequestId: "reconcile-effect",
			processIncarnation: processIdentity,
			hostIncarnation: processIdentity,
			terminalUncertain: true,
		});
		const uncertain = broker.index.listSessionIdentities().find(session => session.sessionId === sessionId)!;
		const uncertainIncarnation = endpointIncarnation(uncertain, sessionId);
		expect(uncertainIncarnation).toBeDefined();
		const createIdentity = "reconcile-create-identity";
		await broker.ledger.begin(createIdentity, "reconcile-create-request");
		await broker.ledger.transition(createIdentity, "terminal_uncertain", {
			intendedSessionId: sessionId,
			effectMarker: "reconcile-effect",
			effectIntent: { sessionId, stateRoot, childOwnershipEstablished: true },
			operationKey: "session.create\u0000reconcile-create-key",
			response: { ok: false, error: { code: "terminal_uncertain", message: "fixture" } },
		});
		await expect(
			broker.handleRequest(
				"session.reconcile_uncertain",
				{
					sessionId,
					cwd: agentDir,
					stateRoot,
					endpointGeneration: 4,
					endpointMtimeMs: 1,
					processIncarnation: processIdentity,
					hostIncarnation: processIdentity,
					lifecycleRequestId: "reconcile-effect",
				},
				"reconcile-missing-remote-key",
			),
		).resolves.toMatchObject({ ok: false, error: { code: "invalid_input" } });
		await expect(
			broker.handleRequest(
				"session.reconcile_uncertain",
				{
					sessionId,
					cwd: agentDir,
					stateRoot,
					endpointGeneration: 4,
					endpointMtimeMs: 1,
					processIncarnation: processIdentity,
					hostIncarnation: processIdentity,
					lifecycleRequestId: "reconcile-effect",
					remoteCreateKey: "reconcile-create-key",
				},
				"reconcile-live",
			),
		).resolves.toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		await expect(
			broker.handleRequest(
				"session.reconcile_uncertain",
				{
					sessionId,
					cwd: agentDir,
					stateRoot,
					endpointGeneration: 4,
					endpointMtimeMs: 1,
					processIncarnation: processIdentity,
					hostIncarnation: processIdentity,
					lifecycleRequestId: "stale-marker",
					remoteCreateKey: "reconcile-create-key",
				},
				"reconcile-stale-marker",
			),
		).resolves.toMatchObject({ ok: false, error: { code: "retirement_proof_stale" } });
		child.kill("SIGKILL");
		await child.exited;
		const deadResponse = await broker.handleRequest(
			"session.reconcile_uncertain",
			{
				sessionId,
				cwd: agentDir,
				stateRoot,
				endpointGeneration: 4,
				endpointMtimeMs: 1,
				processIncarnation: processIdentity,
				hostIncarnation: processIdentity,
				lifecycleRequestId: "reconcile-effect",
				remoteCreateKey: "reconcile-create-key",
			},
			"reconcile-dead",
		);
		let retiredResponse = deadResponse;
		for (let attempt = 0; attempt < 4 && !retiredResponse.ok; attempt++) {
			if (retiredResponse.error.code !== "cleanup_pending") break;
			retiredResponse = await broker.handleRequest(
				"session.reconcile_uncertain",
				{
					sessionId,
					cwd: agentDir,
					stateRoot,
					endpointGeneration: 4,
					endpointMtimeMs: 1,
					processIncarnation: processIdentity,
					hostIncarnation: processIdentity,
					lifecycleRequestId: "reconcile-effect",
					remoteCreateKey: "reconcile-create-key",
				},
				"reconcile-dead",
			);
		}
		expect(retiredResponse).toMatchObject({
			ok: true,
			result: { sessionId, retired: true, indexType: "session_closed" },
		});
		expect(broker.ledger.get(createIdentity)).toMatchObject({
			state: "terminal_error",
			intendedSessionId: sessionId,
		});
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId, terminal: true, terminalUncertain: false, live: false }),
		]);
		const terminal = broker.index.listSessionIdentities().find(session => session.sessionId === sessionId)!;
		expect(endpointIncarnation(terminal, sessionId)).toBe(uncertainIncarnation);
		expect(broker.index.findSessionClosedEvidence({ ...terminal, endpointFileId: "1:101" })).toBeUndefined();
		await broker.index.snapshot();
		const reopened = await new SessionIndex(agentDir).open();
		const retained = reopened.listSessionIdentities().find(session => session.sessionId === sessionId)!;
		expect(endpointIncarnation(retained, sessionId)).toBe(uncertainIncarnation);
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile_uncertain replays a ledger-stage receipt after deletion and same-ID replacement", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-reconcile-delete-race-"));
	const stateRoot = path.join(agentDir, ".gjc", "state");
	const sessionId = "reconcile-delete-race";
	const lifecycleRequestId = "reconcile-delete-effect";
	const remoteCreateKey = "reconcile-delete-create";
	const retirementKey = "reconcile-delete-retirement";
	const child = spawnDisposableHost();
	const broker = new Broker({ agentDir });
	const createIdentity = "reconcile-delete-create-identity";
	try {
		if (!child.pid) throw new Error("fixture child has no pid");
		const processIdentity = await incarnation(child.pid);
		const input = {
			sessionId,
			cwd: agentDir,
			stateRoot,
			endpointGeneration: 4,
			endpointMtimeMs: 1,
			lifecycleRequestId,
			processIncarnation: processIdentity,
			hostIncarnation: processIdentity,
			remoteCreateKey,
		};
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		const marker = { pid: child.pid, effectMarker: lifecycleRequestId, incarnation: processIdentity };
		await fs.writeFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`), canonicalJson(marker));
		await fs.writeFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`), canonicalJson(marker));
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: input.endpointGeneration,
			pid: process.pid,
			endpointMtimeMs: input.endpointMtimeMs,
			lifecycleRequestId: "older-incarnation",
			processIncarnation: "older-process",
			hostIncarnation: "older-host",
		});
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: input.endpointGeneration,
			pid: child.pid,
			endpointMtimeMs: input.endpointMtimeMs,
			lifecycleRequestId,
			processIncarnation: processIdentity,
			hostIncarnation: processIdentity,
		});
		await broker.index.append({
			type: "lifecycle_terminal",
			sessionId,
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: input.endpointGeneration,
			pid: child.pid,
			endpointMtimeMs: input.endpointMtimeMs,
			lifecycleRequestId,
			processIncarnation: processIdentity,
			hostIncarnation: processIdentity,
			terminalUncertain: true,
		});
		await broker.ledger.begin(createIdentity, "reconcile-delete-create-request");
		await broker.ledger.transition(createIdentity, "terminal_uncertain", {
			intendedSessionId: sessionId,
			effectMarker: lifecycleRequestId,
			effectIntent: { sessionId, stateRoot, childOwnershipEstablished: true },
			operationKey: `session.create\u0000${remoteCreateKey}`,
			response: { ok: false, error: { code: "terminal_uncertain", message: "fixture" } },
		});
		child.kill("SIGKILL");
		await child.exited;

		const originalTransition = broker.ledger.transition.bind(broker.ledger);
		let injectCrash = true;
		const transitionSpy = vi
			.spyOn(broker.ledger, "transition")
			.mockImplementation(async (identity, state, fields) => {
				if (injectCrash && identity === createIdentity && state === "terminal_error") {
					injectCrash = false;
					throw new Error("simulated broker crash after retirement ledger stage");
				}
				return originalTransition(identity, state, fields);
			});
		const first = await broker.handleRequest("session.reconcile_uncertain", input, retirementKey);
		transitionSpy.mockRestore();
		expect(first).toMatchObject({
			ok: false,
			error: {
				code: "cleanup_pending",
				cleanup: { uncertainRetirement: { stage: "ledger", indexSeq: expect.any(Number) } },
			},
		});

		const staged = broker.ledger.findByOperationKey(`session.reconcile_uncertain\u0000${retirementKey}`);
		expect(staged?.response).toMatchObject({
			ok: false,
			error: { cleanup: { uncertainRetirement: { stage: "ledger" } } },
		});
		const indexed = broker.index.listSessionIdentities().find(session => session.sessionId === sessionId);
		if (!indexed) throw new Error("Expected staged retirement identity in the index");
		await broker.index.append({
			type: "session_deleted",
			sessionId: indexed.sessionId,
			locator: indexed.locator,
			endpointGeneration: indexed.endpointGeneration,
			pid: indexed.pid,
			processIncarnation: indexed.processIncarnation,
			hostIncarnation: indexed.hostIncarnation,
			endpointMtimeMs: indexed.endpointMtimeMs,
			lifecycleRequestId: indexed.lifecycleRequestId,
		});
		await expect(
			broker.handleRequest("session.reconcile_uncertain", input, "reconcile-delete-without-receipt"),
		).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: indexed.locator,
			endpointGeneration: indexed.endpointGeneration,
			pid: indexed.pid,
			endpointMtimeMs: input.endpointMtimeMs + 1,
			lifecycleRequestId: "same-id-successor",
			processIncarnation: input.processIncarnation,
			hostIncarnation: input.hostIncarnation,
		});
		await broker.stop();

		const reopened = new Broker({ agentDir });
		await reopened.start();
		const replay = await reopened.handleRequest("session.reconcile_uncertain", input, retirementKey);
		expect(replay).toMatchObject({ ok: true, result: { sessionId, retired: true, indexType: "session_closed" } });
		expect(reopened.ledger.get(createIdentity)).toMatchObject({ state: "terminal_error" });
		expect(reopened.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId, endpointGeneration: indexed.endpointGeneration }),
		]);

		await expect(
			reopened.handleRequest(
				"session.reconcile_uncertain",
				{ ...input, endpointMtimeMs: input.endpointMtimeMs + 1 },
				retirementKey,
			),
		).resolves.toMatchObject({ ok: false, error: { code: "idempotency_conflict" } });
		const events = (await fs.readFile(path.join(agentDir, "sdk", "sessions", "index.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { sessionId?: string; type?: string });
		expect(events.filter(event => event.sessionId === sessionId && event.type === "session_closed")).toHaveLength(1);
		expect(events.filter(event => event.sessionId === sessionId && event.type === "session_deleted")).toHaveLength(1);
		await reopened.stop();
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("reconcile_uncertain fails closed when deletion wins the closure append race", async () => {
	const agentDir = await fs.mkdtemp(
		path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-reconcile-index-delete-race-"),
	);
	const stateRoot = path.join(agentDir, ".gjc", "state");
	const sessionId = "reconcile-index-delete-race";
	const lifecycleRequestId = "reconcile-index-delete-effect";
	const remoteCreateKey = "reconcile-index-delete-create";
	const retirementKey = "reconcile-index-delete-retirement";
	const child = spawnDisposableHost();
	const broker = new Broker({ agentDir });
	const createIdentity = "reconcile-index-delete-create-identity";
	try {
		if (!child.pid) throw new Error("fixture child has no pid");
		const processIdentity = await incarnation(child.pid);
		const input = {
			sessionId,
			cwd: agentDir,
			stateRoot,
			endpointGeneration: 4,
			endpointMtimeMs: 1,
			lifecycleRequestId,
			processIncarnation: processIdentity,
			hostIncarnation: processIdentity,
			remoteCreateKey,
		};
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true, mode: 0o700 });
		const marker = { pid: child.pid, effectMarker: lifecycleRequestId, incarnation: processIdentity };
		await fs.writeFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`), canonicalJson(marker));
		await fs.writeFile(path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`), canonicalJson(marker));
		await broker.start();
		await broker.index.append({
			type: "lifecycle_terminal",
			sessionId,
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: input.endpointGeneration,
			pid: child.pid,
			endpointMtimeMs: input.endpointMtimeMs,
			lifecycleRequestId,
			processIncarnation: processIdentity,
			hostIncarnation: processIdentity,
			terminalUncertain: true,
		});
		await broker.ledger.begin(createIdentity, "reconcile-index-delete-create-request");
		await broker.ledger.transition(createIdentity, "terminal_uncertain", {
			intendedSessionId: sessionId,
			effectMarker: lifecycleRequestId,
			effectIntent: { sessionId, stateRoot, childOwnershipEstablished: true },
			operationKey: `session.create\u0000${remoteCreateKey}`,
			response: { ok: false, error: { code: "terminal_uncertain", message: "fixture" } },
		});
		child.kill("SIGKILL");
		await child.exited;

		const originalAppend = broker.index.append.bind(broker.index);
		const appendFailureSpy = vi.spyOn(broker.index, "append").mockImplementation(async event => {
			if (event.type === "session_closed") throw new Error("simulated index append failure");
			return originalAppend(event);
		});
		await expect(broker.handleRequest("session.reconcile_uncertain", input, retirementKey)).resolves.toMatchObject({
			ok: false,
			error: { code: "cleanup_pending", cleanup: { uncertainRetirement: { stage: "index" } } },
		});
		appendFailureSpy.mockRestore();
		const staged = broker.ledger.findByOperationKey(`session.reconcile_uncertain\u0000${retirementKey}`);
		expect(staged?.response).toMatchObject({
			ok: false,
			error: { cleanup: { uncertainRetirement: { stage: "index" } } },
		});
		await broker.stop();

		const reopened = new Broker({ agentDir });
		await reopened.start();
		const reopenedAppend = reopened.index.append.bind(reopened.index);
		const raceSpy = vi.spyOn(reopened.index, "append").mockImplementation(async event => {
			if (event.type === "session_closed") await reopenedAppend({ ...event, type: "session_deleted" });
			return reopenedAppend(event);
		});
		await expect(reopened.handleRequest("session.reconcile_uncertain", input, retirementKey)).resolves.toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain" },
		});
		raceSpy.mockRestore();
		expect(reopened.ledger.get(createIdentity)).toMatchObject({ state: "terminal_uncertain" });
		expect(reopened.index.listSessions().sessions).toEqual([]);
		const events = (await fs.readFile(path.join(agentDir, "sdk", "sessions", "index.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { sessionId?: string; type?: string });
		expect(events.filter(event => event.sessionId === sessionId && event.type === "session_deleted")).toHaveLength(1);
		expect(events.filter(event => event.sessionId === sessionId && event.type === "session_closed")).toHaveLength(1);
		await reopened.stop();
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

if (process.platform === "darwin") {
	test("broker records terminal uncertainty when a spawned child incarnation is unreadable", async () => {
		const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-incarnation-"));
		const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
		let incarnationReads = 0;
		let childPid: number | undefined;
		const broker = new Broker({ agentDir });
		process.env.GJC_SDK_SESSION_COMMAND = "/bin/sleep 60";
		setProcessIncarnationForTest(broker, pid => {
			childPid ??= pid;
			return ++incarnationReads === 1 ? `test:${pid}` : undefined;
		});
		await broker.start();
		try {
			expect(
				await broker.handleRequest(
					"session.create",
					{ cwd: agentDir, readinessTimeoutMs: 4_000 },
					"unreadable-incarnation",
				),
			).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(childPid).toBeGreaterThan(0);
			expect(await broker.handleRequest("session.list", {})).toMatchObject({
				ok: true,
				result: { sessions: [expect.objectContaining({ terminalUncertain: true })] },
			});
		} finally {
			if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
			else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
			setProcessIncarnationForTest(broker, undefined);
			const pid = childPid;
			if (
				pid &&
				(() => {
					try {
						process.kill(pid, 0);
						return true;
					} catch {
						return false;
					}
				})()
			)
				process.kill(pid, "SIGKILL");
			await broker.stop();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	}, 10_000);
}

test("dead-registration sweeps retain terminal rows without appending duplicate retirements", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-sweep-terminal-"));
	const stateRoot = path.join(agentDir, "state");
	const broker = new Broker({ agentDir });
	const deadPid = 4_194_304;
	try {
		expect(() => process.kill(deadPid, 0)).toThrow();
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-terminal",
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: deadPid,
		});
		const registration = broker.index.listSessions().sessions[0];
		if (!registration) throw new Error("Expected a dead registration.");
		expect(await broker.index.unregisterIfCurrent(registration)).toBe(true);
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId: "sweep-terminal", terminal: true, live: false }),
		]);
		const terminalSeq = broker.index.indexSeq;
		expect(await reapDeadSessionRegistrations({ index: broker.index })).toEqual([]);
		expect(broker.index.indexSeq).toBe(terminalSeq);
		expect(await reapDeadSessionRegistrations({ index: broker.index })).toEqual([]);
		expect(broker.index.indexSeq).toBe(terminalSeq);
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("dead-registration sweep retains stale and uncertain live registrations", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-sweep-proof-"));
	const stateRoot = path.join(agentDir, "state");
	const broker = new Broker({ agentDir });
	const originalKill = process.kill;
	const epermPid = 4_194_303;
	try {
		const hostIncarnation = await incarnation(process.pid);
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-stale-heartbeat",
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: process.pid,
			processIncarnation: hostIncarnation,
			hostIncarnation,
			ts: 0,
		});
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId: "sweep-stale-heartbeat", live: false, terminal: false }),
		]);
		expect(await reapDeadSessionRegistrations(broker)).toEqual([]);

		process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
			if (pid === epermPid && (signal === 0 || signal === undefined)) {
				const error = new Error("permission denied") as NodeJS.ErrnoException;
				error.code = "EPERM";
				throw error;
			}
			return originalKill(pid, signal);
		}) as typeof process.kill;
		await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-eperm",
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: 2,
			pid: epermPid,
			processIncarnation: "unreadable-eperm",
			hostIncarnation: "unreadable-eperm",
			ts: 0,
		});
		expect(await reapDeadSessionRegistrations(broker)).toEqual([]);

		await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-unreadable-incarnation",
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: 3,
			pid: process.pid,
			processIncarnation: hostIncarnation,
			hostIncarnation,
			ts: 0,
		});
		setProcessIncarnationForTest(broker, pid => (pid === process.pid ? undefined : processIncarnation(pid)));
		expect(await reapDeadSessionRegistrations(broker)).toEqual([]);
		expect(
			broker.index
				.listSessionIdentities()
				.filter(session => session.sessionId.startsWith("sweep-"))
				.every(session => !session.terminal),
		).toBe(true);
	} finally {
		setProcessIncarnationForTest(broker, undefined);
		process.kill = originalKill;
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("dead-registration sweep retires a reused identity without signaling its replacement", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-sweep-reused-"));
	const stateRoot = path.join(agentDir, "state");
	const broker = new Broker({ agentDir });
	const replacement = spawnDisposableHost();
	try {
		const replacementIncarnation = await incarnation(replacement.pid);
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-reused-pid",
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: replacement.pid,
			processIncarnation: "retired-incarnation",
			hostIncarnation: "retired-incarnation",
			ts: 0,
		});
		setProcessIncarnationForTest(broker, pid =>
			pid === replacement.pid ? replacementIncarnation : processIncarnation(pid),
		);
		expect(await reapDeadSessionRegistrations(broker)).toEqual([
			{ sessionId: "sweep-reused-pid", pid: replacement.pid, endpointGeneration: 1 },
		]);
		expect(replacement.exitCode).toBeNull();
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId: "sweep-reused-pid", terminal: true, live: false }),
		]);
	} finally {
		setProcessIncarnationForTest(broker, undefined);
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("dead-registration sweep retires a dead losing root and preserves the live authority", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-sweep-losing-root-"));
	const liveStateRoot = path.join(agentDir, "live-state");
	const deadStateRoot = path.join(agentDir, "dead-state");
	const broker = new Broker({ agentDir });
	const deadPid = 4_194_304;
	try {
		expect(() => process.kill(deadPid, 0)).toThrow();
		const hostIncarnation = await incarnation(process.pid);
		await broker.start();
		const live = await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-losing-root",
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot: liveStateRoot },
			endpointGeneration: 1,
			pid: process.pid,
			processIncarnation: hostIncarnation,
			hostIncarnation,
		});
		await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-losing-root",
			locator: { cwd: agentDir, worktreeRoot: null, stateRoot: deadStateRoot },
			endpointGeneration: 2,
			pid: deadPid,
			processIncarnation: "dead-incarnation",
		});
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId: "sweep-losing-root", endpointGeneration: 2, ambiguous: true }),
		]);
		expect(await reapDeadSessionRegistrations(broker)).toEqual([
			{ sessionId: "sweep-losing-root", pid: deadPid, endpointGeneration: 2 },
		]);
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({
				sessionId: "sweep-losing-root",
				locator: live.locator,
				endpointGeneration: live.endpointGeneration,
				ambiguous: false,
				live: true,
			}),
		]);
		expect(await broker.heartbeatSessions()).toBe(1);
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("dead-registration sweep retains terminal uncertainty appended after its snapshot", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-sweep-race-"));
	const stateRoot = path.join(agentDir, "state");
	const broker = new Broker({ agentDir });
	const deadPid = 4_194_304;
	try {
		expect(() => process.kill(deadPid, 0)).toThrow();
		await broker.start();
		const locator = { cwd: agentDir, worktreeRoot: null, stateRoot };
		await broker.index.append({
			type: "host_registered",
			sessionId: "sweep-race",
			locator,
			endpointGeneration: 1,
			pid: deadPid,
		});
		const originalUnregister = broker.index.unregisterIfCurrent.bind(broker.index);
		const unregisterSpy = vi.spyOn(broker.index, "unregisterIfCurrent").mockImplementation(async expected => {
			await broker.index.append({
				type: "lifecycle_terminal",
				sessionId: expected.sessionId,
				locator: expected.locator,
				endpointGeneration: expected.endpointGeneration,
				pid: expected.pid,
				terminalUncertain: true,
			});
			return await originalUnregister(expected);
		});
		try {
			expect(await reapDeadSessionRegistrations({ index: broker.index })).toEqual([]);
		} finally {
			unregisterSpy.mockRestore();
		}
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId: "sweep-race", terminalUncertain: true }),
		]);
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("conditional unregister accepts a reconciled equivalent repository locator", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-index-reconciled-repo-"));
	const repo = path.join(agentDir, "repo");
	const repoAlias = path.join(agentDir, "repo-alias");
	const stateRoot = path.join(repo, ".gjc", "state");
	const host = spawnDisposableHost();
	try {
		await fs.mkdir(repo, { recursive: true });
		await fs.symlink(repo, repoAlias, "dir");
		const index = await new SessionIndex(agentDir).open();
		const hostIncarnation = await incarnation(host.pid);
		await index.append({
			type: "host_registered",
			sessionId: "reconciled-repo",
			locator: { cwd: repoAlias, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: host.pid,
			processIncarnation: hostIncarnation,
			hostIncarnation,
		});
		const expected = index.listSessions().sessions[0];
		if (!expected) throw new Error("Expected indexed registration.");
		await index.append({
			type: "record_reconciled",
			sessionId: expected.sessionId,
			locator: { cwd: repo, worktreeRoot: null, stateRoot },
			endpointGeneration: expected.endpointGeneration,
			pid: expected.pid,
			processIncarnation: hostIncarnation,
			hostIncarnation,
		});
		expect(await index.unregisterIfCurrent(expected)).toBe(true);
		expect(index.listSessions().sessions).toEqual([
			expect.objectContaining({
				sessionId: "reconciled-repo",
				locator: { cwd: repoAlias, worktreeRoot: null, stateRoot },
				identityProvenance: "composite",
				live: false,
				terminal: true,
			}),
		]);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("close preserves terminal uncertainty when conditional endpoint unregister is refused", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-close-unregister-race-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const broker = new Broker({ agentDir });
	const deadPid = 4_194_304;
	try {
		expect(() => process.kill(deadPid, 0)).toThrow();
		await broker.start();
		const locator = { cwd: root, worktreeRoot: null, stateRoot };
		await broker.index.append({
			type: "host_registered",
			sessionId: "close-unregister-race",
			locator,
			endpointGeneration: 1,
			pid: deadPid,
			processIncarnation: "dead-incarnation",
			lifecycleRequestId: "close-unregister-race-request",
		});
		const originalUnregister = broker.index.unregisterIfCurrent.bind(broker.index);
		let terminalized = false;
		const unregisterSpy = vi.spyOn(broker.index, "unregisterIfCurrent").mockImplementation(async expected => {
			if (!terminalized) {
				terminalized = true;
				await broker.index.append({
					type: "lifecycle_terminal",
					sessionId: expected.sessionId,
					locator: expected.locator,
					endpointGeneration: expected.endpointGeneration,
					pid: expected.pid,
					processIncarnation: expected.processIncarnation,
					lifecycleRequestId: expected.lifecycleRequestId,
					terminalUncertain: true,
				});
			}
			return await originalUnregister(expected);
		});
		try {
			expect(
				await broker.handleRequest(
					"session.close",
					{ sessionId: "close-unregister-race" },
					"close-unregister-race",
				),
			).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		} finally {
			unregisterSpy.mockRestore();
		}
		expect(terminalized).toBe(true);
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId: "close-unregister-race", terminalUncertain: true }),
		]);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("close removes an unchanged dead endpoint with a fractional nanosecond mtime", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-dead-mtime-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "fractional-mtime";
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const broker = new Broker({ agentDir });
	const deadPid = 4_194_304;
	try {
		expect(() => process.kill(deadPid, 0)).toThrow();
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: deadPid, url: "ws://127.0.0.1:1", token: "fractional-mtime" }),
		);
		await fs.utimes(endpointPath, 1_700_000_000, 1_700_000_000.123_456);
		const metadata = await fs.stat(endpointPath, { bigint: true });
		expect(metadata.mtimeNs % 1_000_000n).not.toBe(0n);
		const endpointMtimeMs = Number(metadata.mtimeNs / 1_000_000n);
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: deadPid,
			processIncarnation: "dead-incarnation",
			endpointMtimeMs,
		});
		const originalExactUnlink = native.exactUnlink.bind(native);
		let unlinked = false;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (path.resolve(pathname) !== endpointPath) return originalExactUnlink(pathname, identity);
			unlinked = true;
			syncFs.rmSync(pathname);
			return { ok: true };
		});
		try {
			expect(await broker.handleRequest("session.close", { sessionId }, "fractional-mtime-close")).toMatchObject({
				ok: true,
				result: { sessionId },
			});
		} finally {
			unlinkSpy.mockRestore();
		}
		expect(unlinked).toBe(true);
		await expect(fs.access(endpointPath)).rejects.toThrow();
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("close accepts a native durable placeholder for a dead endpoint", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-dead-placeholder-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "durable-placeholder";
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const deadPid = 4_194_304;
	const broker = new Broker({ agentDir });
	const originalKill = process.kill;
	let sigkillAttempts = 0;
	try {
		expect(() => process.kill(deadPid, 0)).toThrow();
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: deadPid, url: "ws://127.0.0.1:1", token: "durable-placeholder" }),
		);
		const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: deadPid,
			processIncarnation: "dead-incarnation",
			endpointMtimeMs,
		});
		const originalExactUnlink = native.exactUnlink.bind(native);
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (path.resolve(pathname) !== endpointPath) return originalExactUnlink(pathname, identity);
			if (!identity.quarantineName) throw new Error("Expected endpoint cleanup quarantine name.");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			const retainedPlaceholderPath = path.join(path.dirname(pathname), ".gjc-exact-unlink-placeholder-fixture");
			syncFs.renameSync(pathname, detachedPath);
			syncFs.truncateSync(detachedPath, 0);
			syncFs.writeFileSync(retainedPlaceholderPath, "");
			return {
				ok: false,
				code: "cleanup_pending",
				payloadDurable: true,
				detachedPath,
				retainedPlaceholderPath,
			};
		});
		process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
			if (pid === deadPid && signal === "SIGKILL") sigkillAttempts += 1;
			return originalKill(pid, signal);
		}) as typeof process.kill;
		try {
			expect(await broker.handleRequest("session.close", { sessionId }, "durable-placeholder-close")).toMatchObject({
				ok: true,
				result: { sessionId },
			});
		} finally {
			unlinkSpy.mockRestore();
		}
		expect(sigkillAttempts).toBe(0);
		await expect(fs.access(endpointPath)).rejects.toThrow();
		expect(broker.index.listSessions().sessions).toEqual([
			expect.objectContaining({ sessionId, terminal: true, live: false }),
		]);
	} finally {
		process.kill = originalKill;
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 15_000);

test("close refuses an unknown empty endpoint placeholder", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-unknown-placeholder-"));
	const stateRoot = path.join(root, ".gjc", "state");
	const endpointPath = path.join(stateRoot, "sdk/unknown-placeholder.json");
	const broker = new Broker({ agentDir: path.join(root, "agent") });
	try {
		const deadPid = 4_194_304;
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(endpointPath, JSON.stringify({ sessionId: "unknown-placeholder", pid: deadPid }));
		const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId: "unknown-placeholder",
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: deadPid,
			processIncarnation: "dead-incarnation",
			endpointMtimeMs,
		});
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation(pathname => {
			syncFs.truncateSync(pathname, 0);
			return { ok: false, code: "cleanup_pending", payloadDurable: true };
		});
		try {
			expect(
				await broker.handleRequest(
					"session.close",
					{ sessionId: "unknown-placeholder" },
					"unknown-placeholder-close",
				),
			).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		} finally {
			unlinkSpy.mockRestore();
		}
		expect(syncFs.lstatSync(endpointPath).size).toBe(0);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 15_000);

test("close refuses a nonempty replacement of a durable endpoint placeholder", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-replaced-placeholder-"));
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "replaced-placeholder";
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const broker = new Broker({ agentDir: path.join(root, "agent") });
	try {
		const deadPid = 4_194_304;
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(endpointPath, JSON.stringify({ sessionId, pid: deadPid }));
		const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: deadPid,
			processIncarnation: "dead-incarnation",
			endpointMtimeMs,
			lifecycleRequestId: "replaced-placeholder-request",
		});
		const originalExactUnlink = native.exactUnlink.bind(native);
		let detachedPath: string | undefined;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (path.resolve(pathname) !== endpointPath) return originalExactUnlink(pathname, identity);
			if (!identity.quarantineName) throw new Error("Expected endpoint cleanup quarantine name.");
			detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			syncFs.writeFileSync(detachedPath, JSON.stringify({ sessionId, pid: deadPid, replacement: true }));
			return {
				ok: false,
				code: "cleanup_pending",
				payloadDurable: true,
				detachedPath,
				retainedPlaceholderPath: path.join(path.dirname(pathname), ".gjc-exact-unlink-placeholder-fixture"),
			};
		});
		try {
			expect(await broker.handleRequest("session.close", { sessionId }, "replaced-placeholder-close")).toMatchObject(
				{
					ok: false,
					error: { code: "terminal_uncertain" },
				},
			);
		} finally {
			unlinkSpy.mockRestore();
		}
		if (!detachedPath) throw new Error("Expected retained replacement path.");
		expect(JSON.parse(await fs.readFile(detachedPath, "utf8"))).toMatchObject({ replacement: true });
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 15_000);

test("startup cleanup accepts a payload-durable scrubbed endpoint placeholder", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-scrubbed-endpoint-"));
	const agentDir = path.join(root, "agent");
	const fixture = path.join(root, "retained-startup-failure.ts");
	const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
	const broker = new Broker({ agentDir });
	try {
		await fs.writeFile(
			fixture,
			`import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionIndex } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/sdk/broker/session-index.ts"))};
import { writeSessionLifecycleFailure } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/sdk/broker/lifecycle.ts"))};
const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST!);
const endpoint = path.join(request.stateRoot, "sdk", request.sessionId + ".json");
await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
await fs.writeFile(endpoint, JSON.stringify({ sessionId: request.sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "retained-startup-failure" }), { mode: 0o600 });
const index = await new SessionIndex(process.env.GJC_AGENT_DIR!).open();
const endpointGeneration = 1;
await index.append({ type: "host_registered", sessionId: request.sessionId, locator: { cwd: request.cwd, worktreeRoot: null, stateRoot: request.stateRoot }, endpointGeneration, pid: process.pid, endpointMtimeMs: (await fs.stat(endpoint)).mtimeMs, lifecycleRequestId: request.effectMarker });
const source = await fs.readFile(request.sessionPath);
const stat = await fs.stat(request.sessionPath, { bigint: true });
await index.append({ type: "host_unregistered", sessionId: request.sessionId, locator: { cwd: request.cwd, worktreeRoot: null, stateRoot: request.stateRoot }, endpointGeneration, pid: process.pid, lifecycleRequestId: request.effectMarker });
await writeSessionLifecycleFailure(request.stateRoot, request.sessionId, request.effectMarker, { phase: "startup", reason: "failed", message: "owned scrubbed startup failure" }, { endpointGeneration, fenced: true, runtimeRemoved: true, hostStopped: true, brokerRegistrationReleased: true }, { digest: createHash("sha256").update(source).digest("hex"), identity: { dev: stat.dev.toString(), ino: stat.ino.toString(), size: Number(stat.size), mtimeMs: Number(stat.mtimeMs), mtimeNs: stat.mtimeNs.toString(), sha256: createHash("sha256").update(source).digest("hex") } });
await Bun.sleep(150);
`,
		);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixture}`;
		const saved = SessionManager.create(root, SessionManager.managedDestination(root, agentDir));
		await saved.ensureOnDisk();
		const sessionId = saved.getSessionId();
		const sessionPath = saved.getSessionFile();
		if (!sessionPath) throw new Error("Expected persisted resume transcript.");
		await saved.close();
		const endpointPath = path.join(root, ".gjc", "state", "sdk", `${sessionId}.json`);
		const hasPublishedFailure = (): boolean => {
			try {
				return syncFs
					.readdirSync(path.join(root, ".gjc", "state", "sdk"))
					.some(name => name.startsWith(`${sessionId}.lifecycle.failure.`));
			} catch {
				return false;
			}
		};
		await broker.start();
		let transientExitObservation = false;
		setProcessIncarnationForTest(broker, pid => {
			if (!transientExitObservation && hasPublishedFailure()) {
				transientExitObservation = true;
				return undefined;
			}
			return processIncarnation(pid);
		});
		const originalExactUnlink = native.exactUnlink.bind(native);
		let detachedPath: string | undefined;
		let staleDetachedUnlinkAttempts = 0;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (path.resolve(pathname) === endpointPath) {
				if (!identity.quarantineName) throw new Error("Expected endpoint cleanup quarantine name.");
				detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
				syncFs.renameSync(pathname, detachedPath);
				syncFs.truncateSync(detachedPath, 0);
				return {
					ok: false,
					code: "cleanup_pending",
					payloadDurable: true,
					detachedPath,
					retainedPlaceholderPath: path.join(path.dirname(pathname), ".gjc-exact-unlink-placeholder-fixture"),
				};
			}
			if (detachedPath && path.resolve(pathname) === detachedPath) {
				staleDetachedUnlinkAttempts += 1;
				return { ok: false, code: "identity_mismatch" };
			}
			return originalExactUnlink(pathname, identity);
		});
		try {
			expect(
				await broker.handleRequest("session.resume", { cwd: root, sessionId, sessionPath }, "scrubbed-endpoint"),
			).toMatchObject({
				ok: false,
				error: { code: "spawn_failed", message: "owned scrubbed startup failure" },
			});
		} finally {
			unlinkSpy.mockRestore();
		}
		expect(transientExitObservation).toBe(true);
		if (!detachedPath) throw new Error("Expected a scrubbed detached endpoint path.");
		expect(staleDetachedUnlinkAttempts).toBe(0);
		expect(syncFs.lstatSync(detachedPath).size).toBe(0);
		await expect(fs.access(endpointPath)).rejects.toThrow();
	} finally {
		if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
		else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		setProcessIncarnationForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 15_000);

test("idempotent lifecycle replay refreshes unchanged authority after a broker restart", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-replay-authority-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "replay-authority";
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	let initial: Broker | undefined;
	const host = spawnDisposableHost();
	let restarted: Broker | undefined;
	try {
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: host.pid, url: "ws://127.0.0.1:1", token: "successor-token" }),
		);
		const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		const hostIncarnation = await incarnation(host.pid);
		initial = new Broker({ agentDir });
		await initial.start();
		await initial.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 2,
			pid: host.pid,
			endpointMtimeMs,
			processIncarnation: hostIncarnation,
			hostIncarnation,
		});
		await initial.index.append({
			type: "host_heartbeat",
			sessionId,
			locator: { cwd: root, worktreeRoot: null, stateRoot },
			endpointGeneration: 2,
			pid: host.pid,
			processIncarnation: hostIncarnation,
			hostIncarnation,
		});
		const key = "replay-authority";
		const targetHash = createHash("sha256").update(canonicalJson({ sessionId })).digest("hex");
		const identity = await deriveIdempotencyIdentity(agentDir, "session.resume", key, targetHash);
		const input = { cwd: root, stateRoot, sessionId };
		const seededIncarnation = endpointIncarnation(
			{ endpointGeneration: 2, endpointMtimeMs, pid: host.pid },
			sessionId,
		);
		expect(seededIncarnation).toBeString();
		const requestHash = createHash("sha256")
			.update(canonicalJson({ operation: "session.resume", input }))
			.digest("hex");
		expect(await initial.ledger.begin(identity, requestHash)).toMatchObject({ kind: "new" });
		await initial.ledger.transition(identity, "terminal_ok", {
			response: {
				ok: true,
				result: {
					sessionId,
					cwd: root,
					endpointGeneration: 2,
					endpointIncarnation: seededIncarnation,
					pid: host.pid,
					endpointMtimeMs,
					reused: true,
				},
			},
		});
		await initial.stop();
		initial = undefined;
		restarted = new Broker({ agentDir });
		await restarted.start();
		expect(await restarted.handleRequest("session.resume", { cwd: root, sessionId }, key)).toEqual({
			ok: true,
			result: {
				sessionId,
				cwd: root,
				endpointGeneration: 2,
				endpointIncarnation: seededIncarnation,
				pid: host.pid,
				endpointMtimeMs,
				reused: true,
				endpoint: {
					sessionId,
					pid: host.pid,
					url: "ws://127.0.0.1:1",
					token: "successor-token",
				},
			},
		});
	} finally {
		await initial?.stop();
		await restarted?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("broker starts from the production broker entrypoint with no sessions", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-zero-"));
	const broker = new Broker({ agentDir });
	try {
		const discovery = await broker.start();
		expect(discovery.url).toStartWith("ws://127.0.0.1:");
		expect(await broker.handleRequest("session.list", {})).toEqual({
			ok: true,
			result: { indexSeq: 0, sessions: [], warnings: [] },
			indexSeq: 0,
		});
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("shipped sdk session-host-internal stays alive only after a semantic ready event and serves real requests", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-subprocess-"));
	const agentDir = path.join(root, "agent");
	const sessionId = "shipped-subprocess";
	brokerDirs.push(agentDir);
	const brokerFixture = await startFixtureBrokerWithLeaseForTest({ agentDir });
	expect(brokerOwnerForTest(agentDir)).toBeDefined();
	try {
		const { child, endpoint } = await liveLifecycleSession(root, agentDir, sessionId);
		const client = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 2_000, reconnectAttempts: 0 });
		try {
			const replay = await client.request({ type: "event_replay", sinceGeneration: 1, sinceSeq: 0 });
			expect(replay.events).toContainEqual(
				expect.objectContaining({ type: "event", name: "session_ready", sessionId }),
			);
			expect(child.exitCode).toBeNull();
			expect(await client.query("session.metadata")).toMatchObject({
				ok: true,
				page: { items: [{ sessionId }] },
			});
			await expect(client.control("mode.plan.set", { on: true })).rejects.toMatchObject({ code: "unavailable" });
		} finally {
			await client.close();
		}
		child.kill("SIGTERM");
		expect(await child.exited).toBe(0);
		spawned.splice(spawned.indexOf(child), 1);
		const broker = await waitFor(
			async () => (await readSdkBrokerDiscovery(agentDir)) ?? undefined,
			"broker discovery",
		);
		expect(broker.url).toStartWith("ws://127.0.0.1:");
	} finally {
		await brokerFixture.lease.close();
		expect(brokerOwnerForTest(agentDir)).toBeUndefined();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("session-host-internal exits with a sanitized startup failure before writing lifecycle readiness", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-startup-failure-"));
	const agentDir = path.join(root, "agent");
	const sessionId = "startup-failure";
	const stateRoot = path.join(root, ".gjc", "state");
	try {
		await fs.mkdir(path.dirname(stateRoot), { recursive: true });
		await fs.writeFile(stateRoot, "not-a-directory");
		const child = Bun.spawn([process.execPath, "run", cliEntrypoint, "sdk", "session-host-internal"], {
			cwd: root,
			env: {
				...process.env,
				HOME: root,
				GJC_AGENT_DIR: agentDir,
				GJC_CODING_AGENT_DIR: agentDir,
				GJC_SESSION_ID: sessionId,
				GJC_STATE_ROOT: stateRoot,
				GJC_LIFECYCLE_REQUEST_ID: "startup-failure-proof",
				GJC_SDK_LIFECYCLE_REQUEST: JSON.stringify({
					operation: "session.create",
					sessionId,
					cwd: root,
					stateRoot,
					effectMarker: "startup-failure-proof",
					...deriveLifecycleDeadlines(Date.now(), 10_000),
				}),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		spawned.push(child);
		await waitFor(async () => (child.exitCode === null ? undefined : child.exitCode), "startup failure exit");
		expect(child.exitCode).not.toBe(0);
		const stderr = await new Response(child.stderr).text();
		expect(stderr.trim()).not.toBe("");
		expect(stderr).not.toContain("readiness timeout");
		expect(await fs.readFile(stateRoot, "utf8")).toBe("not-a-directory");
		spawned.splice(spawned.indexOf(child), 1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("production lifecycle factory failure preserves reason and redacts collected secrets", async () => {
	if (process.platform !== "linux") return;
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-factory-failure-"));
	const agentDir = path.join(root, "agent");
	const broker = new Broker({ agentDir });
	const names = ["GJC_SDK_TEST_FACTORY_FAILURE", "GJC_SDK_TEST_FACTORY_SECRET"] as const;
	const previous = names.map(name => process.env[name]);
	const bare = "factory-bare-secret";
	const overlap = `${bare}-overlap`;
	const normalized = "factory-secret０".normalize("NFKC");
	process.env.GJC_SDK_TEST_FACTORY_FAILURE = root;
	process.env.GJC_SDK_TEST_FACTORY_SECRET = `${overlap} ${normalized} ${"x".repeat(600)}`;
	try {
		await broker.start();
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: 4_000 },
			"factory-secret-failure",
		);
		if (
			!response.ok &&
			(response.error.code === "terminal_uncertain" ||
				(response.error.code === "spawn_failed" && response.startupFailure?.reason === "pending"))
		) {
			const startupFailure = response.startupFailure ?? response.durableEffects?.startup;
			expect(startupFailure).toBeDefined();
			if (startupFailure === undefined) throw new Error("Expected durable startup failure evidence.");
			expect(startupFailure).toMatchObject({
				artifactDigest: expect.any(String),
				rollback: {
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
			});
			if (startupFailure.reason === "factory_absent") {
				expect(startupFailure).toMatchObject({ phase: "registration" });
				expect(startupFailure.message).toContain("[redacted-secret]");
				expect(new TextEncoder().encode(startupFailure.message).byteLength).toBeLessThanOrEqual(512);
			} else {
				expect(startupFailure).toMatchObject({ phase: "startup", reason: "pending" });
			}
			if (response.error.code === "spawn_failed")
				expect(response.startupFailure).toMatchObject({
					phase: "startup",
					reason: "pending",
					cleanupProof: {
						processExited: true,
						endpointRemoved: true,
						hostUnregistered: { state: "not_registered" },
					},
				});
			const serialized = JSON.stringify(response);
			expect(serialized).not.toContain(bare);
			expect(serialized).not.toContain(overlap);
			expect(serialized).not.toContain(normalized);
			return;
		}
		expect(response).toMatchObject({
			ok: false,
			error: { code: "spawn_failed", endpoint: "unavailable" },
			startupFailure: { phase: "registration", reason: "factory_absent" },
		});
		if (response.ok || !response.startupFailure) throw new Error("Expected startup failure evidence.");
		expect(response.startupFailure.message).toContain("[redacted-secret]");
		expect(response.startupFailure.message).not.toContain(bare);
		expect(response.startupFailure.message).not.toContain(overlap);
		expect(response.startupFailure.message).not.toContain(normalized);
		expect(new TextEncoder().encode(response.startupFailure.message).byteLength).toBeLessThanOrEqual(512);
	} finally {
		names.forEach((name, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);
test("model profile cutoff returns only proven rollback or retained uncertainty", async () => {
	if (process.platform !== "linux") return;
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-profile-cutoff-"));
	const agentDir = path.join(root, "agent");
	const broker = new Broker({ agentDir });
	const previous = process.env.GJC_SDK_TEST_HANG_MODEL_PROFILE;
	process.env.GJC_SDK_TEST_HANG_MODEL_PROFILE = root;
	try {
		await broker.start();
		const input = { cwd: root, readinessTimeoutMs: 4_000 };
		const response = await broker.handleRequest("session.create", input, "profile-cutoff");
		if (!response.ok && response.error.code === "terminal_uncertain") {
			expect(response.error.message).toContain(
				"Lifecycle startup cleanup could not be proven; retained artifacts require reconciliation.",
			);
			expect(response.error.message).toContain("stage=readiness");
			expect(response.error.message).toContain("waiting_for=session_ready");
			const replay = await broker.handleRequest("session.create", input, "profile-cutoff");
			expect(replay).toEqual(response);
			return;
		}
		expect(response).toMatchObject({
			ok: false,
			error: { code: "spawn_failed", endpoint: "unavailable" },
			startupFailure: {
				phase: "startup",
				reason: "pending",
				rollback: {
					endpointGeneration: null,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
				cleanupProof: {
					processExited: true,
					endpointRemoved: true,
					hostUnregistered: { state: "not_registered" },
				},
			},
		});
		expect(await broker.handleRequest("session.create", input, "profile-cutoff")).toEqual(response);
	} finally {
		if (previous === undefined) delete process.env.GJC_SDK_TEST_HANG_MODEL_PROFILE;
		else process.env.GJC_SDK_TEST_HANG_MODEL_PROFILE = previous;
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);

test("unregistered cutoff receipt gets bounded publication and post-signal proof", async () => {
	if (process.platform !== "linux") return;
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-pre-registration-boundary-"));
	const agentDir = path.join(root, "agent");
	const fixture = path.join(root, "pre-registration-boundary.ts");
	const pidPath = path.join(root, "child.pid");
	const requestPath = path.join(root, "child.request.json");
	const receivedAt = 1_000;
	const deadlines = deriveLifecycleDeadlines(receivedAt, 4_000);
	let nowMs = receivedAt;
	let receiptPublished = false;
	const broker = new Broker({ agentDir });
	await fs.writeFile(
		fixture,
		`await Bun.write(${JSON.stringify(pidPath)}, String(process.pid));
await Bun.write(${JSON.stringify(requestPath)}, process.env.GJC_SDK_LIFECYCLE_REQUEST ?? "");
setInterval(() => {}, 1_000_000);
`,
	);
	setLifecycleCommandResolverForTest(broker, () => ({ file: process.execPath, args: ["run", fixture] }));
	setLifecycleTimingForTest(broker, {
		now: () => nowMs,
		sleep: async ms => {
			const requestReady = await fs.access(requestPath).then(
				() => true,
				() => false,
			);
			if (!requestReady) {
				await Bun.sleep(1);
				return;
			}
			nowMs += ms;
			if (!receiptPublished && nowMs >= deadlines.semanticReadyDeadlineAt - 100) {
				const request = JSON.parse(await fs.readFile(requestPath, "utf8")) as {
					sessionId: string;
					stateRoot: string;
					effectMarker: string;
				};
				const pid = Number(await fs.readFile(pidPath, "utf8"));
				const childIncarnation = processIncarnation(pid);
				if (!childIncarnation) throw new Error("Expected a readable child process incarnation.");
				await writeSessionLifecycleFailure(
					request.stateRoot,
					request.sessionId,
					request.effectMarker,
					{
						phase: "startup",
						reason: "pending",
						message: "deterministic cutoff receipt",
					},
					{
						endpointGeneration: null,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
					undefined,
					childIncarnation,
					pid,
				);
				receiptPublished = true;
			}
			await Bun.sleep(1);
		},
	});
	try {
		await broker.start();
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: deadlines.requestedReadinessTimeoutMs },
			"pre-registration-boundary",
		);
		expect(receiptPublished).toBe(true);
		expect(response).toMatchObject({
			ok: false,
			error: {
				code: "spawn_failed",
				endpoint: "unavailable",
				message: "deterministic cutoff receipt",
			},
			startupFailure: {
				phase: "startup",
				reason: "pending",
				message: "deterministic cutoff receipt",
				rollback: {
					endpointGeneration: null,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
				cleanupProof: {
					processExited: true,
					endpointRemoved: true,
					hostUnregistered: { state: "not_registered" },
				},
			},
		});
		expect(nowMs).toBeLessThan(deadlines.lifecycleCleanupDeadlineAt);
	} finally {
		setLifecycleTimingForTest(broker, undefined);
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);

test("delayed lifecycle reconciliation proof cannot return spawn_failed cleanup after its deadline", async () => {
	if (process.platform !== "linux") return;
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-delayed-proof-"));
	const agentDir = path.join(root, "agent");
	const fixture = path.join(root, "delayed-proof.ts");
	const pidPath = path.join(root, "child.pid");
	const requestPath = path.join(root, "child.request.json");
	const receivedAt = 1_000;
	const deadlines = deriveLifecycleDeadlines(receivedAt, 4_000);
	let nowMs = receivedAt;
	let receiptPublished = false;
	let delayedProof = false;
	const broker = new Broker({ agentDir });
	await fs.writeFile(
		fixture,
		`await Bun.write(${JSON.stringify(pidPath)}, String(process.pid));
await Bun.write(${JSON.stringify(requestPath)}, process.env.GJC_SDK_LIFECYCLE_REQUEST ?? "");
setInterval(() => {}, 1_000_000);
`,
	);
	setLifecycleCommandResolverForTest(broker, () => ({ file: process.execPath, args: ["run", fixture] }));
	setLifecycleTimingForTest(broker, {
		now: () => nowMs,
		sleep: async ms => {
			const requestReady = await fs.access(requestPath).then(
				() => true,
				() => false,
			);
			if (!requestReady) {
				await Bun.sleep(1);
				return;
			}
			nowMs += ms;
			if (!receiptPublished && nowMs >= deadlines.semanticReadyDeadlineAt - 100) {
				const request = JSON.parse(await fs.readFile(requestPath, "utf8")) as {
					sessionId: string;
					stateRoot: string;
					effectMarker: string;
				};
				const pid = Number(await fs.readFile(pidPath, "utf8"));
				const childIncarnation = processIncarnation(pid);
				if (!childIncarnation) throw new Error("Expected a readable child process incarnation.");
				await writeSessionLifecycleFailure(
					request.stateRoot,
					request.sessionId,
					request.effectMarker,
					{ phase: "startup", reason: "pending", message: "delayed lifecycle proof" },
					{
						endpointGeneration: null,
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
					undefined,
					childIncarnation,
					pid,
				);
				receiptPublished = true;
			}
			await Bun.sleep(1);
		},
	});
	const originalExactUnlink = native.exactUnlink.bind(native);
	const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
		const result = originalExactUnlink(pathname, identity);
		if (!delayedProof && receiptPublished && nowMs >= deadlines.terminationStartDeadlineAt) {
			nowMs = deadlines.lifecycleCleanupDeadlineAt;
			delayedProof = true;
		}
		return result;
	});
	try {
		await broker.start();
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: root, readinessTimeoutMs: deadlines.requestedReadinessTimeoutMs },
			"delayed-lifecycle-proof",
		);
		expect(receiptPublished).toBe(true);
		expect(delayedProof).toBe(true);
		expect(nowMs).toBeGreaterThanOrEqual(deadlines.lifecycleCleanupDeadlineAt);
		expect(response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		if (!response.ok) expect(response.error.code).not.toBe("spawn_failed");
	} finally {
		unlinkSpy.mockRestore();
		setLifecycleTimingForTest(broker, undefined);
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 10_000);

test("persisted lifecycle cleanup replay classifies only completed late spawn failure", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-late-cleanup-replay-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "late-cleanup-replay";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const identity = "late-cleanup-replay-identity";
	const deadlines = deriveLifecycleDeadlines(1_000, 4_000);
	const nowMs = deadlines.lifecycleCleanupDeadlineAt - 1;
	const broker = new Broker({ agentDir });
	try {
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(
			markerPath,
			JSON.stringify({ pid: process.pid, effectMarker: identity, incarnation: identity }),
		);
		const [stat, parent, bytes] = await Promise.all([
			fs.stat(markerPath, { bigint: true }),
			fs.stat(path.dirname(markerPath), { bigint: true }),
			fs.readFile(markerPath),
		]);
		const cleanup: BrokerCleanupEvidence = {
			phase: "lifecycle",
			sessionId,
			metadataRoot: stateRoot,
			lifecycleParentIdentity: { dev: parent.dev.toString(), ino: parent.ino.toString() },
			lifecycleFiles: [
				{
					path: markerPath,
					identity: {
						dev: stat.dev.toString(),
						ino: stat.ino.toString(),
						nlink: stat.nlink.toString(),
						size: Number(stat.size),
						mtimeNs: stat.mtimeNs.toString(),
						sha256: createHash("sha256").update(bytes).digest("hex"),
					},
					attempt: 1,
					plannedPath: path.join(stateRoot, "sdk", ".gjc-delete-late-cleanup-replay"),
				},
			],
		};
		await broker.start();
		await broker.ledger.begin(identity, "late-cleanup-request");
		const effectIntent = {
			sessionId,
			stateRoot,
			childOwnershipEstablished: true,
			admissionCleanupDeadlineAt: deadlines.terminationStartDeadlineAt,
			lifecycleCleanupDeadlineAt: deadlines.lifecycleCleanupDeadlineAt,
		};
		await broker.ledger.transition(identity, "effect_started", {
			intendedSessionId: sessionId,
			effectIntent,
			response: { ok: false, error: { code: "cleanup_pending", message: "replay", cleanup } },
		});
		setLifecycleTimingForTest(broker, { now: () => nowMs, sleep: async () => {} });
		const unlinkSpy = vi
			.spyOn(native, "exactUnlink")
			.mockImplementation(() => ({ ok: false, code: "cleanup_pending" }));
		try {
			const pending = await executeLifecycle(broker, "session.create", { cwd: root }, identity, cleanup);
			expect(pending.response).toMatchObject({ ok: false, error: { code: "cleanup_pending" } });
		} finally {
			unlinkSpy.mockRestore();
		}
		const completed = await executeLifecycle(broker, "session.create", { cwd: root }, identity, cleanup);
		expect(nowMs).toBeGreaterThanOrEqual(deadlines.terminationStartDeadlineAt);
		expect(nowMs).toBeLessThan(deadlines.lifecycleCleanupDeadlineAt);
		expect(completed.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
	} finally {
		setLifecycleTimingForTest(broker, undefined);
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("preownership spawn failure remains proven after admission cleanup deadline", () => {
	const failure: BrokerResponse = { ok: false, error: { code: "spawn_failed", message: "pre-PID failure" } };
	const effectIntent = {
		sessionId: "preownership",
		stateRoot: "/unused",
		childOwnershipEstablished: false,
		admissionCleanupDeadlineAt: 2_000,
	};
	expect(classifyLateAdmissionSpawnFailure(failure, effectIntent, 2_001, failure)).toEqual(failure);
});

test("production post-registration startup failure proves cleanup and exact replay", async () => {
	if (process.platform !== "linux") return;
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-production-failure-"));
	const agentDir = path.join(root, "agent");
	const broker = new Broker({ agentDir });
	const previousFailure = process.env.GJC_SDK_TEST_FAIL_AFTER_REGISTRATION;
	process.env.GJC_SDK_TEST_FAIL_AFTER_REGISTRATION = root;
	try {
		await broker.start();
		const input = { cwd: root, readinessTimeoutMs: 10_000 };
		const response = await broker.handleRequest("session.create", input, "production-startup-failure");
		await broker.index.refresh();
		const closed = broker.index.listSessions().sessions[0];
		expect(closed).toBeDefined();
		if (!closed) throw new Error("Expected the failed lifecycle host's retained identity");
		const registration = broker.index.findHostRegistration(
			closed.sessionId,
			closed.endpointGeneration,
			closed.pid,
			closed.lifecycleRequestId,
		);
		expect(registration?.endpointFileId).toEqual(expect.any(String));
		expect(closed.endpointFileId).toBe(registration?.endpointFileId);
		if (!registration) throw new Error("Expected the original lifecycle registration");
		expect(broker.index.hostUnregisteredAfter(registration)).toMatchObject({ indexSeq: expect.any(Number) });
		expect(response).toMatchObject({
			ok: false,
			error: {
				code: "spawn_failed",
				message: "Lifecycle test failure after SDK host registration.",
				endpoint: "unavailable",
			},
			startupFailure: {
				phase: "startup",
				reason: "failed",
				rollback: {
					endpointGeneration: expect.any(Number),
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
				cleanupProof: {
					processExited: true,
					endpointRemoved: true,
					hostUnregistered: {
						indexSeq: expect.any(Number),
						lifecycleRequestId: expect.any(String),
					},
					rollback: {
						endpointGeneration: expect.any(Number),
						fenced: true,
						runtimeRemoved: true,
						hostStopped: true,
						brokerRegistrationReleased: true,
					},
				},
			},
			durableEffects: {
				transcript: { identityDigest: expect.any(String), contentDigest: expect.any(String) },
				digest: expect.any(String),
			},
		});
		expect(await broker.handleRequest("session.create", input, "production-startup-failure")).toEqual(response);
		const failure = response.ok ? undefined : response.startupFailure;
		if (!failure) throw new Error("Expected persisted startup failure evidence.");
		const sessions = await broker.handleRequest("session.list", {});
		expect(sessions).toMatchObject({
			ok: true,
			result: { sessions: [expect.objectContaining({ terminal: true, live: false })] },
		});
		const sdkDir = path.join(root, ".gjc", "state", "sdk");
		const entries = await fs.readdir(sdkDir);
		// Retained `.gjc-delete-*` quarantines are typed cleanup evidence; only
		// canonical lifecycle metadata must be gone. Every remaining entry that
		// still matches a lifecycle pattern must be an authorized quarantine name.
		const canonical = entries.filter(entry => !entry.startsWith(".gjc-delete-"));
		expect(canonical.some(entry => entry.includes(".lifecycle.failure."))).toBe(false);
		expect(canonical.some(entry => entry.endsWith(".lifecycle.json"))).toBe(false);
		const retained = entries.filter(
			entry => entry.includes(".lifecycle.failure.") || entry.endsWith(".lifecycle.json"),
		);
		expect(retained.every(entry => entry.startsWith(".gjc-delete-"))).toBe(true);
	} finally {
		if (previousFailure === undefined) delete process.env.GJC_SDK_TEST_FAIL_AFTER_REGISTRATION;
		else process.env.GJC_SDK_TEST_FAIL_AFTER_REGISTRATION = previousFailure;
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);
test("production broker session.create authenticates a source-workspace v3 native endpoint", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-v3-broker-"));
	const agentDir = path.join(root, "agent");
	const broker = new Broker({ agentDir });
	try {
		expect(typeof NotificationServer.prototype.onSdkFrame).toBe("function");
		await broker.start();
		const created = await broker.handleRequest(
			"session.create",
			// This boots a real source-workspace host. Preserve enough headroom when
			// Bun runs this file beside the broker unit shard on loaded CI workers.
			{ cwd: root, readinessTimeoutMs: 20_000 },
			"v3-native-create",
		);
		if (!created.ok) throw new Error(created.error.message);
		const { sessionId, endpoint } = created.result as {
			sessionId: string;
			endpoint: { url: string; token: string };
		};
		expect(typeof sessionId).toBe("string");
		expect(typeof endpoint.url).toBe("string");
		expect(typeof endpoint.token).toBe("string");
		const client = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 2_000, reconnectAttempts: 0 });
		try {
			const replay = await client.request({ type: "event_replay", sinceGeneration: 1, sinceSeq: 0 });
			expect(replay.events).toContainEqual(
				expect.objectContaining({ type: "event", name: "session_ready", sessionId }),
			);
			expect(await client.query("session.metadata")).toMatchObject({
				ok: true,
				page: { items: [expect.objectContaining({ sessionId })] },
			});
		} finally {
			await client.close();
		}
		expect(await broker.handleRequest("session.close", { sessionId }, "v3-native-close")).toMatchObject({
			ok: true,
			result: { sessionId },
		});
		const sdkEntries = await fs.readdir(path.join(root, ".gjc", "state", "sdk"));
		expect(sdkEntries.some(entry => entry.includes(".lifecycle.failure."))).toBe(false);
		// A successful launch retires its startup stderr artifact as soon as the
		// broker is done reading it; the host's later output must not accumulate
		// under the agent directory (#5739 review).
		const agentSdkEntries = await fs.readdir(path.join(agentDir, "sdk"));
		expect(agentSdkEntries.filter(entry => entry.startsWith("lifecycle-spawn."))).toEqual([]);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test(
	"broker-owned ephemeral hosts keep their startup identity and never publish a saved transcript",
	() => exerciseProviderPersistence("ephemeral"),
	90_000,
);

test.skipIf(process.env.GJC_SDK_IDLE_RELEASE_E2E !== "1")(
	"idle release twice reopens the same durable checkpoint without repeating a provider effect",
	() => exerciseProviderPersistence("idle-release"),
	120_000,
);

async function exerciseProviderPersistence(scenario: "ephemeral" | "idle-release") {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-ephemeral-host-"));
	const agentDir = path.join(root, "agent");
	const answer = "isolated ephemeral provider response";
	let providerCalls = 0;
	const providerRequests: Array<{
		method: string;
		pathname: string;
		model?: string;
		promptMatched?: boolean;
		error?: string;
	}> = [];
	const provider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			const observed: (typeof providerRequests)[number] = {
				method: request.method,
				pathname: pathname.slice(0, 512),
			};
			if (providerRequests.length < 16) providerRequests.push(observed);
			if (request.method === "GET" && pathname === "/v1/models")
				return Response.json({ data: [{ id: "fixture-model" }] });
			if (request.method !== "POST" || pathname !== "/v1/chat/completions")
				return new Response("Not found", { status: 404 });
			let body: { model?: string; messages?: unknown[] };
			try {
				body = (await request.json()) as typeof body;
			} catch (cause) {
				observed.error = String(cause).slice(0, 512);
				return new Response("Invalid fixture request JSON", { status: 400 });
			}
			observed.model = body.model?.slice(0, 512);
			observed.promptMatched = JSON.stringify(body.messages ?? []).includes("ephemeral persistence probe");
			providerCalls += 1;
			const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
				`data: ${JSON.stringify({
					id: "fixture-completion",
					object: "chat.completion.chunk",
					created: 1,
					model: "fixture-model",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				})}\n\n`;
			return new Response(
				`${chunk({ role: "assistant", content: answer }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	let fixture: StartedFixtureBroker | undefined;
	let brokerClient: SdkClient | undefined;
	const openSessions = new Set<string>();
	let stage = "fixture setup";
	let failure: Error | undefined;
	const cleanupErrors: Error[] = [];
	const clean = async (label: string, action: () => unknown | Promise<unknown>) => {
		try {
			await action();
		} catch (cause) {
			cleanupErrors.push(new Error(`Fixture cleanup failed at ${label}`, { cause }));
		}
	};
	try {
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		// Match the real lifecycle-host provider fixture in acp-deep-interview-wire:
		// this persistence test needs room for the shipped prompt and tool definitions,
		// not the tiny-window context-maintenance path.
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			`providers:\n  fixture:\n    baseUrl: http://127.0.0.1:${provider.port}/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: fixture-model\n        name: Fixture Model\n        contextWindow: 32768\n        maxTokens: 4096\n`,
		);
		const env: NodeJS.ProcessEnv = { ...process.env, GJC_AGENT_DIR: agentDir, GJC_CODING_AGENT_DIR: agentDir };
		delete env.GJC_SDK_SESSION_COMMAND;
		delete env.GJC_SDK_TEST_IN_MEMORY_SESSION;
		fixture = await startFixtureBrokerWithLeaseForTest({ agentDir, env });
		brokerClient = await SdkClient.connect(fixture.discovery.url, fixture.discovery.token, {
			timeoutMs: 30_000,
			reconnectAttempts: 0,
		});
		// Establish the ordinary-host control before testing the ephemeral variant.
		for (const ephemeral of scenario === "ephemeral" ? [false, true] : [false]) {
			const callsBeforeTurn = providerCalls;
			const requestsBeforeTurn = providerRequests.length;
			stage = `ephemeral=${ephemeral}: session.create`;
			const created = (await brokerClient.global(
				"session.create",
				{
					cwd: root,
					ephemeral,
					modelId: "fixture/fixture-model",
					readinessTimeoutMs: 20_000,
				},
				{ idempotencyKey: `ephemeral-create-${ephemeral}` },
			)) as { result: { sessionId: string; endpoint: { url: string; token: string } } };
			const { sessionId, endpoint } = created.result;
			openSessions.add(sessionId);
			stage = `ephemeral=${ephemeral}: registration`;
			const index = await new SessionIndex(agentDir).open();
			let registration = index
				.listSessionIdentities()
				.find(row => row.sessionId === sessionId && row.endpointGeneration > 0);
			expect(registration).toMatchObject({ sessionId, live: true });
			if (!registration?.processIncarnation) throw new Error("Host registration lacks its process identity.");
			expect(registration?.ephemeral === true).toBe(ephemeral);
			stage = `ephemeral=${ephemeral}: endpoint connect`;
			let receipt: unknown;
			const client = await SdkClient.connect(endpoint.url, endpoint.token, {
				timeoutMs: 10_000,
				reconnectAttempts: 0,
			});
			try {
				expect(client.supportsIdleRelease).toBe(!ephemeral);
				// Negotiating the protocol does not confer the broker's release authority.
				await expect(client.control("session.release_idle", { sessionId })).rejects.toMatchObject({
					code: "operation_prohibited",
				});
				// Both the runtime metadata and its actual readiness event must use the
				// broker-preallocated ID, including the in-memory SessionManager path.
				stage = `ephemeral=${ephemeral}: session.metadata`;
				expect(await client.query("session.metadata")).toMatchObject({
					ok: true,
					page: { items: [expect.objectContaining({ sessionId })] },
				});
				stage = `ephemeral=${ephemeral}: event_replay`;
				const replay = await client.request({
					type: "event_replay",
					sinceGeneration: registration.endpointGeneration,
					sinceSeq: 0,
				});
				expect(replay.events).toContainEqual(expect.objectContaining({ name: "session_ready", sessionId }));
				stage = `ephemeral=${ephemeral}: turn.prompt admission`;
				const accepted = (await client.control("turn.prompt", {
					text: "ephemeral persistence probe",
					clientRef: "persistence-probe",
				})) as {
					ok: boolean;
					result: { accepted: boolean; commandId: string; turnId: string };
				};
				expect(accepted).toMatchObject({
					ok: true,
					result: { accepted: true, commandId: expect.any(String), turnId: expect.any(String) },
				});
				stage = `ephemeral=${ephemeral}: turn.result completion`;
				const settled = await waitFor(async () => {
					const response = (await client.query("turn.result", {
						kind: "prompt",
						clientRef: "persistence-probe",
					})) as {
						ok: boolean;
						result?: { status?: string };
					};
					if (!response.ok || !response.result || response.result.status === "unknown")
						throw new Error(`Invalid accepted turn result: ${JSON.stringify(response)}`);
					return response.result?.status === "terminal_ok" || response.result?.status === "failed"
						? response
						: undefined;
				}, "real provider turn completion");
				expect(settled).toMatchObject({ result: { status: "terminal_ok" } });
				receipt = settled.result;
				expect(JSON.stringify(settled)).toContain(answer);
				expect(providerCalls).toBeGreaterThan(callsBeforeTurn);
				const completions = providerRequests
					.slice(requestsBeforeTurn)
					.filter(request => request.method === "POST" && request.pathname === "/v1/chat/completions");
				expect(completions).toHaveLength(providerCalls - callsBeforeTurn);
				for (const completion of completions)
					expect(completion).toMatchObject({ model: "fixture-model", promptMatched: true });
			} finally {
				await clean(`ephemeral=${ephemeral}: endpoint client.close`, () => client.close());
			}
			stage = `ephemeral=${ephemeral}: session.list`;
			const listed = (await brokerClient.global("session.list")) as {
				result: { sessions: Array<{ sessionId: string }> };
			};
			expect(listed.result.sessions.some(row => row.sessionId === sessionId)).toBe(!ephemeral);
			if (scenario === "idle-release") {
				const scope = await resolveManagedSessionScope({ cwd: root, agentDir });
				if (scope.kind !== "resolved") throw new Error("Fixture session scope did not resolve.");
				const checkpoint = async () => {
					const inventory = await listManagedSessionCandidates({ scope: scope.scope });
					if (inventory.kind !== "complete") throw new Error(inventory.message);
					const candidates = inventory.owned.filter(candidate => candidate.sessionId === sessionId);
					expect(candidates).toHaveLength(1);
					const sessionPath = candidates[0]!.path;
					const messages = (await fs.readFile(sessionPath, "utf8"))
						.trim()
						.split("\n")
						.map(line => JSON.parse(line))
						.filter(entry => entry.type === "message");
					expect(JSON.stringify(messages)).toContain(answer);
					return { sessionPath, messages };
				};
				const original = await checkpoint();
				for (const cycle of [1, 2]) {
					stage = `idle release ${cycle}`;
					const prior = registration;
					const incarnation = endpointIncarnation(prior, sessionId);
					if (!incarnation) throw new Error("Missing release authority");
					const target = {
						sessionId,
						endpointGeneration: prior.endpointGeneration,
						endpointIncarnation: incarnation,
					};
					await waitFor(async () => {
						await index.refresh();
						const row = index.listSessions().sessions.find(row => row.sessionId === sessionId);
						return row?.activity?.state === "idle" ? true : undefined;
					}, "broker idle heartbeat");
					const options = { idempotencyKey: `idle-release-${cycle}` };
					const released = await brokerClient.releaseIdleHost(target, options);
					expect(released).toMatchObject({
						ok: true,
						result: { ...target, outcome: "released", operationId: expect.any(String) },
					});
					expect(processIncarnation(prior.pid)).not.toBe(prior.processIncarnation);
					expect(await checkpoint()).toEqual(original);
					stage = `cold resume ${cycle}`;
					const resumed = (await brokerClient.global(
						"session.resume",
						{ sessionId, sessionPath: original.sessionPath, cwd: root, readinessTimeoutMs: 20_000 },
						{ idempotencyKey: `idle-resume-${cycle}` },
					)) as typeof created;
					expect(resumed.result.sessionId).toBe(sessionId);
					await index.refresh();
					registration = index.listSessions().sessions.find(row => row.sessionId === sessionId && row.live);
					if (!registration?.processIncarnation) throw new Error("Missing resumed process identity");
					const successor = endpointIncarnation(registration, sessionId);
					expect(successor).toBeDefined();
					expect(successor).not.toBe(incarnation);
					// Losing the first response must not let a retry unload the successor.
					expect(await brokerClient.releaseIdleHost(target, options)).toMatchObject({
						result: (released as { result: unknown }).result,
					});
					const reopened = await SdkClient.connect(resumed.result.endpoint.url, resumed.result.endpoint.token, {
						reconnectAttempts: 0,
					});
					try {
						expect(reopened.supportsIdleRelease).toBe(true);
						expect(await reopened.query("session.metadata")).toMatchObject({
							page: { items: [expect.objectContaining({ sessionId })] },
						});
						const clientRef = "persistence-probe";
						const recovered = (await reopened.query("turn.result", { kind: "prompt", clientRef })) as {
							result: unknown;
						};
						expect(recovered.result).toEqual(receipt);
						await expect(
							reopened.control("turn.prompt", { text: "ephemeral persistence probe", clientRef }),
						).rejects.toMatchObject({ code: "client_ref_conflict" });
					} finally {
						await reopened.close();
					}
					expect(await checkpoint()).toEqual(original);
				}
			}
			if (ephemeral) {
				stage = `ephemeral=${ephemeral}: session.resume rejection`;
				await expect(
					brokerClient.global(
						"session.resume",
						{ sessionId, cwd: root },
						{ idempotencyKey: `resume-${sessionId}` },
					),
				).rejects.toMatchObject({
					code: "ephemeral_unsupported",
				});
			}
			stage = `ephemeral=${ephemeral}: session.close`;
			expect(
				await brokerClient.global("session.close", { sessionId }, { idempotencyKey: `close-${sessionId}` }),
			).toMatchObject({ ok: true, result: { sessionId } });
			stage = `ephemeral=${ephemeral}: host exit`;
			const closing = registration;
			await waitFor(
				async () => (processIncarnation(closing.pid) !== closing.processIncarnation ? true : undefined),
				"broker-owned host process exit",
			);
			openSessions.delete(sessionId);
			stage = `ephemeral=${ephemeral}: endpoint removal and closed index`;
			await expect(fs.stat(path.join(root, ".gjc", "state", "sdk", `${sessionId}.json`))).rejects.toMatchObject({
				code: "ENOENT",
			});
			const closedIndex = await new SessionIndex(agentDir).open();
			expect(
				closedIndex
					.listSessionIdentities()
					.filter(row => row.sessionId === sessionId)
					.every(row => !row.live),
			).toBe(true);
			if (ephemeral) {
				stage = `ephemeral=${ephemeral}: closed session.list`;
				const closedList = (await brokerClient.global("session.list")) as {
					result: { sessions: Array<{ sessionId: string }> };
				};
				expect(closedList.result.sessions.some(row => row.sessionId === sessionId)).toBe(false);
			}
			stage = `ephemeral=${ephemeral}: transcript inventory`;
			const scope = await resolveManagedSessionScope({ cwd: root, agentDir });
			if (scope.kind !== "resolved") throw new Error("Fixture session scope did not resolve.");
			const inventory = await listManagedSessionCandidates({ scope: scope.scope });
			if (inventory.kind !== "complete") throw new Error(inventory.message);
			const transcript = inventory.owned.find(candidate => candidate.sessionId === sessionId);
			if (ephemeral) expect(transcript).toBeUndefined();
			else {
				expect(transcript).toBeDefined();
				expect(await fs.readFile(transcript!.path, "utf8")).toContain(answer);
			}
		}
		stage = "provider call count";
		if (scenario === "idle-release") expect(providerCalls).toBe(1);
		else expect(providerCalls).toBeGreaterThanOrEqual(2);
	} catch (cause) {
		let logs: unknown;
		try {
			const logNames = (await fs.readdir(path.join(agentDir, "sdk"))).filter(
				name => name.startsWith("lifecycle-spawn.") && name.endsWith(".log"),
			);
			logs = await Promise.all(
				logNames.map(async name => ({
					name,
					tail: (await fs.readFile(path.join(agentDir, "sdk", name), "utf8")).slice(-8_192),
				})),
			);
		} catch (diagnosticError) {
			logs = { diagnosticError: String(diagnosticError) };
		}
		failure = new Error(`Fixture host failed: ${JSON.stringify({ stage, providerCalls, providerRequests, logs })}`, {
			cause,
		});
	} finally {
		for (const sessionId of openSessions)
			await clean(`session.close ${sessionId}`, () =>
				brokerClient?.global("session.close", { sessionId }, { idempotencyKey: `cleanup-${sessionId}` }),
			);
		await clean("broker client.close", () => brokerClient?.close());
		await clean("broker lease.close", () => fixture?.lease.close());
		await clean("provider.stop", () => provider.stop(true));
		await clean("fixture directory removal", () => fs.rm(root, { recursive: true, force: true }));
	}
	if (failure) {
		if (cleanupErrors.length)
			throw new AggregateError([failure, ...cleanupErrors], failure.message, { cause: failure });
		throw failure;
	}
	if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Ephemeral host fixture cleanup failed");
}

test("broker agentDir profile validates, activates, and is discoverable through session Q27", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-profile-agent-dir-"));
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	await Bun.write(
		path.join(agentDir, "models.yml"),
		`providers:\n  fixture:\n    baseUrl: https://example.invalid/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: fixture-model\n        name: Fixture Model\n        contextWindow: 4096\n        maxTokens: 1024\nprofiles:\n  agent-dir-only:\n    display_name: Agent Dir Only\n    required_providers: [fixture]\n    model_mapping:\n      executor: fixture/fixture-model\n`,
	);
	const broker = new Broker({ agentDir });
	try {
		await broker.start();
		const created = await broker.handleRequest(
			"session.create",
			{ cwd, modelPreset: "agent-dir-only", readinessTimeoutMs: 20_000 },
			"agent-dir-profile-create",
		);
		if (!created.ok) throw new Error(created.error.message);
		const { sessionId, endpoint } = created.result as {
			sessionId: string;
			endpoint: { url: string; token: string };
		};
		const client = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 2_000, reconnectAttempts: 0 });
		try {
			expect(await client.query("models.profiles.list")).toMatchObject({
				ok: true,
				page: {
					items: expect.arrayContaining([
						expect.objectContaining({
							id: "agent-dir-only",
							displayName: "Agent Dir Only",
							source: "configured",
						}),
					]),
				},
			});
		} finally {
			await client.close();
		}
		expect(await broker.handleRequest("session.close", { sessionId }, "agent-dir-profile-close")).toMatchObject({
			ok: true,
			result: { sessionId },
		});
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("child profile activation failures preserve typed codes through readiness and BrokerResponse", async () => {
	if (process.platform !== "linux") return;
	const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
	for (const scenario of [
		{ code: "unknown_model_profile", replacement: "profiles: {}\n" },
		{ code: "model_profile_registry_error", replacement: "profiles: [invalid\n" },
	] as const) {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", `gjc-sdk-${scenario.code}-`));
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await Bun.write(
			path.join(agentDir, "models.yml"),
			`providers:\n  fixture:\n    baseUrl: https://example.invalid/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: fixture-model\n        name: Fixture Model\n        contextWindow: 4096\n        maxTokens: 1024\nprofiles:\n  agent-dir-only:\n    required_providers: [fixture]\n    model_mapping:\n      executor: fixture/fixture-model\n`,
		);
		const broker = new Broker({ agentDir });
		setLifecycleCommandResolverForTest(broker, () => ({
			file: "/bin/sh",
			args: [
				"-c",
				`printf %s ${shellQuote(scenario.replacement)} > "$GJC_AGENT_DIR/models.yml"; exec ${shellQuote(process.execPath)} run ${shellQuote(cliEntrypoint)} sdk session-host-internal`,
			],
		}));
		try {
			await broker.start();
			const response = await broker.handleRequest(
				"session.create",
				{ cwd, modelPreset: "agent-dir-only", readinessTimeoutMs: 10_000 },
				`child-profile-${scenario.code}`,
			);
			expect(response).toMatchObject({
				ok: false,
				error: {
					code: scenario.code,
					details: { requestedProfile: "agent-dir-only", discoveryQuery: "models.profiles.list" },
				},
				startupFailure: {
					code: scenario.code,
					details: { requestedProfile: "agent-dir-only", discoveryQuery: "models.profiles.list" },
				},
			});
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
}, 40_000);

test("broker close acknowledges before terminating the lifecycle child and preserves its terminal host index", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-close-subprocess-"));
	const agentDir = path.join(root, "agent");
	const sessionId = "close-subprocess";
	const broker = new Broker({ agentDir });
	try {
		await broker.start();
		const { child, endpoint } = await liveLifecycleSession(root, agentDir, sessionId);
		// The lifecycle child writes its endpoint file before the broker index records
		// its host_registered event; wait for the session to be indexed so session.close
		// does not race the registration (slow CI runners surfaced "session is not indexed").
		await waitFor(async () => {
			const listed = (await broker.handleRequest("session.list", {})) as {
				result?: { sessions?: Array<{ sessionId?: string }> };
			};
			return listed.result?.sessions?.some(session => session.sessionId === sessionId) ? true : undefined;
		}, "session indexed before close");
		await broker.index.refresh();
		const registered = broker.index.listSessionIdentities().find(session => session.sessionId === sessionId)!;
		const registeredIncarnation = endpointIncarnation(registered, sessionId);
		expect(registered.endpointFileId).toBeDefined();
		expect(registeredIncarnation).toBeDefined();
		const closeInput = {
			sessionId,
			endpointGeneration: registered.endpointGeneration,
			endpointIncarnation: registeredIncarnation,
		};
		const closed = await broker.handleRequest("session.close", closeInput, "close-1");
		expect(closed).toMatchObject({ ok: true, result: { sessionId } });
		expect(await child.exited).toBe(0);
		expect(await broker.handleRequest("session.get_endpoint", { sessionId })).toMatchObject({
			ok: false,
			error: { code: "resource_gone" },
		});
		await expect(
			SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 250, reconnectAttempts: 0 }),
		).rejects.toThrow();
		expect(await broker.handleRequest("session.list", {})).toMatchObject({
			ok: true,
			result: { sessions: [expect.objectContaining({ sessionId, terminal: true, live: false })] },
		});
		const events = (await fs.readFile(path.join(agentDir, "sdk", "sessions", "index.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as SessionIndexEvent);
		const unregistered = events.findLast(
			event => event.type === "host_unregistered" && event.sessionId === sessionId,
		)!;
		expect(unregistered).toMatchObject({
			type: "host_unregistered",
			sessionId,
			endpointFileId: registered.endpointFileId,
			endpointMtimeMs: registered.endpointMtimeMs,
			lifecycleRequestId: registered.lifecycleRequestId,
		});
		expect(unregistered.hostIncarnation).toBe(registered.hostIncarnation);
		expect(unregistered.processIncarnation).toBe(registered.processIncarnation);
		expect(endpointIncarnation(unregistered, sessionId)).toBe(registeredIncarnation);
		await broker.index.refresh();
		const terminal = broker.index.listSessionIdentities().find(session => session.sessionId === sessionId)!;
		expect(endpointIncarnation(terminal, sessionId)).toBe(registeredIncarnation);
		await broker.index.snapshot();
		const reopened = await new SessionIndex(agentDir).open();
		const retained = reopened.listSessionIdentities().find(session => session.sessionId === sessionId)!;
		expect(retained).toMatchObject({ terminal: true, live: false });
		expect(endpointIncarnation(retained, sessionId)).toBe(registeredIncarnation);
		expect(await broker.handleRequest("session.close", closeInput, "close-1")).toEqual(closed);
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("delayed lifecycle host cleanup does not unregister a file-only same-generation successor", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-close-successor-"));
	const agentDir = path.join(root, "agent");
	const sessionId = "close-successor";
	const broker = new Broker({ agentDir });
	try {
		await broker.start();
		const { child } = await liveLifecycleSession(root, agentDir, sessionId);
		const registered = await waitFor(async () => {
			await broker.index.refresh();
			return broker.index.listSessionIdentities().find(session => session.sessionId === sessionId);
		}, "host registration before successor publication");
		expect(registered.endpointFileId).toBeDefined();
		// Stop background sweeps so only the old host's real teardown writer can
		// publish retirement while its saved registration loses authority.
		await broker.stop();
		const successor = await broker.index.append({
			...registered,
			type: "host_registered",
			endpointFileId: `${registered.endpointFileId}-successor`,
		});
		child.kill("SIGTERM");
		expect(await child.exited).toBe(0);
		const reopened = await new SessionIndex(agentDir).open();
		const appendedRows = (
			Bun.JSONL.parse(
				await Bun.file(path.join(agentDir, "sdk", "sessions", "index.jsonl")).text(),
			) as SessionIndexEvent[]
		).filter(event => event.indexSeq > successor.indexSeq);
		const current = reopened.listSessionIdentities().find(session => session.sessionId === sessionId)!;
		expect(current).toMatchObject({ terminal: false, endpointFileId: successor.endpointFileId });
		expect(endpointIncarnation(current, sessionId)).toBe(endpointIncarnation(successor, sessionId));
		// A host heartbeat already in flight can append after this registration; only
		// retirement of either registration would violate this cleanup contract.
		expect(appendedRows.every(event => event.type === "host_heartbeat")).toBe(true);
		expect(reopened.hostUnregisteredAfter(registered)).toBeUndefined();
		expect(reopened.hostUnregisteredAfter(successor)).toBeUndefined();
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("broker preserves an acknowledged session.close result when endpoint client close rejects", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-close-cleanup-rejection-"));
	const agentDir = path.join(root, "agent");
	const sessionId = "close-cleanup-rejection";
	const broker = new Broker({ agentDir });
	const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const close = vi
		.spyOn(SdkClient.prototype, "close")
		.mockRejectedValue(new Error("injected endpoint client close handshake rejection"));
	try {
		await broker.start();
		const { child } = await liveLifecycleSession(root, agentDir, sessionId);
		await waitFor(async () => {
			const listed = (await broker.handleRequest("session.list", {})) as {
				result?: { sessions?: Array<{ sessionId?: string }> };
			};
			return listed.result?.sessions?.some(session => session.sessionId === sessionId) ? true : undefined;
		}, "session indexed before rejected client cleanup");

		expect(await broker.handleRequest("session.close", { sessionId }, "close-cleanup-rejection")).toMatchObject({
			ok: true,
			result: { sessionId },
		});
		expect(await child.exited).toBe(0);
		expect(close).toHaveBeenCalledTimes(1);
		expect(warning).toHaveBeenCalledWith(
			"SDK session-close client cleanup failed after control dispatch: injected endpoint client close handshake rejection",
		);
	} finally {
		close.mockRestore();
		warning.mockRestore();
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("ACP, MCP, and daemon global requests bootstrap a broker with zero sessions", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-sdk-zero-global-"));
	const agentDirs = ["acp", "mcp", "daemon"].map(name => path.join(root, name, "agent"));
	brokerDirs.push(...agentDirs);
	try {
		const acp = new AcpAgent({ signal: new AbortController().signal } as never, { agentDir: agentDirs[0] });
		expect(await acp.listSessions({})).toEqual({ sessions: [] });
		expect(await readSdkBrokerDiscovery(agentDirs[0])).not.toBeNull();

		const mcp = createSdkMcpServer({ agentDir: agentDirs[1] });
		expect(await mcp.callTool("gjc_session_global", { operation: "session.list" })).toMatchObject({
			ok: true,
			result: { sessions: [] },
		});
		expect(await readSdkBrokerDiscovery(agentDirs[1])).not.toBeNull();
		await mcp.close();

		const output: unknown[] = [];
		await runSdkSessionCli({ action: "global", operation: "session.list", agentDir: agentDirs[2] }, value =>
			output.push(value),
		);
		expect(output).toMatchObject([{ ok: true, result: { sessions: [] } }]);
		expect(await readSdkBrokerDiscovery(agentDirs[2])).not.toBeNull();
	} finally {
		for (const agentDir of agentDirs) await brokerOwnerForTest(agentDir)?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("lifecycle cleanup rejects transplanted and ambiguous receipts before mutation", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-cleanup-receipt-"));
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "cleanup-receipt";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const broker = new Broker({ agentDir: path.join(root, "agent") });
	try {
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(markerPath, "preserve lifecycle receipt bytes");
		const stat = await fs.stat(markerPath, { bigint: true });
		const bytes = await fs.readFile(markerPath);
		const file = (plannedPath: string) => ({
			path: markerPath,
			identity: {
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs.toString(),
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
			attempt: 1,
			plannedPath,
		});
		const deleteCleanup: BrokerCleanupEvidence = {
			phase: "lifecycle",
			lifecycleDeleteMetadata: true,
			sessionId,
			metadataRoot: stateRoot,
			lifecycleFiles: [file(path.join(stateRoot, "sdk", ".gjc-delete-cleanup"))],
		};
		for (const [operation, input] of [
			["session.delete", { cwd: root, stateRoot, sessionId: "other-cleanup-receipt" }],
			[
				"session.delete",
				{ cwd: path.join(root, "other"), stateRoot: path.join(root, "other", ".gjc", "state"), sessionId },
			],
			["session.create", { cwd: root, stateRoot }],
		] as const) {
			const result = await executeLifecycle(broker, operation, input, "cleanup-receipt", deleteCleanup);
			expect(result.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(await fs.readFile(markerPath)).toEqual(bytes);
		}
		const duplicate: BrokerCleanupEvidence = {
			phase: "lifecycle",
			sessionId,
			metadataRoot: stateRoot,
			lifecycleFiles: [
				file(path.join(stateRoot, "sdk", ".gjc-delete-one")),
				file(path.join(stateRoot, "sdk", ".gjc-delete-two")),
			],
		};
		const mixed: BrokerCleanupEvidence = {
			...duplicate,
			metadataPath: markerPath,
			lifecycleFiles: [file(path.join(stateRoot, "sdk", ".gjc-delete-mixed"))],
		};
		const shared: BrokerCleanupEvidence = {
			phase: "lifecycle",
			sessionId,
			metadataRoot: stateRoot,
			lifecycleFiles: [{ ...file(path.join(stateRoot, "sdk", ".gjc-delete-shared")), detachedPath: markerPath }],
		};
		for (const cleanup of [duplicate, mixed, shared]) {
			const result = await executeLifecycle(
				broker,
				"session.create",
				{ cwd: root, stateRoot },
				"cleanup-receipt",
				cleanup,
			);
			expect(result.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(await fs.readFile(markerPath)).toEqual(bytes);
		}
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("lifecycle cleanup receipt parser rejects hostile bounded inputs without touching user data", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-hostile-lifecycle-receipt-"));
	const agentDir = path.join(root, "agent");
	const stateRoot = path.join(root, ".gjc", "state");
	const sessionId = "hostile-lifecycle-receipt";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	const readyPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.ready.json`);
	const transcriptPath = path.join(root, "user.jsonl");
	const artifactsPath = transcriptPath.slice(0, -6);
	const request = { cwd: root, stateRoot, sessionId };
	const broker = new Broker({ agentDir });
	const outsidePlannedPath = path.join(root, "outside-planned");
	const outsideDetachedPath = path.join(root, "outside-detached");
	const outsideMarkerPath = path.join(root, "outside-marker");
	const outsideReadyPath = path.join(root, "outside-ready");
	const marker = canonicalJson({ pid: process.pid, effectMarker: "hostile-replay", incarnation: "hostile-replay" });
	const capture = async (file: string) => {
		const [stat, bytes] = await Promise.all([fs.stat(file, { bigint: true }), fs.readFile(file)]);
		return {
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
			nlink: stat.nlink.toString(),
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs.toString(),
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
	};
	const cleanup = async (): Promise<BrokerCleanupEvidence> => ({
		phase: "lifecycle",
		sessionId,
		metadataRoot: stateRoot,
		lifecycleParentIdentity: await fs.stat(path.dirname(markerPath), { bigint: true }).then(stat => ({
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
		})),
		lifecycleDeleteMetadata: true,
		lifecycleFiles: [
			{
				path: markerPath,
				identity: await capture(markerPath),
				attempt: 1,
				plannedPath: path.join(stateRoot, "sdk", ".gjc-delete-hostile-marker"),
			},
			{
				path: readyPath,
				identity: await capture(readyPath),
				attempt: 1,
				plannedPath: path.join(stateRoot, "sdk", ".gjc-delete-hostile-ready"),
			},
		],
	});
	const restoreBoundSiblings = async (value = marker) => {
		await Promise.all([fs.rm(markerPath, { force: true }), fs.rm(readyPath, { force: true })]);
		await Promise.all([fs.writeFile(markerPath, value), fs.writeFile(readyPath, value)]);
	};
	let preserved: { transcript: Buffer; artifacts: string | undefined };
	const assertPreserved = async () => expect(await snapshotDeleteSurface(transcriptPath)).toEqual(preserved);
	const reject = async (name: string, evidence: BrokerCleanupEvidence) => {
		const siblingBytes = await Promise.all([fs.readFile(markerPath), fs.readFile(readyPath)]);
		const started = Date.now();
		const outcome = await executeLifecycle(broker, "session.delete", request, `hostile-lifecycle-${name}`, evidence);
		expect(outcome.response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(await Promise.all([fs.readFile(markerPath), fs.readFile(readyPath)])).toEqual(siblingBytes);
		await assertPreserved();
	};
	try {
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(transcriptPath, "preserve user transcript\n");
		await fs.mkdir(artifactsPath);
		await fs.writeFile(path.join(artifactsPath, "artifact.txt"), "preserve user artifact\n");
		await Promise.all([
			fs.writeFile(outsidePlannedPath, "preserve planned target\n"),
			fs.writeFile(outsideDetachedPath, "preserve detached target\n"),
			fs.writeFile(outsideMarkerPath, "preserve marker target\n"),
			fs.writeFile(outsideReadyPath, "preserve ready target\n"),
		]);
		await restoreBoundSiblings();
		preserved = await snapshotDeleteSurface(transcriptPath);
		await broker.start();

		const valid = await cleanup();
		const nested = { value: 0 } as { value: number | { value: unknown } };
		for (let depth = 0; depth < 16; depth++) nested.value = { value: nested.value };
		const excessiveCardinality: BrokerCleanupEvidence = {
			...valid,
			lifecycleFiles: [...valid.lifecycleFiles!, ...valid.lifecycleFiles!, valid.lifecycleFiles![0]],
		};
		const deepExtraEntry = {
			...valid,
			lifecycleFiles: [{ ...valid.lifecycleFiles![0], unexpected: nested }, valid.lifecycleFiles![1]],
		} as unknown as BrokerCleanupEvidence;
		const mixedLegacyEntry = {
			...valid,
			metadataPath: markerPath,
			metadataIdentity: valid.lifecycleFiles![0].identity,
		} as unknown as BrokerCleanupEvidence;
		const duplicateAuthority: BrokerCleanupEvidence = {
			...valid,
			lifecycleFiles: [
				valid.lifecycleFiles![0],
				{ ...valid.lifecycleFiles![0], plannedPath: valid.lifecycleFiles![1].plannedPath },
			],
		};
		for (const [name, evidence] of [
			["excessive-array", excessiveCardinality],
			["deep-extra-entry", deepExtraEntry],
			["mixed-legacy-entry", mixedLegacyEntry],
			["duplicate-authority", duplicateAuthority],
		] as const)
			await reject(name, evidence);

		for (const [name, corruptPath] of [
			["corrupt-marker", markerPath],
			["corrupt-ready", readyPath],
		] as const) {
			await restoreBoundSiblings();
			await fs.writeFile(corruptPath, Buffer.from([0xc3, 0x28]));
			await reject(name, await cleanup());
			await expect(fs.readFile(corruptPath)).resolves.toEqual(Buffer.from([0xc3, 0x28]));
		}

		for (const [name, siblingPath, outsidePath] of [
			["marker-symlink", markerPath, outsideMarkerPath],
			["ready-symlink", readyPath, outsideReadyPath],
		] as const) {
			await restoreBoundSiblings();
			await fs.rm(siblingPath);
			await fs.symlink(outsidePath, siblingPath);
			await reject(name, await cleanup());
			expect((await fs.lstat(siblingPath)).isSymbolicLink()).toBe(true);
			await expect(fs.readFile(outsidePath, "utf8")).resolves.toContain("preserve");
		}

		await restoreBoundSiblings();
		const traversal = await cleanup();
		traversal.lifecycleFiles![0].plannedPath = path.join(stateRoot, "sdk", "..", "outside-planned");
		await reject("planned-traversal", traversal);
		const detachedOutside = await cleanup();
		detachedOutside.lifecycleFiles![1].detachedPath = outsideDetachedPath;
		await reject("detached-outside", detachedOutside);
		await expect(fs.readFile(outsidePlannedPath, "utf8")).resolves.toBe("preserve planned target\n");
		await expect(fs.readFile(outsideDetachedPath, "utf8")).resolves.toBe("preserve detached target\n");

		const oversizedField = canonicalJson({
			pid: process.pid,
			effectMarker: "x".repeat(3_500),
			incarnation: "hostile-replay",
		});
		expect(Buffer.byteLength(oversizedField)).toBeLessThanOrEqual(4096);
		await restoreBoundSiblings(oversizedField);
		await reject("oversized-field", await cleanup());
		await expect(fs.readFile(markerPath, "utf8")).resolves.toBe(oversizedField);
		await expect(fs.readFile(readyPath, "utf8")).resolves.toBe(oversizedField);

		await restoreBoundSiblings();
		await broker.ledger.begin("hostile-lifecycle-control", "hostile-lifecycle-control-request");
		const control = await executeLifecycle(
			broker,
			"session.delete",
			request,
			"hostile-lifecycle-control",
			await cleanup(),
		);
		expect(control.response).toEqual({ ok: true, result: { sessionId } });
		await expect(fs.lstat(markerPath)).rejects.toThrow();
		await expect(fs.lstat(readyPath)).rejects.toThrow();
		await assertPreserved();
	} finally {
		await broker.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session/list does not grant a second ACP connection destructive lifecycle control", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-acp-list-ownership-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "repo");
	await fs.mkdir(cwd, { recursive: true });
	brokerDirs.push(agentDir);
	try {
		// Both connections share one broker, which is the situation that makes
		// enumeration dangerous: `session/list` reports sessions the caller does
		// not own, and knowing their cwd must not become authority over them.
		const owner = new AcpAgent({ signal: new AbortController().signal } as never, { agentDir });
		const stranger = new AcpAgent({ signal: new AbortController().signal } as never, { agentDir });

		const created = await owner.newSession({ cwd, mcpServers: [] } as never);
		const sessionId = created.sessionId;

		const listed = await stranger.listSessions({ cwd } as never);
		expect(listed.sessions.some((s: { sessionId: string }) => s.sessionId === sessionId)).toBe(true);

		// Enumeration succeeded; destructive control must still be refused. Both
		// return the protocol no-op rather than throwing, so the session's survival
		// is the assertion that matters.
		expect(await stranger.closeSession({ sessionId } as never)).toEqual({});
		expect(await stranger.deleteSession({ sessionId } as never)).toEqual({});

		const afterAttack = await owner.listSessions({ cwd } as never);
		expect(afterAttack.sessions.some((s: { sessionId: string }) => s.sessionId === sessionId)).toBe(true);

		// The owner is unaffected by the refusal and can still close its own session.
		expect(await owner.closeSession({ sessionId } as never)).toEqual({});

		// Admission to both operations happens while this connection still owns the
		// session. They must serialize, and delete must treat the preceding close's
		// completed teardown as success instead of trying to close the dead process again.
		const concurrent = await owner.newSession({ cwd, mcpServers: [] } as never);
		await expect(
			Promise.all([
				owner.closeSession({ sessionId: concurrent.sessionId } as never),
				owner.deleteSession({ sessionId: concurrent.sessionId } as never),
			]),
		).resolves.toEqual([{}, {}]);
	} finally {
		await brokerOwnerForTest(agentDir)?.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("broker owner shuts down through its retained endpoint after agent directory removal", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-owner-dir-removed-"));
	const agentDir = path.join(root, "agent");
	const discovery = await ensureBroker({ agentDir });
	const owner = brokerOwnerForTest(agentDir);
	if (!owner) throw new Error("expected a locally owned SDK broker");
	try {
		expect(discovery.pid).not.toBe(process.pid);
		await fs.rm(root, { recursive: true, force: true });
		const stoppedAt = Date.now();
		await owner.stop();
		expect(Date.now() - stoppedAt).toBeLessThan(5_000);
	} finally {
		await owner.stop().catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
	}
});
