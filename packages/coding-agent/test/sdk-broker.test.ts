import { describe, expect, it, vi } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import * as native from "@gajae-code/natives";
import { getSessionsDir } from "@gajae-code/utils";

import { lifecycleArgs } from "../src/commands/sdk";
import { ModelProfileRegistryError } from "../src/config/model-profile-contract";
import {
	Broker,
	type BrokerResponse,
	lifecycleTargetForTest,
	normalizeBrokerInput,
	setPublicationObservationForTest,
} from "../src/sdk/broker/broker";
import * as brokerDiscovery from "../src/sdk/broker/discovery";
import {
	type BrokerDiscovery,
	brokerDiscoveryPath,
	publishBrokerDiscovery,
	readBrokerDiscovery,
	redactBrokerDiscovery,
	writeBrokerDiscovery,
} from "../src/sdk/broker/discovery";
import { endpointIncarnation } from "../src/sdk/broker/endpoint-authority";
import {
	BROKER_DISCOVERY_BUDGET,
	brokerOwnerForTest,
	brokerSpawnEnvironmentForTest,
	ensureBroker,
	reapSpawnedBrokerForTest,
	registerBrokerOwnerForTest,
	startFixtureBrokerWithLeaseForTest,
} from "../src/sdk/broker/ensure";
import {
	deriveIdempotencyIdentity,
	deriveLegacyIdentity,
	deriveLegacyTargetIdentity,
	getBrokerIdentityKey,
} from "../src/sdk/broker/identity";
import {
	BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG,
	brokerLaunchEnvProvenanceFrame,
} from "../src/sdk/broker/launch-environment-provenance";
import {
	deriveLifecycleDeadlines,
	readSessionLifecycleLaunchRequest,
	type SessionLifecycleLaunchRequest,
	setLifecycleCommandResolverForTest,
	setLifecycleTimingForTest,
	terminalUncertainStartupMessage,
	waitForChildSpawn,
} from "../src/sdk/broker/lifecycle";
import { LifecycleLedger } from "../src/sdk/broker/lifecycle-ledger";
import { brokerLockHostIdentity } from "../src/sdk/broker/lock-host-identity";
import * as processIncarnation from "../src/sdk/broker/process-incarnation";
import { resolveSdkInternalSpawnCommand, resolveSdkInternalSpawnCommandForTest } from "../src/sdk/broker/runtime";
import { publishedRuntimeAbortCapability } from "../src/sdk/broker/runtime-abort-capability";
import { readBrokerStartupFailureMarker, writeBrokerStartupFailureMarker } from "../src/sdk/broker/startup-failure";
import { lifecycleFingerprint } from "../src/sdk/client";
import {
	BROKER_RUNTIME_ABORT_CAPABILITY_FIELD,
	hasBrokerRuntimeAbortCapability,
} from "../src/sdk/host/control/runtime-gate";
import { TERMINAL_ABORT_EXPECTED_RUN_TOKEN_CAPABILITY } from "../src/sdk/protocol/terminal-abort-contract";
import { resolveManagedScope } from "../src/sdk/session-readonly/scope";
import { HOST_SESSION_STORAGE_MODULE_ENV, resetHostSessionStorageForTests } from "../src/session/host-session-storage";
import { prepareManagedSessionScopeForWrite } from "../src/session/internal/managed-session-scope";
import { SessionManager } from "../src/session/session-manager";
import {
	FileSessionStorage,
	SessionDeleteVerificationError,
	type VerifiedSessionDeleteTarget,
} from "../src/session/session-storage";

const temp = () => fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-"));
const nextFloat = (value: number): number => {
	const buf = new ArrayBuffer(8);
	const f64 = new Float64Array(buf);
	const u64 = new BigUint64Array(buf);
	f64[0] = value;
	u64[0] = u64[0]! + 1n;
	return f64[0]!;
};

it("does not disclose launch paths when cleanup remains uncertain", () => {
	const executable = "/private/runtime/gjc-secret";
	const message = terminalUncertainStartupMessage({
		ok: false,
		error: { code: "spawn_failed", message: `spawn ${executable} ENOENT` },
	});
	expect(message).toBe(
		"Lifecycle startup cleanup could not be proven; retained artifacts require reconciliation. Original launch failure: SDK internal process could not be started.",
	);
	expect(message).not.toContain(executable);
});

it("retains an error handler after a child reports successful spawn", async () => {
	const child = new EventEmitter();
	const postSpawnErrors: string[] = [];
	const spawned = waitForChildSpawn(child as unknown as Pick<ChildProcess, "off" | "on" | "once">, error =>
		postSpawnErrors.push(error.message),
	);
	child.emit("spawn");
	await spawned;
	expect(child.listenerCount("error")).toBe(1);
	child.emit("error", new Error("late child failure"));
	expect(postSpawnErrors).toEqual(["late child failure"]);
});
async function managedSessionPath(agentDir: string, cwd: string, sessionId: string): Promise<string> {
	await fs.mkdir(cwd, { recursive: true });
	const sessionsRoot = getSessionsDir(agentDir);
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	const prepared = await prepareManagedSessionScopeForWrite(resolved.scope);
	if (prepared.kind !== "resolved") throw new Error(prepared.message);
	return path.join(prepared.scope.directoryPath, `${sessionId}.jsonl`);
}
async function settleRetainedTranscriptForTest(
	broker: Broker,
	input: { sessionId: string; sessionPath: string; cwd: string },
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
				throw new Error("Broker test placeholder lacks exact native authority");
			syncFs.rmSync(cleanup.retainedTranscriptPlaceholderPath);
		}
		const previousExactUnlink = fallbackExactUnlink ?? native.exactUnlink.bind(native);
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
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
				throw new Error("Broker test cleanup lacks exact native authority");
			if (identity.sha256 && stat.size !== 0n) {
				const digest = createHash("sha256").update(syncFs.readFileSync(pathname)).digest("hex");
				if (digest !== identity.sha256) throw new Error("Broker test cleanup digest changed");
			}
			syncFs.rmSync(pathname, { force: true });
			return { ok: true };
		});
		try {
			current = await broker.handleRequest("session.delete", input, key);
		} finally {
			unlink.mockRestore();
		}
	}
	return current;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const brokerEntrypoint = path.resolve(import.meta.dir, "../src/cli.ts");
const BROKER_PROCESS_STARTUP_TIMEOUT_MS = 10_000;

it("isolates source SDK children and preserves compiled self-spawn", () => {
	const sourceEnvironment = {
		...process.env,
		BUN_OPTIONS: "--inspect",
		BUN_INSPECT_PRELOAD: "/preload.ts",
		PI_COMPILED: "1",
		GJC_COMPILED: "1",
	};
	const source = resolveSdkInternalSpawnCommandForTest("broker-internal", { environment: sourceEnvironment });
	expect(source.kind).toBe("bun-source");
	expect(source.file).toBe(process.execPath);
	expect(source.args).toEqual([
		"--no-env-file",
		`--config=${path.resolve(import.meta.dir, "../src/sdk/broker/internal-source.bunfig.toml")}`,
		path.resolve(import.meta.dir, "../src/cli.ts"),
		"sdk",
		"broker-internal",
	]);
	expect(source.env.BUN_OPTIONS).toBeUndefined();
	expect(source.env.BUN_INSPECT_PRELOAD).toBeUndefined();
	expect(source.env.PI_COMPILED).toBeUndefined();
	expect(source.env.GJC_COMPILED).toBeUndefined();
	expect(source.cwd).toBe(path.resolve(import.meta.dir, "../src/sdk/broker"));
	expect(resolveSdkInternalSpawnCommand("broker-internal")).toMatchObject({
		kind: "bun-source",
		file: process.execPath,
	});

	const environment = {
		PATH: process.env.PATH,
		BUN_OPTIONS: "--inspect",
		BUN_INSPECT_PRELOAD: "/preload.ts",
		PI_COMPILED: "spoofed",
	};
	const markerPath = "/$bunfs/root/internal-source-marker-2178-abcd.txt";
	const compiled = resolveSdkInternalSpawnCommandForTest("session-host-internal", {
		execPath: process.execPath,
		environment,
		markerPath,
		embeddedFiles: [{ name: path.basename(markerPath) }],
	});
	expect(compiled).toEqual({
		kind: "compiled",
		file: process.execPath,
		args: ["sdk", "session-host-internal"],
		env: { PATH: process.env.PATH, PI_COMPILED: "spoofed" },
	});
	expect(compiled.env.BUN_OPTIONS).toBeUndefined();
	const windowsMarkerPath = "C:/~BUN/root/internal-source-marker-2178-abcd.txt";
	expect(
		resolveSdkInternalSpawnCommandForTest("broker-internal", {
			execPath: process.execPath,
			environment,
			markerPath: windowsMarkerPath,
			embeddedFiles: [{ name: path.basename(windowsMarkerPath) }],
		}),
	).toEqual({
		kind: "compiled",
		file: process.execPath,
		args: ["sdk", "broker-internal"],
		env: { PATH: process.env.PATH, PI_COMPILED: "spoofed" },
	});
});

it("uses the native current executable for exact compiled-marker-authorized Bun virtual executable paths", () => {
	const markerPath = "/$bunfs/root/internal-source-marker-2178-abcd.txt";
	const executable = native.currentExecutablePath();
	if (!executable) throw new Error("Expected native current executable identity.");
	expect(
		resolveSdkInternalSpawnCommandForTest("session-host-internal", {
			execPath: "/$bunfs/root/gjc",
			markerPath,
			embeddedFiles: [{ name: path.basename(markerPath) }],
		}),
	).toMatchObject({ kind: "compiled", file: executable });
});

it("treats explicit broker env as a complete allowlist and still scrubs runtime options", () => {
	const command = resolveSdkInternalSpawnCommandForTest("broker-internal", {
		environment: { AMBIENT_SENTINEL: "must-not-leak" },
	});
	const environment = brokerSpawnEnvironmentForTest(command, {
		PATH: process.env.PATH,
		OWNED_SENTINEL: "kept",
		BUN_OPTIONS: "--inspect",
		BUN_INSPECT_PRELOAD: "/preload.ts",
		PI_COMPILED: "spoofed",
		GJC_COMPILED: "spoofed",
	});
	expect(environment).toEqual({ PATH: process.env.PATH, OWNED_SENTINEL: "kept" });
	expect(environment.AMBIENT_SENTINEL).toBeUndefined();
});

it("never lets the master capability cross into a cold-started broker", () => {
	const command = resolveSdkInternalSpawnCommandForTest("broker-internal", {});
	// A broker cold-started from the master's own Bash environment would otherwise
	// inherit the transient capability and hand it to every substrate child.
	const environment = brokerSpawnEnvironmentForTest(command, {
		PATH: process.env.PATH,
		GJC_MASTER_CAPABILITY: "must-not-cross-the-lifecycle-boundary",
		GJC_MASTER_OWNER_SESSION_ID: "must-not-cross-the-owner-session-boundary",
		gJc_Master_Capability: "mixed-capability",
		gJc_Master_Owner_Session_Id: "mixed-owner-session",
		OWNED_SENTINEL: "kept",
	});
	expect(environment.GJC_MASTER_CAPABILITY).toBeUndefined();
	expect(environment.GJC_MASTER_OWNER_SESSION_ID).toBeUndefined();
	expect(environment.gJc_Master_Capability).toBeUndefined();
	expect(environment.gJc_Master_Owner_Session_Id).toBeUndefined();
	expect(JSON.stringify(environment)).not.toContain("must-not-cross-the-lifecycle-boundary");
	expect(environment.OWNED_SENTINEL).toBe("kept");
});

it("strips inherited TUI session identity from a cold-started broker", () => {
	const command = resolveSdkInternalSpawnCommandForTest("broker-internal", {
		environment: {
			PATH: process.env.PATH,
			GJC_SESSION_CONTEXT_BUDGET_BYTES: "1073741824",
			GJC_SESSION_FILE: "/tui/session.jsonl",
			GJC_SESSION_ID: "tui-session",
			GJC_SESSION_CWD: "/tui/workspace",
			GJC_SESSION_PROMPT_ACCEPTED_JSON: "/tmp/tui-prompt-accepted.json",
			GJC_SESSION_WORKTREE_BASELINE_DIRTY: "true",
			GJC_SESSION_CUSTOM_MARKER: "tui-custom-session-marker",
			GJC_SESSION_MEMORY_GC_STRATEGY: "async",
			GJC_SESSION_MEMORY_SECONDARY_ARTIFACT_MODE: "enabled",
			GJC_COORDINATOR_SESSION_ID: "tui-coordinator-session",
			GJC_COORDINATOR_SESSION_STATE_FILE: "/tmp/tui-state.json",
			GJC_COORDINATOR_SESSION_BRANCH: "tui-branch",
			GJC_COORDINATOR_SESSION_LAUNCH_ID: "tui-launch-id",
			GJC_COORDINATOR_SESSION_READINESS_FILE: "/tmp/tui-readiness.json",
			GJC_COORDINATOR_SIDECAR_SIGNATURE_REQUIRED: "true",
			GJC_COORDINATOR_SIDECAR_SIGNING_KEY: "tui-signing-key",
			GJC_COORDINATOR_SIDECAR_BOOTSTRAP_URL: "https://example.invalid/tui-key",
			GJC_COORDINATOR_SIDECAR_KEY_ID: "tui-key-id",
			GJC_TMUX_SESSION: "user-configured-tmux",
			GJC_TMUX_ACTIVE_SESSION: "tui-tmux-session",
			GJC_TMUX_LAUNCHED: "1",
			GJC_TMUX_OWNER_GENERATION: "tui-owner-generation",
			GJC_TMUX_OWNER_STATE_DIR: "/tmp/tui-owner-state",
			GJC_TMUX_OWNER_SERVER_KEY: "tui-server-key",
			GJC_MANAGED_OWNER_RUN_ID: "tui-owner-run",
			GJC_MANAGED_OWNER_CHILD_TOKEN: "tui-child-token",
			GJC_LIFECYCLE_REQUEST_ID: "tui-lifecycle-request",
			GJC_SDK_LIFECYCLE_REQUEST: "tui-lifecycle-payload",
			GJC_STATE_ROOT: "/tui/.gjc/state",
			TMUX: "/tmp/tmux,1234,0",
			TMUX_PANE: "%7",
			GJC_MOUSE: "1",
			GJC_TMUX_COMMAND: "custom-tmux",
			GJC_TMUX_PROFILE: "1",
			OWNED_SENTINEL: "kept",
			gJc_Session_Custom_Marker: "mixed-tui-session-marker",
			gJc_Coordinator_Session_Launch_Id: "mixed-tui-launch",
			gJc_Lifecycle_Request_Id: "mixed-tui-lifecycle",
			gJc_Managed_Owner_Child_Token: "mixed-owner-token",
			gJc_Session_Context_Budget_Bytes: "2147483648",
		},
	});
	const environment = brokerSpawnEnvironmentForTest(command);

	for (const name of [
		"GJC_SESSION_FILE",
		"GJC_SESSION_ID",
		"GJC_SESSION_CWD",
		"GJC_SESSION_PROMPT_ACCEPTED_JSON",
		"GJC_SESSION_WORKTREE_BASELINE_DIRTY",
		"GJC_COORDINATOR_SESSION_ID",
		"GJC_COORDINATOR_SESSION_STATE_FILE",
		"GJC_COORDINATOR_SESSION_BRANCH",
		"GJC_COORDINATOR_SESSION_LAUNCH_ID",
		"GJC_COORDINATOR_SESSION_READINESS_FILE",
		"GJC_COORDINATOR_SIDECAR_SIGNATURE_REQUIRED",
		"GJC_COORDINATOR_SIDECAR_SIGNING_KEY",
		"GJC_COORDINATOR_SIDECAR_BOOTSTRAP_URL",
		"GJC_COORDINATOR_SIDECAR_KEY_ID",
		"GJC_TMUX_ACTIVE_SESSION",
		"GJC_TMUX_LAUNCHED",
		"GJC_TMUX_OWNER_GENERATION",
		"GJC_TMUX_OWNER_STATE_DIR",
		"GJC_TMUX_OWNER_SERVER_KEY",
		"GJC_MANAGED_OWNER_RUN_ID",
		"GJC_MANAGED_OWNER_CHILD_TOKEN",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_STATE_ROOT",
		"TMUX",
		"TMUX_PANE",
		"gJc_Session_Custom_Marker",
		"gJc_Coordinator_Session_Launch_Id",
		"gJc_Lifecycle_Request_Id",
		"gJc_Managed_Owner_Child_Token",
	])
		expect(environment[name]).toBeUndefined();
	expect(environment.GJC_TMUX_COMMAND).toBe("custom-tmux");
	expect(environment.GJC_TMUX_SESSION).toBe("user-configured-tmux");
	expect(environment.GJC_TMUX_PROFILE).toBe("1");
	expect(environment.GJC_SESSION_CONTEXT_BUDGET_BYTES).toBe("1073741824");
	expect(environment.gJc_Session_Context_Budget_Bytes).toBe("2147483648");
	expect(environment.GJC_SESSION_MEMORY_GC_STRATEGY).toBe("async");
	expect(environment.GJC_SESSION_MEMORY_SECONDARY_ARTIFACT_MODE).toBe("enabled");
	expect(environment.GJC_SESSION_CUSTOM_MARKER).toBeUndefined();
	expect(environment.GJC_MOUSE).toBe("1");
	expect(environment.OWNED_SENTINEL).toBe("kept");
});

it("strips inherited session markers from compiled broker environments", () => {
	const markerPath = "/$bunfs/root/internal-source-marker-2178-abcd.txt";
	const command = resolveSdkInternalSpawnCommandForTest("broker-internal", {
		execPath: process.execPath,
		environment: {
			PATH: process.env.PATH,
			GJC_SESSION_CONTEXT_BUDGET_BYTES: "1073741824",
			GJC_SESSION_FILE: "/tui/session.jsonl",
			GJC_SESSION_PROMPT_ACCEPTED_JSON: "/tmp/tui-prompt-accepted.json",
			GJC_SESSION_WORKTREE_BASELINE_DIRTY: "true",
			GJC_SESSION_CUSTOM_MARKER: "tui-custom-session-marker",
			GJC_SESSION_MEMORY_GC_STRATEGY: "async",
			GJC_SESSION_MEMORY_SECONDARY_ARTIFACT_MODE: "enabled",
			gJc_Session_Id: "mixed-tui-session",
			gJc_Coordinator_Session_Readiness_File: "/tmp/mixed-ready.json",
			gJc_Coordinator_Sidecar_Key_Id: "mixed-key-id",
			gJc_Managed_Owner_Child_Token: "mixed-owner-token",
			gJc_Lifecycle_Request_Id: "mixed-lifecycle-request",
			gJc_State_Root: "/tmp/mixed-state-root",
			GJC_COORDINATOR_SESSION_ID: "tui-coordinator-session",
			GJC_COORDINATOR_SESSION_LAUNCH_ID: "tui-launch-id",
			GJC_COORDINATOR_SESSION_READINESS_FILE: "/tmp/tui-readiness.json",
			GJC_COORDINATOR_SIDECAR_BOOTSTRAP_URL: "https://example.invalid/tui-key",
			GJC_COORDINATOR_SIDECAR_KEY_ID: "tui-key-id",
			GJC_TMUX_OWNER_GENERATION: "tui-owner-generation",
			GJC_MANAGED_OWNER_RUN_ID: "tui-owner-run",
			GJC_MANAGED_OWNER_CHILD_TOKEN: "tui-child-token",
			GJC_LIFECYCLE_REQUEST_ID: "tui-lifecycle-request",
			GJC_SDK_LIFECYCLE_REQUEST: "tui-lifecycle-payload",
			GJC_STATE_ROOT: "/tui/.gjc/state",
			GJC_MASTER_CAPABILITY: "compiled-master-capability",
			GJC_MASTER_OWNER_SESSION_ID: "compiled-master-owner",
			gJc_Master_Capability: "compiled-mixed-capability",
			gJc_Master_Owner_Session_Id: "compiled-mixed-owner",
			GJC_TMUX_COMMAND: "custom-tmux",
			GJC_TMUX_SESSION: "user-configured-tmux",
			GJC_TMUX_PROFILE: "1",
			GJC_MOUSE: "1",
			PI_COMPILED: "1",
			GJC_COMPILED: "1",
		},
		markerPath,
		embeddedFiles: [{ name: path.basename(markerPath) }],
	});
	const environment = brokerSpawnEnvironmentForTest(command);

	expect(command.kind).toBe("compiled");
	for (const name of [
		"GJC_SESSION_FILE",
		"GJC_SESSION_PROMPT_ACCEPTED_JSON",
		"GJC_SESSION_WORKTREE_BASELINE_DIRTY",
		"gJc_Session_Id",
		"gJc_Coordinator_Session_Readiness_File",
		"gJc_Coordinator_Sidecar_Key_Id",
		"gJc_Managed_Owner_Child_Token",
		"gJc_Lifecycle_Request_Id",
		"gJc_State_Root",
		"GJC_COORDINATOR_SESSION_ID",
		"GJC_COORDINATOR_SESSION_LAUNCH_ID",
		"GJC_COORDINATOR_SESSION_READINESS_FILE",
		"GJC_COORDINATOR_SIDECAR_BOOTSTRAP_URL",
		"GJC_COORDINATOR_SIDECAR_KEY_ID",
		"GJC_TMUX_OWNER_GENERATION",
		"GJC_MANAGED_OWNER_RUN_ID",
		"GJC_MANAGED_OWNER_CHILD_TOKEN",
		"GJC_LIFECYCLE_REQUEST_ID",
		"GJC_SDK_LIFECYCLE_REQUEST",
		"GJC_STATE_ROOT",
		"GJC_MASTER_CAPABILITY",
		"GJC_MASTER_OWNER_SESSION_ID",
		"gJc_Master_Capability",
		"gJc_Master_Owner_Session_Id",
	])
		expect(environment[name]).toBeUndefined();
	expect(environment.GJC_TMUX_COMMAND).toBe("custom-tmux");
	expect(environment.GJC_TMUX_SESSION).toBe("user-configured-tmux");
	expect(environment.GJC_TMUX_PROFILE).toBe("1");
	expect(environment.GJC_SESSION_CONTEXT_BUDGET_BYTES).toBe("1073741824");
	expect(environment.GJC_SESSION_MEMORY_GC_STRATEGY).toBe("async");
	expect(environment.GJC_SESSION_MEMORY_SECONDARY_ARTIFACT_MODE).toBe("enabled");
	expect(environment.GJC_SESSION_CUSTOM_MARKER).toBeUndefined();
	expect(environment.PI_COMPILED).toBe("1");
	expect(environment.GJC_COMPILED).toBe("1");
	expect(environment.GJC_MOUSE).toBe("1");
});

it("fails closed when compiled marker evidence disagrees", () => {
	expect(() =>
		resolveSdkInternalSpawnCommandForTest("broker-internal", {
			markerPath: "/$bunfs/root/internal-source-marker-2178-abcd.txt",
			embeddedFiles: [],
		}),
	).toThrow("compiled-runtime marker evidence is inconsistent");
	expect(() =>
		resolveSdkInternalSpawnCommandForTest("broker-internal", {
			markerPath: path.join(import.meta.dir, "../src/sdk/broker/internal-source-marker-2178.txt"),
			embeddedFiles: [{ name: "internal-source-marker-2178.txt" }],
		}),
	).toThrow("compiled-runtime marker evidence is inconsistent");
	for (const evidence of [
		{
			markerPath: "/$bunfs/root/nested/internal-source-marker-2178-abcd.txt",
			embeddedFiles: [{ name: "internal-source-marker-2178-abcd.txt" }],
		},
		{
			markerPath: "/$bunfs/root/internal-source-marker-2178.txt",
			embeddedFiles: [{ name: "internal-source-marker-2178.txt" }],
		},
		{
			markerPath: "C:/project/~BUN/root/internal-source-marker-2178-abcd.txt",
			embeddedFiles: [{ name: "internal-source-marker-2178-abcd.txt" }],
		},
		{
			markerPath: "/$bunfs/root/internal-source-marker-2178-abcd.txt",
			embeddedFiles: [
				{ name: "internal-source-marker-2178-abcd.txt" },
				{ name: "internal-source-marker-2178-abcd.txt" },
			],
		},
	]) {
		expect(() => resolveSdkInternalSpawnCommandForTest("broker-internal", evidence)).toThrow(
			"compiled-runtime marker evidence is inconsistent",
		);
	}
});

it("SDK lifecycle model presets reach the session host parser", async () => {
	const agentDir = await temp();
	const cwd = path.join(agentDir, "repo");
	await fs.mkdir(cwd);
	const request = readSessionLifecycleLaunchRequest(
		JSON.stringify({
			operation: "session.create",
			sessionId: "session-1",
			stateRoot: path.join(cwd, ".gjc", "state"),
			cwd,
			modelPreset: "codex-eco",
			...deriveLifecycleDeadlines(Date.now(), 10_000),
		}),
	);
	try {
		expect((await lifecycleArgs(request, cwd, agentDir)).mpreset).toBe("codex-eco");
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

it("SDK lifecycle explicit model pins reach the session host parser and validate shape", async () => {
	const agentDir = await temp();
	const cwd = path.join(agentDir, "repo");
	await fs.mkdir(cwd);
	const request = readSessionLifecycleLaunchRequest(
		JSON.stringify({
			operation: "session.create",
			sessionId: "session-1",
			stateRoot: path.join(cwd, ".gjc", "state"),
			cwd,
			modelId: "cursor/claude-fable-5-xhigh",
			...deriveLifecycleDeadlines(Date.now(), 10_000),
		}),
	);
	try {
		expect(request.modelId).toBe("cursor/claude-fable-5-xhigh");
		expect((await lifecycleArgs(request, cwd, agentDir)).model).toBe("cursor/claude-fable-5-xhigh");
		expect(() =>
			readSessionLifecycleLaunchRequest(
				JSON.stringify({
					...request,
					modelId: "   ",
				}),
			),
		).toThrow("GJC_SDK_LIFECYCLE_REQUEST is invalid.");
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

it("SDK broker resolves explicit model pins at the host boundary", async () => {
	const agentDir = await temp();
	await fs.mkdir(agentDir, { recursive: true });
	await fs.writeFile(
		path.join(agentDir, "models.yml"),
		"providers:\n  fixture:\n    baseUrl: http://127.0.0.1:1/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: broker-model\n        name: Broker Model\n        contextWindow: 32768\n        maxTokens: 4096\n",
	);
	const broker = new Broker({ agentDir });
	try {
		await expect(broker.handleRequest("model.resolve", { model: "fixture/broker-model" })).resolves.toMatchObject({
			ok: true,
			result: { ok: true, model: "fixture/broker-model" },
		});
		await expect(broker.handleRequest("model.resolve", { model: "cursor/default" })).resolves.toMatchObject({
			ok: true,
			result: { ok: true, model: "cursor/default" },
		});
		await expect(broker.handleRequest("model.resolve", { model: "cursor:not-a-model" })).resolves.toMatchObject({
			ok: true,
			result: { ok: false, reason: "unknown_model", model: "cursor:not-a-model" },
		});
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

it("SDK broker scopes canonical alias ranking to its agent directory settings", async () => {
	const agentDir = await temp();
	await fs.mkdir(agentDir, { recursive: true });
	await fs.writeFile(
		path.join(agentDir, "models.yml"),
		"providers:\n  fixture-a:\n    baseUrl: http://127.0.0.1:1/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: shared\n        name: shared\n        contextWindow: 32768\n        maxTokens: 4096\n  fixture-b:\n    baseUrl: http://127.0.0.1:1/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: shared\n        name: shared\n        contextWindow: 32768\n        maxTokens: 4096\n",
	);
	await fs.writeFile(path.join(agentDir, "config.yml"), "modelProviderOrder:\n  - fixture-b\n");
	const broker = new Broker({ agentDir });
	try {
		await expect(broker.handleRequest("model.resolve", { model: "shared" })).resolves.toMatchObject({
			ok: true,
			result: { ok: true, model: "fixture-b/shared" },
		});
	} finally {
		await broker.stop();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

it("SDK lifecycle launch requests preserve validated ACP MCP transports", async () => {
	const agentDir = await temp();
	const cwd = path.join(agentDir, "repo");
	await fs.mkdir(cwd);
	const request: SessionLifecycleLaunchRequest = {
		operation: "session.create",
		sessionId: "session-1",
		stateRoot: path.join(cwd, ".gjc", "state"),
		cwd,
		mcpServers: [
			{
				name: "Air",
				command: "/Applications/Air.app/Contents/bin/mcp-proxy",
				args: ["--stdio"],
				env: { AIR_MODE: "acp" },
			},
			{
				type: "http",
				name: "remote",
				url: "https://mcp.example.test/api",
				headers: { Authorization: "Bearer test" },
			},
			{ type: "sse", name: "legacy", url: "http://127.0.0.1:7337/events" },
		],
		...deriveLifecycleDeadlines(Date.now(), 10_000),
	};
	try {
		expect(readSessionLifecycleLaunchRequest(JSON.stringify(request)).mcpServers).toEqual(request.mcpServers);
		expect(() =>
			readSessionLifecycleLaunchRequest(
				JSON.stringify({
					...request,
					mcpServers: [{ name: "Air", command: "relative-command", args: [] }],
				}),
			),
		).toThrow("GJC_SDK_LIFECYCLE_REQUEST is invalid.");
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

it("initializes the managed target scope before lifecycle fork arguments expose it", async () => {
	const agentDir = await temp();
	const cwd = path.join(agentDir, "fork-target");
	await fs.mkdir(cwd);
	const request: SessionLifecycleLaunchRequest = {
		operation: "session.fork",
		sessionId: "fork-destination",
		cwd,
		stateRoot: path.join(cwd, ".gjc", "state"),
		...deriveLifecycleDeadlines(Date.now(), 10_000),
		sourceCwd: cwd,
		sourceSessionId: "source-session",
		sourceSessionPath: path.join(cwd, "source.jsonl"),
		sourceSessionIdentity: { dev: "1", ino: "2", size: 3, mtimeMs: 4, mtimeNs: "5", sha256: "a".repeat(64) },
	};
	try {
		const args = await lifecycleArgs(request, cwd, agentDir);
		expect(args.sessionDir).toEqual(expect.any(String));
		expect(syncFs.existsSync(path.join(args.sessionDir!, ".gjc-managed-session-scope.v2.json"))).toBe(true);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

it("exposes the same prepared managed fork scope on repeated lifecycle argument creation", async () => {
	const agentDir = await temp();
	const cwd = path.join(agentDir, "repeated-fork-target");
	await fs.mkdir(cwd);
	const request: SessionLifecycleLaunchRequest = {
		operation: "session.fork",
		sessionId: "fork-destination",
		cwd,
		stateRoot: path.join(cwd, ".gjc", "state"),
		...deriveLifecycleDeadlines(Date.now(), 10_000),
		sourceCwd: cwd,
		sourceSessionId: "source-session",
		sourceSessionPath: path.join(cwd, "source.jsonl"),
		sourceSessionIdentity: { dev: "1", ino: "2", size: 3, mtimeMs: 4, mtimeNs: "5", sha256: "a".repeat(64) },
	};
	try {
		const first = await lifecycleArgs(request, cwd, agentDir);
		const second = await lifecycleArgs(request, cwd, agentDir);
		expect(first.sessionDir).toBe(second.sessionDir);
		expect(first.sessionDir).toEqual(expect.any(String));
		expect(syncFs.existsSync(path.join(first.sessionDir!, ".gjc-managed-session-scope.v2.json"))).toBe(true);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

it("SDK lifecycle launch requests require a worktree identity", () => {
	expect(() =>
		readSessionLifecycleLaunchRequest(
			JSON.stringify({ operation: "session.create", sessionId: "session-1", stateRoot: "/state" }),
		),
	).toThrow("GJC_SDK_LIFECYCLE_REQUEST is invalid.");
});

it("SDK lifecycle launch requests retain Coordinator verifier metadata but reject private signing keys", () => {
	const cwd = "/workspace/repo";
	const request = {
		operation: "session.create",
		sessionId: "session-1",
		stateRoot: path.join(cwd, ".gjc", "state"),
		cwd,
		...deriveLifecycleDeadlines(Date.now(), 10_000),
	};
	const publicRequest = {
		...request,
		coordinatorStateDir: "/coordinator/state",
		coordinatorSidecarKeyId: "a".repeat(64),
	};
	expect(readSessionLifecycleLaunchRequest(JSON.stringify(request))).toMatchObject(request);
	expect(readSessionLifecycleLaunchRequest(JSON.stringify(publicRequest))).toMatchObject(publicRequest);
	for (const target of [
		{ coordinatorStateDir: "/coordinator/state" },
		{ coordinatorSidecarSigningKey: "private-key", coordinatorSidecarKeyId: "a".repeat(64) },
	])
		expect(() => readSessionLifecycleLaunchRequest(JSON.stringify({ ...request, ...target }))).toThrow(
			"GJC_SDK_LIFECYCLE_REQUEST is invalid.",
		);
});
it("SDK lifecycle transcript authority requires and preserves a full sha256 identity", () => {
	const cwd = "/workspace/repo";
	const request = {
		operation: "session.resume",
		sessionId: "session-1",
		stateRoot: path.join(cwd, ".gjc", "state"),
		cwd,
		sessionPath: "/agent/sessions/session-1.jsonl",
		sessionIdentity: {
			dev: "1",
			ino: "2",
			size: 3,
			mtimeMs: 4,
			mtimeNs: "5",
			sha256: "a".repeat(64),
		},
		...deriveLifecycleDeadlines(Date.now(), 10_000),
	};
	expect(readSessionLifecycleLaunchRequest(JSON.stringify(request)).sessionIdentity?.sha256).toBe("a".repeat(64));
	const { sha256: _sha256, ...withoutHash } = request.sessionIdentity;
	expect(() =>
		readSessionLifecycleLaunchRequest(JSON.stringify({ ...request, sessionIdentity: withoutHash })),
	).toThrow("GJC_SDK_LIFECYCLE_REQUEST is invalid.");
});

async function waitForDiscovery(agentDir: string, children?: Bun.Subprocess[]) {
	const deadline = Date.now() + BROKER_PROCESS_STARTUP_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const discovery = await readBrokerDiscovery(agentDir);
		if (discovery) return discovery;
		if (children?.every(child => child.exitCode !== null)) {
			throw new Error(
				`All broker contenders exited before discovery (codes=${children.map(child => child.exitCode).join(",")}).`,
			);
		}
		await sleep(20);
	}
	throw new Error("Timed out waiting for broker discovery.");
}
it("keeps unresolved session cleanup authority through lifecycle ledger compaction", async () => {
	const dir = await temp();
	const ledger = await new LifecycleLedger(dir, { maxRows: 2 }).open();
	const deleteTarget = {
		sessionId: "compacted-session",
		sessionsRoot: "/sessions",
		transcriptPath: "/sessions/compacted-session.jsonl",
		cwd: "/workspace/a",
	};
	const pendingResponse = {
		ok: false,
		error: {
			code: "cleanup_pending",
			message: "retained cleanup",
			cleanup: { phase: "artifacts", ...deleteTarget },
		},
	};
	await ledger.begin("cleanup-a", "hash-a");
	await ledger.transition("cleanup-a", "effect_started", {
		intendedSessionId: "compacted-session",
		response: pendingResponse,
	});
	await ledger.transition("cleanup-a", "terminal_uncertain", {
		response: { ok: false, error: { code: "terminal_uncertain", message: "reproof failed" } },
	});
	const retained = ledger.findCleanupPendingByDeleteTarget(deleteTarget, "cleanup-b");
	expect(retained?.response).toEqual(pendingResponse);
	expect(
		ledger.findCleanupPendingByDeleteTarget({ ...deleteTarget, sessionId: "other-session" }, "cleanup-b"),
	).toBeUndefined();
	expect(
		ledger.findCleanupPendingByDeleteTarget(
			{ ...deleteTarget, transcriptPath: "/sessions/duplicate/compacted-session.jsonl" },
			"cleanup-b",
		),
	).toBeUndefined();
	expect(
		ledger.findCleanupPendingByDeleteTarget({ ...deleteTarget, cwd: "/workspace/b" }, "cleanup-b"),
	).toBeUndefined();
	const persisted = await fs.readFile(path.join(dir, "sdk", "lifecycle-ledger.jsonl"), "utf8");
	expect(persisted.trim().split("\n")).toHaveLength(2);
	expect(persisted).toContain('"unresolvedCleanupResponse"');
	expect(persisted).toContain('"unresolvedCleanupResponseDigest"');
	const compactedRows = persisted
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as Record<string, unknown>);
	compactedRows[compactedRows.length - 1]!.intendedSessionId = "other-session";
	await fs.writeFile(
		path.join(dir, "sdk", "lifecycle-ledger.jsonl"),
		`${compactedRows.map(row => JSON.stringify(row)).join("\n")}\n`,
	);
	const tamperedLedger = await new LifecycleLedger(dir, { maxRows: 2 }).open();
	expect(await tamperedLedger.begin("cleanup-a", "hash-a")).toMatchObject({ kind: "terminal_uncertain" });
	expect(tamperedLedger.hasUncertainCleanupForSession("compacted-session", "fresh-delete")).toBe(true);
	expect(tamperedLedger.hasUncertainCleanupForSession("other-session", "fresh-delete")).toBe(true);
	expect(tamperedLedger.hasUncertainCleanupForSession("unrelated-session", "fresh-delete")).toBe(false);
	const startupLedger = await new LifecycleLedger(path.join(dir, "startup")).open();
	await startupLedger.begin("startup-a", "startup-hash");
	await startupLedger.transition("startup-a", "effect_started", {
		intendedSessionId: "compacted-session",
		response: {
			ok: false,
			error: {
				code: "cleanup_pending",
				message: "startup cleanup",
				cleanup: { phase: "lifecycle", ...deleteTarget },
			},
		},
	});
	expect(startupLedger.findCleanupPendingByDeleteTarget(deleteTarget, "delete-b")).toBeUndefined();
	await startupLedger.begin("mismatched-cleanup", "mismatched-hash");
	await expect(
		startupLedger.transition("mismatched-cleanup", "effect_started", {
			intendedSessionId: "other-session",
			response: pendingResponse,
		}),
	).rejects.toThrow("Cleanup response session does not match its outer lifecycle fence");
	await fs.rm(dir, { recursive: true, force: true });
});
it("ignores poisoned unbound uncertain rows on ledger reopen instead of re-fencing (#5364)", async () => {
	const dir = await temp();
	try {
		const ledger = await new LifecycleLedger(dir).open();
		await ledger.begin("seed-refusal", "seed-hash", { operationKey: "session.delete\0seed-key" });
		await ledger.transition("seed-refusal", "terminal_uncertain", {
			response: {
				ok: false,
				error: {
					code: "terminal_uncertain",
					message: "Session ownership is uncertain and cannot be deleted safely.",
				},
			},
		});
		const reopened = await new LifecycleLedger(dir).open();
		expect(reopened.hasUncertainCleanupForSession("unrelated-session", "other-delete")).toBe(false);
		expect(reopened.hasUncertainCleanupForSession("unrelated-session", "seed-refusal")).toBe(false);
		// A delete refusal for X fences X after reopen, but never Y.
		const brokered = await new LifecycleLedger(dir).open();
		expect(brokered.hasUncertainCleanupForSession("unrelated-session", "yet-another")).toBe(false);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
it("does not let an unbound uncertain entry blanket-fence unrelated session deletes (#5364)", async () => {
	const dir = await temp();
	try {
		const ledger = await new LifecycleLedger(dir).open();
		// Seed refusal verbatim from #5364: terminal_uncertain with no session binding.
		await ledger.begin("seed-refusal", "seed-hash", { operationKey: "session.delete\0seed-key" });
		await ledger.transition("seed-refusal", "terminal_uncertain", {
			response: {
				ok: false,
				error: {
					code: "terminal_uncertain",
					message: "Session ownership is uncertain and cannot be deleted safely.",
				},
			},
		});
		// An unbound refusal must not fence deletes for other session ids,
		// and the fenced refusal itself must not be re-fenced by its own entry.
		expect(ledger.hasUncertainCleanupForSession("unrelated-session", "other-delete")).toBe(false);
		expect(ledger.hasUncertainCleanupForSession("unrelated-session", "seed-refusal")).toBe(false);
		// A genuinely uncertain entry for session X still fences X.
		await ledger.begin("uncertain-x", "hash-x", { operationKey: "session.delete\0key-x" });
		await ledger.transition("uncertain-x", "effect_started", {
			intendedSessionId: "session-x",
			response: {
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "pending",
					cleanup: {
						phase: "artifacts",
						sessionId: "session-x",
						sessionsRoot: "/sessions",
						transcriptPath: "/sessions/session-x.jsonl",
						cwd: "/workspace/a",
					},
				},
			},
		});
		await ledger.transition("uncertain-x", "terminal_uncertain", {
			intendedSessionId: "session-x",
			response: { ok: false, error: { code: "terminal_uncertain", message: "reproof failed" } },
		});
		expect(ledger.hasUncertainCleanupForSession("session-x", "fresh-delete")).toBe(true);
		expect(ledger.hasUncertainCleanupForSession("session-y", "fresh-delete")).toBe(false);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
describe("SDK broker identity and discovery", () => {
	it("atomically publishes one identity key for concurrent callers", async () => {
		const dir = await temp();
		const keys = await Promise.all(Array.from({ length: 16 }, () => getBrokerIdentityKey(dir)));
		expect(new Set(keys)).toEqual(new Set([keys[0]]));
		expect(await fs.readFile(path.join(dir, "sdk", "broker.identity"), "utf8")).toBe(`${keys[0]}\n`);
	});

	it("persists identity and writes a redacted private discovery record", async () => {
		const dir = await temp();
		const a = await getBrokerIdentityKey(dir);
		expect(await getBrokerIdentityKey(dir)).toBe(a);
		const d = {
			version: 1 as const,
			protocolVersion: 3 as const,
			packageGeneration: "test",
			ownerId: "x",
			pid: process.pid,
			host: "127.0.0.1" as const,
			port: 1,
			url: "ws://127.0.0.1:1",
			token: "secret",
			startedAt: 1,
			heartbeatAt: Date.now(),
		};
		await writeBrokerDiscovery(dir, d);
		const persisted = await readBrokerDiscovery(dir);
		expect(persisted).not.toBeNull();
		expect(redactBrokerDiscovery(persisted!).token).toBe("[redacted]");
		if (process.platform !== "win32")
			expect((await fs.stat(path.join(dir, "sdk", "broker.json"))).mode & 0o777).toBe(0o600);
	});

	it("keeps the temp broker.json fsync fail-closed even for EPERM (not shared with the directory barrier)", async () => {
		const dir = await temp();
		const realOpen = fs.open.bind(fs);
		const spy = vi.spyOn(fs, "open").mockImplementation((async (p: string, ...rest: unknown[]) => {
			const handle = await (realOpen as (p: string, ...r: unknown[]) => Promise<fs.FileHandle>)(p, ...rest);
			if (String(p).endsWith(".tmp"))
				(handle as unknown as { sync: () => Promise<void> }).sync = async () => {
					throw Object.assign(new Error("EPERM file fsync"), { code: "EPERM" });
				};
			return handle;
		}) as typeof fs.open);
		try {
			await expect(
				writeBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "test",
					ownerId: "x",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "secret",
					startedAt: 1,
					heartbeatAt: Date.now(),
				}),
			).rejects.toMatchObject({ code: "EPERM" });
		} finally {
			spy.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("opens, syncs, and closes the discovery temp file with Windows-safe r+ access", async () => {
		const dir = await temp();
		const realOpen = fs.open.bind(fs);
		const tempModes: unknown[] = [];
		let syncs = 0;
		let closes = 0;
		const spy = vi.spyOn(fs, "open").mockImplementation((async (p: string, ...rest: unknown[]) => {
			const handle = await (realOpen as (p: string, ...r: unknown[]) => Promise<fs.FileHandle>)(p, ...rest);
			if (!String(p).endsWith(".tmp")) return handle;
			tempModes.push(rest[0]);
			const sync = handle.sync.bind(handle);
			const close = handle.close.bind(handle);
			(handle as unknown as { sync: () => Promise<void> }).sync = async () => {
				syncs++;
				await sync();
			};
			(handle as unknown as { close: () => Promise<void> }).close = async () => {
				closes++;
				await close();
			};
			return handle;
		}) as typeof fs.open);
		try {
			await writeBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "test",
				ownerId: "x",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "secret",
				startedAt: 1,
				heartbeatAt: Date.now(),
			});

			expect(tempModes).toEqual(["r+"]);
			expect(syncs).toBe(1);
			expect(closes).toBe(1);
		} finally {
			spy.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("does not blanket-tolerate directory fsync failures (tolerance is win32-scoped only)", async () => {
		if (process.platform === "win32") return;
		const dir = await temp();
		const sdkDir = path.dirname(brokerDiscoveryPath(dir));
		const realOpen = fs.open.bind(fs);
		const spy = vi.spyOn(fs, "open").mockImplementation((async (p: string, ...rest: unknown[]) => {
			const handle = await (realOpen as (p: string, ...r: unknown[]) => Promise<fs.FileHandle>)(p, ...rest);
			if (path.resolve(String(p)) === path.resolve(sdkDir))
				(handle as unknown as { sync: () => Promise<void> }).sync = async () => {
					throw Object.assign(new Error("EIO dir fsync"), { code: "EIO" });
				};
			return handle;
		}) as typeof fs.open);
		try {
			await expect(
				writeBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "test",
					ownerId: "x",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "secret",
					startedAt: 1,
					heartbeatAt: Date.now(),
				}),
			).rejects.toMatchObject({ code: "EIO" });
		} finally {
			spy.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects discovery bound to a different process incarnation", async () => {
		const dir = await temp();
		await writeBrokerDiscovery(dir, {
			version: 1,
			protocolVersion: 3,
			packageGeneration: "test",
			ownerId: "stale",
			pid: process.pid,
			incarnation: "different-incarnation",
			host: "127.0.0.1",
			port: 1,
			url: "ws://127.0.0.1:1",
			token: "secret",
			startedAt: Date.now(),
			heartbeatAt: Date.now(),
		});

		expect(await readBrokerDiscovery(dir)).toBeNull();
		await fs.rm(dir, { recursive: true, force: true });
	});
	it("treats a truncated discovery record as unavailable", async () => {
		const dir = await temp();
		await fs.mkdir(path.dirname(brokerDiscoveryPath(dir)), { recursive: true });
		await fs.writeFile(brokerDiscoveryPath(dir), '{"version":1,"pid":');
		expect(await readBrokerDiscovery(dir)).toBeNull();
		await fs.rm(dir, { recursive: true, force: true });
	});
	it("rolls back its publication when retained authority acquisition fails", async () => {
		if (process.platform === "win32") return;
		const dir = await temp();
		const retain = vi.spyOn(native, "retainBrokerPublication").mockImplementation(() => {
			throw new Error("retain failed");
		});
		try {
			await expect(
				publishBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "test",
					ownerId: "failed-owner",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "failed-token",
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
				}),
			).rejects.toThrow("retain failed");
			expect(await fs.stat(brokerDiscoveryPath(dir)).catch(() => null)).toBeNull();
		} finally {
			retain.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("names the redirected publication object when authority is withheld", async () => {
		// A shared multi-account layout that symlinks the agent directory's `sdk`
		// entry is refused by the no-follow open, and the native layer reports only
		// one opaque failure. The broker must still fail closed, but the operator
		// needs the responsible object named.
		// win32 takes the legacy publication path and never reaches native retention;
		// creating the symlink there also needs a privilege the runner may not hold.
		if (process.platform === "win32") return;
		const host = await temp();
		const dir = await temp();
		try {
			await fs.mkdir(path.join(host, "sdk"), { recursive: true, mode: 0o700 });
			await fs.symlink(path.join(host, "sdk"), path.join(dir, "sdk"));
			const refusal = await publishBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "test",
				ownerId: "redirected-owner",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "redirected-token",
				startedAt: Date.now(),
				heartbeatAt: Date.now(),
			}).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(refusal?.message).toMatch(/sdk could not be opened \((?:ELOOP|ENOTDIR)\)/);
			// The native refusal stays authoritative and is retained verbatim as cause.
			expect((refusal?.cause as Error | undefined)?.message).toContain(
				"Retained broker publication authority is unavailable.",
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
			await fs.rm(host, { recursive: true, force: true });
		}
	});
	it("names a missing publication object when authority is withheld", async () => {
		// Exercises the real native refusal (no mock) for an object other than the
		// redirected-directory case, so the naming path is pinned end to end.
		if (process.platform === "win32") return;
		const dir = await temp();
		try {
			await fs.mkdir(path.join(dir, "sdk", "broker.lock"), { recursive: true, mode: 0o700 });
			await expect(
				publishBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "test",
					ownerId: "recordless-owner",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "recordless-token",
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
				}),
			).rejects.toThrow(/owner\.json is missing/);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("names an unreadable publication object when authority is withheld", async () => {
		// Root bypasses the permission bits this fixture depends on, and so does any
		// runner holding DAC_OVERRIDE or a permissive ACL, so the fixture proves it
		// is actually denied before asserting on the denial.
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const dir = await temp();
		const owner = path.join(dir, "sdk", "broker.lock", "owner.json");
		const discovery = {
			version: 1 as const,
			protocolVersion: 3 as const,
			packageGeneration: "unreadable-owner",
			ownerId: "unreadable-owner",
			pid: process.pid,
			host: "127.0.0.1" as const,
			port: 1,
			url: "ws://127.0.0.1:1",
			token: "unreadable-token",
			startedAt: Date.now(),
			heartbeatAt: Date.now(),
			incarnation: "unreadable-incarnation",
		};
		try {
			await fs.mkdir(path.dirname(owner), { recursive: true, mode: 0o700 });
			await fs.writeFile(owner, "owner", { mode: 0o600 });
			await writeBrokerDiscovery(dir, discovery);
			await fs.chmod(owner, 0o000);
			const denial = await fs.open(owner, "r").then(
				async handle => {
					await handle.close();
					return undefined;
				},
				(error: NodeJS.ErrnoException) => error.code,
			);
			if (!denial) return;
			await expect(publishBrokerDiscovery(dir, discovery)).rejects.toThrow(
				new RegExp(`owner\\.json could not be opened \\(${denial}\\)`),
			);
		} finally {
			await fs.chmod(owner, 0o600).catch(() => {});
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("leaves a withheld-authority failure unexplained when every precondition holds", async () => {
		// Naming a condition must never invent one: with all four publication
		// objects intact the native message is surfaced verbatim.
		if (process.platform === "win32") return;
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ version: 1, pid: process.pid }), {
			mode: 0o600,
		});
		const retain = vi.spyOn(native, "retainBrokerPublication").mockImplementation(() => {
			throw new Error("retain failed");
		});
		try {
			await expect(
				publishBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "test",
					ownerId: "intact-owner",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "intact-token",
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
				}),
			).rejects.toThrow(/^retain failed$/);
		} finally {
			retain.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("names a published record whose heartbeat field cannot be edited in place", async () => {
		// The native layer's last precondition is a fixed-width heartbeat it can
		// overwrite in place. A record replaced between publication and retention
		// (the race the precondition exists for) must be named, the foreign record
		// must survive the exact rollback, and the native error must stay the cause.
		if (process.platform === "win32") return;
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		const foreign = '{"heartbeatAt":12}\n';
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ version: 1, pid: process.pid }), {
			mode: 0o600,
		});
		const nativeRefusal = new Error("Retained broker publication authority is unavailable.");
		const retain = vi.spyOn(native, "retainBrokerPublication").mockImplementation(() => {
			syncFs.writeFileSync(brokerDiscoveryPath(dir), foreign);
			throw nativeRefusal;
		});
		try {
			const refusal = await publishBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "test",
				ownerId: "malformed-heartbeat-owner",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "malformed-heartbeat-token",
				startedAt: Date.now(),
				heartbeatAt: Date.now(),
			}).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(refusal?.message).toMatch(/broker\.json heartbeatAt is not a fixed-width 13-digit timestamp/);
			expect(refusal?.cause).toBe(nativeRefusal);
			// Rollback is exact: a record this publication does not own is left alone.
			expect(await fs.readFile(brokerDiscoveryPath(dir), "utf8")).toBe(foreign);

			retain.mockImplementation(() => {
				syncFs.writeFileSync(brokerDiscoveryPath(dir), '{"ownerId":"foreign"}\n');
				throw nativeRefusal;
			});
			await expect(
				publishBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "test",
					ownerId: "fieldless-owner",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "fieldless-token",
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
				}),
			).rejects.toThrow(/broker\.json has no heartbeatAt field/);

			const emptyHeartbeatRecord = JSON.stringify({ ownerId: "foreign", padding: "" });
			const exactFillRecord = JSON.stringify({
				ownerId: "foreign",
				padding: "x".repeat(4096 - Buffer.byteLength(emptyHeartbeatRecord)),
			});
			expect(Buffer.byteLength(exactFillRecord)).toBe(4096);
			retain.mockImplementation(() => {
				syncFs.writeFileSync(brokerDiscoveryPath(dir), exactFillRecord);
				throw nativeRefusal;
			});
			await expect(
				publishBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "exact-fill-owner",
					ownerId: "exact-fill-owner",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "exact-fill-token",
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
				}),
			).rejects.toThrow(/broker\.json has no heartbeatAt field/);
		} finally {
			retain.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("does not blame a lock record the native layer only opens read-only", async () => {
		// `RetainedPublication::open` opens `owner.json` read-only and only
		// `broker.json` read/write. A readable-but-unwritable lock record is
		// therefore not an obstruction, and must not mask the real later one.
		if (process.platform === "win32") return;
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		const owner = path.join(lock, "owner.json");
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(owner, JSON.stringify({ version: 1, pid: process.pid }), { mode: 0o600 });
		await fs.chmod(owner, 0o400);
		const retain = vi.spyOn(native, "retainBrokerPublication").mockImplementation(() => {
			syncFs.writeFileSync(brokerDiscoveryPath(dir), '{"heartbeatAt":12}\n');
			throw new Error("Retained broker publication authority is unavailable.");
		});
		try {
			const refusal = await publishBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "test",
				ownerId: "read-only-owner-record",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "read-only-owner-token",
				startedAt: Date.now(),
				heartbeatAt: Date.now(),
			}).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(refusal?.message).toMatch(/broker\.json heartbeatAt is not a fixed-width 13-digit timestamp/);
			expect(refusal?.message).not.toMatch(/owner\.json/);
		} finally {
			retain.mockRestore();
			await fs.chmod(owner, 0o600).catch(() => {});
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("rejects a non-regular owner record before granting publication authority", async () => {
		// Retained publication acquisition validates the owner descriptor kind before
		// returning authority, preventing a special-file admission window.
		if (process.platform === "win32") return;
		const dir = await temp();
		await fs.mkdir(path.join(dir, "sdk", "broker.lock", "owner.json"), { recursive: true, mode: 0o700 });
		const discovery = {
			version: 1 as const,
			protocolVersion: 3 as const,
			packageGeneration: "test",
			ownerId: "directory-owner-record",
			pid: process.pid,
			host: "127.0.0.1" as const,
			port: 1,
			url: "ws://127.0.0.1:1",
			token: "directory-owner-token",
			startedAt: Date.now(),
			heartbeatAt: Date.now(),
		};
		try {
			// The unmocked native accepts this layout, which is what makes a kind
			// complaint about it an invented condition.
			const refusal = await publishBrokerDiscovery(dir, discovery).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(refusal?.message).toMatch(/owner\.json is not a regular file/);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("names a native-rejected wrong-kind publication object", async () => {
		if (process.platform === "win32") return;
		const dir = await temp();
		const nativeRefusal = new Error("Retained broker publication authority is unavailable.");
		try {
			await fs.mkdir(path.join(dir, "sdk"), { recursive: true, mode: 0o700 });
			await fs.writeFile(path.join(dir, "sdk", "broker.lock"), "not a directory", { mode: 0o600 });
			const refusal = await publishBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "wrong-kind-owner",
				ownerId: "wrong-kind-owner",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "wrong-kind-token",
				startedAt: Date.now(),
				heartbeatAt: Date.now(),
			}).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(refusal?.message).toMatch(/sdk\/broker\.lock could not be opened \(ENOTDIR\)/);
			expect((refusal?.cause as Error | undefined)?.message).toContain(nativeRefusal.message);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("names the acquisition stage the native layer refused, not always the open", async () => {
		// The native reason carries the stage that refused. Rendering every reason as
		// a failed open would state something the native layer never reported -- a
		// read of an already-open descriptor, or an fstat, is not an open failure --
		// and the whole point of this diagnostic is that its claim is exact.
		if (process.platform === "win32") return;
		const cases: [string, RegExp][] = [
			["errno-EPERM", /sdk\/broker\.json could not be opened \(EPERM\)/],
			["read-operation would block", /sdk\/broker\.json could not be read \(operation would block\)/],
			["clone-too many open files", /sdk\/broker\.json could not be inspected \(too many open files\)/],
			["metadata", /sdk\/broker\.json could not be inspected(?!\s*\()/],
			["metadata-permission denied", /sdk\/broker\.json could not be inspected \(permission denied\)/],
			["io-other error", /sdk\/broker\.json could not be opened \(other error\)/],
			["future-reason", /sdk\/broker\.json withheld publication authority \(future-reason\)/],
		];
		// `unsupported-platform` is the Windows acquisition refusal: the object in
		// the native message is the directory authority targets, and the rendering
		// must name the unimplemented platform, never a stage that did not run.
		const platformCases: [string, string, RegExp][] = [
			["sdk", "unsupported-platform", /retained publication authority is not implemented on this platform/],
		];
		for (const [object, reason, expected] of platformCases) {
			const dir = await temp();
			const nativeFailure = new Error(
				`Retained broker publication authority is unavailable. [retained-publication object=${object}; reason=${reason}]`,
			);
			const retain = vi.spyOn(native, "retainBrokerPublication").mockImplementation(() => {
				throw nativeFailure;
			});
			try {
				const refusal = await publishBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "unsupported-platform",
					ownerId: "unsupported-platform",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "unsupported-platform-token",
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
				}).then(
					() => undefined,
					(error: unknown) => error as Error,
				);
				expect(refusal?.message).toMatch(expected);
				expect(refusal?.message).not.toContain("could not be opened");
				expect(refusal?.message).not.toContain("current observed state");
				expect(refusal?.cause).toBe(nativeFailure);
			} finally {
				retain.mockRestore();
				await fs.rm(dir, { recursive: true, force: true });
			}
		}
		for (const [reason, expected] of cases) {
			const dir = await temp();
			const nativeFailure = new Error(
				`Retained broker publication authority is unavailable. [retained-publication object=sdk/broker.json; reason=${reason}]`,
			);
			const retain = vi.spyOn(native, "retainBrokerPublication").mockImplementation(() => {
				throw nativeFailure;
			});
			try {
				const refusal = await publishBrokerDiscovery(dir, {
					version: 1,
					protocolVersion: 3,
					packageGeneration: "stage-named",
					ownerId: "stage-named",
					pid: process.pid,
					host: "127.0.0.1",
					port: 1,
					url: "ws://127.0.0.1:1",
					token: "stage-named-token",
					startedAt: Date.now(),
					heartbeatAt: Date.now(),
				}).then(
					() => undefined,
					(error: unknown) => error as Error,
				);
				expect(refusal?.message).toMatch(expected);
				expect(refusal?.message).not.toContain("current observed state");
				expect(refusal?.cause).toBe(nativeFailure);
			} finally {
				retain.mockRestore();
				await fs.rm(dir, { recursive: true, force: true });
			}
		}
	});
	it("escapes control and bidi characters in the diagnostic agent directory", async () => {
		if (process.platform === "win32") return;
		const root = await temp();
		const host = await temp();
		const dir = path.join(root, "agent\n\u001b[31m\u202e");
		try {
			await fs.mkdir(dir, { recursive: true });
			await fs.mkdir(path.join(host, "sdk"), { recursive: true, mode: 0o700 });
			await fs.symlink(path.join(host, "sdk"), path.join(dir, "sdk"));
			const refusal = await publishBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "sanitized-agent-dir",
				ownerId: "sanitized-agent-dir",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "sanitized-agent-dir-token",
				startedAt: Date.now(),
				heartbeatAt: Date.now(),
			}).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(refusal?.message).toMatch(/agent directory .*\\u000a.*\\u001b.*\\u202e/);
			expect(refusal?.message).not.toContain("\n");
			expect(refusal?.message).not.toContain("\u001b");
			expect(refusal?.message).not.toContain("\u202e");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
			await fs.rm(host, { recursive: true, force: true });
		}
	});
	it("keeps the named object inside the persisted startup-failure reason bound", async () => {
		// Broker startup persists a 512-character reason. An unbounded agent
		// directory ahead of the obstruction would truncate away the very object
		// this diagnostic exists to report.
		if (process.platform === "win32") return;
		const host = await temp();
		const root = await temp();
		let dir = root;
		for (let depth = 0; depth < 4; depth += 1) dir = path.join(dir, `d${"e".repeat(198)}p`);
		try {
			expect(dir.length).toBeGreaterThan(512);
			await fs.mkdir(dir, { recursive: true });
			await fs.mkdir(path.join(host, "sdk"), { recursive: true, mode: 0o700 });
			await fs.symlink(path.join(host, "sdk"), path.join(dir, "sdk"));
			const refusal = await publishBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "test",
				ownerId: "long-path-owner",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "long-path-token",
				startedAt: Date.now(),
				heartbeatAt: Date.now(),
			}).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(refusal?.message.slice(0, 512)).toMatch(/sdk could not be opened \((?:ELOOP|ENOTDIR)\)/);
			// The bound only matters because this message is what the durable startup
			// marker persists, so assert through the marker rather than the throw.
			await writeBrokerStartupFailureMarker(root, {
				reason: refusal?.message ?? "",
				exitCode: 1,
				signal: null,
				pid: process.pid,
			});
			expect((await readBrokerStartupFailureMarker(root))?.reason).toMatch(
				/sdk could not be opened \((?:ELOOP|ENOTDIR)\)/,
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
			await fs.rm(host, { recursive: true, force: true });
		}
	});
	it("keeps the named object in the persisted reason when rollback also fails", async () => {
		// A failed rollback replaces the thrown error with an AggregateError, and
		// the startup marker persists only `message` -- `AggregateError.errors` is
		// not serialized -- so the named object has to survive into that message.
		if (process.platform === "win32") return;
		const host = await temp();
		const dir = await temp();
		const readFile = fs.readFile;
		const rollbackFailure = Object.assign(new Error("EIO rollback read"), { code: "EIO" });
		// Publication reads broker.json by name twice: first to confirm it is still the
		// record this broker wrote, then again in rollback. Only the rollback read fails,
		// so the native open is what refuses acquisition.
		let brokerRecordReads = 0;
		const spy = vi.spyOn(fs, "readFile").mockImplementation((async (file: string, ...rest: unknown[]) => {
			if (String(file).endsWith("broker.json") && ++brokerRecordReads > 1) throw rollbackFailure;
			return (readFile as (f: string, ...r: unknown[]) => Promise<unknown>)(file, ...rest);
		}) as typeof fs.readFile);
		try {
			await fs.mkdir(path.join(host, "sdk"), { recursive: true, mode: 0o700 });
			await fs.symlink(path.join(host, "sdk"), path.join(dir, "sdk"));
			const refusal = await publishBrokerDiscovery(dir, {
				version: 1,
				protocolVersion: 3,
				packageGeneration: "test",
				ownerId: "rollback-failure-owner",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "rollback-failure-token",
				startedAt: Date.now(),
				heartbeatAt: Date.now(),
			}).then(
				() => undefined,
				(error: unknown) => error as AggregateError,
			);
			expect(refusal).toBeInstanceOf(AggregateError);
			expect(refusal?.errors?.[1]).toBe(rollbackFailure);
			spy.mockRestore();
			await writeBrokerStartupFailureMarker(dir, {
				reason: refusal?.message ?? "",
				exitCode: 1,
				signal: null,
				pid: process.pid,
			});
			expect((await readBrokerStartupFailureMarker(dir))?.reason).toMatch(
				/sdk could not be opened \((?:ELOOP|ENOTDIR)\)/,
			);
		} finally {
			spy.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
			await fs.rm(host, { recursive: true, force: true });
		}
	});
	it("names the heartbeat, not the file kind, for a published record the native only refuses on read", async () => {
		// `RetainedPublication::open` puts no kind constraint on a successfully
		// opened published record: it reads the descriptor and refuses for the
		// missing heartbeat. A directory is refused earlier, by the read/write open
		// itself (EISDIR), and only that stage may be named as a kind.
		if (process.platform === "win32") return;
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ version: 1, pid: process.pid }), {
			mode: 0o600,
		});
		const record = {
			version: 1 as const,
			protocolVersion: 3 as const,
			packageGeneration: "test",
			ownerId: "published-kind-owner",
			pid: process.pid,
			host: "127.0.0.1" as const,
			port: 1,
			url: "ws://127.0.0.1:1",
			token: "published-kind-token",
			startedAt: Date.now(),
			heartbeatAt: Date.now(),
		};
		const retain = vi.spyOn(native, "retainBrokerPublication").mockImplementation(() => {
			syncFs.rmSync(brokerDiscoveryPath(dir), { force: true });
			syncFs.mkdirSync(brokerDiscoveryPath(dir));
			throw new Error("Retained broker publication authority is unavailable.");
		});
		try {
			// A directory is the one kind the native's own read/write open rejects.
			await expect(publishBrokerDiscovery(dir, record)).rejects.toThrow(/broker\.json is not a regular file/);
		} finally {
			retain.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("fences failed heartbeats until a later retained heartbeat succeeds", async () => {
		const dir = await temp();
		let watchdog: (() => void) | undefined;
		let heartbeatAttempts = 0;
		const realSetInterval = globalThis.setInterval;
		const interval = vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
			watchdog = callback;
			return realSetInterval(() => {}, 2 ** 31 - 1);
		}) as typeof setInterval);
		const retain = vi.spyOn(native, "retainBrokerPublication").mockReturnValue({
			observe: () => ({ kind: "owned" }),
			observeAsync: () => Promise.resolve({ kind: "owned" }),
			heartbeatAsync: () => Promise.resolve({ kind: ++heartbeatAttempts === 1 ? "failed" : "written" }),
			syncAsync: () => Promise.resolve({ kind: "synced" }),
			close: () => ({ kind: "closed" }),
		} as never);
		const broker = new Broker({ agentDir: dir });
		try {
			await broker.start();
			await broker.heartbeat();
			expect(await broker.handleRequest("session.list", {})).toEqual({
				ok: false,
				error: { code: "unavailable", message: "broker publication is unavailable" },
			});
			watchdog!();
			await sleep(0);
			expect(await broker.handleRequest("session.list", {})).toMatchObject({ ok: true });
		} finally {
			interval.mockRestore();
			retain.mockRestore();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("fences ambiguous publication observations without self-exit and recovers only after an owned heartbeat succeeds", async () => {
		const dir = await temp();
		let watchdog: (() => void) | undefined;
		let observation: "owned" | "ambiguous" = "owned";
		let heartbeatAttempts = 0;
		const realSetInterval = globalThis.setInterval;
		const interval = vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
			watchdog = callback;
			return realSetInterval(() => {}, 2 ** 31 - 1);
		}) as typeof setInterval);
		const retain = vi.spyOn(native, "retainBrokerPublication").mockReturnValue({
			observe: () => ({ kind: observation }),
			observeAsync: () => Promise.resolve({ kind: observation }),
			heartbeatAsync: () => Promise.resolve({ kind: ++heartbeatAttempts === 1 ? "failed" : "written" }),
			syncAsync: () => Promise.resolve({ kind: "synced" }),
			close: () => ({ kind: "closed" }),
		} as never);
		const broker = new Broker({ agentDir: dir });
		try {
			await broker.start();
			expect(watchdog).toBeDefined();

			observation = "ambiguous";
			watchdog!();
			await sleep(0);
			expect(await broker.handleRequest("session.list", {})).toEqual({
				ok: false,
				error: { code: "unavailable", message: "broker publication is unavailable" },
			});
			expect(await Promise.race([broker.completion.then(() => true), sleep(25).then(() => false)])).toBe(false);

			observation = "owned";
			watchdog!();
			await sleep(0);
			expect(heartbeatAttempts).toBe(1);
			expect(await broker.handleRequest("session.list", {})).toEqual({
				ok: false,
				error: { code: "unavailable", message: "broker publication is unavailable" },
			});
			expect(await Promise.race([broker.completion.then(() => true), sleep(25).then(() => false)])).toBe(false);

			watchdog!();
			await sleep(0);
			expect(heartbeatAttempts).toBe(2);
			expect(await broker.handleRequest("session.list", {})).toMatchObject({ ok: true });
		} finally {
			interval.mockRestore();
			retain.mockRestore();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("refreshes discovery heartbeat, removes it on stop, and can restart", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir, heartbeatTtlMs: 45 });
		const first = await broker.start();
		const deadline = Date.now() + 6_500;
		let refreshed = await readBrokerDiscovery(dir);
		while ((!refreshed || refreshed.heartbeatAt <= first.heartbeatAt) && Date.now() < deadline) {
			await sleep(10);
			refreshed = await readBrokerDiscovery(dir);
		}
		expect(refreshed?.heartbeatAt).toBeGreaterThan(first.heartbeatAt);
		await broker.stop();
		await expect(fs.stat(brokerDiscoveryPath(dir))).rejects.toThrow();
		const restarted = await ensureBroker({ agentDir: dir });
		expect(restarted.token).not.toBe(first.token);
		const owner = (await import("../src/sdk/broker/ensure")).brokerOwnerForTest(dir);
		await owner?.stop();
	}, 15_000);
	it("does not publish discovery until the initial session heartbeat checkpoint settles", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir });
		const checkpointEntered = Promise.withResolvers<void>();
		const releaseCheckpoint = Promise.withResolvers<void>();
		const heartbeat = vi.spyOn(broker, "heartbeatSessions").mockImplementation(async () => {
			checkpointEntered.resolve();
			await releaseCheckpoint.promise;
			return 0;
		});
		try {
			const start = broker.start();
			await checkpointEntered.promise;
			expect(await readBrokerDiscovery(dir)).toBeNull();
			releaseCheckpoint.resolve();
			const discovery = await start;
			expect(await readBrokerDiscovery(dir)).toMatchObject({ pid: discovery.pid, ownerId: discovery.ownerId });
		} finally {
			releaseCheckpoint.resolve();
			heartbeat.mockRestore();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("reclaims a broker lock whose live PID has a different incarnation", async () => {
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		const hostIdentity = await brokerLockHostIdentity(dir);
		const currentIncarnation = processIncarnation.processIncarnation(process.pid);
		if (!currentIncarnation) throw new Error("Current process incarnation is unavailable");
		const staleIncarnation = currentIncarnation.replace(/\d+$/u, currentIncarnation.endsWith(":0") ? "1" : "0");
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(lock, "owner.json"),
			JSON.stringify({
				version: 1,
				ownerId: "reused-pid-owner",
				pid: process.pid,
				incarnation: staleIncarnation,
				ownerHostId: hostIdentity.ownerHostId,
				acquiredAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		const broker = new Broker({ agentDir: dir });
		try {
			const discovery = await broker.start();
			expect(discovery.pid).toBe(process.pid);
			expect(discovery.ownerId).not.toBe("reused-pid-owner");
			expect(JSON.parse(await fs.readFile(path.join(lock, "owner.json"), "utf8"))).toMatchObject({
				ownerId: discovery.ownerId,
				pid: process.pid,
				incarnation: discovery.incarnation,
			});
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 5_000);
	it("refuses concurrent launches when a live lock owner has not published discovery", async () => {
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		const { ownerHostId } = await brokerLockHostIdentity(dir);
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(lock, "owner.json"),
			JSON.stringify({
				version: 1,
				ownerId: "live-unpublished-owner",
				pid: process.pid,
				ownerHostId,
				acquiredAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		const contenders = Array.from({ length: 3 }, () => new Broker({ agentDir: dir }));
		try {
			const outcomes = await Promise.allSettled(contenders.map(broker => broker.start()));

			expect(outcomes.map(outcome => outcome.status)).toEqual(["rejected", "rejected", "rejected"]);
			for (const outcome of outcomes) {
				if (outcome.status === "rejected")
					expect(String(outcome.reason)).toContain(`Broker lock is held by a live owner (pid ${process.pid})`);
			}
			expect(await readBrokerDiscovery(dir)).toBeNull();
			expect(contenders.map(broker => broker.status())).toEqual([null, null, null]);
			expect(JSON.parse(await fs.readFile(path.join(lock, "owner.json"), "utf8"))).toMatchObject({
				ownerId: "live-unpublished-owner",
				pid: process.pid,
			});
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 5_000);
	it("keeps a broker lock when its live owner's PID and incarnation match", async () => {
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		const hostIdentity = await brokerLockHostIdentity(dir);
		const incarnation = processIncarnation.processIncarnation(process.pid);
		if (!incarnation) throw new Error("Current process incarnation is unavailable");
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(lock, "owner.json"),
			JSON.stringify({
				version: 1,
				ownerId: "matching-live-owner",
				pid: process.pid,
				incarnation,
				ownerHostId: hostIdentity.ownerHostId,
				acquiredAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		const broker = new Broker({ agentDir: dir });
		try {
			await expect(broker.start()).rejects.toThrow(`Broker lock is held by a live owner (pid ${process.pid})`);
			expect(JSON.parse(await fs.readFile(path.join(lock, "owner.json"), "utf8"))).toMatchObject({
				ownerId: "matching-live-owner",
				pid: process.pid,
				incarnation,
			});
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 5_000);
	it("keeps a broker lock when its owner is on a foreign host with mismatched incarnation", async () => {
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		const currentIncarnation = processIncarnation.processIncarnation(process.pid);
		if (!currentIncarnation) throw new Error("Current process incarnation is unavailable");
		const staleIncarnation = currentIncarnation.replace(/\d+$/u, currentIncarnation.endsWith(":0") ? "1" : "0");
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(lock, "owner.json"),
			JSON.stringify({
				version: 1,
				ownerId: "foreign-host-owner",
				pid: process.pid,
				incarnation: staleIncarnation,
				ownerHostId: "some-foreign-host",
				acquiredAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		const broker = new Broker({ agentDir: dir });
		try {
			await expect(broker.start()).rejects.toThrow("Broker lock owner is attributed to a different host");
			// Lock should NOT have been reclaimed despite incarnation mismatch
			expect(JSON.parse(await fs.readFile(path.join(lock, "owner.json"), "utf8"))).toMatchObject({
				ownerId: "foreign-host-owner",
				ownerHostId: "some-foreign-host",
			});
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 5_000);
	it("keeps a broker lock when its owner is legacy (host-unqualified) with mismatched incarnation", async () => {
		const dir = await temp();
		const lock = path.join(dir, "sdk", "broker.lock");
		const currentIncarnation = processIncarnation.processIncarnation(process.pid);
		if (!currentIncarnation) throw new Error("Current process incarnation is unavailable");
		const staleIncarnation = currentIncarnation.replace(/\d+$/u, currentIncarnation.endsWith(":0") ? "1" : "0");
		await fs.mkdir(lock, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(lock, "owner.json"),
			JSON.stringify({
				version: 1,
				ownerId: "legacy-unqualified-owner",
				pid: process.pid,
				incarnation: staleIncarnation,
				acquiredAt: Date.now(),
				// NO ownerHostId field - legacy record
			}),
			{ mode: 0o600 },
		);
		const broker = new Broker({ agentDir: dir });
		try {
			await expect(broker.start()).rejects.toThrow("Broker lock owner is host-unqualified");
			// Lock should NOT have been reclaimed despite incarnation mismatch
			expect(JSON.parse(await fs.readFile(path.join(lock, "owner.json"), "utf8"))).toMatchObject({
				ownerId: "legacy-unqualified-owner",
			});
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 5_000);
	it("preserves legacy Windows publication and heartbeat when retained self-reap is unsupported", async () => {
		const dir = await temp();
		const now = Date.now();
		const publication = await publishBrokerDiscovery(
			dir,
			{
				version: 1,
				protocolVersion: 3,
				packageGeneration: "windows-compat",
				ownerId: "windows-owner",
				pid: process.pid,
				host: "127.0.0.1",
				port: 1,
				url: "ws://127.0.0.1:1",
				token: "windows-token",
				startedAt: now,
				heartbeatAt: now,
			},
			"win32",
		);
		try {
			expect(publication.observe()).toBe("owned");
			expect(await publication.heartbeat(now + 1)).toBe(true);
			expect((await readBrokerDiscovery(dir))?.heartbeatAt).toBe(now + 1);
		} finally {
			publication.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("reinitializes completion and teardown state when the same broker instance restarts", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir, heartbeatTtlMs: 90 });
		const first = await broker.start();
		await broker.stop();
		const second = await broker.start();
		try {
			expect(second.token).not.toBe(first.token);
			expect(await broker.handleRequest("session.list", {})).toMatchObject({ ok: true });
		} finally {
			await broker.stop();
		}
		await expect(fs.stat(brokerDiscoveryPath(dir))).rejects.toMatchObject({ code: "ENOENT" });
		await fs.rm(dir, { recursive: true, force: true });
	});
	it("fences admission on definitive root loss and reopens only when the retained objects return", async () => {
		const dir = await temp();
		let watchdog: (() => void) | undefined;
		const realSetInterval = globalThis.setInterval;
		const interval = vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
			watchdog = callback;
			return realSetInterval(() => {}, 2 ** 31 - 1);
		}) as typeof setInterval);
		const broker = new Broker({ agentDir: dir });
		try {
			await broker.start();
			expect(watchdog).toBeDefined();
			expect(await broker.handleRequest("session.list", {})).toMatchObject({ ok: true });

			const retainedRoot = path.join(dir, "retained-sdk");
			await fs.rename(path.join(dir, "sdk"), retainedRoot);
			// The filesystem rename is real; force the native-equivalent observation so
			// this test does not race the blocking-pool descriptor check on a loaded CI
			// runner. The fail-closed admission transition remains the behavior under test.
			setPublicationObservationForTest(broker, "absent");
			watchdog!();
			await Bun.sleep(0);
			expect(await broker.handleRequest("session.list", {})).toEqual({
				ok: false,
				error: { code: "unavailable", message: "broker publication is unavailable" },
			});

			await fs.rename(retainedRoot, path.join(dir, "sdk"));
			setPublicationObservationForTest(broker, "owned");
			watchdog!();
			await Bun.sleep(0);
			expect(await broker.handleRequest("session.list", {})).toMatchObject({ ok: true });
		} finally {
			setPublicationObservationForTest(broker, undefined);
			interval.mockRestore();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("recovers request admission after the watchdog observation, not after the heartbeat write", async () => {
		// Regression: #watchPublication must restore the cached publicationState
		// after its off-thread observation and before the awaited heartbeat IO.
		const dir = await temp();
		let watchdog: (() => void) | undefined;
		const realSetInterval = globalThis.setInterval;
		const interval = vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
			watchdog = callback;
			return realSetInterval(() => {}, 2 ** 31 - 1);
		}) as typeof setInterval);
		const broker = new Broker({ agentDir: dir });
		try {
			await broker.start();

			const retainedRoot = path.join(dir, "retained-sdk");
			await fs.rename(path.join(dir, "sdk"), retainedRoot);
			watchdog!();
			await new Promise(r => setTimeout(r, 10));
			expect(await broker.handleRequest("session.list", {})).toMatchObject({ ok: false });

			await fs.rename(retainedRoot, path.join(dir, "sdk"));
			watchdog!();
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(await broker.handleRequest("session.list", {})).toMatchObject({ ok: true });
		} finally {
			interval.mockRestore();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it(
		"terminates and reaps the spawned broker when discovery times out",
		async () => {
			const dir = await temp();
			// Force ensureBroker's discovery reads to never resolve a live record so the
			// discovery wait is doomed from the start. The real broker still spawns and
			// stays alive as a detached daemon, which is exactly the orphan path the reap
			// must close. Capture its pid from the discovery file (bypassing the spy)
			// before ensureBroker times out and reaps it.
			const spy = vi.spyOn(brokerDiscovery, "readBrokerDiscovery").mockResolvedValue(null);
			try {
				const { promise: gotPid, resolve: onPid } = Promise.withResolvers<number | undefined>();
				void (async () => {
					const deadline = Date.now() + 12_000;
					while (Date.now() < deadline) {
						try {
							const raw = JSON.parse(await fs.readFile(brokerDiscovery.brokerDiscoveryPath(dir), "utf8")) as {
								pid?: number;
							};
							if (typeof raw.pid === "number") return onPid(raw.pid);
						} catch {}
						await sleep(25);
					}
					onPid(undefined);
				})();
				await expect(ensureBroker({ agentDir: dir })).rejects.toThrow(
					"Timed out waiting for detached SDK broker discovery.",
				);
				const brokerPid = await gotPid;
				// The spawned detached broker must have been terminated, not orphaned. The
				// trampoline reparents it away from this process, so once killed it may stay
				// an unreaped zombie of whichever subreaper adopted it; `kill(pid, 0)` still
				// reports such a zombie as present. Process-identity observation classifies
				// it as absent, which is the same authority the production reap path uses.
				expect(typeof brokerPid).toBe("number");
				expect(processIncarnation.observeProcessIncarnation(brokerPid!).status).toBe("absent");
				// No owner handle leaked for the failed agent dir.
				expect(brokerOwnerForTest(dir)).toBeUndefined();
			} finally {
				spy.mockRestore();
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
		BROKER_DISCOVERY_BUDGET.discoveryMs + 5_000,
	);
	it("fails fast and reaps the spawned broker when it exits before discovery", async () => {
		const dir = await temp();
		// Plant an unsupported session-index snapshot so the spawned broker's start()
		// rejects immediately and it exits before publishing discovery. ensureBroker
		// must take the early-exit path (not the 10s timeout) and leave no orphan.
		await fs.mkdir(path.join(dir, "sdk", "sessions"), { recursive: true });
		await fs.writeFile(path.join(dir, "sdk", "sessions", "index.snapshot.json"), JSON.stringify({ version: 99 }));
		await expect(ensureBroker({ agentDir: dir })).rejects.toThrow(/exited before discovery/);
		// No owner handle leaked for the failed agent dir.
		expect(brokerOwnerForTest(dir)).toBeUndefined();
		// No discovery record was published: the broker exited before writing one.
		await expect(fs.stat(brokerDiscoveryPath(dir))).rejects.toThrow();
		await fs.rm(dir, { recursive: true, force: true });
	}, 15_000);
	it("escalates to SIGKILL and awaits verified exit when a live child emits error after SIGTERM", async () => {
		// Reproduces the PR #2157 review blocker: a still-live broker child emits
		// `error` during SIGTERM (e.g. a transient signal-delivery failure). The
		// reaper must treat that as diagnostic only, escalate to SIGKILL, and await
		// an actual exit/close — never resolve on `error` alone and orphan the child.
		// This condition is not deterministically reproducible with a real OS process,
		// so a controllable child surface drives the exact reap control flow. Before
		// the fix the `error` event resolved the wait as if the child had exited, so
		// SIGKILL was never reached and the process stayed alive.
		const signals: NodeJS.Signals[] = [];
		const child = Object.assign(new EventEmitter(), {
			pid: 4242,
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill(sig: NodeJS.Signals): boolean {
				signals.push(sig);
				if (sig === "SIGTERM") {
					// Still-live child surfaces an error mid-teardown without exiting.
					queueMicrotask(() => child.emit("error", new Error("signal delivery failed during teardown")));
					return true;
				}
				if (sig === "SIGKILL") {
					queueMicrotask(() => {
						child.signalCode = "SIGKILL";
						child.emit("exit", null, "SIGKILL");
					});
					return true;
				}
				return false;
			},
		});
		// Production always retains ensureBroker's spawn-error listener on the child;
		// keep one here so emitting `error` matches that surface (and is not fatal).
		child.on("error", () => {});
		await expect(reapSpawnedBrokerForTest(child as unknown as ChildProcess)).resolves.toBeUndefined();
		// SIGTERM's emitted `error` must NOT count as exit: escalation reached SIGKILL.
		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
		// Termination was proven by an observed exit, not by the earlier `error`.
		expect(child.signalCode).toBe("SIGKILL");
	}, 10_000);

	it("does not signal a child whose exit is already authoritative", async () => {
		const signals: NodeJS.Signals[] = [];
		const child = Object.assign(new EventEmitter(), {
			pid: 4243,
			exitCode: 0 as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill(sig: NodeJS.Signals): boolean {
				signals.push(sig);
				return true;
			},
		});

		await reapSpawnedBrokerForTest(child as unknown as ChildProcess, undefined, undefined, {
			gracefulMs: 1,
			killVerifyMs: 1,
		});

		expect(signals).toEqual([]);
	});
	it("reaps a spawn failure with no process as a no-op instead of waiting on SIGKILL", async () => {
		// A spawn failure (e.g. ENOENT) never created a kernel process: pid is
		// undefined and there is nothing to signal or await. Reaping must be a no-op
		// rather than running out the SIGKILL cap and reporting a stuck child that
		// never existed — the distinct failure this owner must keep closed.
		const child = Object.assign(new EventEmitter(), {
			pid: undefined,
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill: (): boolean => false,
		});
		await expect(reapSpawnedBrokerForTest(child as unknown as ChildProcess)).resolves.toBeUndefined();
	}, 10_000);

	it("retains unverified broker authority and fences replacement startup", async () => {
		const dir = await temp();
		const signals: NodeJS.Signals[] = [];
		const child = Object.assign(new EventEmitter(), {
			pid: 4244,
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill(sig: NodeJS.Signals): boolean {
				signals.push(sig);
				return true;
			},
		});
		const owner = registerBrokerOwnerForTest(dir, child as unknown as ChildProcess, undefined, undefined, {
			gracefulMs: 1,
			killVerifyMs: 1,
		});
		const competingDiscovery: BrokerDiscovery = {
			version: 1,
			protocolVersion: 3,
			packageGeneration: "test",
			ownerId: "competitor",
			pid: process.pid,
			incarnation: "competing-incarnation",
			host: "127.0.0.1",
			port: 1,
			url: "ws://127.0.0.1:1",
			token: "competitor-token",
			startedAt: Date.now(),
			heartbeatAt: Date.now(),
		};
		const spy = vi.spyOn(brokerDiscovery, "readBrokerDiscovery").mockResolvedValue(competingDiscovery);
		try {
			await expect(owner.stop()).rejects.toThrow("did not exit after SIGKILL");
			expect(brokerOwnerForTest(dir)).toBe(owner);

			// A new ensure must retry the exact retained owner and reject; it may not
			// discard that authority handle and spawn a replacement.
			await expect(ensureBroker({ agentDir: dir })).rejects.toThrow("did not exit after SIGKILL");
			expect(brokerOwnerForTest(dir)).toBe(owner);
			expect(signals).toEqual(["SIGTERM", "SIGKILL", "SIGTERM", "SIGKILL"]);

			child.signalCode = "SIGKILL";
			await owner.stop();
			expect(brokerOwnerForTest(dir)).toBeUndefined();
		} finally {
			spy.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("does not let a stale stop handle delete its successor owner", async () => {
		const dir = await temp();
		const exitedChild = (pid: number) =>
			Object.assign(new EventEmitter(), {
				pid,
				exitCode: 0 as number | null,
				signalCode: null as NodeJS.Signals | null,
				kill: (): boolean => true,
			});
		const first = registerBrokerOwnerForTest(dir, exitedChild(4245) as unknown as ChildProcess);
		const successor = registerBrokerOwnerForTest(dir, exitedChild(4246) as unknown as ChildProcess);

		await first.stop();
		expect(brokerOwnerForTest(dir)).toBe(successor);
		await successor.stop();
		expect(brokerOwnerForTest(dir)).toBeUndefined();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("shares one in-process startup and owner across concurrent ensure calls", async () => {
		const dir = await temp();
		const first = ensureBroker({ agentDir: dir });
		const second = ensureBroker({ agentDir: dir });

		expect(second).toBe(first);
		const [left, right] = await Promise.all([first, second]);
		expect(right).toEqual(left);
		const owner = brokerOwnerForTest(dir);
		expect(owner).toBeDefined();
		await owner?.stop();
		expect(brokerOwnerForTest(dir)).toBeUndefined();
		await fs.rm(dir, { recursive: true, force: true });
	});
	it("adopts a reusable discovery published by a competing broker before reaping the losing spawn", async () => {
		const dir = await temp();
		const winner = new Broker({ agentDir: dir });
		try {
			const winnerDiscovery = await winner.start();
			let hiddenReads = 0;
			let forceAbsentObservation = false;
			const readOriginal = brokerDiscovery.readBrokerDiscovery;
			const observeOriginal = processIncarnation.observeProcessIncarnation;
			const readSpy = vi.spyOn(brokerDiscovery, "readBrokerDiscovery").mockImplementation(async (agentDir, ttl) => {
				if (agentDir === dir && hiddenReads < 2) {
					hiddenReads += 1;
					if (hiddenReads === 2) forceAbsentObservation = true;
					return null;
				}
				if (agentDir === dir) forceAbsentObservation = false;
				return readOriginal(agentDir, ttl);
			});
			const observationSpy = vi.spyOn(processIncarnation, "observeProcessIncarnation").mockImplementation(pid => {
				if (forceAbsentObservation && pid !== winnerDiscovery.pid) {
					forceAbsentObservation = false;
					return { status: "absent" };
				}
				return observeOriginal(pid);
			});
			try {
				await expect(ensureBroker({ agentDir: dir })).resolves.toMatchObject({
					pid: winnerDiscovery.pid,
					ownerId: winnerDiscovery.ownerId,
				});
				expect(hiddenReads).toBe(2);
			} finally {
				observationSpy.mockRestore();
				readSpy.mockRestore();
			}
		} finally {
			await brokerOwnerForTest(dir)?.stop();
			await winner.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("leaves exactly one live detached broker after concurrent process startup", async () => {
		const dir = await temp();
		const provenanceFrame = brokerLaunchEnvProvenanceFrame({ kind: "trusted" });
		const children = [0, 1].map(() =>
			Bun.spawn(
				[
					process.execPath,
					"run",
					brokerEntrypoint,
					"sdk",
					"broker-internal",
					"--agent-dir",
					dir,
					BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG,
				],
				{
					stdin: "pipe",
					stdout: "ignore",
					stderr: "ignore",
				},
			),
		);
		for (const child of children) {
			child.stdin.write(provenanceFrame);
			child.stdin.end();
		}
		try {
			let discovery = await waitForDiscovery(dir, children);
			// The losing broker exits once it observes the winner's discovery record.
			// Poll instead of a fixed delay so the assertion is robust to CI scheduling
			// (the loser's exit can lag the discovery write under load).
			for (let attempt = 0; attempt < 200 && children.every(child => child.exitCode === null); attempt++)
				await sleep(25);
			const exited = children.filter(child => child.exitCode !== null);
			expect(exited).toHaveLength(1);
			expect(exited[0]?.exitCode).toBe(0);
			const owner = children.find(child => child.exitCode === null);
			expect(owner).toBeDefined();
			// Discovery may briefly publish the contender that is about to exit; wait for
			// the surviving broker's record before comparing PIDs.
			for (let attempt = 0; attempt < 200; attempt++) {
				const current = await readBrokerDiscovery(dir);
				if (current?.pid === owner!.pid) {
					discovery = current;
					break;
				}
				await sleep(25);
			}
			expect(discovery.pid).toBe(owner!.pid!);
			owner!.kill("SIGTERM");
			await Promise.all(children.map(child => child.exited));
		} finally {
			for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
			await Promise.all(children.map(child => child.exited));
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 20_000);
	it("freezes a scoped session list descriptor and rejects conflicting continuation scope", async () => {
		const dir = await temp();
		const worktree = path.join(dir, "worktree");
		const stateRoot = path.join(dir, "state");
		await fs.mkdir(worktree, { recursive: true });
		const git = Bun.spawn(["git", "init", "-q", worktree]);
		await git.exited;
		const broker = new Broker({ agentDir: dir });
		await broker.index.open();
		for (const sessionId of ["scope-a", "scope-b"]) {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: worktree, worktreeRoot: worktree, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
			});
		}
		const scope = {
			version: 1 as const,
			requested: "repo" as const,
			requestAnchor: { cwd: worktree, worktreeRoot: worktree },
		};
		const first = await broker.handleRequest("session.list", { scope, limit: 1 });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		const firstResult = first.result as {
			scope: unknown;
			observedAt: string;
			continuationCursor?: string;
			sessions: unknown[];
		};
		expect(firstResult.sessions).toHaveLength(1);
		expect(firstResult.continuationCursor).toBeString();
		const mismatched = await broker.handleRequest("session.list", {
			cursor: firstResult.continuationCursor,
			scope: { ...scope, requested: "pwd" },
		});
		expect(mismatched).toEqual({
			ok: false,
			error: { code: "scope_cursor_mismatch", message: "scope must match the cursor snapshot" },
		});
		const second = await broker.handleRequest("session.list", { cursor: firstResult.continuationCursor });
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect((second.result as { scope: unknown; observedAt: string }).scope).toEqual(firstResult.scope);
		expect((second.result as { observedAt: string }).observedAt).toBe(firstResult.observedAt);
	});
	it("returns only an endpoint bound to the indexed incarnation", async () => {
		const dir = await temp();
		const stateRoot = path.join(dir, "state");
		const endpointPath = path.join(stateRoot, "sdk", "s.json");
		const broker = new Broker({ agentDir: dir });
		await broker.index.open();
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.writeFile(endpointPath, JSON.stringify({ sessionId: "s", pid: process.pid, token: "session-secret" }));
		const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
		await broker.index.append({
			type: "host_registered",
			sessionId: "s",
			locator: { cwd: "r", worktreeRoot: null, stateRoot },
			endpointGeneration: 3,
			pid: process.pid,
			endpointMtimeMs,
		});
		await broker.index.append({
			type: "host_heartbeat",
			sessionId: "s",
			locator: { cwd: "r", worktreeRoot: null, stateRoot },
			endpointGeneration: 3,
			pid: process.pid,
		});
		const boundIncarnation = endpointIncarnation({ endpointGeneration: 3, endpointMtimeMs, pid: process.pid }, "s");
		expect(boundIncarnation).toBeString();
		expect(
			await broker.handleRequest("session.get_endpoint", {
				sessionId: "s",
				endpointGeneration: 3,
				endpointIncarnation: boundIncarnation,
			}),
		).toEqual({
			ok: true,
			result: { sessionId: "s", pid: process.pid, token: "session-secret" },
		});
		expect(
			await broker.handleRequest("session.get_endpoint", {
				sessionId: "s",
				endpointGeneration: 3,
				endpointIncarnation: "0".repeat(64),
			}),
		).toEqual({
			ok: false,
			error: { code: "endpoint_stale", message: "session endpoint is stale" },
		});
		expect(await broker.handleRequest("session.get_endpoint", { sessionId: "s", endpointGeneration: 2 })).toEqual({
			ok: false,
			error: { code: "endpoint_stale", message: "session endpoint is stale" },
		});
		await broker.index.append({
			type: "host_registered",
			sessionId: "s",
			locator: { cwd: "r", worktreeRoot: null, stateRoot },
			endpointGeneration: 4,
			pid: process.pid,
			endpointMtimeMs: endpointMtimeMs + 1,
		});
		await broker.index.append({
			type: "host_heartbeat",
			sessionId: "s",
			locator: { cwd: "r", worktreeRoot: null, stateRoot },
			endpointGeneration: 4,
			pid: process.pid,
		});
		expect(await broker.handleRequest("session.get_endpoint", { sessionId: "s", endpointGeneration: 4 })).toEqual({
			ok: false,
			error: { code: "endpoint_stale", message: "session endpoint is stale" },
		});
	});
	it("rejects a cross-scope live resume without returning the indexed endpoint", async () => {
		const dir = await temp();
		const liveCwd = path.join(dir, "live-workspace");
		const requestedCwd = path.join(dir, "requested-workspace");
		await fs.mkdir(liveCwd, { recursive: true });
		await fs.mkdir(requestedCwd, { recursive: true });
		const stateRoot = path.join(liveCwd, ".gjc", "state");
		const sessionId = "shared-live-session";
		const sessionDir = SessionManager.getDefaultSessionDir(liveCwd, dir);
		const sessionPath = path.join(sessionDir, `${sessionId}.jsonl`);
		const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
		const broker = new Broker({ agentDir: dir });
		await fs.mkdir(path.dirname(endpointPath), { recursive: true });
		await fs.mkdir(sessionDir, { recursive: true });
		await fs.writeFile(
			sessionPath,
			`${JSON.stringify({ type: "session", id: sessionId, timestamp: new Date().toISOString(), cwd: liveCwd })}\n`,
		);
		await fs.writeFile(
			endpointPath,
			JSON.stringify({ sessionId, pid: process.pid, token: "foreign-workspace-token" }),
		);
		await broker.start();
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: liveCwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator: { cwd: liveCwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
			});
			const result = await broker.handleRequest(
				"session.resume",
				{
					cwd: requestedCwd,
					target: { path: requestedCwd },
					sessionId,
					sessionPath,
				},
				"cross-scope-resume",
			);
			expect(result).toEqual({
				ok: false,
				error: {
					code: "endpoint_stale",
					message: "Live session does not match the requested resume scope.",
				},
			});
			expect(JSON.stringify(result)).not.toContain("foreign-workspace-token");
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("enforces a supplied saved-session identity before live resume", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "repo");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const broker = new Broker({ agentDir: dir });
		let saved: SessionManager | undefined;
		try {
			await fs.mkdir(cwd, { recursive: true });
			saved = SessionManager.create(cwd, SessionManager.managedDestination(cwd, dir));
			await saved.ensureOnDisk();
			const sessionId = saved.getSessionId();
			const sessionPath = saved.getSessionFile();
			if (!sessionPath) throw new Error("Expected a saved session path.");
			const captured = SessionManager.captureTranscriptStrict(sessionPath);
			if (captured.kind !== "captured") throw new Error("Expected a captured saved session.");
			const identity = captured.snapshot.identity;
			const resumeInput = {
				cwd,
				stateRoot,
				sessionId,
				sessionPath,
				sessionIdentity: {
					dev: identity.dev.toString(),
					ino: identity.ino.toString(),
					size: identity.size,
					mtimeMs: identity.mtimeMs,
					mtimeNs: identity.mtimeNs.toString(),
					sha256: "0".repeat(64),
				},
			};
			await broker.start();
			const coldResult = await broker.handleRequest("session.resume", resumeInput, "saved-identity-mismatch-cold");
			expect(coldResult).toMatchObject({
				ok: false,
				error: { code: "invalid_input", message: expect.stringContaining("transcript identity") },
			});
			const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
			await fs.mkdir(path.dirname(endpointPath), { recursive: true });
			await fs.writeFile(
				endpointPath,
				JSON.stringify({ sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "live-token" }),
			);
			const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs,
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator: { cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
			});

			const result = await broker.handleRequest("session.resume", resumeInput, "saved-identity-mismatch");
			expect(result).toMatchObject({
				ok: false,
				error: { code: "invalid_input", message: expect.stringContaining("transcript identity") },
			});
		} finally {
			await broker.stop();
			await saved?.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("does not replay a lifecycle success onto a replacement endpoint incarnation", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "repo");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const broker = new Broker({ agentDir: dir });
		let saved: SessionManager | undefined;
		try {
			await fs.mkdir(cwd, { recursive: true });
			saved = SessionManager.create(cwd, SessionManager.managedDestination(cwd, dir));
			await saved.ensureOnDisk();
			const sessionId = saved.getSessionId();
			const sessionPath = saved.getSessionFile();
			if (!sessionPath) throw new Error("Expected a saved session path.");
			const captured = SessionManager.captureTranscriptStrict(sessionPath);
			if (captured.kind !== "captured") throw new Error("Expected a captured saved session.");
			const identity = captured.snapshot.identity;
			const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
			await fs.mkdir(path.dirname(endpointPath), { recursive: true });
			await fs.writeFile(
				endpointPath,
				JSON.stringify({ sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "original-token" }),
			);
			await broker.start();
			const firstEndpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
			const locator = { cwd, worktreeRoot: null, stateRoot };
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: firstEndpointMtimeMs,
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
			});
			const input = {
				cwd,
				stateRoot,
				sessionId,
				sessionPath,
				sessionIdentity: {
					dev: identity.dev.toString(),
					ino: identity.ino.toString(),
					size: identity.size,
					mtimeMs: identity.mtimeMs,
					mtimeNs: identity.mtimeNs.toString(),
					sha256: identity.sha256,
				},
			};
			const first = await broker.handleRequest("session.resume", input, "replacement-replay");
			expect(first).toMatchObject({
				ok: true,
				result: { endpointGeneration: 1, endpoint: { token: "original-token" } },
			});

			await broker.index.append({
				type: "host_unregistered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
			});
			await fs.rm(endpointPath);
			await fs.writeFile(
				endpointPath,
				JSON.stringify({ sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "replacement-token" }),
			);
			const replacementEndpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: replacementEndpointMtimeMs,
			});

			const replayed = await broker.handleRequest("session.resume", input, "replacement-replay");
			expect(replayed).toEqual({
				ok: false,
				error: { code: "endpoint_stale", message: "lifecycle replay target was replaced" },
			});
		} finally {
			await broker.stop();
			await saved?.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("endpoint incarnation is stable across one float ulp but binds file identity (#5376)", async () => {
		const base = { endpointGeneration: 1, endpointMtimeMs: 1788784000000.25, pid: 1234 };
		const skewed = nextFloat(base.endpointMtimeMs);
		expect(skewed).not.toBe(base.endpointMtimeMs);
		expect(Math.abs(skewed - base.endpointMtimeMs)).toBeLessThan(0.001);
		// Same file, two stat spellings: identical digest.
		expect(endpointIncarnation({ ...base, endpointMtimeMs: skewed }, "s")).toBe(endpointIncarnation(base, "s"));
		// Same-millisecond successor with a distinct file identity: stale.
		expect(endpointIncarnation({ ...base, endpointMtimeMs: skewed, endpointFileId: "64768:111" }, "s")).not.toBe(
			endpointIncarnation({ ...base, endpointFileId: "64768:222" }, "s"),
		);
		// Legacy rows without a file identity still hash (back-compat).
		expect(endpointIncarnation(base, "s")).toBeString();
	});
	it("replays a lifecycle success when the indexed mtime matches the live file (#5376)", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "repo");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const broker = new Broker({ agentDir: dir });
		let saved: SessionManager | undefined;
		try {
			await fs.mkdir(cwd, { recursive: true });
			saved = SessionManager.create(cwd, SessionManager.managedDestination(cwd, dir));
			await saved.ensureOnDisk();
			const sessionId = saved.getSessionId();
			const sessionPath = saved.getSessionFile();
			if (!sessionPath) throw new Error("Expected a saved session path.");
			const captured = SessionManager.captureTranscriptStrict(sessionPath);
			if (captured.kind !== "captured") throw new Error("Expected a captured saved session.");
			const identity = captured.snapshot.identity;
			const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
			await fs.mkdir(path.dirname(endpointPath), { recursive: true });
			await fs.writeFile(
				endpointPath,
				JSON.stringify({ sessionId, pid: process.pid, url: "ws://127.0.0.1:1", token: "original-token" }),
			);
			await broker.start();
			const liveStat = await fs.stat(endpointPath, { bigint: true });
			const liveMtimeMs = Number(liveStat.mtimeNs) / 1_000_000;
			const locator = { cwd, worktreeRoot: null, stateRoot };
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: liveMtimeMs,
				endpointFileId: `${liveStat.dev}:${liveStat.ino}`,
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
			});
			const input = {
				cwd,
				stateRoot,
				sessionId,
				sessionPath,
				sessionIdentity: {
					dev: identity.dev.toString(),
					ino: identity.ino.toString(),
					size: identity.size,
					mtimeMs: identity.mtimeMs,
					mtimeNs: identity.mtimeNs.toString(),
					sha256: identity.sha256,
				},
			};
			const first = await broker.handleRequest("session.resume", input, "fileid-replay");
			expect(first).toMatchObject({
				ok: true,
				result: { endpointGeneration: 1, endpoint: { token: "original-token" } },
			});
			// Same file re-registered through the libuv-double spelling must replay.
			const floatStat = await fs.stat(endpointPath);
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: floatStat.mtimeMs,
				endpointFileId: `${liveStat.dev}:${liveStat.ino}`,
			});
			expect(await broker.handleRequest("session.resume", input, "fileid-replay")).toMatchObject({ ok: true });
			// A genuine successor with a distinct file identity but the same
			// pid/generation and a colliding rounded mtime is descriptor-stale.
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: floatStat.mtimeMs,
				endpointFileId: "64768:999999999",
			});
			// The successor row no longer matches the live descriptor, so the
			// descriptor-bound read rejects it before replay comparison.
			expect(await broker.handleRequest("session.resume", input, "fileid-replay")).toEqual({
				ok: false,
				error: { code: "endpoint_stale", message: "session endpoint is stale" },
			});
		} finally {
			await broker.stop();
			await saved?.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("replays only the same lifecycle body and conflicts when a caller reuses its key for the same target", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir });
		await broker.start();
		try {
			const input = { sessionId: "saved", sessionPath: path.join(dir, "missing.json"), trace: "first" };
			const first = await broker.handleRequest("session.delete", input, "caller-key");
			expect(await broker.handleRequest("session.delete", input, "caller-key")).toEqual(first);
			expect(await broker.handleRequest("session.delete", { ...input, trace: "changed" }, "caller-key")).toEqual({
				ok: false,
				error: { code: "idempotency_conflict", message: "idempotency key was used with a different request" },
			});
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("public session.lookup recovers a recorded create for the identical target and conflicts for a different one", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-lookup-create-"));
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "workspace");
		const otherCwd = path.join(root, "other-workspace");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(otherCwd, { recursive: true });
		const broker = new Broker({ agentDir });
		let launchAttempts = 0;
		setLifecycleCommandResolverForTest(broker, () => {
			launchAttempts += 1;
			return { file: path.join(root, "missing-gjc"), args: [] };
		});
		const key = "lost-create-ack";
		const target = { cwd, readinessTimeoutMs: 10_000 };
		try {
			await broker.start();
			const created = await broker.handleRequest("session.create", { ...target }, key);
			expect(created).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
			expect(launchAttempts).toBe(1);

			expect(
				await broker.handleRequest("session.lookup", { operation: "session.create", target: { ...target } }, key),
			).toEqual(created);
			expect(
				await broker.handleRequest(
					"session.lookup",
					{ operation: "session.create", target: { ...target, cwd: otherCwd } },
					key,
				),
			).toEqual({
				ok: false,
				error: { code: "idempotency_conflict", message: "lifecycle request fingerprint differs" },
			});
			expect(
				await broker.handleRequest(
					"session.lookup",
					{ operation: "session.create", target: { ...target, readinessTimeoutMs: 20_000 } },
					key,
				),
			).toEqual({
				ok: false,
				error: { code: "idempotency_conflict", message: "lifecycle request fingerprint differs" },
			});
			expect(
				await broker.handleRequest(
					"session.lookup",
					{ operation: "session.create", target: { ...target, stateRoot: path.join(otherCwd, ".gjc", "state") } },
					key,
				),
			).toEqual({
				ok: false,
				error: { code: "invalid_input", message: "stateRoot must be the default .gjc/state for cwd." },
			});
			expect(launchAttempts).toBe(1);
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("public session.lookup recovers a legacy v3 create row fingerprinted over the raw target", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-lookup-legacy-"));
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "workspace");
		const broker = new Broker({ agentDir });
		const key = "legacy-v3-create";
		const target = { cwd };
		const rawFingerprint = createHash("sha256")
			.update(JSON.stringify({ operation: "session.create", input: target }))
			.digest("hex");
		const response = { ok: true, result: { sessionId: "legacy-created", cwd } } as const;
		try {
			await broker.start();
			// Shape written before e2909ee69: v3 identity plus a raw-target fingerprint.
			const identity = await deriveLegacyIdentity(agentDir, "session.create", key);
			const begun = await broker.ledger.begin(identity, "legacy-v3-create-request", {
				operationKey: `session.create\0${key}`,
				fingerprint: rawFingerprint,
			});
			expect(begun.kind).toBe("new");
			await broker.ledger.transition(identity, "terminal_ok", { response });

			expect(
				await broker.handleRequest("session.lookup", { operation: "session.create", target: { ...target } }, key),
			).toEqual(response);
			expect(
				await broker.handleRequest(
					"session.lookup",
					{ operation: "session.create", target: { cwd: path.join(root, "other-workspace") } },
					key,
				),
			).toEqual({
				ok: false,
				error: { code: "idempotency_conflict", message: "lifecycle request fingerprint differs" },
			});
			expect(
				await broker.handleRequest(
					"session.lookup",
					{ operation: "session.create", target: { ...target } },
					"legacy-v3-create-other-key",
				),
			).toEqual({ ok: false, error: { code: "not_found", message: "lifecycle operation was not found" } });
		} finally {
			await broker.stop();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("public session.lookup does not accept a raw-target fingerprint for a current create row", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-lookup-current-raw-"));
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "workspace");
		const broker = new Broker({ agentDir });
		const key = "current-create-raw-fingerprint";
		const target = { cwd };
		const rawFingerprint = createHash("sha256")
			.update(JSON.stringify({ operation: "session.create", input: target }))
			.digest("hex");
		try {
			await broker.start();
			// A current (v4) row must only match its normalized fingerprint; a raw one is a conflict.
			const identity = await deriveIdempotencyIdentity(agentDir, "session.create", key);
			await broker.ledger.begin(identity, "current-create-request", {
				operationKey: `session.create\0${key}`,
				fingerprint: rawFingerprint,
			});
			await broker.ledger.transition(identity, "terminal_ok", {
				response: { ok: true, result: { sessionId: "current-created", cwd } },
			});
			expect(
				await broker.handleRequest("session.lookup", { operation: "session.create", target: { ...target } }, key),
			).toEqual({
				ok: false,
				error: { code: "idempotency_conflict", message: "lifecycle request fingerprint differs" },
			});
		} finally {
			await broker.stop();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("ignores unrelated final legacy rows but keeps reused keys and live creates fenced", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-legacy-create-"));
		const agentDir = path.join(root, "agent");
		const legacyLedger = await new LifecycleLedger(agentDir).open();
		for (const [identity, state] of [
			["legacy-terminal-ok", "terminal_ok"],
			["legacy-terminal-error", "terminal_error"],
		] as const) {
			await legacyLedger.begin(identity, `legacy-request-${identity}`);
			await legacyLedger.transition(identity, state, {
				response:
					state === "terminal_ok"
						? { ok: true, result: { sessionId: identity } }
						: { ok: false, error: { code: "fixture_error", message: "legacy terminal error" } },
			});
			expect(legacyLedger.get(identity)?.operationKey).toBeUndefined();
		}
		const reusedCreateKey = "reused-terminal-create-key";
		const reusedCreateIdentity = await deriveLegacyIdentity(agentDir, "session.create", reusedCreateKey);
		await legacyLedger.begin(reusedCreateIdentity, "legacy-terminal-create-request");
		await legacyLedger.transition(reusedCreateIdentity, "terminal_error", {
			response: { ok: false, error: { code: "fixture_error", message: "legacy create completed" } },
		});
		expect(legacyLedger.get(reusedCreateIdentity)?.operationKey).toBeUndefined();
		let broker = new Broker({ agentDir });
		let launchAttempts = 0;
		const lifecycleCommandResolver = () => {
			launchAttempts += 1;
			return { file: path.join(root, "missing-gjc"), args: [] };
		};
		setLifecycleCommandResolverForTest(broker, lifecycleCommandResolver);
		try {
			await broker.start();
			expect(broker.ledger.get("legacy-terminal-ok")?.operationKey).toBeUndefined();
			expect(broker.ledger.get("legacy-terminal-error")?.operationKey).toBeUndefined();
			await expect(broker.handleRequest("session.create", { cwd: root }, reusedCreateKey)).resolves.toEqual({
				ok: false,
				error: { code: "idempotency_conflict", message: "idempotency key was used with a different request" },
			});
			expect(launchAttempts).toBe(0);

			await expect(
				broker.handleRequest("session.create", { cwd: root }, "fresh-after-upgrade"),
			).resolves.toMatchObject({
				ok: false,
				error: { code: "spawn_failed" },
			});
			expect(launchAttempts).toBe(1);

			const liveIdentity = "legacy-in-flight";
			await broker.ledger.begin(liveIdentity, "legacy-request-in-flight");
			const assertLegacyIdentityFenced = async (key: string): Promise<void> => {
				await expect(broker.handleRequest("session.create", { cwd: root }, key)).resolves.toEqual({
					ok: false,
					error: {
						code: "legacy_lifecycle_ambiguous",
						message: "legacy lifecycle request has an ambiguous target",
					},
				});
				expect(launchAttempts).toBe(1);
			};
			await assertLegacyIdentityFenced("fresh-with-accepted-legacy");
			await broker.ledger.transition(liveIdentity, "effect_started");
			await assertLegacyIdentityFenced("fresh-with-effect-started-legacy");
			await broker.ledger.transition(liveIdentity, "awaiting_ready");
			await assertLegacyIdentityFenced("fresh-with-awaiting-ready-legacy");

			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop();
			broker = new Broker({ agentDir });
			setLifecycleCommandResolverForTest(broker, lifecycleCommandResolver);
			await broker.start();
			expect(broker.ledger.get(liveIdentity)?.state).toBe("terminal_uncertain");
			expect(broker.ledger.get(liveIdentity)?.operationKey).toBeUndefined();
			const recoveredWorkspace = path.join(root, "recovered-workspace");
			await fs.mkdir(recoveredWorkspace);
			await expect(
				broker.handleRequest(
					"session.create",
					{ cwd: recoveredWorkspace },
					"fresh-after-recovered-uncertain-legacy",
				),
			).resolves.toMatchObject({
				ok: false,
				error: { code: "spawn_failed" },
			});
			expect(launchAttempts).toBe(2);
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	describe("non-create lifecycle requests past final legacy rows", () => {
		const ambiguousTarget = {
			ok: false,
			error: { code: "legacy_lifecycle_ambiguous", message: "legacy lifecycle request has an ambiguous target" },
		} as const;
		const withLegacyLedger = async (
			seed: (ledger: LifecycleLedger, agentDir: string) => Promise<void>,
			run: (broker: Broker, root: string) => Promise<void>,
		): Promise<void> => {
			const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-legacy-noncreate-"));
			const agentDir = path.join(root, "agent");
			const legacyLedger = await new LifecycleLedger(agentDir).open();
			await seed(legacyLedger, agentDir);
			const broker = new Broker({ agentDir });
			setLifecycleCommandResolverForTest(broker, () => ({ file: path.join(root, "missing-gjc"), args: [] }));
			try {
				await broker.start();
				await run(broker, root);
			} finally {
				setLifecycleCommandResolverForTest(broker, undefined);
				await broker.stop();
				await fs.rm(root, { recursive: true, force: true });
			}
		};
		const seedFinalRowsForSessionA = async (ledger: LifecycleLedger): Promise<void> => {
			await ledger.begin("legacy-close-a-ok", "legacy-close-a-ok-request", { intendedSessionId: "session-a" });
			await ledger.transition("legacy-close-a-ok", "terminal_ok", {
				resultSessionId: "session-a",
				response: { ok: true, result: { sessionId: "session-a" } },
			});
			await ledger.begin("legacy-resume-a-error", "legacy-resume-a-error-request", {
				intendedSessionId: "session-a",
			});
			await ledger.transition("legacy-resume-a-error", "terminal_error", {
				response: { ok: false, error: { code: "fixture_error", message: "legacy resume failed" } },
			});
			expect(ledger.get("legacy-close-a-ok")?.operationKey).toBeUndefined();
			expect(ledger.get("legacy-resume-a-error")?.operationKey).toBeUndefined();
		};
		const requestFor = (operation: string, sessionId: string, root: string): Record<string, unknown> =>
			operation === "session.close"
				? { sessionId }
				: { sessionId, cwd: root, sessionPath: path.join(root, `${sessionId}.jsonl`) };
		const nonCreateOperations = ["session.close", "session.resume", "session.delete"];

		// Admitted past the legacy fence, each request for session-b fails later only
		// because session-b has no fixture.
		const admittedSessionBResponses: Record<string, BrokerResponse> = {
			"session.close": { ok: false, error: { code: "not_found", message: "session is not indexed" } },
			"session.resume": {
				ok: false,
				error: {
					code: "invalid_input",
					message: "Saved saved session does not match the requested workspace and session id.",
				},
			},
			"session.delete": {
				ok: false,
				error: {
					code: "invalid_input",
					message: "session.delete path is not an owned managed session for the configured cwd.",
				},
			},
		};

		it("admits close, resume, and delete for a different session with a fresh key", async () => {
			await withLegacyLedger(seedFinalRowsForSessionA, async (broker, root) => {
				const responses: Record<string, BrokerResponse> = {};
				for (const operation of nonCreateOperations)
					responses[operation] = await broker.handleRequest(
						operation,
						requestFor(operation, "session-b", root),
						`fresh-${operation}-b`,
					);
				expect(responses).toEqual(admittedSessionBResponses);
			});
		});
		it("admits session.reconcile_uncertain for a different session with a fresh key", async () => {
			await withLegacyLedger(seedFinalRowsForSessionA, async broker => {
				// The request passes legacy admission and then fails because session-b is not indexed.
				await expect(
					broker.handleRequest(
						"session.reconcile_uncertain",
						{ sessionId: "session-b", remoteCreateKey: "remote-create-b" },
						"fresh-reconcile-b",
					),
				).resolves.toEqual({
					ok: false,
					error: { code: "not_found", message: "session is not indexed" },
				});
			});
		});
		it("admits past a final legacy row whose only session evidence is resultSessionId", async () => {
			await withLegacyLedger(
				async ledger => {
					await ledger.begin("legacy-result-only", "legacy-result-only-request");
					await ledger.transition("legacy-result-only", "terminal_ok", {
						resultSessionId: "session-a",
						response: { ok: true, result: { sessionId: "session-a" } },
					});
					expect(ledger.get("legacy-result-only")?.intendedSessionId).toBeUndefined();
					expect(ledger.get("legacy-result-only")?.resultSessionId).toBe("session-a");
				},
				async broker => {
					await expect(
						broker.handleRequest("session.close", { sessionId: "session-b" }, "fresh-close-result-only-b"),
					).resolves.toEqual({
						ok: false,
						error: { code: "not_found", message: "session is not indexed" },
					});
				},
			);
		});
		it("uses the input.id alias when admitting a different session past final legacy rows", async () => {
			await withLegacyLedger(seedFinalRowsForSessionA, async broker => {
				await expect(
					broker.handleRequest("session.close", { id: "session-b" }, "fresh-close-id-alias-b"),
				).resolves.toEqual({
					ok: false,
					error: { code: "not_found", message: "session is not indexed" },
				});
			});
		});
		it("keeps final legacy rows fenced for their recorded session", async () => {
			await withLegacyLedger(seedFinalRowsForSessionA, async (broker, root) => {
				for (const operation of nonCreateOperations)
					await expect(
						broker.handleRequest(operation, requestFor(operation, "session-a", root), `fresh-${operation}-a`),
					).resolves.toEqual(ambiguousTarget);
			});
		});
		it("keeps live legacy rows fenced for any target", async () => {
			await withLegacyLedger(seedFinalRowsForSessionA, async broker => {
				await broker.ledger.begin("legacy-live", "legacy-live-request", { intendedSessionId: "session-c" });
				for (const state of ["accepted", "effect_started", "awaiting_ready"] as const) {
					if (state !== "accepted") await broker.ledger.transition("legacy-live", state);
					for (const operation of ["session.close", "session.resume"])
						await expect(
							broker.handleRequest(operation, { sessionId: "session-b" }, `fresh-${operation}-${state}`),
						).resolves.toEqual(ambiguousTarget);
				}
			});
		});
		it("keeps a final legacy key fenced when reused against another session", async () => {
			for (const operation of nonCreateOperations) {
				const reusedKey = `reused-${operation}-key`;
				await withLegacyLedger(
					async (ledger, agentDir) => {
						const targetHash = createHash("sha256")
							.update(JSON.stringify(lifecycleTargetForTest(operation, { sessionId: "session-a" })))
							.digest("hex");
						const identity = await deriveLegacyTargetIdentity(agentDir, operation, reusedKey, targetHash);
						await ledger.begin(identity, `legacy-${operation}-request`, { intendedSessionId: "session-a" });
						await ledger.transition(identity, "terminal_ok", {
							resultSessionId: "session-a",
							response: { ok: true, result: { sessionId: "session-a" } },
						});
					},
					async (broker, root) => {
						await expect(
							broker.handleRequest(operation, requestFor(operation, "session-b", root), reusedKey),
						).resolves.toEqual(ambiguousTarget);
						if (operation === "session.close")
							await expect(
								broker.handleRequest(
									operation,
									{ sessionId: "session-b", endpointGeneration: 1, endpointIncarnation: "a".repeat(64) },
									reusedKey,
								),
							).resolves.toEqual(ambiguousTarget);
						await expect(
							broker.handleRequest(operation, requestFor(operation, "session-b", root), `fresh-${operation}`),
						).resolves.toEqual(admittedSessionBResponses[operation]);
					},
				);
			}
		});
		it("fences every session a final legacy row records and keeps uncertain rows fenced", async () => {
			await withLegacyLedger(
				async ledger => {
					await ledger.begin("legacy-two-sessions", "legacy-two-sessions-request", {
						intendedSessionId: "session-a",
					});
					await ledger.transition("legacy-two-sessions", "terminal_ok", {
						resultSessionId: "session-c",
						response: { ok: true, result: { sessionId: "session-c" } },
					});
				},
				async broker => {
					await expect(
						broker.handleRequest("session.close", { sessionId: "session-c" }, "fresh-close-c"),
					).resolves.toEqual(ambiguousTarget);
					await expect(
						broker.handleRequest("session.close", { sessionId: "session-b" }, "fresh-close-b"),
					).resolves.toEqual(admittedSessionBResponses["session.close"]);
					await broker.ledger.begin("legacy-uncertain", "legacy-uncertain-request", {
						intendedSessionId: "session-a",
					});
					await broker.ledger.transition("legacy-uncertain", "terminal_uncertain");
					await expect(
						broker.handleRequest("session.close", { sessionId: "session-b" }, "fresh-close-b-uncertain"),
					).resolves.toEqual(ambiguousTarget);
				},
			);
		});
		it("keeps final legacy rows without a recorded session fenced", async () => {
			await withLegacyLedger(
				async ledger => {
					await ledger.begin("legacy-unbound", "legacy-unbound-request");
					await ledger.transition("legacy-unbound", "terminal_ok", { response: { ok: true, result: {} } });
				},
				async (broker, root) => {
					for (const operation of nonCreateOperations)
						await expect(
							broker.handleRequest(operation, requestFor(operation, "session-b", root), `fresh-${operation}`),
						).resolves.toEqual(ambiguousTarget);
				},
			);
		});
		describe("legacy session.create rows that failed before any effect", () => {
			// The rows a models.yml profile-registry outage left behind: an unkeyed
			// session.create was accepted and then refused by model-profile validation
			// before its effect boundary. On disk each identity is an accepted row and a
			// terminal_error row with exactly these fields and the validation's response.
			const registryError = new ModelProfileRegistryError("codex-medium");
			const preEffectFailure = {
				ok: false,
				error: { code: registryError.code, message: registryError.message, details: registryError.details },
			};
			const incidentIdentities = [
				"legacy-create-codex-medium",
				"legacy-create-codex-pro",
				"legacy-create-codex-high",
			];
			const seedPreEffectCreateFailures = async (ledger: LifecycleLedger, agentDir: string): Promise<void> => {
				for (const identity of incidentIdentities) {
					await ledger.begin(identity, `${identity}-request`);
					await ledger.transition(identity, "terminal_error", { response: preEffectFailure });
				}
				const rows = (await Bun.file(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl")).text())
					.trim()
					.split("\n")
					.map(line => JSON.parse(line) as Record<string, unknown>);
				expect(rows.map(row => [row.identity, row.state, Object.keys(row).sort()])).toEqual(
					incidentIdentities.flatMap(identity => [
						[identity, "accepted", ["identity", "requestHash", "state", "ts", "version"]],
						[
							identity,
							"terminal_error",
							["identity", "requestHash", "response", "responseDigest", "state", "ts", "version"],
						],
					]),
				);
			};
			const registerLiveHost = async (
				broker: Broker,
				root: string,
				sessionId: string,
				frames: Array<Record<string, unknown>>,
				release?: "unsupported" | "busy" | "accepted" | "disconnect",
			): Promise<{ stop: () => void }> => {
				const stateRoot = path.join(root, ".gjc", "state");
				const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
				const server = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					fetch(request, httpServer) {
						if (httpServer.upgrade(request)) return;
						return new Response("WebSocket required", { status: 426 });
					},
					websocket: {
						open(ws) {
							const capabilities = release && release !== "unsupported" ? ["session.release_idle.v1"] : [];
							ws.send(JSON.stringify({ type: "hello", capabilities }));
						},
						message(ws, message) {
							const frame = JSON.parse(String(message)) as Record<string, unknown>;
							if (typeof frame.id !== "string") return;
							frames.push(frame);
							if (release === "disconnect") return ws.close();
							if (release === "busy") {
								ws.send(
									JSON.stringify({ id: frame.id, ok: false, error: { code: "busy", message: "queued" } }),
								);
								return;
							}
							if (release === "accepted") {
								const { operationId, endpointIncarnation } = frame.input as Record<string, unknown>;
								const result = { outcome: "accepted", operationId, endpointIncarnation };
								ws.send(JSON.stringify({ id: frame.id, ok: true, result }));
								return;
							}
							// A typed host refusal proves the close was admitted and dispatched to
							// the live host without letting the fixture process exit.
							ws.send(
								JSON.stringify({
									id: frame.id,
									ok: false,
									error: { code: "flush_failed", message: "session flush failed" },
								}),
							);
						},
					},
				});
				await fs.mkdir(path.dirname(endpointPath), { recursive: true });
				await fs.writeFile(
					endpointPath,
					JSON.stringify({
						sessionId,
						pid: process.pid,
						url: `ws://127.0.0.1:${server.port}`,
						token: "live-token",
					}),
				);
				const locator = { cwd: root, worktreeRoot: null, stateRoot };
				const endpointStat = await fs.stat(endpointPath, { bigint: true });
				await broker.index.append({
					type: "host_registered",
					sessionId,
					locator,
					endpointGeneration: 1,
					pid: process.pid,
					endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
					lifecycleRequestId: `${sessionId}-capability`,
					...(release
						? {
								processIncarnation: processIncarnation.processIncarnation(process.pid),
								endpointFileId: `${endpointStat.dev}:${endpointStat.ino}`,
							}
						: {}),
				});
				await broker.index.append({
					type: "host_heartbeat",
					...(release ? { activity: { state: "idle" as const, at: Date.now() } } : {}),
					sessionId,
					locator,
					endpointGeneration: 1,
					pid: process.pid,
				});
				return { stop: () => server.stop(true) };
			};

			for (const mode of ["unsupported", "busy", "accepted", "disconnect"] as const) {
				it(`idle release: ${mode} never falls back to administrative close`, async () => {
					await withLegacyLedger(seedPreEffectCreateFailures, async (broker, root) => {
						const sessionId = `release-${mode}`;
						const frames: Array<Record<string, unknown>> = [];
						const host = await registerLiveHost(broker, root, sessionId, frames, mode);
						let now = Date.now();
						const sleep = vi.fn(async () => {
							now += 60_000;
						});
						setLifecycleTimingForTest(broker, { now: () => now, sleep });
						try {
							const record = broker.index.listSessions().sessions.find(row => row.sessionId === sessionId)!;
							const target = {
								sessionId,
								endpointGeneration: 1,
								endpointIncarnation: endpointIncarnation(record, sessionId),
							};
							const request = () => broker.handleRequest("session.release_idle", target, "release-key");
							const response = await request();
							const expected =
								mode === "unsupported" ? "close_refused" : mode === "busy" ? "busy" : "terminal_uncertain";
							expect(response).toMatchObject({
								ok: false,
								error: { code: expected, details: { ...target, operationId: expect.any(String) } },
							});
							expect(await request()).toEqual(response);
							expect(frames.map(frame => frame.operation)).toEqual(
								mode === "unsupported" ? [] : ["session.release_idle"],
							);
							if (mode === "accepted") expect(sleep).toHaveBeenCalledTimes(1);
						} finally {
							setLifecycleTimingForTest(broker, undefined);
							host.stop();
						}
					});
				});
			}

			it("preserves idle release identity when the broker restarts after host acknowledgement", async () => {
				await withLegacyLedger(seedPreEffectCreateFailures, async (broker, root) => {
					const sessionId = "release-restart";
					const frames: Array<Record<string, unknown>> = [];
					const host = await registerLiveHost(broker, root, sessionId, frames, "accepted");
					const agentDir = path.join(root, "agent");
					const ledger = path.join(agentDir, "sdk", "lifecycle-ledger.jsonl");
					let snapshot = "";
					let now = Date.now();
					setLifecycleTimingForTest(broker, {
						now: () => now,
						sleep: async () => {
							snapshot = await Bun.file(ledger).text();
							now += 60_000;
						},
					});
					const restarted = new Broker({ agentDir });
					try {
						const record = broker.index.listSessions().sessions.find(row => row.sessionId === sessionId)!;
						const target = {
							sessionId,
							endpointGeneration: 1,
							endpointIncarnation: endpointIncarnation(record, sessionId),
						};
						const operation = "session.release_idle";
						const key = "release-restart-key";
						const response = await broker.handleRequest(operation, target, key);
						expect(response).toMatchObject({
							ok: false,
							error: { code: "terminal_uncertain", details: { ...target, operationId: expect.any(String) } },
						});
						await broker.stop();
						// Restore only the bytes durable while the broker was waiting for host exit.
						expect(snapshot).not.toBe("");
						await Bun.write(ledger, snapshot);
						await restarted.start();
						expect(await restarted.handleRequest(operation, target, key)).toEqual(response);
						const fingerprint = lifecycleFingerprint(operation, target);
						expect(
							await restarted.handleRequest("broker.lookup_lifecycle", { operation, fingerprint }, key),
						).toEqual(response);
						expect(frames.map(frame => frame.operation)).toEqual([operation]);
					} finally {
						setLifecycleTimingForTest(broker, undefined);
						await restarted.stop();
						host.stop();
					}
				});
			});

			it("rejects idle release without matching endpoint authority before host control", async () => {
				await withLegacyLedger(seedPreEffectCreateFailures, async (broker, root) => {
					const frames: Array<Record<string, unknown>> = [];
					const sessionId = "release-stale";
					const host = await registerLiveHost(broker, root, sessionId, frames, "accepted");
					try {
						const release = (fields: Record<string, unknown>) =>
							broker.handleRequest("session.release_idle", { sessionId, ...fields }, "release-stale");
						const stale = { endpointGeneration: 1, endpointIncarnation: "a".repeat(64) };
						expect(await release({})).toMatchObject({ ok: false, error: { code: "invalid_input" } });
						expect(await release({ ...stale, forceRetireStale: true })).toMatchObject({
							ok: false,
							error: { code: "invalid_input" },
						});
						expect(await release(stale)).toMatchObject({ ok: false, error: { code: "close_refused" } });
						expect(frames).toEqual([]);
					} finally {
						host.stop();
					}
				});
			});

			it("admits close of an unrelated live session", async () => {
				await withLegacyLedger(seedPreEffectCreateFailures, async (broker, root) => {
					const frames: Array<Record<string, unknown>> = [];
					const host = await registerLiveHost(broker, root, "live-unrelated", frames);
					try {
						const ledgerBefore = broker.ledger.get("legacy-create-codex-medium");
						await expect(
							broker.handleRequest("session.close", { sessionId: "live-unrelated" }, "fresh-live-close"),
						).resolves.toEqual({
							ok: false,
							error: { code: "flush_failed", message: "session flush failed" },
						});
						expect(frames.length).toBeGreaterThan(0);
						// Admission recorded a keyed close; the legacy rows are left untouched.
						expect(broker.ledger.findAnyByOperationKey("session.close\u0000fresh-live-close")).toBeDefined();
						expect(broker.ledger.get("legacy-create-codex-medium")).toEqual(ledgerBefore);
						// The idle-fenced close operators use for resource return is admitted too.
						const dispatchedBefore = frames.length;
						await expect(
							broker.handleRequest(
								"session.close",
								{ sessionId: "live-unrelated", ifIdle: true },
								"fresh-live-close-if-idle",
							),
						).resolves.toEqual({
							ok: false,
							error: { code: "flush_failed", message: "session flush failed" },
						});
						expect(frames.length).toBeGreaterThan(dispatchedBefore);
					} finally {
						host.stop();
					}
				});
			});
			it("admits close, resume, delete, and reconcile_uncertain for any other target", async () => {
				await withLegacyLedger(seedPreEffectCreateFailures, async (broker, root) => {
					for (const operation of nonCreateOperations)
						await expect(
							broker.handleRequest(operation, requestFor(operation, "session-b", root), `fresh-${operation}-b`),
						).resolves.toEqual(admittedSessionBResponses[operation]);
					await expect(
						broker.handleRequest(
							"session.reconcile_uncertain",
							{ sessionId: "session-b", remoteCreateKey: "remote-create-b" },
							"fresh-reconcile-b",
						),
					).resolves.toEqual({ ok: false, error: { code: "not_found", message: "session is not indexed" } });
				});
			});
			it("admits a reused key whose only legacy row failed before any effect", async () => {
				// Intentional: a key whose earlier legacy request failed before any effect
				// cannot double an effect when reused, so it no longer fences a new target.
				const reusedKey = "reused-pre-effect-delete-key";
				const priorTarget = { sessionId: "session-a" };
				await withLegacyLedger(
					async (ledger, agentDir) => {
						const identity = await deriveLegacyTargetIdentity(
							agentDir,
							"session.delete",
							reusedKey,
							createHash("sha256")
								.update(JSON.stringify(lifecycleTargetForTest("session.delete", priorTarget)))
								.digest("hex"),
						);
						await ledger.begin(identity, "legacy-pre-effect-delete-request");
						await ledger.transition(identity, "terminal_error", { response: preEffectFailure });
					},
					async (broker, root) => {
						await expect(
							broker.handleRequest("session.delete", requestFor("session.delete", "session-b", root), reusedKey),
						).resolves.toEqual(admittedSessionBResponses["session.delete"]);
					},
				);
			});
			it.each([
				"session.delete",
				"session.resume",
			])("admits %s under a reused pre-effect key while another legacy row records the prior target", async operation => {
				// The settled create of session-a puts this key's earlier identity in the
				// caller's key-reuse set; the pre-effect refusal still changed nothing.
				const reusedKey = `reused-pre-effect-${operation}-key`;
				const priorTarget = { sessionId: "session-a" };
				await withLegacyLedger(
					async (ledger, agentDir) => {
						const identity = await deriveLegacyTargetIdentity(
							agentDir,
							operation,
							reusedKey,
							createHash("sha256")
								.update(JSON.stringify(lifecycleTargetForTest(operation, priorTarget)))
								.digest("hex"),
						);
						await ledger.begin(identity, `legacy-pre-effect-${operation}-request`);
						await ledger.transition(identity, "terminal_error", { response: preEffectFailure });
						await ledger.begin("legacy-create-a", "legacy-create-a-request");
						await ledger.transition("legacy-create-a", "terminal_ok", {
							resultSessionId: "session-a",
							response: { ok: true, result: { sessionId: "session-a" } },
						});
					},
					async (broker, root) => {
						await expect(
							broker.handleRequest(operation, requestFor(operation, "session-b", root), reusedKey),
						).resolves.toEqual(admittedSessionBResponses[operation]);
					},
				);
			});
			it("keeps a terminal_error row with an effect marker fenced", async () => {
				await withLegacyLedger(
					async ledger => {
						await ledger.begin("legacy-marked", "legacy-marked-request");
						await ledger.transition("legacy-marked", "terminal_error", {
							effectMarker: "legacy-marker",
							response: preEffectFailure,
						});
					},
					async (broker, root) => {
						expect(broker.ledger.get("legacy-marked")?.state).toBe("terminal_error");
						for (const operation of nonCreateOperations)
							await expect(
								broker.handleRequest(operation, requestFor(operation, "session-b", root), `fresh-${operation}`),
							).resolves.toEqual(ambiguousTarget);
					},
				);
			});
			it("keeps a terminal_error row whose retained history reached effect_started fenced", async () => {
				await withLegacyLedger(
					async ledger => {
						await ledger.begin("legacy-started", "legacy-started-request");
						await ledger.transition("legacy-started", "effect_started");
						await ledger.transition("legacy-started", "terminal_error", { response: preEffectFailure });
						expect(ledger.get("legacy-started")?.effectMarker).toBeUndefined();
					},
					async broker => {
						expect(broker.ledger.get("legacy-started")?.state).toBe("terminal_error");
						await expect(
							broker.handleRequest("session.close", { sessionId: "session-b" }, "fresh-close-started"),
						).resolves.toEqual(ambiguousTarget);
					},
				);
			});
			it("keeps a terminal_error row with effect or cleanup evidence fenced", async () => {
				const evidence: Array<Record<string, unknown>> = [
					{ effectIntent: { sessionId: "", stateRoot: "/legacy/state" } },
					{ durableEffects: { transcript: { identityDigest: "a", contentDigest: "b" } } },
					{
						response: {
							ok: false,
							error: { code: "fixture_error", message: "legacy cleanup", cleanup: { worktree: true } },
						},
					},
				];
				for (const fields of evidence)
					await withLegacyLedger(
						async ledger => {
							await ledger.begin("legacy-evidence", "legacy-evidence-request");
							await ledger.transition("legacy-evidence", "terminal_error", {
								response: preEffectFailure,
								...fields,
							});
						},
						async broker => {
							expect(broker.ledger.get("legacy-evidence")?.state).toBe("terminal_error");
							await expect(
								broker.handleRequest("session.close", { sessionId: "session-b" }, "fresh-close-evidence"),
							).resolves.toEqual(ambiguousTarget);
						},
					);
			});
			it("keeps a terminal_error row recording the requested session fenced", async () => {
				for (const field of ["intendedSessionId", "resultSessionId"] as const)
					await withLegacyLedger(
						async ledger => {
							await ledger.begin("legacy-same", "legacy-same-request");
							await ledger.transition("legacy-same", "terminal_error", {
								[field]: "session-b",
								response: preEffectFailure,
							});
						},
						async (broker, root) => {
							expect(broker.ledger.get("legacy-same")?.state).toBe("terminal_error");
							for (const operation of nonCreateOperations)
								await expect(
									broker.handleRequest(
										operation,
										requestFor(operation, "session-b", root),
										`fresh-${operation}`,
									),
								).resolves.toEqual(ambiguousTarget);
						},
					);
			});
			it("keeps unsettled legacy rows without a session or marker fenced", async () => {
				for (const state of ["accepted", "effect_started", "awaiting_ready", "terminal_uncertain"] as const)
					await withLegacyLedger(
						async ledger => {
							await ledger.begin("legacy-unsettled", "legacy-unsettled-request");
							if (state !== "accepted") await ledger.transition("legacy-unsettled", state);
						},
						async broker => {
							await expect(
								broker.handleRequest("session.close", { sessionId: "session-b" }, `fresh-close-${state}`),
							).resolves.toEqual(ambiguousTarget);
						},
					);
			});
		});
	});
	it("replays exact-target terminal legacy creates and expires opaque cross-target key history", async () => {
		const normalizedCreateInput = (input: Record<string, unknown>): Record<string, unknown> => {
			const normalized = normalizeBrokerInput("session.create", input);
			if (!("input" in normalized)) throw new Error("Expected valid legacy create fixture input");
			return normalized.input;
		};
		const requestHashFor = (input: Record<string, unknown>): string =>
			createHash("sha256")
				.update(JSON.stringify({ input, operation: "session.create" }))
				.digest("hex");
		const exactRoot = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-legacy-create-exact-"));
		const exactAgentDir = path.join(exactRoot, "agent");
		const exactInput = { cwd: path.join(exactRoot, "workspace") };
		const exactNormalizedInput = normalizedCreateInput(exactInput);
		await fs.mkdir(exactInput.cwd, { recursive: true });
		const exactKey = "legacy-target-create-key";
		const exactTargetHash = createHash("sha256")
			.update(JSON.stringify(lifecycleTargetForTest("session.create", exactNormalizedInput)))
			.digest("hex");
		const exactRequestHash = requestHashFor(exactNormalizedInput);
		const exactIdentity = await deriveLegacyTargetIdentity(
			exactAgentDir,
			"session.create",
			exactKey,
			exactTargetHash,
		);
		const exactLedger = await new LifecycleLedger(exactAgentDir).open();
		const exactResponse = {
			ok: false,
			error: { code: "spawn_failed", message: "legacy create did not start" },
		} as const;
		await exactLedger.begin(exactIdentity, exactRequestHash);
		await exactLedger.transition(exactIdentity, "terminal_error", { response: exactResponse });
		const exactBroker = new Broker({ agentDir: exactAgentDir });
		await exactBroker.start();
		try {
			await expect(exactBroker.handleRequest("session.create", exactInput, exactKey)).resolves.toEqual(
				exactResponse,
			);
			expect(exactBroker.ledger.findByOperationKey(`session.create\0${exactKey}`)?.state).toBe("terminal_error");
		} finally {
			await exactBroker.stop();
			await fs.rm(exactRoot, { recursive: true, force: true });
		}

		const changedRoot = await fs.mkdtemp(
			path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-legacy-create-changed-"),
		);
		const changedAgentDir = path.join(changedRoot, "agent");
		const priorInput = { cwd: path.join(changedRoot, "prior-workspace") };
		const changedInput = { cwd: path.join(changedRoot, "new-workspace") };
		const normalizedPriorInput = normalizedCreateInput(priorInput);
		await fs.mkdir(priorInput.cwd, { recursive: true });
		await fs.mkdir(changedInput.cwd, { recursive: true });
		const changedKey = "legacy-target-create-key";
		const priorTargetHash = createHash("sha256")
			.update(JSON.stringify(lifecycleTargetForTest("session.create", normalizedPriorInput)))
			.digest("hex");
		const priorRequestHash = requestHashFor(normalizedPriorInput);
		const priorIdentity = await deriveLegacyTargetIdentity(
			changedAgentDir,
			"session.create",
			changedKey,
			priorTargetHash,
		);
		const changedLedger = await new LifecycleLedger(changedAgentDir).open();
		await changedLedger.begin(priorIdentity, priorRequestHash);
		await changedLedger.transition(priorIdentity, "terminal_error", { response: exactResponse });
		const changedBroker = new Broker({ agentDir: changedAgentDir });
		let launchAttempts = 0;
		setLifecycleCommandResolverForTest(changedBroker, () => {
			launchAttempts += 1;
			return { file: path.join(changedRoot, "missing-gjc"), args: [] };
		});
		try {
			await changedBroker.start();
			await expect(changedBroker.handleRequest("session.create", changedInput, changedKey)).resolves.toMatchObject({
				ok: false,
				error: { code: "spawn_failed" },
			});
			expect(launchAttempts).toBe(1);
			await expect(changedBroker.handleRequest("session.create", priorInput, changedKey)).resolves.toEqual({
				ok: false,
				error: { code: "idempotency_conflict", message: "idempotency key was used with a different request" },
			});
			expect(launchAttempts).toBe(1);
		} finally {
			setLifecycleCommandResolverForTest(changedBroker, undefined);
			await changedBroker.stop();
			await fs.rm(changedRoot, { recursive: true, force: true });
		}
	});
	it("keeps terminal target-inclusive legacy delete keys fenced across target reuse", async () => {
		for (const state of ["terminal_ok", "terminal_error"] as const) {
			const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-legacy-delete-key-"));
			const agentDir = path.join(root, "agent");
			const idempotencyKey = `reused-${state}-delete-key`;
			const priorTarget = { sessionId: `legacy-delete-a-${state}` };
			const priorTargetHash = createHash("sha256")
				.update(JSON.stringify(lifecycleTargetForTest("session.delete", priorTarget)))
				.digest("hex");
			const legacyIdentity = await deriveLegacyTargetIdentity(
				agentDir,
				"session.delete",
				idempotencyKey,
				priorTargetHash,
			);
			const legacyLedger = await new LifecycleLedger(agentDir).open();
			await legacyLedger.begin(legacyIdentity, `legacy-${state}-delete-request`);
			await legacyLedger.transition(legacyIdentity, state, {
				response:
					state === "terminal_ok"
						? { ok: true, result: { sessionId: priorTarget.sessionId } }
						: { ok: false, error: { code: "fixture_error", message: "legacy delete completed" } },
			});
			expect(legacyLedger.get(legacyIdentity)?.operationKey).toBeUndefined();

			const broker = new Broker({ agentDir });
			await broker.start();
			try {
				await expect(
					broker.handleRequest(
						"session.delete",
						{ sessionId: `legacy-delete-b-${state}`, sessionPath: path.join(root, "missing.json") },
						idempotencyKey,
					),
				).resolves.toEqual({
					ok: false,
					error: {
						code: "legacy_lifecycle_ambiguous",
						message: "legacy lifecycle request has an ambiguous target",
					},
				});
			} finally {
				await broker.stop();
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	});
	it("binds session.delete to the requested session header and configured storage root", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "repo");
		const sessions = path.join(getSessionsDir(dir), "project");
		const requested = path.join(sessions, "requested.jsonl");
		const other = path.join(sessions, "other.jsonl");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(sessions, { recursive: true });
		await fs.writeFile(requested, `${JSON.stringify({ type: "session", id: "requested" })}\n`);
		await fs.writeFile(other, `${JSON.stringify({ type: "session", id: "other" })}\n`);
		const broker = new Broker({ agentDir: dir });
		await broker.start();
		try {
			expect(
				await broker.handleRequest(
					"session.delete",
					{ sessionId: "requested", sessionPath: other, cwd },
					"delete-cross-session",
				),
			).toEqual({
				ok: false,
				error: {
					code: "invalid_input",
					message: "session.delete path is not an owned managed session for the configured cwd.",
				},
			});
			expect(await fs.readFile(other, "utf8")).toContain('"other"');
			expect(
				await broker.handleRequest(
					"session.delete",
					{ sessionId: "requested", sessionPath: path.join(dir, "outside.jsonl"), cwd },
					"delete-outside-root",
				),
			).toEqual({
				ok: false,
				error: {
					code: "invalid_input",
					message: "session.delete path is not an owned managed session for the configured cwd.",
				},
			});
			expect(await fs.readFile(requested, "utf8")).toContain('"requested"');
			const external = path.join(dir, "external.jsonl");
			const externalArtifacts = external.slice(0, -6);
			const linked = path.join(sessions, "linked.jsonl");
			await fs.writeFile(external, `${JSON.stringify({ type: "session", id: "requested" })}\n`);
			await fs.mkdir(externalArtifacts);
			await fs.symlink(external, linked);
			expect(
				await broker.handleRequest(
					"session.delete",
					{ sessionId: "requested", sessionPath: linked, cwd },
					"delete-symlink-escape",
				),
			).toEqual({
				ok: false,
				error: {
					code: "invalid_input",
					message: "session.delete path is not an owned managed session for the configured cwd.",
				},
			});
			expect(await fs.readFile(external, "utf8")).toContain('"requested"');
			expect((await fs.stat(externalArtifacts)).isDirectory()).toBe(true);
			const legacyDirectory = path.join(getSessionsDir(dir), `--${cwd.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
			const legacyReplayPath = path.join(legacyDirectory, "legacy-replay.jsonl");
			await fs.mkdir(legacyDirectory, { recursive: true });
			await fs.writeFile(
				legacyReplayPath,
				`${JSON.stringify({ type: "session", id: "legacy-replay", timestamp: new Date().toISOString(), cwd })}\n`,
			);
			const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
			let legacyReplayCalls = 0;
			FileSessionStorage.prototype.deleteSessionVerified = async target => {
				legacyReplayCalls += 1;
				return {
					kind: "cleanup_pending" as const,
					phase: "transcript" as const,
					error: new Error("legacy replay remains pending"),
					transcriptIdentity: target.transcriptIdentity,
					detachedTranscriptPath: target.plannedTranscriptPath,
					retainedUnknownPath: target.plannedTranscriptPath,
				};
			};
			try {
				const input = { sessionId: "legacy-replay", sessionPath: legacyReplayPath, cwd };
				expect(await broker.handleRequest("session.delete", input, "legacy-cleanup-key")).toMatchObject({
					ok: false,
					error: { code: "cleanup_pending", cleanup: { sessionsRoot: getSessionsDir(dir) } },
				});
				expect(await broker.handleRequest("session.delete", input, "legacy-cleanup-key-b")).toMatchObject({
					ok: false,
					error: { code: "cleanup_pending" },
				});
				expect(legacyReplayCalls).toBe(1);
			} finally {
				FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			}
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("replays a legacy file-delete receipt through file storage when host storage is configured", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "repo");
		const sessionId = "legacy-host-config-delete";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		await fs.writeFile(
			sessionPath,
			`${JSON.stringify({ type: "session", id: sessionId, timestamp: new Date().toISOString(), cwd })}\n`,
		);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		FileSessionStorage.prototype.deleteSessionVerified = async target => ({
			kind: "cleanup_pending" as const,
			phase: "transcript" as const,
			error: new Error("legacy cleanup remains pending"),
			transcriptIdentity: target.transcriptIdentity,
		});
		try {
			await broker.start();
			const input = { sessionId, sessionPath, cwd };
			const pending = (await broker.handleRequest(
				"session.delete",
				input,
				"legacy-host-config-key",
			)) as BrokerResponse;
			expect(pending).toMatchObject({ ok: false, error: { code: "cleanup_pending" } });
			if (pending.ok || !pending.error.cleanup) throw new Error("Expected a legacy cleanup receipt");
			expect(pending.error.cleanup.hostStorage).toBeUndefined();
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			process.env[HOST_SESSION_STORAGE_MODULE_ENV] = path.join(
				import.meta.dir,
				"fixtures",
				"host-session-storage-module.ts",
			);
			delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			resetHostSessionStorageForTests();
			const completed = await broker.handleRequest("session.delete", { sessionId }, "legacy-host-config-key");
			expect(completed).toMatchObject({ ok: true, result: { sessionId } });
			expect(syncFs.existsSync(sessionPath)).toBe(false);
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			resetHostSessionStorageForTests();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects traversal and conflicting session-id aliases before lifecycle state access", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir });
		try {
			expect(await broker.handleRequest("session.get_endpoint", { sessionId: "../escape" })).toEqual({
				ok: false,
				error: { code: "invalid_input", message: "sessionId must be a canonical safe identifier" },
			});
			expect(
				await broker.handleRequest("session.close", { sessionId: "session-a", id: "session-b" }, "alias-conflict"),
			).toEqual({ ok: false, error: { code: "invalid_input", message: "sessionId aliases conflict" } });
			await expect(fs.stat(path.join(dir, "sdk", "escape.json"))).rejects.toThrow();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("replays id and sessionId lifecycle aliases under one caller idempotency key", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir });
		await broker.start();
		try {
			const first = await broker.handleRequest("session.close", { sessionId: "missing" }, "same-close");
			expect(await broker.handleRequest("session.close", { id: "missing" }, "same-close")).toEqual(first);
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects a non-default lifecycle state root at broker ingress", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir });
		try {
			expect(
				await broker.handleRequest(
					"session.create",
					{ cwd: dir, stateRoot: path.join(dir, "alternate-state") },
					"alternate-state-root",
				),
			).toEqual({
				ok: false,
				error: { code: "invalid_input", message: "stateRoot must be the default .gjc/state for cwd." },
			});
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("completes delete once the retained artifact namespace is durably scrubbed (#7749)", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "verified-delete";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await fs.writeFile(path.join(artifactsDir, ".artifact.txt"), "artifact");
		await broker.start();
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const deleted = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"verified-delete-key",
			);
			expect(deleted).toEqual({ ok: true, result: { sessionId } });
			await expect(fs.stat(sessionPath)).rejects.toThrow();
			await expect(fs.stat(artifactsDir)).rejects.toThrow();
			// POSIX retains the payload-free namespace; no artifact bytes survive.
			const retainedPayloads = (await fs.readdir(path.dirname(sessionPath), { recursive: true })).filter(entry =>
				entry.endsWith(".artifact.txt"),
			);
			for (const retained of retainedPayloads)
				expect(await fs.readFile(path.join(path.dirname(sessionPath), retained), "utf8")).toBe("");

			expect(
				await broker.handleRequest("session.delete", { sessionId, sessionPath, cwd }, "verified-delete-key"),
			).toEqual({ ok: true, result: { sessionId } });
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("fails closed when a retained artifact namespace still holds payload despite a durable claim", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "retained-payload-delete";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let calls = 0;
		let retainedRoot: string | undefined;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await fs.writeFile(path.join(artifactsDir, ".artifact.txt"), "artifact");
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (!target.plannedArtifactsPath || !target.expectedArtifactsIdentity)
				throw new Error("Expected preauthorized artifact quarantine");
			retainedRoot = `${target.plannedArtifactsPath}.removing`;
			await fs.rename(artifactsDir, retainedRoot);
			const tree = native.snapshotDirectoryTree(retainedRoot);
			if (!tree.ok || !tree.snapshot) throw new Error("Expected retained root tree snapshot");
			return {
				kind: "cleanup_pending",
				phase: "artifacts",
				error: new Error("Exact detached artifact removal rejected: cleanup_pending"),
				artifactsIdentity: target.expectedArtifactsIdentity,
				artifactsTree: tree.snapshot,
				detachedArtifactsPath: retainedRoot,
				artifactsPayloadDurable: true,
				transcriptIdentity: target.transcriptIdentity,
			};
		};
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-payload-key",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			expect(calls).toBe(1);
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			expect(await fs.readFile(path.join(retainedRoot!, ".artifact.txt"), "utf8")).toBe("artifact");
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("removes an authorized root-only artifact quarantine before transcript cleanup", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "root-only-retained-artifacts";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let calls = 0;
		let transcriptPhase = false;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (calls === 1) {
				if (!target.plannedArtifactsPath || !target.expectedArtifactsIdentity)
					throw new Error("Expected preauthorized artifact quarantine");
				await fs.rename(artifactsDir, target.plannedArtifactsPath);
				const tree = native.snapshotDirectoryTree(target.plannedArtifactsPath);
				if (!tree.ok || !tree.snapshot) throw new Error("Expected authorized root tree snapshot");
				return {
					kind: "cleanup_pending",
					phase: "artifacts",
					error: new Error("authorized root-only quarantine"),
					artifactsIdentity: target.expectedArtifactsIdentity,
					artifactsTree: tree.snapshot,
					detachedArtifactsPath: target.plannedArtifactsPath,
					transcriptIdentity: target.transcriptIdentity,
				};
			}
			if (calls === 2) {
				if (!target.detachedArtifactsPath) throw new Error("Expected retained artifact root retry");
				await fs.rmdir(target.detachedArtifactsPath);
				return { kind: "artifacts_removed", phase: "artifacts", transcriptIdentity: target.transcriptIdentity };
			}
			transcriptPhase = target.artifactsRemoved === true;
			if (!transcriptPhase) throw new Error("Expected transcript-phase cleanup");
			await fs.unlink(target.transcriptPath);
			return { kind: "deleted" };
		};
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const pending = await broker.handleRequest("session.delete", { sessionId, sessionPath, cwd }, "root-only-key");
			expect(pending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			expect(await broker.handleRequest("session.delete", { sessionId, sessionPath, cwd }, "root-only-key")).toEqual(
				{ ok: true, result: { sessionId } },
			);
			expect(calls).toBe(3);
			expect(transcriptPhase).toBe(true);
			await expect(fs.stat(sessionPath)).rejects.toThrow();
			await expect(fs.stat(artifactsDir)).rejects.toThrow();
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps transcript authority when a sibling quarantine alias survives exact removal", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const sessionId = "artifact-sibling-after-removal";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let calls = 0;
		let siblingAlias: string | undefined;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (calls === 1) {
				if (!target.plannedArtifactsPath || !target.expectedArtifactsIdentity)
					throw new Error("Expected preauthorized artifact quarantine");
				await fs.rename(artifactsDir, target.plannedArtifactsPath);
				const tree = native.snapshotDirectoryTree(target.plannedArtifactsPath);
				if (!tree.ok || !tree.snapshot) throw new Error("Expected root-only tree snapshot");
				return {
					kind: "cleanup_pending",
					phase: "artifacts",
					error: new Error("root-only pending"),
					artifactsIdentity: target.expectedArtifactsIdentity,
					artifactsTree: tree.snapshot,
					detachedArtifactsPath: target.plannedArtifactsPath,
					transcriptIdentity: target.transcriptIdentity,
				};
			}
			if (!target.detachedArtifactsPath) throw new Error("Expected retained artifact root");
			await fs.rmdir(target.detachedArtifactsPath);
			siblingAlias = `${target.detachedArtifactsPath}.removing`;
			await fs.mkdir(siblingAlias);
			await fs.writeFile(path.join(siblingAlias, ".payload"), "payload");
			return { kind: "artifacts_removed", phase: "artifacts", transcriptIdentity: target.transcriptIdentity };
		};
		try {
			expect(
				await broker.handleRequest("session.delete", { sessionId, sessionPath, cwd }, "artifact-sibling-key"),
			).toMatchObject({ ok: false, error: { code: "cleanup_pending", cleanup: { phase: "artifacts" } } });
			const replay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"artifact-sibling-key",
			);
			expect(replay).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			expect(calls).toBe(2);
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			if (!siblingAlias) throw new Error("Expected sibling quarantine alias");
			expect(await fs.readFile(path.join(siblingAlias, ".payload"), "utf8")).toBe("payload");
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps transcript authority when a previous quarantine plan is reoccupied during ledger reconciliation", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "previous-plan-reoccupied";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		const transition = broker.ledger.transition.bind(broker.ledger);
		let calls = 0;
		let previousPlan: string | undefined;
		let replacementAlias: string | undefined;
		let injected = false;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (!target.plannedArtifactsPath || !target.expectedArtifactsIdentity)
				throw new Error("Expected preauthorized artifact quarantine");
			const plan = target.plannedArtifactsPath;
			previousPlan = plan;
			await fs.rename(artifactsDir, plan);
			const tree = native.snapshotDirectoryTree(plan);
			if (!tree.ok || !tree.snapshot) throw new Error("Expected retained artifact tree snapshot");
			return {
				kind: "cleanup_pending" as const,
				phase: "artifacts" as const,
				error: new Error("retained artifact root"),
				artifactsIdentity: target.expectedArtifactsIdentity,
				artifactsTree: tree.snapshot,
				detachedArtifactsPath: plan,
				transcriptIdentity: target.transcriptIdentity,
			};
		};
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"previous-plan-key",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			if (!previousPlan) throw new Error("Expected previous artifact quarantine plan");
			const plan = previousPlan;
			if (!pending.ok) expect(pending.error.cleanup?.plannedArtifactsPath).toBe(plan);
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			const transitionSpy = vi.spyOn(broker.ledger, "transition").mockImplementation(async (...args) => {
				const result = await transition(...args);
				if (!injected && JSON.stringify(args[2]?.response).includes("artifacts are removed")) {
					injected = true;
					replacementAlias = `${plan}.removing`;
					await fs.mkdir(replacementAlias, { recursive: true });
					await fs.writeFile(path.join(replacementAlias, ".replacement"), "replacement");
				}
				return result;
			});
			const retried = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"previous-plan-key",
			);
			expect(retried).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { phase: "transcript", sessionId, artifactsRemoved: true },
				},
			});
			if (!retried.ok) {
				expect(retried.error.message).toContain("canonical artifact path reappeared");
				expect(retried.error.cleanup?.plannedArtifactsPath).not.toBe(plan);
				expect(retried.error.cleanup?.artifactTree?.plannedPath).toBe(plan);
			}
			expect(calls).toBe(1);
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			if (!replacementAlias) throw new Error("Expected occupied previous quarantine alias");
			expect(await fs.readFile(path.join(replacementAlias, ".replacement"), "utf8")).toBe("replacement");
			transitionSpy.mockRestore();
		} finally {
			vi.restoreAllMocks();
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rechecks authorized quarantine aliases at the storage transcript boundary after broker precheck", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "boundary-reoccupied";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let calls = 0;
		let previousPlan: string | undefined;
		let boundaryAlias: string | undefined;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async function (
			this: FileSessionStorage,
			target: VerifiedSessionDeleteTarget,
			inspectProtocol?: Parameters<FileSessionStorage["deleteSessionVerified"]>[1],
			verifyTranscriptDeletionAuthority?: Parameters<FileSessionStorage["deleteSessionVerified"]>[2],
			isScrubbedNamespace?: Parameters<FileSessionStorage["deleteSessionVerified"]>[3],
		) {
			calls++;
			if (calls === 1) {
				if (!target.plannedArtifactsPath || !target.expectedArtifactsIdentity)
					throw new Error("Expected preauthorized artifact quarantine");
				const plan = target.plannedArtifactsPath;
				previousPlan = plan;
				await fs.rename(artifactsDir, plan);
				const tree = native.snapshotDirectoryTree(plan);
				if (!tree.ok || !tree.snapshot) throw new Error("Expected retained artifact tree snapshot");
				return {
					kind: "cleanup_pending" as const,
					phase: "artifacts" as const,
					error: new Error("retained artifact root"),
					artifactsIdentity: target.expectedArtifactsIdentity,
					artifactsTree: tree.snapshot,
					detachedArtifactsPath: plan,
					transcriptIdentity: target.transcriptIdentity,
				};
			}
			if (target.artifactsRemoved === true && previousPlan) {
				boundaryAlias = `${previousPlan}.removing`;
				await fs.mkdir(boundaryAlias, { recursive: true });
				await fs.writeFile(path.join(boundaryAlias, ".occupant"), "occupant");
			}
			return originalDelete.call(
				this,
				target,
				inspectProtocol,
				verifyTranscriptDeletionAuthority,
				isScrubbedNamespace,
			);
		};
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"boundary-reoccupied-key",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			if (!previousPlan) throw new Error("Expected previous artifact quarantine plan");
			const retried = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"boundary-reoccupied-key",
			);
			expect(retried).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { phase: "transcript", sessionId, artifactsRemoved: true },
				},
			});
			expect(calls).toBe(3);
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			if (!boundaryAlias) throw new Error("Expected occupied boundary quarantine alias");
			expect(await fs.readFile(path.join(boundaryAlias, ".occupant"), "utf8")).toBe("occupant");
		} finally {
			vi.restoreAllMocks();
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps transcript completion pending through canonical artifact reappearance", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "canonical-after-artifacts-removed";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		const transition = broker.ledger.transition.bind(broker.ledger);
		let calls = 0;
		let canonicalInjected = false;
		let plannedArtifactAlias: string | undefined;
		let postOperationArtifactAlias: string | undefined;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await broker.start();
		const transitionSpy = vi.spyOn(broker.ledger, "transition").mockImplementation(async (...args) => {
			const result = await transition(...args);
			// #6339 reworded the durable artifact-completion response to "artifacts are removed".
			if (!canonicalInjected && JSON.stringify(args[2]?.response).includes("artifacts are removed")) {
				canonicalInjected = true;
				await fs.mkdir(artifactsDir);
				await fs.writeFile(path.join(artifactsDir, ".reappeared"), "reappeared");
			}
			return result;
		});
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (calls === 1) {
				plannedArtifactAlias = target.plannedArtifactsPath;
				await fs.rmdir(artifactsDir);
				return { kind: "artifacts_removed", phase: "artifacts", transcriptIdentity: target.transcriptIdentity };
			}
			if (calls === 2)
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Artifact path reappeared after durable artifact-phase completion",
				);
			await fs.unlink(target.transcriptPath);
			if (!postOperationArtifactAlias) throw new Error("Expected current planned artifact alias");
			await fs.mkdir(postOperationArtifactAlias);
			await fs.writeFile(path.join(postOperationArtifactAlias, ".post-delete-payload"), "payload");
			return { kind: "deleted" };
		};
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"canonical-after-removed-key",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { artifactsRemoved: true, phase: "transcript", sessionId } },
			});
			expect(JSON.stringify(pending)).not.toContain('"retainedArtifactsRootOnly":true');
			expect(await fs.readFile(path.join(artifactsDir, ".reappeared"), "utf8")).toBe("reappeared");
			const repeatedPending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"canonical-after-removed-key",
			);
			expect(repeatedPending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { artifactsRemoved: true, phase: "transcript", sessionId } },
			});
			expect(calls).toBe(1);
			await fs.rm(artifactsDir, { recursive: true, force: true });
			if (!plannedArtifactAlias) throw new Error("Expected planned artifact alias");
			await fs.mkdir(plannedArtifactAlias);
			await fs.writeFile(path.join(plannedArtifactAlias, ".payload"), "payload");
			const aliasPending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"canonical-after-removed-key",
			);
			expect(aliasPending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { artifactsRemoved: true, phase: "transcript", sessionId } },
			});
			expect(calls).toBe(1);
			expect(await fs.readFile(path.join(plannedArtifactAlias, ".payload"), "utf8")).toBe("payload");
			await fs.rm(plannedArtifactAlias, { recursive: true, force: true });
			const racedPending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"canonical-after-removed-key",
			);
			expect(racedPending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { artifactsRemoved: true, phase: "transcript", sessionId } },
			});
			if (racedPending.ok) throw new Error("Expected raced pending cleanup");
			postOperationArtifactAlias = racedPending.error.cleanup?.plannedArtifactsPath;
			if (!postOperationArtifactAlias) throw new Error("Expected persisted transcript-phase artifact plan");
			expect(calls).toBe(2);
			const postOperationPending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"canonical-after-removed-key",
			);
			expect(syncFs.existsSync(postOperationArtifactAlias)).toBe(true);
			expect(postOperationPending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { artifactsRemoved: true, phase: "transcript", sessionId } },
			});
			expect(calls).toBe(3);
			expect(await fs.readFile(path.join(postOperationArtifactAlias, ".post-delete-payload"), "utf8")).toBe(
				"payload",
			);
			await fs.rm(postOperationArtifactAlias, { recursive: true, force: true });
			expect(
				await broker.handleRequest(
					"session.delete",
					{ sessionId, sessionPath, cwd },
					"canonical-after-removed-key",
				),
			).toMatchObject({ ok: false, error: { code: "cleanup_pending", cleanup: { phase: "transcript" } } });
			expect(calls).toBe(3);
		} finally {
			transitionSpy.mockRestore();
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("retains artifact side-path authority instead of promoting an empty detached root", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const cwdAlias = path.join(dir, "workspace-alias");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "retained-artifact-side-path";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let calls = 0;
		let retainedSidePath: string | undefined;
		await fs.mkdir(stateRoot, { recursive: true });
		await fs.symlink(cwd, cwdAlias, "dir");
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (calls > 1) {
				await fs.unlink(target.transcriptPath);
				return { kind: "deleted" };
			}
			if (!target.plannedArtifactsPath || !target.expectedArtifactsIdentity)
				throw new Error("Expected preauthorized artifact quarantine");
			await fs.rename(artifactsDir, target.plannedArtifactsPath);
			retainedSidePath = `${target.plannedArtifactsPath}.unknown`;
			await fs.mkdir(retainedSidePath);
			await fs.writeFile(path.join(retainedSidePath, ".payload"), "payload");
			const tree = native.snapshotDirectoryTree(target.plannedArtifactsPath);
			if (!tree.ok || !tree.snapshot) throw new Error("Expected authorized root tree snapshot");
			return {
				kind: "cleanup_pending",
				phase: "artifacts",
				error: new Error("retained side authority"),
				artifactsIdentity: target.expectedArtifactsIdentity,
				artifactsTree: tree.snapshot,
				detachedArtifactsPath: target.plannedArtifactsPath,
				retainedUnknownPath: retainedSidePath,
				transcriptIdentity: target.transcriptIdentity,
			};
		};
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const response = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-side-path-key",
			);
			expect(response).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { phase: "artifacts", sessionId, retainedArtifactsUnknownPath: retainedSidePath },
				},
			});
			expect(calls).toBe(1);
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			if (!retainedSidePath) throw new Error("Expected retained side path");
			expect(await fs.readFile(path.join(retainedSidePath, ".payload"), "utf8")).toBe("payload");
			const crossKey = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: cwdAlias },
				"retained-side-path-key-b",
			);
			expect(crossKey).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { retainedArtifactsUnknownPath: retainedSidePath },
				},
			});
			expect(calls).toBe(1);
			const replay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-side-path-key",
			);
			expect(replay).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					message:
						"Saved session cleanup is pending in artifacts: retained artifact side authority remains before transcript cleanup.",
					cleanup: { retainedArtifactsUnknownPath: retainedSidePath },
				},
			});
			expect(calls).toBe(1);
			await fs.rm(retainedSidePath, { recursive: true, force: true });
			const absentPathReplay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-side-path-key",
			);
			expect(absentPathReplay).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { retainedArtifactsUnknownPath: retainedSidePath },
				},
			});
			expect(calls).toBe(1);
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			const rows = (await fs.readFile(path.join(dir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as { identity: string; intendedSessionId?: string; response?: unknown });
			const pendingIdentity = rows.findLast(
				row => row.intendedSessionId === sessionId && JSON.stringify(row.response).includes('"cleanup_pending"'),
			)?.identity;
			if (!pendingIdentity) throw new Error("Expected durable pending cleanup identity");
			const corruptResponse = JSON.parse(JSON.stringify(absentPathReplay)) as {
				ok: false;
				error: { cleanup: Record<string, unknown> };
			};
			corruptResponse.error.cleanup.retainedArtifactsSideAuthority = "corrupt";
			corruptResponse.error.cleanup.artifactsRemoved = true;
			await broker.ledger.transition(pendingIdentity, "effect_started", { response: corruptResponse });
			const corruptReplay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-side-path-key",
			);
			expect(corruptReplay).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			const fencedAfterUncertainty = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-side-path-key-c",
			);
			expect(fencedAfterUncertainty).toMatchObject({
				ok: false,
				error: {
					code: "terminal_uncertain",
					message: "Prior cleanup authority for this session is corrupt or incomplete.",
				},
			});
			expect(calls).toBe(1);
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses an out-of-plan root-only artifact quarantine across replay", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "foreign-root-only-artifacts";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const foreignRoot = path.join(path.dirname(sessionPath), ".foreign-empty-artifacts");
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let calls = 0;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(artifactsDir);
		await fs.writeFile(path.join(artifactsDir, ".artifact.txt"), "artifact");
		await fs.mkdir(foreignRoot);
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (calls === 2) throw new SessionDeleteVerificationError("artifacts", "retained identity changed");
			const stat = await fs.lstat(foreignRoot, { bigint: true });
			const tree = native.snapshotDirectoryTree(foreignRoot);
			if (!tree.ok || !tree.snapshot) throw new Error("Expected foreign root tree snapshot");
			return {
				kind: "cleanup_pending",
				phase: "artifacts",
				error: new Error("foreign empty quarantine"),
				artifactsIdentity: {
					dev: stat.dev,
					ino: stat.ino,
					nlink: stat.nlink,
					size: Number(stat.size),
					mtimeNs: stat.mtimeNs,
					sha256: "",
				},
				artifactsTree: tree.snapshot,
				detachedArtifactsPath: foreignRoot,
				transcriptIdentity: target.transcriptIdentity,
			};
		};
		try {
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: 999_999_999,
			});
			const first = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"foreign-root-only-key",
			);
			expect(first).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			const retried = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"foreign-root-only-key",
			);
			expect(retried).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			expect(calls).toBe(2);
			const crossKey = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"foreign-root-only-key-b",
			);
			expect(crossKey).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "artifacts", sessionId } },
			});
			expect(calls).toBe(2);
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
			expect(await fs.readFile(path.join(artifactsDir, ".artifact.txt"), "utf8")).toBe("artifact");
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("preserves typed verified-delete partial-cleanup evidence", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const sessionId = "pending-delete";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let detachedArtifactsPath: string | undefined;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			detachedArtifactsPath = target.plannedArtifactsPath;
			if (!detachedArtifactsPath) throw new Error("Missing planned artifact path");
			return {
				kind: "cleanup_pending" as const,
				phase: "artifacts" as const,
				error: new Error("artifact cleanup denied"),
				artifactsIdentity: { dev: 7n, ino: 8n, nlink: 1n, size: 9, mtimeNs: 10n, sha256: "a".repeat(64) },
				artifactsTree: { rootDev: "7", rootIno: "8", entries: [] },
				detachedArtifactsPath,
				transcriptIdentity: { dev: 5n, ino: 6n, nlink: 1n, size: 7, mtimeNs: 8n, sha256: "b".repeat(64) },
			};
		};
		try {
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"pending-delete-key",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					message: "Saved session cleanup is pending in artifacts: artifact cleanup denied",
					cleanup: {
						phase: "artifacts",
						sessionId,
						cwd,
						sessionsRoot: path.join(dir, "sessions"),
						transcriptPath: sessionPath,
						metadataRoot: path.join(cwd, ".gjc", "state"),
						artifactsIdentity: { dev: "7", ino: "8", nlink: "1", size: 9, mtimeNs: "10", sha256: "a".repeat(64) },
						transcriptIdentity: { dev: "5", ino: "6", nlink: "1", size: 7, mtimeNs: "8", sha256: "b".repeat(64) },
						detachedArtifactsPath,
					},
				},
			});
			if (!pending.ok) {
				expect(pending.error.cleanup?.plannedArtifactsPath).toMatch(/\.gjc-delete-[\w-]+-artifacts$/);
				expect(pending.error.cleanup?.plannedTranscriptPath).toMatch(/\.gjc-delete-[\w-]+-transcript$/);
			}
			const retried = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"pending-delete-key",
			);
			expect(retried).toMatchObject({ ok: false, error: { code: "cleanup_pending" } });
			if (!pending.ok && !retried.ok) {
				expect(retried.error.cleanup?.plannedArtifactsPath).not.toBe(pending.error.cleanup?.plannedArtifactsPath);
				expect(retried.error.cleanup?.detachedArtifactsPath).toBe(retried.error.cleanup?.plannedArtifactsPath);
			}
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("replays transcript cleanup after artifact completion without reattaching completed artifact authority", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "artifacts-removed-replay";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const artifactsDir = sessionPath.slice(0, -6);
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		const transcriptIdentity = { dev: 5n, ino: 6n, nlink: 1n, size: 7, mtimeNs: 8n, sha256: "b".repeat(64) };
		const deleteTargets: VerifiedSessionDeleteTarget[] = [];
		let calls = 0;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd: cwd, worktreeRoot: null, stateRoot },
			endpointGeneration: 1,
			pid: 999_999_999,
		});
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			deleteTargets.push(target);
			calls++;
			if (calls === 1) return { kind: "artifacts_removed", phase: "artifacts", transcriptIdentity };
			if (calls === 2)
				return {
					kind: "cleanup_pending",
					phase: "transcript",
					error: new Error("transcript cleanup deferred"),
					transcriptIdentity,
				};
			return { kind: "deleted" };
		};
		try {
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"artifacts-removed-replay-key",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { artifactsRemoved: true, phase: "transcript" },
				},
			});
			await fs.unlink(sessionPath);
			await fs.mkdir(artifactsDir);
			await fs.writeFile(path.join(artifactsDir, ".reappeared"), "payload");
			const blocked = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"artifacts-removed-replay-key",
			);
			expect(blocked).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { artifactsRemoved: true, phase: "transcript" } },
			});
			expect(broker.index.listSessions().sessions.some(session => session.sessionId === sessionId)).toBe(true);
			expect(await fs.readFile(path.join(artifactsDir, ".reappeared"), "utf8")).toBe("payload");
			await fs.rm(artifactsDir, { recursive: true, force: true });
			const replayed = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"artifacts-removed-replay-key",
			);
			expect(replayed).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "transcript" } },
			});
			expect(broker.index.listSessions().sessions.some(session => session.sessionId === sessionId)).toBe(true);
			expect(deleteTargets).toHaveLength(2);
			expect(deleteTargets[1]).toMatchObject({ artifactsRemoved: true });
			expect(deleteTargets[1]?.expectedArtifactsIdentity).toBeUndefined();
			expect(deleteTargets[1]?.expectedArtifactsTree).toBeUndefined();
			expect(deleteTargets[1]?.detachedArtifactsPath).toBeUndefined();
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps retained transcript side authority pending across same-key and cross-key replay", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const sessionId = "retained-transcript-side";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const retainedSidePath = path.join(path.dirname(sessionPath), ".gjc-transcript-retained-unknown");
		const retainedHardlinkPath = path.join(
			path.dirname(sessionPath),
			".retained-hardlink-nested",
			"deeper",
			"link.jsonl",
		);
		const transcriptParentAlias = path.join(dir, "transcript-parent-alias");
		const aliasedSessionPath = path.join(transcriptParentAlias, path.basename(sessionPath));
		const broker = new Broker({ agentDir: dir });
		const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let calls = 0;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(path.dirname(retainedHardlinkPath), { recursive: true });
		if (process.platform !== "win32") await fs.symlink(path.dirname(sessionPath), transcriptParentAlias, "dir");
		await broker.start();
		FileSessionStorage.prototype.deleteSessionVerified = async target => {
			calls++;
			if (calls === 1)
				return { kind: "artifacts_removed", phase: "artifacts", transcriptIdentity: target.transcriptIdentity };
			if (!syncFs.existsSync(retainedHardlinkPath)) syncFs.linkSync(target.transcriptPath, retainedHardlinkPath);
			await fs.unlink(target.transcriptPath);
			await fs.mkdir(retainedSidePath);
			await fs.writeFile(path.join(retainedSidePath, ".payload"), "payload");
			return {
				kind: "cleanup_pending",
				phase: "transcript",
				error: new Error("retained transcript side authority"),
				transcriptIdentity: target.transcriptIdentity,
				detachedTranscriptPath: target.plannedTranscriptPath,
				retainedUnknownPath: retainedSidePath,
			};
		};
		try {
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-transcript-side-key",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { phase: "transcript", retainedTranscriptUnknownPath: retainedSidePath },
				},
			});
			expect(calls).toBe(2);
			if (process.platform !== "win32") {
				const aliasReplay = await broker.handleRequest(
					"session.delete",
					{ sessionId, sessionPath: aliasedSessionPath, cwd },
					"retained-transcript-side-key",
				);
				expect(aliasReplay).toMatchObject({
					ok: false,
					error: { code: "cleanup_pending", cleanup: { retainedTranscriptUnknownPath: retainedSidePath } },
				});
				expect(calls).toBe(2);
			}
			const reconnectReplay = await broker.handleRequest(
				"session.delete",
				{ sessionId },
				"retained-transcript-side-key",
			);
			expect(reconnectReplay).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { retainedTranscriptUnknownPath: retainedSidePath } },
			});
			expect(calls).toBe(2);
			const replay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-transcript-side-key",
			);
			expect(replay).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { retainedTranscriptUnknownPath: retainedSidePath } },
			});
			expect(calls).toBe(2);
			const transcriptParent = path.dirname(sessionPath);
			const renamedTranscriptParent = `${transcriptParent}.renamed`;
			await fs.rename(transcriptParent, renamedTranscriptParent);
			// The replacement must still pass managed-scope security (#6339) so replay reaches receipt validation.
			await fs.mkdir(transcriptParent, { mode: 0o700 });
			const replacedParentReplay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-transcript-side-key",
			);
			expect(replacedParentReplay).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "transcript" } },
			});
			expect(calls).toBe(2);
			await fs.rm(transcriptParent, { recursive: true, force: true });
			await fs.rename(renamedTranscriptParent, transcriptParent);
			expect(await fs.readFile(path.join(retainedSidePath, ".payload"), "utf8")).toBe("payload");
			await fs.rm(retainedSidePath, { recursive: true, force: true });
			const importedReplay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-transcript-side-key-b",
			);
			expect(importedReplay).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { retainedTranscriptUnknownPath: retainedSidePath } },
			});
			const nestedHardlinkReplay = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"retained-transcript-side-key-b",
			);
			expect(nestedHardlinkReplay).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "transcript" } },
			});
			expect(calls).toBe(2);
			await fs.rm(path.join(path.dirname(sessionPath), ".retained-hardlink-nested"), {
				recursive: true,
				force: true,
			});
			expect(
				await broker.handleRequest(
					"session.delete",
					{ sessionId, sessionPath, cwd },
					"retained-transcript-side-key-b",
				),
			).toMatchObject({ ok: false, error: { code: "cleanup_pending", cleanup: { phase: "transcript" } } });
			expect(calls).toBe(2);
		} finally {
			FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("retries cleanup pending after restart, then reopens and exactly replays successful metadata cleanup", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "metadata-cleanup-pending";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
		let broker = new Broker({ agentDir: dir });
		const originalUnlink = native.exactUnlink;
		let detachedQ1: string | undefined;
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(
			markerPath,
			JSON.stringify({ pid: 2_147_483_647, effectMarker: "metadata", incarnation: "test" }),
		);
		await broker.start();
		const metadataUnlink: typeof native.exactUnlink = (pathname, identity) => {
			if (pathname === markerPath) {
				detachedQ1 = path.join(path.dirname(markerPath), identity.quarantineName!);
				syncFs.renameSync(markerPath, detachedQ1);
				return { ok: false, code: "io_error", detachedPath: detachedQ1 };
			}
			return originalUnlink(pathname, identity);
		};
		try {
			const deleteInput = { sessionId, sessionPath, cwd };
			const pending = await settleRetainedTranscriptForTest(
				broker,
				deleteInput,
				"metadata-cleanup-pending-key",
				await broker.handleRequest("session.delete", deleteInput, "metadata-cleanup-pending-key"),
				metadataUnlink,
			);
			expect(structuredClone(pending)).toMatchObject({ ok: true, result: { sessionId } });
			expect(await fs.stat(markerPath).catch(() => undefined)).toBeUndefined();
			vi.restoreAllMocks();
			await broker.stop();
			broker = new Broker({ agentDir: dir });
			await broker.start();
			expect(
				await broker.handleRequest(
					"session.delete",
					{ sessionId, sessionPath, cwd },
					"metadata-cleanup-pending-key",
				),
			).toMatchObject({ ok: true, result: { sessionId } });
		} finally {
			vi.restoreAllMocks();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("advances typed retained cleanup authority to completion and exactly replays it", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "retained-authority";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
		const broker = new Broker({ agentDir: dir });
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await fs.mkdir(path.dirname(markerPath), { recursive: true });
		await fs.writeFile(
			markerPath,
			JSON.stringify({ pid: 2_147_483_647, effectMarker: "metadata", incarnation: "test" }),
		);
		await broker.start();
		try {
			const deleteInput = { sessionId, sessionPath, cwd };
			const response = await settleRetainedTranscriptForTest(
				broker,
				deleteInput,
				"retained-authority-key",
				await broker.handleRequest("session.delete", deleteInput, "retained-authority-key"),
			);
			expect(response).toMatchObject({ ok: true, result: { sessionId } });
			// Canonical objects are durably absent.
			expect(await fs.stat(sessionPath).catch(() => undefined)).toBeUndefined();
			expect(await fs.stat(markerPath).catch(() => undefined)).toBeUndefined();
			// Operator-reconciled transcript aliases are gone; metadata retains only its
			// separately authorized lifecycle quarantine evidence.
			for (const entry of await fs.readdir(path.dirname(sessionPath))) {
				if (!entry.endsWith("-transcript")) continue;
				const candidate = path.join(path.dirname(sessionPath), entry);
				const stat = await fs.lstat(candidate);
				if (!stat.isFile() || stat.size !== 0 || stat.nlink !== 1)
					throw new Error("Retained transcript alias is not a verified empty placeholder");
				await fs.unlink(candidate);
			}
			const sessionEntries = await fs.readdir(path.dirname(sessionPath));
			const retainedTranscript = sessionEntries.filter(entry => entry.endsWith("-transcript"));
			expect(retainedTranscript).toHaveLength(0);
			const sdkEntries = await fs.readdir(path.dirname(markerPath));
			const retainedMetadata = sdkEntries.filter(entry => entry.endsWith(".lifecycle.json"));
			expect(retainedMetadata).toHaveLength(1);
			expect(retainedMetadata.every(entry => entry.startsWith(".gjc-delete-"))).toBe(true);
			// The typed retained authority is durable in the broker ledger.
			const ledgerRows = (await fs.readFile(path.join(dir, "sdk", "lifecycle-ledger.jsonl"), "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>);
			expect(
				ledgerRows.some(
					row => row.state === "effect_started" && JSON.stringify(row.response).includes('"cleanup_pending"'),
				),
			).toBe(true);
			// The terminal response replays exactly.
			expect(
				await broker.handleRequest("session.delete", { sessionId, sessionPath, cwd }, "retained-authority-key"),
			).toEqual(response);
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses retained cleanup evidence outside the authorized quarantine plan", async () => {
		const dir = await temp();
		const cwd = path.join(dir, "workspace");
		const sessionId = "forged-retained-authority";
		const sessionPath = await managedSessionPath(dir, cwd, sessionId);
		const broker = new Broker({ agentDir: dir });
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, `${JSON.stringify({ type: "session", id: sessionId, cwd })}\n`);
		await broker.start();
		const originalUnlink = native.exactUnlink;
		const forged = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === sessionPath) {
				return {
					ok: false,
					code: "cleanup_pending",
					detachedPath: path.join(path.dirname(sessionPath), ".gjc-delete-forged-transcript"),
				};
			}
			return originalUnlink(pathname, identity);
		});
		try {
			const response = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd },
				"forged-retained-authority-key",
			);
			expect(response).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { phase: "transcript" } },
			});
			expect(await fs.readFile(sessionPath, "utf8")).toContain(sessionId);
		} finally {
			forged.mockRestore();
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects confirmed force drop and routes only terminal abort with the indexed private capability", async () => {
		const dir = await temp();
		const stateRoot = path.join(dir, ".gjc", "state");
		const sessionId = "operator-abort";
		const lifecycleRequestId = "operator-abort-capability";
		const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
		const broker = new Broker({ agentDir: dir });
		const requests: Array<Record<string, unknown>> = [];
		let fenceOnNextOpen = false;
		let hostCapabilities: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, httpServer) {
				if (httpServer.upgrade(request)) return;
				return new Response("WebSocket required", { status: 426 });
			},
			websocket: {
				open(ws) {
					if (fenceOnNextOpen) {
						fenceOnNextOpen = false;
						setPublicationObservationForTest(broker, "absent");
					}
					ws.send(JSON.stringify({ type: "hello", capabilities: hostCapabilities }));
				},
				message(ws, message) {
					const frame = JSON.parse(String(message)) as Record<string, unknown>;
					requests.push(frame);
					if (typeof frame.id === "string")
						ws.send(
							JSON.stringify({
								id: frame.id,
								ok: true,
								result: { turn: "stopped", ownedWork: "stopped" },
							}),
						);
				},
			},
		});
		await broker.start();
		try {
			await fs.mkdir(path.dirname(endpointPath), { recursive: true });
			await fs.writeFile(
				endpointPath,
				JSON.stringify({
					sessionId,
					pid: process.pid,
					url: `ws://127.0.0.1:${server.port}`,
					token: "operator-token",
				}),
			);
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
				lifecycleRequestId,
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
			});
			expect(
				await broker.handleRequest(
					"session.control",
					{ sessionId, operation: "mode.goal.operate", input: { op: "drop", force: true }, confirm: true },
					"goal-stop-key",
				),
			).toMatchObject({ ok: false, error: { code: "invalid_input" } });
			expect(requests).toEqual([]);
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: {
							mode: "terminal",
							scope: "owned",
							operator: true,
							expectedTurnId: "operator-turn",
							expectedHoldGeneration: 2,
						},
						confirm: true,
					},
					"operator-abort-key",
				),
			).toEqual({ ok: true, result: { turn: "stopped", ownedWork: "stopped" } });
			expect(requests).toHaveLength(1);
			expect(requests[0]).toMatchObject({
				type: "control_request",
				operation: "turn.abort",
				input: {
					mode: "terminal",
					scope: "owned",
					operator: true,
					expectedTurnId: "operator-turn",
					expectedHoldGeneration: 2,
					[BROKER_RUNTIME_ABORT_CAPABILITY_FIELD]: lifecycleRequestId,
				},
				confirm: true,
				idempotencyKey: "operator-abort-key",
			});
			await fs.writeFile(
				endpointPath,
				JSON.stringify({
					sessionId,
					pid: process.pid,
					url: `ws://127.0.0.1:${server.port}`,
					token: "replacement-token",
				}),
			);
			// A TUI or direct CLI host has no lifecycle request: its own registration
			// publishes the operator-abort marker, and the broker echoes exactly that.
			const directRow = await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 2,
				pid: process.pid,
				endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
			});
			expect(directRow.abortCapability).toMatch(/^[A-Za-z0-9_-]{43}$/u);
			expect(directRow.abortCapability).toBe(publishedRuntimeAbortCapability());
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: {
							mode: "terminal",
							operator: true,
							expectedTurnId: "direct-turn",
							expectedHoldGeneration: 0,
						},
						confirm: true,
					},
					"direct-abort-key",
				),
			).toEqual({ ok: true, result: { turn: "stopped", ownedWork: "stopped" } });
			expect(requests).toHaveLength(2);
			expect(requests[1]).toMatchObject({
				input: {
					mode: "terminal",
					operator: true,
					expectedTurnId: "direct-turn",
					expectedHoldGeneration: 0,
					[BROKER_RUNTIME_ABORT_CAPABILITY_FIELD]: directRow.abortCapability,
				},
				confirm: true,
				idempotencyKey: "direct-abort-key",
			});
			expect(hasBrokerRuntimeAbortCapability(requests[1]?.input)).toBe(true);
			const invalidConditionalInputs = [
				{ mode: "terminal", operator: true, expectedTurnId: "" },
				{ mode: "terminal", operator: true, expectedTurnId: "x".repeat(513) },
				{ mode: "terminal", operator: true, expectedTurnId: 42 },
				{ mode: "terminal", operator: true, expectedHoldGeneration: -1 },
				{ mode: "terminal", operator: true, expectedHoldGeneration: 1.5 },
				{ mode: "terminal", operator: true, expectedHoldGeneration: "3" },
			];
			for (const [index, input] of invalidConditionalInputs.entries()) {
				expect(
					await broker.handleRequest(
						"session.control",
						{ sessionId, operation: "turn.abort", input, confirm: true },
						`invalid-conditional-key-${index}`,
					),
				).toMatchObject({ ok: false, error: { code: "invalid_input" } });
			}
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: { mode: "terminal", operator: true },
						confirm: false,
					},
					"missing-confirm-key",
				),
			).toEqual({ ok: false, error: { code: "invalid_input", message: "session.control requires confirm:true" } });
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: { mode: "terminal", scope: "owned" },
						confirm: true,
					},
					"missing-operator-key",
				),
			).toEqual({ ok: false, error: { code: "invalid_input", message: "session.control requires operator:true" } });
			expect(requests).toHaveLength(2);
			const listed = await broker.handleRequest("session.list", {}, "direct-list-key");
			expect(listed).toMatchObject({ ok: true, result: { sessions: [{ sessionId }] } });
			expect(JSON.stringify(listed)).not.toContain(directRow.abortCapability!);

			// A still-running base-version host does not advertise token-bound terminal
			// abort support, so the Broker refuses the new field instead of forwarding it.
			const beforeUnsupported = requests.length;
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: {
							mode: "terminal",
							operator: true,
							expectedSdkRunToken: "command-late:turn-late",
						},
						confirm: true,
					},
					"unsupported-token-abort-key",
				),
			).toEqual({
				ok: false,
				error: {
					code: "operator_control_unsupported",
					message: "session host does not support token-bound terminal abort",
				},
			});
			expect(requests).toHaveLength(beforeUnsupported);

			hostCapabilities = [TERMINAL_ABORT_EXPECTED_RUN_TOKEN_CAPABILITY];
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: {
							mode: "terminal",
							operator: true,
							expectedSdkRunToken: "command-late:turn-late",
						},
						confirm: true,
					},
					"supported-token-abort-key",
				),
			).toMatchObject({ ok: true, result: { turn: "stopped" } });
			expect(requests).toHaveLength(beforeUnsupported + 1);
			expect(requests.at(-1)).toMatchObject({
				input: { expectedSdkRunToken: "command-late:turn-late" },
			});
			hostCapabilities = [];

			// A host that published neither marker (a gjc predating the operator route)
			// is refused before the endpoint is opened, with a code distinct from a
			// stale endpoint because retrying cannot succeed.
			const previousLifecycleRequestId = process.env.GJC_LIFECYCLE_REQUEST_ID;
			process.env.GJC_LIFECYCLE_REQUEST_ID = "legacy-host-without-published-authority";
			try {
				await broker.index.append({
					type: "host_registered",
					sessionId,
					locator: { cwd: dir, worktreeRoot: null, stateRoot },
					endpointGeneration: 3,
					pid: process.pid,
					endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
				});
			} finally {
				if (previousLifecycleRequestId === undefined) delete process.env.GJC_LIFECYCLE_REQUEST_ID;
				else process.env.GJC_LIFECYCLE_REQUEST_ID = previousLifecycleRequestId;
			}
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: { mode: "terminal", operator: true },
						confirm: true,
					},
					"replacement-abort-key",
				),
			).toEqual({
				ok: false,
				error: {
					code: "operator_control_unsupported",
					message: "session host does not publish operator control authority",
				},
			});
			expect(requests).toHaveLength(beforeUnsupported + 1);

			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 4,
				pid: process.pid,
				endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
				lifecycleRequestId,
			});
			fenceOnNextOpen = true;
			expect(
				await broker.handleRequest(
					"session.control",
					{
						sessionId,
						operation: "turn.abort",
						input: { mode: "terminal", operator: true },
						confirm: true,
					},
					"stale-broker-abort-key",
				),
			).toEqual({
				ok: false,
				error: { code: "unavailable", message: "broker publication is unavailable" },
			});
			expect(requests).toHaveLength(beforeUnsupported + 1);
		} finally {
			setPublicationObservationForTest(broker, undefined);
			server.stop(true);
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("returns endpoint_stale without dispatching close after endpoint generation rotation", async () => {
		const dir = await temp();
		const stateRoot = path.join(dir, ".gjc", "state");
		const sessionId = "rotating";
		const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
		const broker = new Broker({ agentDir: dir });
		let controlRequests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, httpServer) {
				if (httpServer.upgrade(request)) return;
				return new Response("WebSocket required", { status: 426 });
			},
			websocket: {
				open(ws) {
					void (async () => {
						await fs.writeFile(
							endpointPath,
							JSON.stringify({
								sessionId,
								pid: process.pid,
								url: `ws://127.0.0.1:${server.port}`,
								token: "replacement-token",
							}),
						);
						await broker.index.append({
							type: "host_registered",
							sessionId,
							locator: { cwd: dir, worktreeRoot: null, stateRoot },
							endpointGeneration: 2,
							pid: process.pid,
							endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
						});
						ws.send(JSON.stringify({ type: "hello" }));
					})();
				},
				message(ws, message) {
					const frame = JSON.parse(String(message)) as { id?: string; type?: string };
					if (frame.type === "control_request") controlRequests++;
					if (frame.id) ws.send(JSON.stringify({ id: frame.id, ok: true }));
				},
			},
		});
		await broker.start();
		try {
			await fs.mkdir(path.dirname(endpointPath), { recursive: true });
			await fs.writeFile(
				endpointPath,
				JSON.stringify({
					sessionId,
					pid: process.pid,
					url: `ws://127.0.0.1:${server.port}`,
					token: "initial-token",
				}),
			);
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
			});
			expect(await broker.handleRequest("session.close", { sessionId }, "rotating-close")).toEqual({
				ok: false,
				error: { code: "endpoint_stale", message: "session endpoint is stale" },
			});
			expect(controlRequests).toBe(0);
		} finally {
			server.stop(true);
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("preserves a typed session-host close failure without signal fallback", async () => {
		const dir = await temp();
		const stateRoot = path.join(dir, ".gjc", "state");
		const sessionId = "flush-failure";
		const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
		const broker = new Broker({ agentDir: dir });
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, httpServer) {
				if (httpServer.upgrade(request)) return;
				return new Response("WebSocket required", { status: 426 });
			},
			websocket: {
				open(ws) {
					ws.send(JSON.stringify({ type: "hello" }));
				},
				message(ws, message) {
					const frame = JSON.parse(String(message)) as { id?: string };
					if (frame.id)
						ws.send(
							JSON.stringify({
								id: frame.id,
								ok: false,
								error: { code: "flush_failed", message: "session flush failed" },
							}),
						);
				},
			},
		});
		await broker.start();
		try {
			await fs.mkdir(path.dirname(endpointPath), { recursive: true });
			await fs.writeFile(
				endpointPath,
				JSON.stringify({
					sessionId,
					pid: process.pid,
					url: `ws://127.0.0.1:${server.port}`,
					token: "flush-token",
				}),
			);
			await broker.index.append({
				type: "host_registered",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
				lifecycleRequestId: "flush-close-capability",
			});
			await broker.index.append({
				type: "host_heartbeat",
				sessionId,
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
			});
			expect(await broker.handleRequest("session.close", { sessionId }, "flush-close")).toEqual({
				ok: false,
				error: { code: "flush_failed", message: "session flush failed" },
			});
		} finally {
			server.stop(true);
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("fixture broker lease authority", () => {
	it("mints one lease for a fresh child and never mints one from an existing owner", async () => {
		const dir = await temp();
		try {
			const started = await startFixtureBrokerWithLeaseForTest({ agentDir: dir });
			expect(typeof started.discovery.pid).toBe("number");
			await expect(startFixtureBrokerWithLeaseForTest({ agentDir: dir })).rejects.toThrow(
				"fixture_broker_lease_unavailable",
			);
			const firstClose = started.lease.close();
			const secondClose = started.lease.close();
			expect(secondClose).toBe(firstClose);
			await firstClose;
			await started.lease.close();
			expect(brokerOwnerForTest(dir)).toBeUndefined();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 15_000);

	it("rejects a fixture lease that joins discovery-mode startup without claiming its owner", async () => {
		const dir = await temp();
		try {
			const discovery = ensureBroker({ agentDir: dir });
			await expect(startFixtureBrokerWithLeaseForTest({ agentDir: dir })).rejects.toThrow(
				"fixture_broker_lease_unavailable",
			);
			await discovery;
			const owner = brokerOwnerForTest(dir);
			expect(owner).toBeDefined();
			await owner?.stop();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 15_000);

	it("rejects a concurrent second fixture lease and keeps independent roots isolated", async () => {
		const leftDir = await temp();
		const rightDir = await temp();
		try {
			const leftStart = startFixtureBrokerWithLeaseForTest({ agentDir: leftDir });
			await expect(startFixtureBrokerWithLeaseForTest({ agentDir: leftDir })).rejects.toThrow(
				"fixture_broker_lease_unavailable",
			);
			const [left, right] = await Promise.all([
				leftStart,
				startFixtureBrokerWithLeaseForTest({ agentDir: rightDir }),
			]);
			await left.lease.close();
			expect(await readBrokerDiscovery(rightDir)).toMatchObject({
				pid: right.discovery.pid,
				incarnation: right.discovery.incarnation,
			});
			expect(brokerOwnerForTest(rightDir)).toBeDefined();
			await right.lease.close();
		} finally {
			await brokerOwnerForTest(leftDir)?.stop();
			await brokerOwnerForTest(rightDir)?.stop();
			await fs.rm(leftDir, { recursive: true, force: true });
			await fs.rm(rightDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("rejects external discovery without changing its broker", async () => {
		const dir = await temp();
		const broker = new Broker({ agentDir: dir });
		await broker.start();
		try {
			await expect(startFixtureBrokerWithLeaseForTest({ agentDir: dir })).rejects.toThrow(
				"fixture_broker_lease_unavailable",
			);
			expect((await readBrokerDiscovery(dir))?.pid).toBe(process.pid);
		} finally {
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
