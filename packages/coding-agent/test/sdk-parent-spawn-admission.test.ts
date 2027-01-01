import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@gajae-code/ai/core";
import { getAgentDbPath } from "@gajae-code/utils";
import { AsyncJobManager } from "../src/async/job-manager";
import {
	DependencyPreparationTimeoutError,
	ensureLaunchWorktree,
	type GjcLaunchWorktreePlan,
	planLaunchWorktree,
	releasePreparedWorktreeBackup,
} from "../src/gjc-runtime/launch-worktree";
import { reserveLaunchWorktree } from "../src/gjc-runtime/launch-worktree-reservation";
import { Broker, type SpawnQ26Reconciliation, type SpawnRegistrationRequest } from "../src/sdk/broker/broker";
import { deriveIdempotencyIdentity, getBrokerIdentityKey } from "../src/sdk/broker/identity";
import {
	prepareBrokerLaunchWorktree,
	readSessionLifecycleLaunchRequest,
	setEnsureLaunchWorktreeForTest,
	setEnsureReusableNodeModulesForTest,
} from "../src/sdk/broker/lifecycle";
import { createParentCapabilityGrant, type ParentCapabilityChallenge } from "../src/sdk/broker/parent-capability";
import type { BrokerConnectionIdentity, ParentConnectionLease } from "../src/sdk/broker/parent-connections";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import type { IndexedSession } from "../src/sdk/broker/session-index";
import {
	HOSTED_CHILDREN_MAX_DEPTH,
	HOSTED_CHILDREN_PER_ROOT,
	SpawnAuthorityStore,
	type SpawnLaunchRecovery,
} from "../src/sdk/broker/spawn-authority";
import { DARWIN_SPAWN_SUBSTRATE_REQUIREMENT } from "../src/sdk/broker/spawn-substrate";
import { SdkClient, SdkClientError } from "../src/sdk/client/client";
import { SessionSdkHost } from "../src/sdk/host/host";
import type { SessionSdkTransport } from "../src/sdk/host/session-runtime";
import type { SdkFrame } from "../src/sdk/host/types";
import { createSdkWebSocketTransport } from "../src/sdk/host/websocket-transport";
import {
	credentialStoreFingerprint,
	hostedChildToolAllowlist,
	INHERITED_CONTEXT_INSTALL_V2,
	INHERITED_PROJECT_PLUGIN_POLICY,
	type InheritedContext,
	InheritedContextGate,
	type InheritedContextV2,
} from "../src/sdk/inherited-context";
import { PersistentParentBrokerConnection } from "../src/sdk/lifecycle/parent-connection";
import { SessionRouter } from "../src/sdk/router/session-router";
import { RouterSubsessionParentAuthority } from "../src/sdk/router/subsession-child";
import { getSecureLocalAuthority } from "../src/sdk/secure-local-authority";
import { createSubsessionService } from "../src/sdk/subsession-bootstrap";
import { isSpawnRelationV1, type SpawnRelationV1 } from "../src/sdk/subsession-relation";
import { SubsessionService } from "../src/sdk/subsession-service";
import { SessionManager } from "../src/session/session-manager";
import { SubsessionTool } from "../src/tools/subsession";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temporary = trackTempDirs();

async function fixture(
	mode: "supported" | "unsupported" | "legacy-v1" | "legacy-v2" | "legacy-verifier" | "missing" = "supported",
	persistent: boolean | "bootstrap" = false,
	existingRoot?: string,
	recoveredChildAlive = false,
	gitRepo = false,
	recovery: SpawnLaunchRecovery = { kind: "uncertain" },
	initialBeforeClose?: () => Promise<void>,
) {
	const root = existingRoot ?? (await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-admission-")));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd, { recursive: true });
	if (gitRepo) {
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.invalid",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.invalid",
				},
			});
			if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
			return result.stdout.toString();
		};
		git("init", "-q", "-b", "main");
		await Bun.write(path.join(cwd, ".gitignore"), "/.worktrees/\n");
		await Bun.write(path.join(cwd, "README.md"), "fixture\n");
		git("add", ".gitignore", "README.md");
		git("commit", "-q", "-m", "init");
	}
	const auth = await AuthStorage.create(getAgentDbPath(root));
	await auth.set("fixture", { type: "api_key", key: "persisted-fixture-key" });
	await Bun.write(
		path.join(root, "models.yml"),
		"providers:\n  fixture:\n    baseUrl: http://127.0.0.1:1/v1\n    credential: store\n    api: openai-completions\n    models:\n      - id: child\n        name: Child\n        contextWindow: 32768\n        maxTokens: 4096\n",
	);
	const incarnation = processIncarnation(process.pid)!;
	const context: InheritedContextV2 = {
		version: 2,
		agentDir: root,
		auth: "persisted",
		authStore: credentialStoreFingerprint("test-store"),
		credentialRowId: 1,
		enableMcpAutoload: true,
		modelId: "fixture/child",
		tools: ["read", "write", "bash"],
		mcpTools: {},
		readOnly: false,
		plan: false,
		processExecution: true,
	};
	let contextDenied = false;
	const grant = await createParentCapabilityGrant(
		"parent-session",
		cwd,
		() => true,
		() => {
			if (contextDenied) throw new Error("private-runtime-key-do-not-disclose");
			auth.assertPersistedCredentialContext("fixture");
			return context;
		},
	);
	let challenge: (frame: ParentCapabilityChallenge) => Promise<void> = async () => {};
	const hosts: SessionSdkHost[] = [];
	const transports: SessionSdkTransport[] = [];
	const observed: SdkFrame[] = [];
	const clients: SdkClient[] = [];
	const rows: IndexedSession[] = [];
	let childGate: InheritedContextGate | undefined;
	let childUrl: string | undefined;
	let childId: string | undefined;
	let installFrame: SdkFrame | undefined;
	let beforeInstall: (() => void) | undefined;
	let launchCount = 0;
	let seedCount = 0;
	let closeCount = 0;
	let substrateUnavailable = false;
	let childAlive = recoveredChildAlive;
	let recoverLaunchResult: SpawnLaunchRecovery = recovery;
	let recoverLaunchLocator: { childSessionId: string; cwd: string } | undefined;
	let rejectSeed = false;
	let launchCleanupUnproven = false;
	let closeReleases = true;
	let beforeClose: (() => Promise<void>) | undefined = initialBeforeClose;
	let beforeVerify: (() => Promise<void>) | undefined;
	let activeSeedToken: string | undefined;
	let beforeSeedResult: (() => Promise<void>) | undefined;
	let seedUncertain = false;
	let routerResult: SpawnQ26Reconciliation | undefined;
	const seedAborts: string[] = [];
	const seedAborted = Promise.withResolvers<void>();
	let launchEnvironment: Record<string, string> = {};
	let launchRequestCwd: string | undefined;
	const seedAttempts: SdkFrame[] = [];
	const preInstallResponses: unknown[] = [];

	async function host(sessionId: string, stateRoot: string, gate?: InheritedContextGate, sessionCwd = cwd) {
		const transport = await createSdkWebSocketTransport({ sessionId, stateRoot, token: "private-endpoint-token" });
		transports.push(transport);
		const sdkHost = new SessionSdkHost({
			sessionId,
			stateRoot,
			token: "private-endpoint-token",
			inheritedContext: gate,
			abortInheritedSeed: token => {
				seedAborts.push(token);
				seedAborted.resolve();
				if (token !== activeSeedToken) return false;
				activeSeedToken = undefined;
				return true;
			},
			onFrame(handler) {
				return transport.onFrame((connection, frame) => {
					if (frame.type === "inherited_context_install") {
						installFrame = frame;
						beforeInstall?.();
						if (mode === "missing") return;
					}
					handler(connection, frame);
				});
			},
			sendFrame: async (connection, frame) =>
				(await transport.sendFrame(connection, frame)) === "dropped" ? "dropped" : "written",
			onFrameAdmission: (_connection, frame) => {
				observed.push(frame);
				return undefined;
			},
			onRequest: (_kind, _connection, frame) => observed.push(frame),
			onFrameAdmitted: (_connection, frame) => observed.push(frame),
			parentCapabilityVerify: async frame => {
				await challenge(frame);
				return grant.verify(frame);
			},
			// This fixture's broker advertises the current inherited-context version
			// through the parent handshake; production wires the transport map here.
			connectionCapabilities: () =>
				new Set(
					mode === "legacy-verifier"
						? [INHERITED_CONTEXT_INSTALL_V2]
						: [INHERITED_CONTEXT_INSTALL_V2, INHERITED_PROJECT_PLUGIN_POLICY],
				),
			query: async (_connection, frame) => {
				if (frame.query === "turn.result") return { id: frame.id, ok: true, result: routerResult };
				return {
					id: frame.id,
					ok: true,
					page: {
						items: [
							{ id: "one", text: "first" },
							{ id: "two", text: "second" },
						],
						complete: true,
					},
				};
			},
			control: async (_connection, frame) => {
				seedAttempts.push(frame);
				if (frame.operation === "turn.prompt") {
					const input = frame.input as { clientRef: string };
					routerResult = {
						status: "in_flight",
						clientRef: input.clientRef,
						commandId: "router-command",
						turnId: "router-turn",
					};
					activeSeedToken = "router-command:router-turn";
					return { id: frame.id, ok: true, result: { accepted: true, ...routerResult } };
				}
				return { id: frame.id, ok: true, result: { accepted: true } };
			},
		});
		hosts.push(sdkHost);
		await sdkHost.start();
		const endpoint = await transport.start();
		const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
		const stat = await fs.stat(endpointPath);
		rows.push({
			sessionId,
			locator: { cwd: sessionCwd, stateRoot, worktreeRoot: sessionCwd === cwd ? null : sessionCwd },
			endpointGeneration: 1,
			pid: process.pid,
			processIncarnation: incarnation,
			endpointMtimeMs: stat.mtimeMs,
			endpointFileId: `${stat.dev}:${stat.ino}`,
			live: true,
			terminal: false,
			indexSeq: rows.length + 1,
			identityProvenance: "composite",
			ambiguous: false,
		});
		return endpoint.url;
	}
	await host("parent-session", path.join(root, "parent-state"));
	const broker = new Broker({
		agentDir: root,
		spawnSubstrateProvider: {
			availability: () =>
				substrateUnavailable
					? { ok: false, code: "substrate_unavailable", message: DARWIN_SPAWN_SUBSTRATE_REQUIREMENT }
					: { ok: true },
			async launch(input) {
				launchCount++;
				launchEnvironment = { ...input.inheritedEnv, ...input.env };
				if (launchCleanupUnproven)
					return {
						ok: false,
						code: "substrate_proof_failed",
						message: "tmux substrate cleanup could not be verified",
						cleanupUnproven: true,
					};
				const request = readSessionLifecycleLaunchRequest(input.env!.GJC_SDK_LIFECYCLE_REQUEST!);
				childId = request.sessionId;
				launchRequestCwd = request.cwd;
				childGate = new InheritedContextGate(
					await getSecureLocalAuthority(root),
					request.inheritedContext!,
					root,
					request.modelId!,
				);
				childGate.bindCredentialStore("test-store");
				childUrl = await host(request.sessionId, request.stateRoot, childGate, request.cwd);
				if (mode === "unsupported" || mode === "legacy-v1" || mode === "legacy-v2") {
					// An actual old-host hello: no request is accepted or answered by this endpoint.
					const capabilities =
						mode === "legacy-v2"
							? [INHERITED_CONTEXT_INSTALL_V2]
							: mode === "legacy-v1"
								? ["inherited_context_install_v1"]
								: [];
					const old = Bun.serve({
						hostname: "127.0.0.1",
						port: 0,
						fetch(req, server) {
							if (server.upgrade(req)) return;
							return new Response(null, { status: 400 });
						},
						websocket: {
							open(socket) {
								socket.send(JSON.stringify({ type: "hello", capabilities }));
							},
							message() {
								throw new Error("Unsupported host must receive no context frame");
							},
						},
					});
					oldServers.push(old);
					const file = path.join(request.stateRoot, "sdk", `${request.sessionId}.json`);
					const data = await Bun.file(file).json();
					await Bun.write(file, JSON.stringify({ ...data, url: `ws://127.0.0.1:${old.port}` }));
					const stat = await fs.stat(file);
					Object.assign(rows.at(-1)!, {
						endpointMtimeMs: stat.mtimeMs,
						endpointFileId: `${stat.dev}:${stat.ino}`,
					});
				}
				const client = await SdkClient.connect(childUrl, "private-endpoint-token", { reconnectAttempts: 0 });
				clients.push(client);
				for (const operation of ["turn.prompt", "turn.steer", "turn.abort", "btw.ask"]) {
					try {
						await client.request({ type: "control_request", operation, input: { text: "pre-install seed" } });
					} catch (error) {
						preInstallResponses.push(error);
					}
				}
				childAlive = true;
				return {
					ok: true,
					proof: {
						substrateKind: "headless",
						providerIdentity: "fixture-parent-child",
						pid: process.pid,
						processIncarnation: incarnation,
					},
				};
			},
			verify: async () => {
				await beforeVerify?.();
				return childAlive ? "verified" : "gone";
			},
			resolveLifecycleOwner: async () => ({ ok: true, owner: { pid: process.pid, incarnation } }),
			close: async () => {
				closeCount++;
				await beforeClose?.();
				if (closeReleases) childAlive = false;
				return { ok: true };
			},
			recoverLaunch: async locator => {
				recoverLaunchLocator = locator;
				return recoverLaunchResult;
			},
		},
		spawnPromptLayer: {
			close: async () => "unavailable",
			awaitRegistration: async (input: SpawnRegistrationRequest) => ({
				ok: true,
				registration: {
					sessionId: input.childId,
					lifecycleRequestId: input.effectMarker,
					endpointGeneration: 1,
					pid: process.pid,
					processIncarnation: incarnation,
					cwd: input.cwd,
					stateRoot: input.stateRoot,
				},
			}),
			dispatch: async () => {
				childGate!.assertTurn();
				seedCount++;
				activeSeedToken = "seed-command:seed-turn";
				await beforeSeedResult?.();
				if (rejectSeed) return { kind: "pre_send_rejected" };
				if (seedUncertain) return { kind: "uncertain" };
				return { kind: "accepted", commandId: "seed-command", turnId: "seed-turn", acceptedAt: Date.now() };
			},
			reconcile: async input =>
				routerResult ?? {
					status: seedUncertain ? "in_flight" : "terminal_ok",
					clientRef: input.clientRef,
					commandId: "seed-command",
					turnId: "seed-turn",
				},
		},
	});
	const oldServers: Bun.Server<undefined>[] = [];
	await broker.start();
	const refresh = spyOn(broker.index, "refresh").mockResolvedValue(undefined);
	const list = spyOn(broker.index, "listSessionIdentities").mockImplementation(() => rows);
	let enrolled: { connection: BrokerConnectionIdentity; lease: ParentConnectionLease } | undefined;
	const originalEnroll = broker.parentConnections.enroll.bind(broker.parentConnections);
	const enrollment = spyOn(broker.parentConnections, "enroll").mockImplementation(
		async (connection, input, verify) => {
			const lease = await originalEnroll(connection, input, verify);
			enrolled = { connection: connection!, lease };
			return lease;
		},
	);
	async function client() {
		const value = await SdkClient.connect(broker.discovery!.url, broker.discovery!.token, { reconnectAttempts: 0 });
		clients.push(value);
		return value;
	}
	const owner = await client();
	const parentConnection = new PersistentParentBrokerConnection(root, "parent-session", cwd, grant);
	if (persistent === true) await parentConnection.connect();
	else if (!persistent)
		await owner.global("subsession.enroll", {
			ownerSessionId: "parent-session",
			cwd,
			epoch: grant.epoch,
			capability: grant.capability,
		});
	const listSessions = spyOn(broker.index, "listSessions").mockImplementation(() => ({
		indexSeq: rows.length,
		sessions: rows,
		warnings: [],
	}));
	const router = new SessionRouter({
		agentDir: root,
		attachFilter: id => id !== "parent-session",
		deps: { createIndex: () => broker.index },
	});
	if (persistent === true) await router.start();
	return {
		grant,
		root,
		cwd,
		broker,
		owner,
		parentConnection,
		router,
		context,
		client,
		observed,
		rows,
		preInstallResponses,
		seedAttempts,
		seedAborts,
		seedAborted: seedAborted.promise,
		setRouterResult(value: SpawnQ26Reconciliation) {
			routerResult = value;
		},
		setRecoverLaunchResult(value: SpawnLaunchRecovery) {
			recoverLaunchResult = value;
		},
		get recoverLocator() {
			return recoverLaunchLocator;
		},
		setSeedUncertain() {
			seedUncertain = true;
		},
		rejectSeed() {
			rejectSeed = true;
		},
		setCloseReleases(value: boolean) {
			closeReleases = value;
		},
		setLaunchCleanupUnproven(value: boolean) {
			launchCleanupUnproven = value;
		},
		setBeforeClose(value: (() => Promise<void>) | undefined) {
			beforeClose = value;
		},
		setBeforeVerify(value: (() => Promise<void>) | undefined) {
			beforeVerify = value;
		},
		setActiveSeedToken(token: string) {
			activeSeedToken = token;
		},
		setBeforeSeedResult(value: () => Promise<void>) {
			beforeSeedResult = value;
		},
		get lease() {
			return enrolled!.lease;
		},
		get connection() {
			return enrolled!.connection;
		},
		get gate() {
			return childGate!;
		},
		get frame() {
			return installFrame;
		},
		get environment() {
			return launchEnvironment;
		},
		get requestCwd() {
			return launchRequestCwd;
		},
		get counts() {
			return { launches: launchCount, seeds: seedCount, closes: closeCount };
		},
		setContextDenied() {
			contextDenied = true;
		},
		setChallenge(value: typeof challenge) {
			challenge = value;
		},
		setRuntimeKey() {
			auth.setRuntimeApiKey("fixture", "runtime-only-secret");
		},
		revokeGrant() {
			grant.revoke();
		},
		setMode(value: typeof mode) {
			mode = value;
		},
		setSubstrateUnavailable(value = true) {
			substrateUnavailable = value;
		},
		setBeforeInstall(value: () => void) {
			beforeInstall = value;
		},
		async spawn(key = "owned-request") {
			return await owner.global("subsession.spawn", { task: "child task", cwd }, { idempotencyKey: key });
		},
		async store() {
			const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
			await store.open();
			return {
				listAuthorities: () =>
					store.claims().flatMap(claim => {
						const authority = store.authority(claim.lifecycleIdentity);
						return authority ? [authority] : [];
					}),
				claims: () => store.claims(),
			};
		},
		async childClient() {
			const client = await SdkClient.connect(childUrl!, "private-endpoint-token", { reconnectAttempts: 0 });
			clients.push(client);
			return client;
		},
		get childId() {
			return childId!;
		},
		async dispose() {
			await router.stop();
			await parentConnection.close();
			await Promise.all(clients.map(client => client.close()));
			await broker.stop();
			await Promise.all(hosts.map(host => host.stop()));
			await Promise.all(transports.map(transport => transport.stop()));
			for (const server of oldServers) server.stop(true);
			refresh.mockRestore();
			list.mockRestore();
			listSessions.mockRestore();
			enrollment.mockRestore();
			grant.revoke();
			auth.close();
		},
	};
}

async function createGitWorkspace(root: string) {
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd, { recursive: true });
	const run = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.invalid",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.invalid",
			},
		});
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
		return result.stdout.toString();
	};
	run("init", "-q", "-b", "main");
	await Bun.write(path.join(cwd, ".gitignore"), "/.worktrees/\n");
	await Bun.write(path.join(cwd, "README.md"), "fixture\n");
	run("add", ".gitignore", "README.md");
	run("commit", "-q", "-m", "init");
	return { cwd, run };
}

async function seedUnprovedWorktreeClaim(
	root: string,
	cwd: string,
	name: string,
	prepare: (plan: GjcLaunchWorktreePlan) => void | Promise<void> = plan => {
		ensureLaunchWorktree(plan);
	},
) {
	const planned = planLaunchWorktree(cwd, { enabled: true, detached: false, name });
	if (!planned.enabled) throw new Error("expected worktree plan");
	const ownershipProof = `${name}-ownership-proof`;
	const plan = { ...planned, ownershipProof };
	const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
	await store.open();
	const claim = await store.claimOrJoin(`${name}-claim`, "a".repeat(64), "a".repeat(64), "parent-session", {
		version: 1,
		repoRoot: path.resolve(planned.repoRoot),
		worktreePath: path.resolve(planned.worktreePath),
		detached: planned.detached,
		baseRef: planned.baseRef,
		branchName: planned.branchName!,
		existedBefore: false,
		branchExistedBefore: false,
		ownershipProof,
	});
	if (claim.kind !== "owner") throw new Error("expected worktree claim owner");
	await prepare(plan);
	await store.persistTransition(`${name}-claim`, {
		claimId: claim.claim.claimId,
		from: "prepared",
		to: "substrate_starting",
		childId: `${name}-child`,
		launchCwd: plan.worktreePath,
	});
	return {
		plan,
		claim,
		sidecar: path.join(path.dirname(plan.worktreePath), `.gjc-owner-${path.basename(plan.worktreePath)}`),
	};
}

describe("connection-owned parent spawn admission", () => {
	it("bootstraps lazily with invocation consent, only attaching verified children until parent disposal", async () => {
		const f = await fixture("supported", "bootstrap");
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const sessionManager = SessionManager.inMemory(f.cwd);
		const id = spyOn(sessionManager, "getSessionId").mockReturnValue("parent-session");
		const options = {
			agentDir: f.root,
			cwd: f.cwd,
			sessionManager,
			grant: f.grant,
			jobs: { manager, ownerId: "main" },
			allowPersistedChildren: false,
		};
		const denied = createSubsessionService(options);
		options.allowPersistedChildren = true;
		let filter: ((id: string) => boolean) | undefined;
		const service = createSubsessionService(options, config => {
			expect(config.subsessionRouter).toBe(true);
			filter = config.attachFilter;
			return new SessionRouter({ ...config, deps: { createIndex: () => f.broker.index } });
		});
		try {
			const input = { requestKey: "factory", prompt: "start" };
			expect(() => denied.spawn(input)).toThrow("--allow-persisted-children");
			expect(f.counts.launches).toBe(0);
			const receipt = await service.spawn(input);
			expect(filter?.("parent-session")).toBe(false);
			expect(filter?.("other")).toBe(false);
			expect(filter?.(receipt.sessionId)).toBe(true);
			expect(f.counts.launches).toBe(1);
			await service.dispose();
			expect(f.counts.closes).toBe(1);
			expect(manager.getRunningJobs()).toHaveLength(0);
			expect(() => service.spawn(input)).toThrow("closing");
		} finally {
			id.mockRestore();
			await service.dispose();
			await denied.dispose();
			await manager.dispose();
			await f.dispose();
		}
	});

	it("runs spawn, Router turn, scoped abort and close on the persistent owner's socket", async () => {
		const f = await fixture("supported", true);
		const service = new SubsessionService(
			new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd),
			f.parentConnection,
			{ allowPersistedChildren: true },
		);
		try {
			const receipt = await service.spawn({ requestKey: "router-child", prompt: "start" });
			expect(receipt.initialTurn.commandId).toBe("seed-command");
			const turn = await service.prompt(receipt.handle, "continue", "next");
			expect(turn.commandId).toBe("router-command");
			expect(await service.result(receipt.handle, turn)).toMatchObject({ status: "in_flight", ...turn });
			expect(await service.steer(receipt.handle, turn, "adjust", "steer-one")).toBe("queued");
			const first = await service.read(receipt.handle, { limit: 1 });
			expect(first.entries.map(entry => entry.id)).toEqual(["one"]);
			expect(first.truncated).toBe(true);
			const second = await service.read(receipt.handle, { cursor: first.cursor, limit: 1 });
			expect(second.entries.map(entry => entry.id)).toEqual(["two"]);
			expect(second.cursor).toBeUndefined();
			expect(await service.cancel(receipt.handle, { scope: "turn", turn })).toBe("cancelled");
			expect(await service.cancel(receipt.handle, { scope: "turn", turn })).toBe("cancelled");
			expect(f.seedAborts).toContain("router-command:router-turn");
			expect(await service.cancel(receipt.handle, { scope: "session" })).toBe("closed");
			expect(f.counts.closes).toBe(1);
		} finally {
			await service.dispose();
			await f.dispose();
		}
	});

	it("rejects a reservation for another incarnation before caching or dispatching it", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		const prepare = spyOn(f.parentConnection, "prepareTurn");
		try {
			const child = await authority.spawn({ requestKey: "reservation-pin", prompt: "start" });
			const { result } = (await f.parentConnection.childAuthority(child.sessionId)) as {
				result: { pin: { processIncarnation: string } };
			};
			const pin = { ...result.pin, processIncarnation: `${result.pin.processIncarnation}-other` };
			prepare.mockResolvedValueOnce({ ok: true, result: { pin, clientRef: "foreign" } });
			const attempts = f.seedAttempts.length;
			await expect(child.prompt("continue", "next")).rejects.toMatchObject({ code: "not_owned" });
			expect(f.seedAttempts).toHaveLength(attempts);
			const turn = await child.prompt("continue", "next");
			expect(prepare).toHaveBeenCalledTimes(2);
			expect(await child.cancelTurn(turn)).toBe("cancelled");
		} finally {
			prepare.mockRestore();
			await f.dispose();
		}
	});

	it("reconciles a post-send uncertain prompt through turn.result instead of replaying turn.prompt", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		const originalRequest = f.router.request.bind(f.router);
		let injected = false;
		const request = spyOn(f.router, "request").mockImplementation(
			async (...args: Parameters<SessionRouter["request"]>) => {
				const response = await originalRequest(...args);
				const frame = args[1] as { operation?: string };
				if (!injected && frame.operation === "turn.prompt") {
					injected = true;
					throw new SdkClientError("uncertain_after_send", "lost prompt reply", { operation: "turn.prompt" });
				}
				return response;
			},
		);
		try {
			const child = await authority.spawn({ requestKey: "prompt-reconcile", prompt: "start" });
			const before = f.seedAttempts.filter(frame => frame.operation === "turn.prompt").length;
			const turn = await child.prompt("continue", "next");
			expect(turn).toMatchObject({ commandId: "router-command", turnId: "router-turn" });
			const prompts = () => f.seedAttempts.filter(frame => frame.operation === "turn.prompt");
			expect(prompts()).toHaveLength(before + 1);
			expect(request.mock.calls.some(call => (call[1] as { query?: string }).query === "turn.result")).toBe(true);
			// The same logical prompt returns the reconciled turn without replaying turn.prompt.
			expect(await child.prompt("continue", "next")).toEqual(turn);
			expect(prompts()).toHaveLength(before + 1);
		} finally {
			request.mockRestore();
			await f.dispose();
		}
	});

	it("keeps an admitted prompt uncertain until acceptance and reconciles without replay", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		const originalRequest = f.router.request.bind(f.router);
		const correlation = { commandId: "router-command", turnId: "router-turn" };
		let wireRef: string | undefined;
		const request = spyOn(f.router, "request").mockImplementation(
			async (...args: Parameters<SessionRouter["request"]>) => {
				const response = await originalRequest(...args);
				const frame = args[1] as { operation?: string; input?: { clientRef?: string } };
				if (!wireRef && frame.operation === "turn.prompt") {
					wireRef = frame.input?.clientRef;
					f.setRouterResult({ status: "admitted", clientRef: wireRef, ...correlation });
					throw new SdkClientError("uncertain_after_send", "lost admitted reply", { operation: "turn.prompt" });
				}
				return response;
			},
		);
		try {
			const child = await authority.spawn({ requestKey: "prompt-reconcile-admitted", prompt: "start" });
			const prompts = () => f.seedAttempts.filter(frame => frame.operation === "turn.prompt");
			const before = prompts().length;
			await expect(child.prompt("continue", "next")).rejects.toMatchObject({ code: "uncertain_after_send" });
			expect(wireRef).toBeDefined();
			expect(request.mock.calls.some(call => (call[1] as { query?: string }).query === "turn.result")).toBe(true);
			await expect(child.prompt("continue", "next")).rejects.toMatchObject({ code: "uncertain_after_send" });
			expect(prompts()).toHaveLength(before + 1);
			f.setRouterResult({ status: "accepted", clientRef: wireRef, ...correlation });
			const turn = await child.prompt("continue", "next");
			expect(turn).toMatchObject({ clientRef: "next", ...correlation });
			expect(prompts()).toHaveLength(before + 1);
			expect(await child.prompt("continue", "next")).toEqual(turn);
			expect(prompts()).toHaveLength(before + 1);
		} finally {
			request.mockRestore();
			await f.dispose();
		}
	});

	it("returns stale_turn for a superseded reserved run without aborting its successor", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		try {
			const child = await authority.spawn({ requestKey: "stale-run", prompt: "start" });
			const turn = await child.prompt("continue", "next");
			f.setRouterResult({ status: "in_flight", clientRef: "other", commandId: "other", turnId: "other" });
			await expect(child.cancelTurn({ ...turn, turnId: "other" })).rejects.toMatchObject({ code: "not_owned" });
			expect(await child.cancelTurn(turn)).toBe("stale_turn");
			expect(f.seedAborts).toEqual([]);
		} finally {
			await f.dispose();
		}
	});

	it("does not adopt a replacement Router attachment or transfer ownership to its observer", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		try {
			const child = await authority.spawn({ requestKey: "pin-child", prompt: "start" });
			const attachment = f.router.attachment(child.sessionId)!;
			await attachment.retire!();
			await f.router.reconcile();
			expect(f.router.attachment(child.sessionId)).not.toBe(attachment);
			await expect(child.prompt("must not dispatch", "next")).rejects.toThrow("replaced");
			await expect(child.cancelTurn(child.initialTurn)).rejects.toThrow("replaced");
			await expect(f.owner.global("subsession.close", { sessionId: child.sessionId })).rejects.toMatchObject({
				code: "not_owned",
			});
			// Losing observation never removes the owner's exact scoped cleanup capability.
			expect(await child.close()).toBe("closed");
		} finally {
			await f.dispose();
		}
	});

	it("reconciles an uncertain parent spawn by exact request key and closes the child", async () => {
		const f = await fixture();
		try {
			f.setSeedUncertain();
			await expect(f.spawn("uncertain-reconcile")).rejects.toMatchObject({ code: "terminal_uncertain" });
			const uncertain = await f.store();
			expect(uncertain.claims()[0]?.state).toBe("uncertain");
			expect(f.counts.closes).toBe(0);
			expect(
				await f.owner.global(
					"subsession.spawn.reconcile",
					{ cwd: f.cwd },
					{ idempotencyKey: "uncertain-reconcile" },
				),
			).toMatchObject({ ok: true, result: { status: "closed" } });
			expect(f.counts.closes).toBe(1);
			const reconciled = await f.store();
			expect(reconciled.claims()[0]?.state).toBe("closed");
			expect(reconciled.listAuthorities()[0]?.closeState).toBe("closed");
		} finally {
			await f.dispose();
		}
	});

	it("reconciles an accepted parent spawn by cancelling the exact seed and retrying uncertain close", async () => {
		const f = await fixture();
		try {
			await f.spawn("accepted-reconcile");
			f.setCloseReleases(false);
			expect(
				await f.owner.global(
					"subsession.spawn.reconcile",
					{ cwd: f.cwd },
					{ idempotencyKey: "accepted-reconcile" },
				),
			).toMatchObject({ ok: true, result: { status: "uncertain" } });
			expect(f.seedAborts).toContain("seed-command:seed-turn");
			f.setCloseReleases(true);
			expect(
				await f.owner.global(
					"subsession.spawn.reconcile",
					{ cwd: f.cwd },
					{ idempotencyKey: "accepted-reconcile" },
				),
			).toMatchObject({ ok: true, result: { status: "closed" } });
			expect(f.counts.closes).toBe(2);
			expect((await f.store()).claims()[0]?.state).toBe("closed");
		} finally {
			f.setCloseReleases(true);
			await f.dispose();
		}
	});

	it("does not report an accepted child as open when Router attachment is unavailable", async () => {
		const f = await fixture("supported", true);
		const service = new SubsessionService(
			new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd),
			f.parentConnection,
			{ allowPersistedChildren: true },
		);
		const pinned = spyOn(f.router, "pinnedAttachment");
		try {
			pinned.mockReturnValueOnce(null);
			await expect(service.spawn({ requestKey: "router-unattached", prompt: "start" })).rejects.toMatchObject({
				code: "uncertain",
			});
			expect(service.focusRoster()).toEqual([]);
			const receipt = await service.reconcile("router-unattached");
			expect(receipt.hostState).toBe("open");
			const page = await service.read(receipt.handle, { limit: 1 });
			expect(page.entries.map(entry => entry.id)).toEqual(["one"]);
		} finally {
			pinned.mockRestore();
			await service.dispose();
			await f.dispose();
		}
	});

	it("reconciles an uncertain same-key retry through the Router authority and refuses another parent", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		try {
			f.setSeedUncertain();
			await expect(authority.spawn({ requestKey: "router-retry-reconcile", prompt: "start" })).rejects.toMatchObject(
				{
					code: "unavailable",
					message: expect.stringContaining("reconciled and closed"),
				},
			);
			expect(f.counts.closes).toBe(1);
			expect((await f.store()).claims()[0]?.state).toBe("closed");
			const stranger = await f.client();
			await expect(
				stranger.global("subsession.spawn.reconcile", { cwd: f.cwd }, { idempotencyKey: "router-retry-reconcile" }),
			).rejects.toMatchObject({ code: "not_owned" });
		} finally {
			await f.dispose();
		}
	});

	it("reconciles a sent spawn timeout through the Router authority without admitting a duplicate child", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		const original = f.parentConnection.spawn.bind(f.parentConnection);
		let dispatched: Promise<unknown> | undefined;
		const spawn = spyOn(f.parentConnection, "spawn").mockImplementationOnce(async (input, key, timeout, signal) => {
			dispatched = original(input, key, timeout, signal);
			await dispatched;
			throw new SdkClientError("uncertain_after_send", "simulated sent timeout", {
				operation: "subsession.spawn",
				idempotencyKey: key,
			});
		});
		try {
			await expect(
				authority.spawn({ requestKey: "router-sent-timeout-reconcile", prompt: "start" }),
			).rejects.toMatchObject({
				code: "unavailable",
				message: expect.stringContaining("reconciled and closed"),
			});
			await dispatched;
			expect(f.counts.closes).toBe(1);
			expect((await f.store()).claims()[0]?.state).toBe("closed");
		} finally {
			spawn.mockRestore();
			await f.dispose();
		}
	});

	it("reconciles a post-send abort through the Router authority without claiming nothing was dispatched", async () => {
		const f = await fixture("supported", true);
		const service = new SubsessionService(
			new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd),
			f.parentConnection,
			{ allowPersistedChildren: true },
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.setBeforeSeedResult(async () => {
			entered.resolve();
			await release.promise;
		});
		const original = f.parentConnection.spawn.bind(f.parentConnection);
		let real: Promise<unknown> | undefined;
		const spawn = spyOn(f.parentConnection, "spawn").mockImplementationOnce(async (input, key, timeout, signal) => {
			real = original(input, key, timeout, signal);
			await entered.promise;
			throw new SdkClientError("uncertain_after_send", "simulated lost reply", {
				operation: "subsession.spawn",
				idempotencyKey: key,
			});
		});
		try {
			const controller = new AbortController();
			const pending = service.spawn({ requestKey: "router-abort-reconcile", prompt: "start" }, controller.signal);
			await entered.promise;
			controller.abort();
			release.resolve();
			await expect(pending).rejects.toMatchObject({
				code: "aborted",
				message: expect.stringContaining("reconciled and closed"),
			});
			await real;
			expect(f.counts.closes).toBe(1);
			expect((await f.store()).claims()[0]?.state).toBe("closed");
		} finally {
			release.resolve();
			spawn.mockRestore();
			await service.dispose();
			await f.dispose();
		}
	});

	it("enforces consent and root capacity through the Router authority; only confirmed close frees a slot", async () => {
		const f = await fixture("supported", true);
		const authority = new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd);
		const denied = new SubsessionService(authority, f.parentConnection, {});
		const service = new SubsessionService(authority, f.parentConnection, { allowPersistedChildren: true });
		const closing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			expect(() => denied.spawn({ requestKey: "private", prompt: "start" })).toThrow("--allow-persisted-children");
			expect(f.counts.launches).toBe(0);
			const receipts = [];
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT; i++)
				receipts.push(await service.spawn({ requestKey: `router-${i}`, prompt: "start" }));
			await expect(service.spawn({ requestKey: "overflow", prompt: "start" })).rejects.toMatchObject({
				code: "capacity",
			});
			f.setCloseReleases(false);
			expect(await service.cancel(receipts[0]!.handle, { scope: "session" })).toBe("uncertain");
			await expect(service.spawn({ requestKey: "still-full", prompt: "start" })).rejects.toMatchObject({
				code: "capacity",
			});
			f.setCloseReleases(true);
			f.setBeforeClose(async () => {
				closing.resolve();
				await release.promise;
			});
			const close = service.cancel(receipts[1]!.handle, { scope: "session" });
			await closing.promise;
			await expect(service.spawn({ requestKey: "closing-full", prompt: "start" })).rejects.toMatchObject({
				code: "capacity",
			});
			release.resolve();
			expect(await close).toBe("closed");
			expect((await service.spawn({ requestKey: "replacement", prompt: "start" })).hostState).toBe("open");
		} finally {
			release.resolve();
			f.setCloseReleases(true);
			await service.dispose();
			await f.dispose();
		}
	});

	it("routes a hosted child's allowlisted subsession tool to Broker admission and stops at the root depth budget", async () => {
		const f = await fixture("supported", true);
		const active = ["read", "write", "bash", "subsession", "goal"];
		const denied = hostedChildToolAllowlist(active, HOSTED_CHILDREN_MAX_DEPTH, false);
		f.context.rootSessionId = "parent-session";
		f.context.depth = 0;
		f.context.tools = hostedChildToolAllowlist(active, 1, false);
		const service = new SubsessionService(
			new RouterSubsessionParentAuthority(f.parentConnection, f.router, f.cwd),
			f.parentConnection,
			{ allowPersistedChildren: true },
		);
		const tool = new SubsessionTool(() => service);
		try {
			const receipt = await service.spawn({ requestKey: "hosted-child", prompt: "start" });
			expect(receipt.hostState).toBe("open");
			expect((f.frame as { context?: InheritedContext } | undefined)?.context).toMatchObject({
				depth: 1,
				tools: f.context.tools,
			});
			expect(() => f.gate.assertTool("subsession")).not.toThrow();

			f.context.depth = 1;
			f.context.tools = denied;
			const nested = await tool.execute("hosted-grandchild", { action: "spawn", prompt: "grandchild" });
			expect(nested.isError).not.toBe(true);
			expect(f.counts.launches).toBe(2);
			expect((f.frame as { context?: InheritedContext } | undefined)?.context).toMatchObject({
				depth: 2,
				tools: denied,
			});
			expect(() => f.gate.assertTool("subsession")).toThrow("inherited parent restrictions");

			f.context.depth = HOSTED_CHILDREN_MAX_DEPTH;
			const refused = await tool.execute("hosted-depth-limit", { action: "spawn", prompt: "too deep" });
			expect(refused.isError).toBe(true);
			expect(refused.details?.error).toMatchObject({ code: "capacity" });
			expect(f.counts.launches).toBe(2);
		} finally {
			await service.dispose();
			await f.dispose();
		}
	});

	it("authorizes a pinned child and aborts only a Broker-reserved Router run", async () => {
		const f = await fixture();
		try {
			await f.spawn();
			const input = { sessionId: f.childId };
			const foreign = await f.client();
			for (const operation of ["subsession.child", "subsession.turn.prepare"])
				await expect(foreign.global(operation, input, { idempotencyKey: "next" })).rejects.toMatchObject({
					code: "not_owned",
				});
			const prepared = (await f.owner.global("subsession.turn.prepare", input, { idempotencyKey: "next" })) as {
				result: unknown;
			};
			const result = prepared.result as { clientRef: string; pin: { sessionId: string } };
			expect(result.pin.sessionId).toBe(f.childId);
			expect(await f.owner.global("subsession.turn.prepare", input, { idempotencyKey: "next" })).toMatchObject({
				result,
			});
			const selected = { ...input, clientRef: result.clientRef, commandId: "router-command", turnId: "router-turn" };
			f.setRouterResult({ status: "in_flight", ...selected });
			f.setActiveSeedToken("router-command:router-turn");
			await expect(foreign.global("subsession.turn.abort", selected)).rejects.toMatchObject({ code: "not_owned" });
			await expect(
				f.owner.global("subsession.turn.abort", { ...selected, leaseId: f.lease.id }),
			).rejects.toMatchObject({ code: "invalid_input" });
			await expect(f.owner.global("subsession.turn.abort", { ...selected, turnId: "wrong" })).rejects.toMatchObject({
				code: "stale_turn",
			});
			await expect(
				f.owner.global("subsession.turn.abort", { ...selected, clientRef: "unissued" }),
			).rejects.toMatchObject({ code: "not_owned" });
			expect(f.seedAborts).toEqual([]);
			expect(await f.owner.global("subsession.turn.abort", selected)).toMatchObject({
				result: { status: "cancelled" },
			});
			f.setRouterResult({ status: "terminal_ok", ...selected });
			expect(await f.owner.global("subsession.turn.abort", selected)).toMatchObject({
				result: { status: "already_terminal" },
			});
			expect(f.seedAborts).toEqual(["router-command:router-turn"]);
			const connection = f.connection;
			f.lease.revoke();
			expect(await f.broker.handleRequest("subsession.turn.abort", selected, undefined, connection)).toMatchObject({
				ok: false,
				error: { code: "not_owned" },
			});
		} finally {
			await f.dispose();
		}
	});

	it("closes only the enrolled owner's exact child and replays without closing twice", async () => {
		const f = await fixture();
		try {
			await f.spawn();
			const input = { sessionId: f.childId };
			const ownerLease = f.lease;
			const ownerConnection = f.connection;
			const foreign = await f.client();
			await expect(foreign.global("subsession.close", input)).rejects.toMatchObject({ code: "not_owned" });
			await expect(f.owner.global("subsession.close", { sessionId: "parent-session" })).rejects.toMatchObject({
				code: "not_owned",
			});
			await expect(f.owner.global("subsession.close", { ...input, leaseId: f.lease.id })).rejects.toMatchObject({
				code: "invalid_input",
			});
			const other = f.broker.parentConnections.open(() => {});
			await f.broker.parentConnections.enroll(
				other,
				{ ownerSessionId: "other-parent", cwd: f.cwd, epoch: "other-epoch", capability: "fixture" },
				async () => ({ ...f.lease.host, ownerSessionId: "other-parent" }),
			);
			expect(await f.broker.handleRequest("subsession.close", input, undefined, other)).toMatchObject({
				ok: false,
				error: { code: "not_owned" },
			});
			f.broker.parentConnections.close(other);
			expect(f.counts.closes).toBe(0);
			const replies = await Promise.all([
				f.owner.global("subsession.close", input),
				f.owner.global("subsession.close", input),
			]);
			expect(replies).toMatchObject([{ result: { status: "closed" } }, { result: { status: "closed" } }]);
			expect(await f.owner.global("subsession.close", input)).toMatchObject({ result: { status: "closed" } });
			expect(f.counts.closes).toBe(1);
			ownerLease.revoke();
			expect(await f.broker.handleRequest("subsession.close", input, undefined, ownerConnection)).toMatchObject({
				ok: false,
				error: { code: "not_owned" },
			});
		} finally {
			await f.dispose();
		}
	});

	it("fences child turn authorization while close awaits proof verification", async () => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			await f.spawn();
			f.setBeforeVerify(async () => {
				f.setBeforeVerify(undefined);
				entered.resolve();
				await release.promise;
			});
			const input = { sessionId: f.childId };
			const closing = f.owner.global("subsession.close", input);
			await entered.promise;
			// The close barrier is set before the first verify await, while closeState is still active.
			expect((await f.store()).listAuthorities()[0]?.closeState).toBe("active");
			await expect(f.owner.global("subsession.child", input)).rejects.toMatchObject({ code: "not_owned" });
			await expect(
				f.owner.global("subsession.turn.prepare", input, { idempotencyKey: "during-close" }),
			).rejects.toMatchObject({ code: "not_owned" });
			release.resolve();
			expect(await closing).toMatchObject({ result: { status: "closed" } });
			expect((await f.store()).listAuthorities()[0]?.closeState).toBe("closed");
		} finally {
			release.resolve();
			await f.dispose();
		}
	});

	it("keeps an uncertain parent close charged to the root cap", async () => {
		const f = await fixture();
		try {
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT; i++) await f.spawn(`child-${i}`);
			f.setCloseReleases(false);
			expect(await f.owner.global("subsession.close", { sessionId: f.childId })).toMatchObject({
				result: { status: "uncertain" },
			});
			await expect(f.spawn("replacement")).rejects.toMatchObject({ code: "capacity" });
			expect(f.counts.launches).toBe(HOSTED_CHILDREN_PER_ROOT);
		} finally {
			f.setCloseReleases(true);
			await f.dispose();
		}
	});

	it("retains a closing host slot until exact release and then admits a replacement", async () => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT; i++) await f.spawn(`child-${i}`);
			f.setBeforeClose(async () => {
				entered.resolve();
				await release.promise;
			});
			const closing = f.broker.handleRequest("session.close", { sessionId: f.childId }, "close-child");
			await entered.promise;
			await expect(f.spawn("blocked-while-closing")).rejects.toMatchObject({ code: "capacity" });
			release.resolve();
			expect((await closing).ok).toBe(true);
			expect(await f.spawn("replacement")).toMatchObject({ ok: true });
			expect(f.counts.seeds).toBe(HOSTED_CHILDREN_PER_ROOT + 1);
		} finally {
			release.resolve();
			await f.dispose();
		}
	});

	it("does not reuse an install-failure slot on close acknowledgement without proven release", async () => {
		const f = await fixture();
		try {
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT - 1; i++) await f.spawn(`child-${i}`);
			f.setCloseReleases(false);
			f.setMode("unsupported");
			await expect(f.spawn("failed-install")).rejects.toMatchObject({ code: "terminal_uncertain" });
			f.setMode("supported");
			await expect(f.spawn("replacement")).rejects.toMatchObject({ code: "capacity" });
			expect(f.counts.seeds).toBe(HOSTED_CHILDREN_PER_ROOT - 1);
		} finally {
			f.setCloseReleases(true);
			await f.dispose();
		}
	});

	it("requires the owning lease and exact seed; refuses another parent and a stale human successor", async () => {
		const f = await fixture();
		try {
			await f.spawn();
			const input = { sessionId: f.childId, commandId: "seed-command", turnId: "seed-turn" };
			const other = f.broker.parentConnections.open(() => {});
			await f.broker.parentConnections.enroll(
				other,
				{ ownerSessionId: "other-parent", cwd: f.cwd, epoch: "other-epoch", capability: "fixture" },
				async () => ({ ...f.lease.host, ownerSessionId: "other-parent" }),
			);
			expect(await f.broker.handleRequest("subsession.seed.abort", input, undefined, other)).toMatchObject({
				ok: false,
				error: { code: "not_owned" },
			});
			await expect(
				f.owner.global("subsession.seed.abort", { ...input, turnId: "other-turn" }),
			).rejects.toMatchObject({ code: "stale_turn" });
			expect(f.seedAborts).toEqual([]);
			const child = await f.childClient();
			await expect(
				child.control("subsession.seed.abort", { expectedSdkRunToken: "seed-command:seed-turn" }),
			).rejects.toMatchObject({ code: "not_owned" });
			expect(f.seedAborts).toEqual([]);
			expect(await f.owner.global("subsession.seed.abort", input)).toMatchObject({
				result: { status: "cancelled" },
			});
			f.setActiveSeedToken("human-command:human-turn");
			expect(await f.owner.global("subsession.seed.abort", input)).toMatchObject({
				result: { status: "stale_turn" },
			});
			expect(f.seedAborts).toEqual(["seed-command:seed-turn", "seed-command:seed-turn"]);
			expect(JSON.stringify(f.observed)).not.toContain(f.lease.id);
			expect(f.seedAttempts).toEqual([]);
			f.broker.parentConnections.close(other);
		} finally {
			await f.dispose();
		}
	});

	for (const phase of ["accepted", "awaiting-acceptance", "uncertain"] as const) {
		it(`lease revocation aborts only its seed after ${phase}`, async () => {
			const f = await fixture();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			try {
				if (phase === "uncertain") f.setSeedUncertain();
				if (phase === "awaiting-acceptance")
					f.setBeforeSeedResult(async () => {
						entered.resolve();
						await release.promise;
					});
				const spawn = f.broker.handleRequest(
					"subsession.spawn",
					{ task: "child", cwd: f.cwd },
					"revoked-seed",
					f.connection,
				);
				if (phase === "awaiting-acceptance") await entered.promise;
				else expect((await spawn).ok).toBe(phase !== "uncertain");
				f.lease.revoke();
				release.resolve();
				await spawn;
				await f.seedAborted;
				expect(f.seedAborts).toEqual(["seed-command:seed-turn"]);
				expect(
					await f.broker.handleRequest(
						"subsession.seed.abort",
						{ sessionId: f.childId, commandId: "seed-command", turnId: "seed-turn" },
						undefined,
						f.connection,
					),
				).toMatchObject({ ok: false, error: { code: "not_owned" } });
			} finally {
				release.resolve();
				await f.dispose();
			}
		});
	}

	it("counts idle and starting hosts before seed; cap rejection names the limit and release action", async () => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = SpawnAuthorityStore.prototype.persistTransition;
		let hold = false;
		const transition = spyOn(SpawnAuthorityStore.prototype, "persistTransition").mockImplementation(async function (
			this: SpawnAuthorityStore,
			identity,
			update,
			authorize,
		) {
			const result = await original.call(this, identity, update, authorize);
			if (hold && update.to === "substrate_starting") {
				hold = false;
				entered.resolve();
				await release.promise;
			}
			return result;
		});
		try {
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT - 1; i++) await f.spawn(`idle-${i}`);
			hold = true;
			const starting = f.spawn("starting");
			await entered.promise;
			await expect(f.spawn("excess")).rejects.toMatchObject({
				code: "capacity",
				message: expect.stringContaining(`cap ${HOSTED_CHILDREN_PER_ROOT}`),
			});
			await expect(f.spawn("excess")).rejects.toMatchObject({
				message: expect.stringContaining("Close an existing child"),
			});
			expect(f.counts.seeds).toBe(HOSTED_CHILDREN_PER_ROOT - 1);
			release.resolve();
			await starting;
			// Replaying an existing seed neither consumes another slot nor sends another seed.
			await f.spawn("idle-0");
			expect(f.counts.seeds).toBe(HOSTED_CHILDREN_PER_ROOT);
		} finally {
			release.resolve();
			transition.mockRestore();
			await f.dispose();
		}
	});

	it("reuses the last slot after close-on-install-failure", async () => {
		const f = await fixture();
		try {
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT - 1; i++) await f.spawn(`idle-${i}`);
			f.setMode("unsupported");
			await expect(f.spawn("failed-install")).rejects.toMatchObject({ code: "spawn_failed" });
			expect(f.counts.closes).toBe(1);
			f.setMode("supported");
			await f.spawn("replacement");
			await expect(f.spawn("excess")).rejects.toMatchObject({ code: "capacity" });
			expect(f.counts.seeds).toBe(HOSTED_CHILDREN_PER_ROOT);
		} finally {
			await f.dispose();
		}
	});

	it("revokes and closes an accepted child across restart and never transfers it to a fresh lease", async () => {
		const first = await fixture();
		try {
			await first.spawn();
		} finally {
			await first.dispose();
		}
		const resumed = await fixture("supported", false, first.root);
		try {
			const authority = (await resumed.store()).listAuthorities()[0]!;
			expect(authority.closeState).toBe("closed");
			await expect(resumed.spawn()).rejects.toMatchObject({ code: "idempotency_conflict" });
			expect(() =>
				resumed.broker.parentConnections.childLease(resumed.connection, authority.lifecycleIdentity),
			).toThrow();
			for (const operation of ["subsession.child", "subsession.close"])
				await expect(resumed.owner.global(operation, { sessionId: first.childId })).rejects.toMatchObject({
					code: "not_owned",
				});
			expect(resumed.counts).toEqual({ launches: 0, seeds: 0, closes: 0 });
		} finally {
			await resumed.dispose();
		}
	});

	it("retries rejected seed cleanup with a live parent until absence is confirmed", async () => {
		const f = await fixture();
		try {
			f.rejectSeed();
			f.setCloseReleases(false);
			await expect(f.spawn()).rejects.toMatchObject({ code: "spawn_failed" });
			const store = await f.store();
			expect(store.listAuthorities()[0]?.closeState).toBe("close_requested");
			expect(store.claims()[0]?.state).toBe("pre_send_rejected");
			f.setCloseReleases(true);
			await f.broker.reapSpawnOrphansOnce();
			const reopened = await f.store();
			expect(reopened.listAuthorities()[0]?.closeState).toBe("closed");
			expect(reopened.claims()[0]?.state).toBe("closed");
		} finally {
			await f.dispose();
		}
	});

	it("closes a proof-backed parent launch before admitting new children after restart", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-proof-"));
		const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
		await store.open();
		const mac = "a".repeat(64);
		await store.claimOrJoin("interrupted", mac, mac, "parent-session");
		const claimId = store.claim("interrupted")!.claimId;
		await store.persistTransition("interrupted", {
			claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "launched",
		});
		await store.persistTransition("interrupted", {
			claimId,
			from: "substrate_starting",
			to: "substrate_starting",
			childId: "launched",
			substrateProof: {
				substrateKind: "headless",
				providerIdentity: "fixture-parent-child",
				pid: 4321,
				processIncarnation: "fixture-incarnation",
			},
		});
		const f = await fixture("supported", false, root, true);
		try {
			expect((await f.store()).claims()[0]?.state).toBe("closed");
			expect(f.counts).toEqual({ launches: 0, seeds: 0, closes: 1 });
		} finally {
			await f.dispose();
		}
	});

	it("closes a proof-backed uncertain parent launch before admitting new children after restart", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-proof-uncertain-"));
		const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
		await store.open();
		const mac = "b".repeat(64);
		await store.claimOrJoin("interrupted", mac, mac, "parent-session");
		const claimId = store.claim("interrupted")!.claimId;
		await store.persistTransition("interrupted", {
			claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "launched",
		});
		await store.persistTransition("interrupted", {
			claimId,
			from: "substrate_starting",
			to: "substrate_starting",
			childId: "launched",
			substrateProof: {
				substrateKind: "headless",
				providerIdentity: "fixture-parent-child",
				pid: 4321,
				processIncarnation: "fixture-incarnation",
			},
		});
		await store.persistTransition("interrupted", {
			claimId,
			from: "substrate_starting",
			to: "uncertain",
		});
		const f = await fixture("supported", false, root, true);
		try {
			expect((await f.store()).claims()[0]?.state).toBe("closed");
			expect(f.counts).toEqual({ launches: 0, seeds: 0, closes: 1 });
		} finally {
			await f.dispose();
		}
	});

	it("retries proof-backed authorityless uncertain parent claims during reaping while retaining capacity", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-proof-reap-"));
		const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
		await store.open();
		const mac = "c".repeat(64);
		for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT; i++) {
			const identity = `interrupted-${i}`;
			await store.claimOrJoin(identity, mac, mac, "parent-session");
			const claimId = store.claim(identity)!.claimId;
			await store.persistTransition(identity, {
				claimId,
				from: "prepared",
				to: "substrate_starting",
				childId: `launched-${i}`,
			});
			await store.persistTransition(identity, {
				claimId,
				from: "substrate_starting",
				to: "substrate_starting",
				childId: `launched-${i}`,
				substrateProof: {
					substrateKind: "headless",
					providerIdentity: `fixture-parent-child-${i}`,
					pid: 4321 + i,
					processIncarnation: `fixture-incarnation-${i}`,
				},
			});
			await store.persistTransition(identity, {
				claimId,
				from: "substrate_starting",
				to: "uncertain",
			});
		}
		const f = await fixture("supported", false, root, true, false, { kind: "uncertain" }, async () => {
			throw new Error("close-unproven");
		});
		try {
			expect((await f.store()).claims().every(claim => claim.state === "uncertain")).toBe(true);
			await expect(f.spawn("excess")).rejects.toMatchObject({ code: "capacity" });
			f.setBeforeClose(undefined);
			await f.broker.reapSpawnOrphansOnce();
			expect((await f.store()).claims().every(claim => claim.state === "closed")).toBe(true);
			await f.spawn("replacement");
		} finally {
			await f.dispose();
		}
	});

	it("releases only proven pre-launch parent reservations on startup before enforcing capacity", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-recovery-"));
		const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
		await store.open();
		const mac = "a".repeat(64);
		await store.claimOrJoin("master", mac, mac);
		for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT; i++)
			await store.claimOrJoin(`slot-${i}`, mac, mac, "parent-session");
		await store.persistTransition("slot-0", {
			claimId: store.claim("slot-0")!.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "possibly-launched",
		});
		const f = await fixture("supported", false, root);
		try {
			const claims = (await f.store()).claims();
			expect(claims.find(c => c.lifecycleIdentity === "master")?.state).toBe("prepared");
			expect(claims.find(c => c.lifecycleIdentity === "slot-0")?.state).toBe("uncertain");
			expect(claims.filter(c => c.state === "closed")).toHaveLength(HOSTED_CHILDREN_PER_ROOT - 1);
			for (let i = 1; i < HOSTED_CHILDREN_PER_ROOT; i++) await f.spawn(`replacement-${i}`);
			await expect(f.spawn("excess")).rejects.toMatchObject({ code: "capacity" });
		} finally {
			await f.dispose();
		}
	});

	it("keeps a cleanup-unproven managed launch in the root cap until recovery proves absence", async () => {
		const f = await fixture();
		try {
			f.setLaunchCleanupUnproven(true);
			await expect(f.spawn("unproven-launch")).rejects.toMatchObject({ code: "terminal_uncertain" });
			const claim = (await f.store()).claims().find(c => c.failure?.code === "substrate_cleanup_unproven");
			expect(claim?.state).toBe("uncertain");
			expect(claim?.substrateProof).toBeUndefined();
			expect((await f.store()).listAuthorities()).toEqual([]);
			f.setLaunchCleanupUnproven(false);
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT - 1; i++) await f.spawn(`replacement-${i}`);
			await expect(f.spawn("excess")).rejects.toMatchObject({ code: "capacity" });
		} finally {
			await f.dispose();
		}
	});

	it("releases a no-proof parent launch only after the provider proves it absent", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-absent-"));
		const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
		await store.open();
		const mac = "a".repeat(64);
		await store.claimOrJoin("master", mac, mac);
		for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT; i++)
			await store.claimOrJoin(`slot-${i}`, mac, mac, "parent-session");
		await store.persistTransition("slot-0", {
			claimId: store.claim("slot-0")!.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "unproved-child",
			launchCwd: root,
		});
		const f = await fixture("supported", false, root, false, false, { kind: "absent" });
		try {
			const claims = (await f.store()).claims();
			expect(claims.find(c => c.lifecycleIdentity === "slot-0")?.state).toBe("closed");
			expect(f.recoverLocator).toEqual({ childSessionId: "unproved-child", cwd: root });
			for (let i = 0; i < HOSTED_CHILDREN_PER_ROOT; i++) await f.spawn(`replacement-${i}`);
			await expect(f.spawn("excess")).rejects.toMatchObject({ code: "capacity" });
		} finally {
			await f.dispose();
		}
	});

	it("reconciles a proven-unlaunched worktree and backup before closing its no-proof parent claim", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-worktree-absent-"));
		const { cwd } = await createGitWorkspace(root);
		const { plan, sidecar } = await seedUnprovedWorktreeClaim(root, cwd, "unproved-worktree");
		expect(await fs.stat(plan.worktreePath)).toBeTruthy();
		expect(await fs.stat(sidecar)).toBeTruthy();
		const f = await fixture("supported", false, root, false, false, { kind: "absent" });
		try {
			const claim = (await f.store()).claims().find(c => c.lifecycleIdentity === "unproved-worktree-claim");
			expect(claim?.state).toBe("closed");
			expect(await fs.stat(plan.worktreePath).catch(() => null)).toBeNull();
			expect(await fs.stat(sidecar).catch(() => null)).toBeNull();
			const branch = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${plan.branchName}`], {
				cwd,
			});
			expect(branch.exitCode).not.toBe(0);
		} finally {
			await f.dispose();
		}
	});

	it("retains a no-proof parent claim when its worktree holds user changes", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-worktree-dirty-"));
		const { cwd } = await createGitWorkspace(root);
		const { plan } = await seedUnprovedWorktreeClaim(root, cwd, "dirty-worktree");
		await Bun.write(path.join(plan.worktreePath, "user-notes.txt"), "keep these files\n");
		const f = await fixture("supported", false, root, false, false, { kind: "absent" });
		try {
			const claim = (await f.store()).claims().find(c => c.lifecycleIdentity === "dirty-worktree-claim");
			expect(claim?.state).not.toBe("closed");
			expect(await Bun.file(path.join(plan.worktreePath, "user-notes.txt")).text()).toBe("keep these files\n");
		} finally {
			await f.dispose();
		}
	});

	it("reconciles claim-created dependency output before closing a proven-unlaunched parent claim", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-worktree-deps-"));
		const { cwd, run } = await createGitWorkspace(root);
		await Bun.write(path.join(cwd, ".gitignore"), "/.worktrees/\nnode_modules/\n");
		run("add", ".gitignore");
		run("commit", "-q", "-m", "ignore node_modules");
		setEnsureReusableNodeModulesForTest(undefined, async (_sourceRoot, worktreePath) => {
			await fs.mkdir(path.join(worktreePath, "node_modules"), { recursive: true });
			await Bun.write(path.join(worktreePath, "node_modules", "fixture.js"), "claim dependency\n");
			return "present";
		});
		let plan!: GjcLaunchWorktreePlan;
		try {
			({ plan } = await seedUnprovedWorktreeClaim(root, cwd, "dependency-worktree", async value => {
				const receipt = await prepareBrokerLaunchWorktree(value, { deadlineAt: Date.now() + 10_000 });
				expect(receipt.created).toBe(true);
			}));
			releasePreparedWorktreeBackup(plan);
		} finally {
			setEnsureReusableNodeModulesForTest(undefined, undefined);
		}
		expect(await Bun.file(path.join(plan.worktreePath, "node_modules", "fixture.js")).text()).toBe(
			"claim dependency\n",
		);
		const f = await fixture("supported", false, root, false, false, { kind: "absent" });
		try {
			const claim = (await f.store()).claims().find(c => c.lifecycleIdentity === "dependency-worktree-claim");
			expect(claim?.state).toBe("closed");
			expect(await fs.stat(plan.worktreePath).catch(() => null)).toBeNull();
			const branch = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${plan.branchName}`], {
				cwd,
			});
			expect(branch.exitCode).not.toBe(0);
			const reservation = await reserveLaunchWorktree(root, plan.worktreePath);
			expect(reservation).not.toBeNull();
			await reservation!.release();
		} finally {
			await f.dispose();
		}
	});

	it("reconciles claim-created nested workspace dependency output before closing a proven-unlaunched parent claim", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-worktree-nested-deps-"));
		const { cwd, run } = await createGitWorkspace(root);
		await Bun.write(path.join(cwd, ".gitignore"), "/.worktrees/\nnode_modules/\n");
		await Bun.write(
			path.join(cwd, "package.json"),
			JSON.stringify({ name: "workspace-root", private: true, workspaces: ["packages/*"] }),
		);
		await fs.mkdir(path.join(cwd, "packages", "a"), { recursive: true });
		await Bun.write(
			path.join(cwd, "packages", "a", "package.json"),
			JSON.stringify({ name: "@scope/a", version: "1.0.0" }),
		);
		run("add", ".gitignore", "package.json", "packages/a/package.json");
		run("commit", "-q", "-m", "ignore nested node_modules");
		setEnsureReusableNodeModulesForTest(undefined, async (_sourceRoot, worktreePath) => {
			await fs.mkdir(path.join(worktreePath, "node_modules"), { recursive: true });
			await Bun.write(path.join(worktreePath, "node_modules", "fixture.js"), "claim dependency\n");
			await fs.mkdir(path.join(worktreePath, "packages", "a", "node_modules", "y"), { recursive: true });
			await Bun.write(path.join(worktreePath, "packages", "a", "node_modules", "y", "i"), "nested dependency\n");
			return "present";
		});
		let plan!: GjcLaunchWorktreePlan;
		try {
			({ plan } = await seedUnprovedWorktreeClaim(root, cwd, "nested-dependency-worktree", async value => {
				const receipt = await prepareBrokerLaunchWorktree(value, { deadlineAt: Date.now() + 10_000 });
				expect(receipt.created).toBe(true);
			}));
			releasePreparedWorktreeBackup(plan);
		} finally {
			setEnsureReusableNodeModulesForTest(undefined, undefined);
		}
		await fs.rm(path.join(plan.worktreePath, "node_modules"), { recursive: true, force: true });
		expect(await Bun.file(path.join(plan.worktreePath, "packages", "a", "node_modules", "y", "i")).text()).toBe(
			"nested dependency\n",
		);
		const f = await fixture("supported", false, root, false, false, { kind: "absent" });
		try {
			const claim = (await f.store()).claims().find(c => c.lifecycleIdentity === "nested-dependency-worktree-claim");
			expect(claim?.state).toBe("closed");
			expect(await fs.stat(plan.worktreePath).catch(() => null)).toBeNull();
			const branch = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${plan.branchName}`], {
				cwd,
			});
			expect(branch.exitCode).not.toBe(0);
			const reservation = await reserveLaunchWorktree(root, plan.worktreePath);
			expect(reservation).not.toBeNull();
			await reservation!.release();
		} finally {
			await f.dispose();
		}
	});

	it("preserves unrelated ignored work while reconciling claim dependency output", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-worktree-deps-dirty-"));
		const { cwd, run } = await createGitWorkspace(root);
		await Bun.write(path.join(cwd, ".gitignore"), "/.worktrees/\nnode_modules/\nlocal.env\n");
		await Bun.write(
			path.join(cwd, "package.json"),
			JSON.stringify({ name: "workspace-root", private: true, workspaces: ["packages/*"] }),
		);
		await fs.mkdir(path.join(cwd, "packages", "a"), { recursive: true });
		await Bun.write(
			path.join(cwd, "packages", "a", "package.json"),
			JSON.stringify({ name: "@scope/a", version: "1.0.0" }),
		);
		run("add", ".gitignore", "package.json", "packages/a/package.json");
		run("commit", "-q", "-m", "ignore node_modules and local env");
		setEnsureReusableNodeModulesForTest(undefined, async (_sourceRoot, worktreePath) => {
			await fs.mkdir(path.join(worktreePath, "node_modules"), { recursive: true });
			await Bun.write(path.join(worktreePath, "node_modules", "fixture.js"), "claim dependency\n");
			await fs.mkdir(path.join(worktreePath, "packages", "a", "node_modules"), { recursive: true });
			await Bun.write(
				path.join(worktreePath, "packages", "a", "node_modules", "fixture.js"),
				"nested claim dependency\n",
			);
			return "present";
		});
		let plan!: GjcLaunchWorktreePlan;
		try {
			({ plan } = await seedUnprovedWorktreeClaim(root, cwd, "dependency-dirty-worktree", async value => {
				const receipt = await prepareBrokerLaunchWorktree(value, { deadlineAt: Date.now() + 10_000 });
				expect(receipt.created).toBe(true);
			}));
			releasePreparedWorktreeBackup(plan);
		} finally {
			setEnsureReusableNodeModulesForTest(undefined, undefined);
		}
		await Bun.write(path.join(plan.worktreePath, "local.env"), "USER_DATA=keep\n");
		const f = await fixture("supported", false, root, false, false, { kind: "absent" });
		try {
			const claim = (await f.store()).claims().find(c => c.lifecycleIdentity === "dependency-dirty-worktree-claim");
			expect(claim?.state).not.toBe("closed");
			expect(await Bun.file(path.join(plan.worktreePath, "local.env")).text()).toBe("USER_DATA=keep\n");
			expect(await fs.stat(path.join(plan.worktreePath, "node_modules")).catch(() => null)).toBeNull();
			expect(
				await fs.stat(path.join(plan.worktreePath, "packages", "a", "node_modules")).catch(() => null),
			).toBeNull();
		} finally {
			await f.dispose();
		}
	});

	it("closes the exact recovered substrate for a no-proof parent launch before admitting replacements", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-found-"));
		const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
		await store.open();
		const mac = "a".repeat(64);
		await store.claimOrJoin("slot-0", mac, mac, "parent-session");
		await store.persistTransition("slot-0", {
			claimId: store.claim("slot-0")!.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "recovered-child",
			launchCwd: root,
		});
		const proof = {
			substrateKind: "headless" as const,
			providerIdentity: "fixture-recovered-child",
			pid: process.pid,
			processIncarnation: processIncarnation(process.pid)!,
		};
		const f = await fixture("supported", false, root, true, false, { kind: "found", proof });
		try {
			expect((await f.store()).claims().find(c => c.lifecycleIdentity === "slot-0")?.state).toBe("closed");
			expect(f.recoverLocator).toEqual({ childSessionId: "recovered-child", cwd: root });
			expect(f.counts).toEqual({ launches: 0, seeds: 0, closes: 1 });
			await f.spawn("replacement");
		} finally {
			await f.dispose();
		}
	});

	it("serializes root reservations across concurrent admissions and reopen; closing retains its slot", async () => {
		const f = await fixture();
		try {
			await f.spawn();
			const source = (await f.store()).listAuthorities()[0]!;
			const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-cap-"));
			const key = await getBrokerIdentityKey(root);
			const store = new SpawnAuthorityStore(root, key);
			await store.open();
			const attempts = await Promise.all(
				Array.from({ length: HOSTED_CHILDREN_PER_ROOT + 1 }, (_, i) =>
					store.claimOrJoin(`slot-${i}`, "a".repeat(64), "a".repeat(64), "root"),
				),
			);
			expect(attempts.filter(value => value.kind === "owner")).toHaveLength(HOSTED_CHILDREN_PER_ROOT);
			expect(attempts.at(-1)).toEqual({ kind: "capacity", cap: HOSTED_CHILDREN_PER_ROOT });
			const claim = store.claim("slot-0")!;
			await store.persistTransition("slot-0", {
				claimId: claim.claimId,
				from: "prepared",
				to: "substrate_starting",
				childId: source.childId,
			});
			const authority = {
				...source,
				ownerSessionId: "root",
				...(source.relation ? { relation: { ...source.relation, parentSessionId: "root" } } : {}),
				claimId: claim.claimId,
				lifecycleIdentity: "slot-0",
			};
			await store.persistTransition("slot-0", {
				claimId: claim.claimId,
				from: "substrate_starting",
				to: "authority_active",
				childId: source.childId,
				authority,
			});
			await store.persistAuthority("slot-0", {
				...authority,
				closeState: "close_requested",
				closeRequestedAt: authority.updatedAt + 1,
				updatedAt: authority.updatedAt + 1,
			});
			const reopened = new SpawnAuthorityStore(root, key);
			await reopened.open();
			expect(await reopened.claimOrJoin("excess", "a".repeat(64), "a".repeat(64), "root")).toEqual({
				kind: "capacity",
				cap: HOSTED_CHILDREN_PER_ROOT,
			});
			await reopened.persistAuthority("slot-0", {
				...reopened.authority("slot-0")!,
				closeState: "closed",
				closedAt: authority.updatedAt + 2,
				updatedAt: authority.updatedAt + 2,
			});
			expect((await reopened.claimOrJoin("replacement", "a".repeat(64), "a".repeat(64), "root")).kind).toBe("owner");
			expect((await reopened.claimOrJoin("independent", "a".repeat(64), "a".repeat(64), "other-root")).kind).toBe(
				"owner",
			);
		} finally {
			await f.dispose();
		}
	});

	it("enters the existing driver only after context install; refuses every pre-install control and replay", async () => {
		const f = await fixture();
		try {
			const result = await f.spawn();
			expect(result).toMatchObject({ ok: true });
			const publicAndDurable =
				JSON.stringify(result) + (await Bun.file(path.join(f.root, "sdk", "spawn-authority.jsonl")).text());
			for (const secret of [
				"persisted-fixture-key",
				"private-endpoint-token",
				"authStore",
				"enableMcpAutoload",
				"leaseId",
				"grantEpoch",
				"signature",
			])
				expect(publicAndDurable).not.toContain(secret);
			expect(f.preInstallResponses).toHaveLength(4);
			for (const response of f.preInstallResponses) expect(response).toMatchObject({ code: "operation_prohibited" });
			expect(f.seedAttempts).toEqual([]);
			expect(f.counts).toEqual({ launches: 1, seeds: 1, closes: 0 });
			const store = await f.store();
			const authority = store.listAuthorities()[0]!;
			expect(authority).toMatchObject({ childId: f.childId, ownerKind: "parent", ownerSessionId: "parent-session" });
			expect(f.broker.parentConnections.owns(authority)).toBe(true);
			expect(f.gate.install(f.frame!)).toBe(false);
			const child = await f.childClient();
			await expect(child.request(f.frame!)).rejects.toMatchObject({ code: "unavailable" });
			expect(
				await child.request({
					type: "control_request",
					operation: "turn.prompt",
					input: { text: "after install" },
				}),
			).toMatchObject({ ok: true });
			expect(f.seedAttempts).toHaveLength(1);
			expect(JSON.stringify(f.observed)).not.toContain("private-endpoint-token");
			expect(JSON.stringify(f.observed)).not.toContain("signature");
			expect(JSON.stringify(f.observed)).not.toContain("authStore");
			expect(await f.spawn()).toMatchObject({ ok: true });
			expect(f.counts.launches).toBe(1);
			expect(f.counts.seeds).toBe(1);
		} finally {
			await f.dispose();
		}
	});

	it("rejects payload authority, an unenrolled socket and fabricated or revoked connection identities before durable ownership", async () => {
		const f = await fixture();
		try {
			const stranger = await f.client();
			await expect(
				stranger.global("subsession.spawn", { task: "child", cwd: f.cwd }, { idempotencyKey: "wrong-socket" }),
			).rejects.toMatchObject({ code: "not_owned" });
			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "child", cwd: f.cwd, ownerSessionId: "parent-session" },
					{ idempotencyKey: "payload" },
				),
			).rejects.toMatchObject({ code: "invalid_input" });
			expect(
				await f.broker.handleRequest("subsession.spawn", { task: "child", cwd: f.cwd }, "fabricated", {}),
			).toMatchObject({ ok: false, error: { code: "not_owned" } });
			f.lease.revoke();
			expect(
				await f.broker.handleRequest("subsession.spawn", { task: "child", cwd: f.cwd }, "revoked", f.connection),
			).toMatchObject({ ok: false, error: { code: "not_owned" } });
			expect((await f.store()).listAuthorities()).toEqual([]);
			expect(f.counts).toEqual({ launches: 0, seeds: 0, closes: 0 });
		} finally {
			await f.dispose();
		}
	});

	it("refuses spawn admission before durable ownership when no viable managed substrate exists", async () => {
		const f = await fixture();
		try {
			f.setSubstrateUnavailable();
			await expect(f.spawn("no-substrate")).rejects.toMatchObject({
				code: "substrate_unavailable",
				message: expect.stringContaining("require tmux"),
			});
			expect(f.counts).toEqual({ launches: 0, seeds: 0, closes: 0 });
			expect((await f.store()).claims()).toEqual([]);
		} finally {
			await f.dispose();
		}
	});

	it("revoking the parent lease aborts later turns and closes the accepted child without reaping grace", async () => {
		const f = await fixture();
		try {
			await f.spawn("accepted-child");
			const prepared = await f.broker.handleRequest(
				"subsession.turn.prepare",
				{ sessionId: f.childId },
				"later-turn-key",
				f.connection,
			);
			expect(prepared).toMatchObject({ ok: true });
			const clientRef = (prepared as { result: { clientRef: string } }).result.clientRef;
			f.setRouterResult({
				status: "in_flight",
				clientRef,
				commandId: "later-command",
				turnId: "later-turn",
			});
			f.setActiveSeedToken("later-command:later-turn");
			f.lease.revoke();
			for (let i = 0; i < 200; i++) {
				if (f.counts.closes === 1 && f.seedAborts.includes("later-command:later-turn")) break;
				await Bun.sleep(10);
			}
			expect(f.counts.closes).toBe(1);
			expect(f.seedAborts).toContain("later-command:later-turn");
			expect((await f.store()).listAuthorities()[0]?.closeState).toBe("closed");
		} finally {
			await f.dispose();
		}
	});

	it("does not publish or launch after a grant/context denial and never echoes callback secrets", async () => {
		const f = await fixture();
		try {
			f.setContextDenied();
			let failure: unknown;
			try {
				await f.spawn();
			} catch (error) {
				failure = error;
			}
			expect(failure).toMatchObject({ code: "not_owned" });
			expect(String(failure)).toContain("persisted auth login");
			expect(String(failure)).not.toContain("private-runtime-key-do-not-disclose");
			expect((await f.store()).listAuthorities()).toEqual([]);
			expect(f.counts.launches).toBe(0);
		} finally {
			await f.dispose();
		}
	});

	it("revocation while the grant challenge is pending fences all effects", async () => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			f.setChallenge(async frame => {
				if (frame.contextRequired) {
					entered.resolve();
					await release.promise;
				}
			});
			const spawn = f.broker.handleRequest("subsession.spawn", { task: "child", cwd: f.cwd }, "race", f.connection);
			await entered.promise;
			f.lease.revoke();
			release.resolve();
			expect(await spawn).toMatchObject({ ok: false, error: { code: "not_owned" } });
			expect((await f.store()).listAuthorities()).toEqual([]);
			expect(f.counts.launches).toBe(0);
		} finally {
			release.resolve();
			await f.dispose();
		}
	});

	it("revocation during private install closes the exact child without publishing ownership or seed", async () => {
		const f = await fixture();
		try {
			f.setBeforeInstall(() => f.lease.revoke());
			const result = await f.broker.handleRequest(
				"subsession.spawn",
				{ task: "child", cwd: f.cwd },
				"install-race",
				f.connection,
			);
			expect(result.ok).toBe(false);
			expect((await f.store()).listAuthorities()).toEqual([]);
			expect(f.counts).toEqual({ launches: 1, seeds: 0, closes: 1 });
		} finally {
			await f.dispose();
		}
	});

	it("revocation while the pre-launch transition persists rolls back and releases the reserved slot", async () => {
		const f = await fixture("supported", true);
		const original = SpawnAuthorityStore.prototype.persistTransition;
		const transition = spyOn(SpawnAuthorityStore.prototype, "persistTransition").mockImplementation(async function (
			this: SpawnAuthorityStore,
			identity,
			update,
			authorize,
		) {
			if (update.from === "prepared" && update.to === "substrate_starting") f.lease.revoke();
			return await original.call(this, identity, update, authorize);
		});
		try {
			const result = await f.broker.handleRequest(
				"subsession.spawn",
				{ task: "child", cwd: f.cwd },
				"prelaunch-race",
				f.connection,
			);
			expect(result).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
			expect(f.counts).toEqual({ launches: 0, seeds: 0, closes: 0 });
			const store = await f.store();
			expect(store.listAuthorities()).toEqual([]);
			expect(store.claims()).toMatchObject([{ state: "closed" }]);
		} finally {
			transition.mockRestore();
			await f.dispose();
		}
	});

	it("revocation while authority publication waits rolls back the unowned child", async () => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = SpawnAuthorityStore.prototype.persistTransition;
		const transition = spyOn(SpawnAuthorityStore.prototype, "persistTransition").mockImplementation(async function (
			this: SpawnAuthorityStore,
			identity,
			update,
			authorize,
		) {
			if (update.to === "authority_active") {
				entered.resolve();
				await release.promise;
			}
			return await original.call(this, identity, update, authorize);
		});
		try {
			const spawn = f.broker.handleRequest(
				"subsession.spawn",
				{ task: "child", cwd: f.cwd },
				"publication-race",
				f.connection,
			);
			await entered.promise;
			f.lease.revoke();
			release.resolve();
			expect((await spawn).ok).toBe(false);
			expect((await f.store()).listAuthorities()).toEqual([]);
			expect(f.counts).toEqual({ launches: 1, seeds: 0, closes: 1 });
		} finally {
			release.resolve();
			transition.mockRestore();
			await f.dispose();
		}
	});

	it("the guarded durable store rechecks after fsync and removes a revoked authority from the journal", async () => {
		const f = await fixture();
		try {
			await f.spawn();
			const source = (await f.store()).listAuthorities()[0]!;
			const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-publish-"));
			const key = await getBrokerIdentityKey(root);
			let current = true;
			const store = new SpawnAuthorityStore(root, key, {
				afterSyncForTest: write => {
					if (write.authority) current = false;
				},
			});
			await store.open();
			const claimed = await store.claimOrJoin("guarded-child", "a".repeat(64));
			if (claimed.kind !== "owner") throw new Error("Expected new claim");
			await store.persistTransition("guarded-child", {
				claimId: claimed.claim.claimId,
				from: "prepared",
				to: "substrate_starting",
				childId: source.childId,
			});
			await expect(
				store.persistTransition(
					"guarded-child",
					{
						claimId: claimed.claim.claimId,
						from: "substrate_starting",
						to: "authority_active",
						childId: source.childId,
						authority: { ...source, claimId: claimed.claim.claimId, lifecycleIdentity: "guarded-child" },
					},
					() => {
						if (!current) throw new Error("revoked");
					},
				),
			).rejects.toThrow("revoked");
			expect(store.authority("guarded-child")).toBeUndefined();
			const reopened = new SpawnAuthorityStore(root, key);
			await reopened.open();
			expect(reopened.authority("guarded-child")).toBeUndefined();
			expect(reopened.claim("guarded-child")?.state).toBe("substrate_starting");
		} finally {
			await f.dispose();
		}
	});

	for (const enableMcpAutoload of [false, true]) {
		it(`binds the parent MCP autoload policy (${enableMcpAutoload}) before child installation`, async () => {
			const f = await fixture();
			try {
				f.context.enableMcpAutoload = enableMcpAutoload;
				await f.spawn();
				expect(f.gate.enableMcpAutoload).toBe(enableMcpAutoload);
				expect(f.counts.seeds).toBe(1);
			} finally {
				await f.dispose();
			}
		});
	}

	for (const restriction of ["readOnly", "plan"] as const) {
		it(`installs the live parent's ${restriction} restriction before the seed`, async () => {
			const f = await fixture();
			try {
				f.context[restriction] = true;
				await f.spawn();
				expect(() => f.gate.assertTool("write")).toThrow("inherited parent restrictions");
				expect(() => f.gate.assertTool("bash")).toThrow("inherited parent restrictions");
				expect(f.counts.seeds).toBe(1);
			} finally {
				await f.dispose();
			}
		});
	}

	it("reports missing plugin policy support before launching for an older verifier", async () => {
		const f = await fixture("legacy-verifier");
		try {
			f.context.disableProjectPlugins = true;
			await expect(f.spawn()).rejects.toMatchObject({
				code: "unavailable",
				message: expect.stringContaining("unsupported_project_plugin_policy"),
			});
			expect(f.counts.launches).toBe(0);
		} finally {
			await f.dispose();
		}
	});

	it("names the missing extension when a V2 child lacks plugin policy support", async () => {
		const f = await fixture("legacy-v2");
		try {
			f.context.disableProjectPlugins = true;
			await expect(f.spawn()).rejects.toMatchObject({
				code: "spawn_failed",
				message: expect.stringContaining(INHERITED_PROJECT_PLUGIN_POLICY),
			});
			expect(f.counts).toEqual({ launches: 1, seeds: 0, closes: 1 });
			expect(f.frame).toBeUndefined();
		} finally {
			await f.dispose();
		}
	});

	for (const mode of ["unsupported", "legacy-v1", "missing"] as const) {
		it(`${mode} install closes the child, retires the claim and permits a new request`, async () => {
			const f = await fixture(mode);
			try {
				await expect(f.spawn()).rejects.toMatchObject({ code: "spawn_failed" });
				expect(f.counts).toEqual({ launches: 1, seeds: 0, closes: 1 });
				expect((await f.store()).listAuthorities()).toEqual([]);
				if (mode !== "missing") expect(f.frame).toBeUndefined();
				expect((await f.store()).claims()[0]?.state).toBe("pre_send_rejected");
				f.setMode("supported");
				expect(await f.spawn("new-request")).toMatchObject({ ok: true });
				expect(f.counts).toEqual({ launches: 2, seeds: 1, closes: 1 });
			} finally {
				await f.dispose();
			}
		});
	}

	for (const failure of ["revoked grant", "runtime-only auth"] as const) {
		it(`rejects ${failure} before ownership or launch`, async () => {
			const f = await fixture();
			try {
				if (failure === "revoked grant") f.revokeGrant();
				else f.setRuntimeKey();
				await expect(f.spawn()).rejects.toMatchObject({ code: "not_owned" });
				expect(f.counts).toEqual({ launches: 0, seeds: 0, closes: 0 });
				expect((await f.store()).listAuthorities()).toEqual([]);
				expect(JSON.stringify(f.observed)).not.toContain("runtime-only-secret");
			} finally {
				await f.dispose();
			}
		});
	}

	it("uses an allowlisted environment for the actual child process, not Broker ambient auth", async () => {
		const f = await fixture();
		const installPaths = {
			LOCALAPPDATA: "D:\\Managed Profile\\Local",
			ProgramFiles: "D:\\Applications",
			"ProgramFiles(x86)": "D:\\Applications (x86)",
		};
		const profileSelectors = {
			USERPROFILE: "C:\\Users\\Hosted Child",
			HOMEPATH: "\\Users\\Hosted Child",
		};
		const ambient = {
			...installPaths,
			...profileSelectors,
			PATHEXT: ".COM;.EXE;.BAT;.CMD",
			GJC_PARENT_ADMISSION_DUMMY_CREDENTIAL: "broker-ambient-secret",
			GJC_NOTIFY: "off",
			GJC_NOTIFICATIONS: "1",
			GJC_NOTIFICATIONS_TOKEN: "broker-only-token",
			GJC_SPAWNED_BY_SESSION: "unrelated-ancestor",
			PUPPETEER_EXECUTABLE_PATH: "broker-only-browser",
		};
		const previous = Object.keys(ambient).map(key => [key, process.env[key]] as const);
		try {
			Object.assign(process.env, ambient);
			await f.spawn();
			expect(f.environment).toMatchObject({
				...installPaths,
				...profileSelectors,
				PATHEXT: ".COM;.EXE;.BAT;.CMD",
				GJC_NOTIFY: "off",
				GJC_NOTIFICATIONS: "0",
				GJC_SPAWNED_BY_SESSION: "parent-session",
				GJC_SPAWNED_BY_STATE_ROOT: path.join(f.root, "parent-state"),
				GJC_PARENT_SDK_ENDPOINT: path.join(f.root, "parent-state", "sdk", "parent-session.json"),
			});
			expect(f.environment.GJC_NOTIFICATIONS_TOKEN).toBeUndefined();
			expect(f.environment.PUPPETEER_EXECUTABLE_PATH).toBeUndefined();
			expect(f.environment.GJC_PARENT_ADMISSION_DUMMY_CREDENTIAL).toBeUndefined();
			const probe = Bun.spawn(
				[
					process.execPath,
					"-e",
					"process.stdout.write(JSON.stringify({credential:process.env.GJC_PARENT_ADMISSION_DUMMY_CREDENTIAL??null,auth:process.env.OPENAI_API_KEY??null}))",
				],
				{ env: f.environment, stdout: "pipe", stderr: "pipe" },
			);
			expect(await new Response(probe.stdout).json()).toEqual({ credential: null, auth: null });
			expect(await probe.exited).toBe(0);
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await f.dispose();
		}
	});

	it("records a deterministic parent relation and serves it only on the owning connection", async () => {
		const f = await fixture("supported", true);
		try {
			const first = (await f.parentConnection.spawn(
				{ task: "child task", cwd: f.cwd, label: "Graph child", toolCallId: "call-graph" },
				"graph-key",
				30_000,
			)) as { ok: true; result: { sessionId: string; cwd: string; relation: unknown } };
			expect(first.ok).toBe(true);
			expect(isSpawnRelationV1(first.result.relation)).toBe(true);
			const relation = first.result.relation as SpawnRelationV1;
			expect(relation).toMatchObject({
				version: 1,
				parentSessionId: "parent-session",
				rootSessionId: "parent-session",
				childSessionId: first.result.sessionId,
				label: "Graph child",
				spawningToolCallId: "call-graph",
			});
			expect(relation.workspace.cwd).toBe(await fs.realpath(f.cwd));
			expect(first.result.cwd).toBe(f.cwd);

			const replay = (await f.parentConnection.spawn(
				{ task: "child task", cwd: f.cwd, label: "Graph child", toolCallId: "call-graph" },
				"graph-key",
				30_000,
			)) as { ok: true; result: { sessionId: string; relation: unknown } };
			expect(replay.result.sessionId).toBe(first.result.sessionId);
			expect(replay.result.relation).toEqual(relation);

			const listed = (await f.parentConnection.relations()) as {
				ok: true;
				result: { relations: { relation: unknown; closeState: string }[] };
			};
			expect(listed.ok).toBe(true);
			expect(listed.result.relations).toHaveLength(1);
			expect(listed.result.relations[0]?.relation).toEqual(relation);
			await expect(f.owner.global("subsession.relations", {}, { connectedOnly: true })).rejects.toMatchObject({
				code: "not_owned",
			});
		} finally {
			await f.dispose();
		}
	});

	it("retains the parent relation across a Broker restart", async () => {
		const f = await fixture("supported", true);
		const root = f.root;
		let relation: SpawnRelationV1 | undefined;
		try {
			const reply = (await f.parentConnection.spawn(
				{ task: "child task", cwd: f.cwd, label: "Restart child" },
				"restart-key",
				30_000,
			)) as { ok: true; result: { relation: unknown } };
			expect(isSpawnRelationV1(reply.result.relation)).toBe(true);
			relation = reply.result.relation as SpawnRelationV1;
		} finally {
			await f.dispose();
		}
		const reopened = await fixture("supported", true, root);
		try {
			const listed = (await reopened.parentConnection.relations()) as {
				ok: true;
				result: { relations: { relation: unknown; closeState: string }[] };
			};
			expect(
				listed.result.relations.find(
					item => isSpawnRelationV1(item.relation) && item.relation.relationId === relation?.relationId,
				),
			).toMatchObject({ relation });
		} finally {
			await reopened.dispose();
		}
	});

	it("withholds spawn relation evidence from ambiguous or root-mismatched same-id rows", async () => {
		const f = await fixture();
		try {
			await f.spawn("relation-root-fence");
			const child = f.rows.find(row => row.sessionId === f.childId)!;
			const relationFor = async () => {
				const response = await f.broker.handleRequest("session.list", {});
				if (!response.ok) throw new Error("session.list failed");
				const result = response.result as {
					sessions: Array<{ sessionId: string; spawnRelation?: unknown }>;
				};
				return result.sessions.find(row => row.sessionId === f.childId)?.spawnRelation;
			};
			expect(await relationFor()).toMatchObject({ childSessionId: f.childId });
			child.ambiguous = true;
			expect(await relationFor()).toBeUndefined();
			child.ambiguous = false;
			const locator = child.locator;
			child.locator = { ...locator, stateRoot: path.join(f.root, "unrelated-state-root") };
			expect(await relationFor()).toBeUndefined();
			child.locator = locator;
			expect(await relationFor()).toBeDefined();
		} finally {
			await f.dispose();
		}
	});

	it("reserves an explicit parent spawn worktree against other launch reservations", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		const planned = planLaunchWorktree(f.cwd, { enabled: true, detached: false, name: "reserved-path" });
		if (!planned.enabled) throw new Error("expected worktree plan");
		let held: Awaited<ReturnType<typeof reserveLaunchWorktree>> = null;
		try {
			held = await reserveLaunchWorktree(f.root, planned.worktreePath);
			expect(held).not.toBeNull();
			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "blocked shared worktree", cwd: f.cwd, worktree: { name: "reserved-path" } },
					{ idempotencyKey: "worktree-reserved-path" },
				),
			).rejects.toMatchObject({ code: "worktree_in_use" });
			expect(f.counts.launches).toBe(0);
			await held!.release();
			held = null;
			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "allowed shared worktree", cwd: f.cwd, worktree: { name: "reserved-path" } },
					{ idempotencyKey: "worktree-reserved-path" },
				),
			).resolves.toMatchObject({ ok: true });
			const released = await reserveLaunchWorktree(f.root, planned.worktreePath);
			expect(released).not.toBeNull();
			await released!.release();
		} finally {
			await held?.release();
			await f.dispose();
		}
	});

	it("keeps a prepared worktree claim unresolved when runtime reconciliation cannot prove cleanup", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-cleanup-guard-"));
		const cwd = path.join(root, "workspace");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(path.join(cwd, ".gitignore"), "/.worktrees/\n");
		await Bun.write(path.join(cwd, "README.md"), "fixture\n");
		for (const args of [
			["init", "-q", "-b", "main"],
			["add", ".gitignore", "README.md"],
			["commit", "-q", "-m", "init"],
		]) {
			const result = Bun.spawnSync(["git", ...args], {
				cwd,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.invalid",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.invalid",
				},
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		}
		const planned = planLaunchWorktree(cwd, { enabled: true, detached: false, name: "cleanup-unproven" });
		if (!planned.enabled) throw new Error("expected worktree plan");
		await fs.mkdir(planned.worktreePath, { recursive: true });
		await Bun.write(path.join(planned.worktreePath, "user-notes.txt"), "keep");
		const identity = await deriveIdempotencyIdentity(root, "subsession.spawn", "parent-session:prepared-cleanup");
		const store = new SpawnAuthorityStore(root, await getBrokerIdentityKey(root));
		await store.open();
		await store.claimOrJoin(identity, "d".repeat(64), "d".repeat(64), "parent-session", {
			version: 1,
			repoRoot: path.resolve(planned.repoRoot),
			worktreePath: path.resolve(planned.worktreePath),
			detached: planned.detached,
			baseRef: planned.baseRef,
			...(planned.branchName ? { branchName: planned.branchName } : {}),
			existedBefore: false,
			branchExistedBefore: false,
			ownershipProof: "cleanup-unproven-proof",
		});
		const f = await fixture("supported", false, root);
		try {
			const response = await f.owner.global(
				"subsession.spawn.reconcile",
				{ cwd: f.cwd },
				{ idempotencyKey: "prepared-cleanup" },
			);
			expect(response).toMatchObject({ ok: true, result: { status: "uncertain" } });
			expect((await f.store()).claims().find(claim => claim.lifecycleIdentity === identity)?.state).toBe("prepared");
			await expect(Bun.file(path.join(planned.worktreePath, "user-notes.txt")).text()).resolves.toBe("keep");
		} finally {
			await f.dispose();
		}
	});

	it("rejects a concurrent spawn reserving the same worktree before the first host is indexed", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let prepared = 0;
		setEnsureLaunchWorktreeForTest(undefined, async plan => {
			prepared += 1;
			started.resolve();
			await release.promise;
			await fs.mkdir(plan.worktreePath, { recursive: true });
			return {
				enabled: true as const,
				cwd: plan.worktreePath,
				created: true,
				reused: false,
				createdBranch: false,
			};
		});
		try {
			const first = f.owner.global(
				"subsession.spawn",
				{ task: "first shared worktree", cwd: f.cwd, worktree: { name: "shared-concurrent" } },
				{ idempotencyKey: "worktree-shared-first" },
			);
			await started.promise;
			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "second shared worktree", cwd: f.cwd, worktree: { name: "shared-concurrent" } },
					{ idempotencyKey: "worktree-shared-second" },
				),
			).rejects.toMatchObject({ code: "worktree_in_use" });
			expect(prepared).toBe(1);
			release.resolve();
			const response = (await first) as { ok: true; result: { sessionId: string } };
			expect(response.ok).toBe(true);
			expect(prepared).toBe(1);
		} finally {
			release.resolve();
			setEnsureLaunchWorktreeForTest(undefined, undefined);
			await f.dispose();
		}
	});

	it("launches explicit named and detached worktrees, rejects occupancy and preserves files on cancellation", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		try {
			const detached = (await f.owner.global(
				"subsession.spawn",
				{ task: "detached child", cwd: f.cwd, worktree: true, label: "Detached", toolCallId: "tool-detached" },
				{ idempotencyKey: "worktree-detached" },
			)) as { ok: true; result: { sessionId: string; cwd: string; relation: unknown } };
			expect(detached.ok).toBe(true);
			expect(isSpawnRelationV1(detached.result.relation)).toBe(true);
			const detachedRelation = detached.result.relation as SpawnRelationV1;
			expect(detachedRelation.workspace.worktree).toMatchObject({ created: true, reused: false });
			expect(detachedRelation.workspace.worktree?.name).toBeUndefined();
			expect(detachedRelation.workspace.worktree?.branch).toBeUndefined();
			expect(await fs.stat(path.join(detachedRelation.workspace.worktree!.path, "README.md"))).toBeTruthy();
			expect(detached.result.cwd).toBe(detachedRelation.workspace.worktree!.path);
			expect(f.requestCwd).toBe(detachedRelation.workspace.worktree!.path);

			const named = (await f.owner.global(
				"subsession.spawn",
				{
					task: "named child",
					cwd: f.cwd,
					worktree: { name: "task-alpha" },
					label: "Named",
					toolCallId: "tool-named",
				},
				{ idempotencyKey: "worktree-named" },
			)) as { ok: true; result: { sessionId: string; relation: unknown } };
			expect(named.ok).toBe(true);
			const namedRelation = named.result.relation as SpawnRelationV1;
			expect(namedRelation.workspace.worktree).toMatchObject({
				name: "task-alpha",
				branch: "task-alpha",
				created: true,
				reused: false,
			});

			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "same worktree", cwd: f.cwd, worktree: { name: "task-alpha" } },
					{ idempotencyKey: "worktree-occupied" },
				),
			).rejects.toMatchObject({ code: "worktree_in_use" });

			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "bad worktree", cwd: f.cwd, worktree: { name: "" } },
					{ idempotencyKey: "worktree-invalid" },
				),
			).rejects.toMatchObject({ code: "invalid_input" });

			const started = Promise.withResolvers<void>();
			let prefixedPath = "";
			setEnsureLaunchWorktreeForTest(undefined, async (plan, options) => {
				prefixedPath = plan.worktreePath;
				await fs.mkdir(plan.worktreePath, { recursive: true });
				await Bun.write(path.join(plan.worktreePath, "user-notes.txt"), "keep these files");
				started.resolve();
				await new Promise<never>((_, reject) => {
					const abort = () => reject(new Error("worktree preparation cancelled"));
					if (options.signal.aborted) abort();
					else options.signal.addEventListener("abort", abort, { once: true });
				});
				return {
					enabled: true as const,
					cwd: plan.worktreePath,
					created: true,
					reused: false,
					createdBranch: false,
				};
			});
			const cancelled = f.owner.global(
				"subsession.spawn",
				{ task: "cancelled worktree", cwd: f.cwd, worktree: { name: "cancel-me" } },
				{ idempotencyKey: "worktree-cancel" },
			);
			await started.promise;
			f.broker.parentConnections.close(f.connection);
			await Promise.race([
				cancelled.then(
					() => undefined,
					() => undefined,
				),
				Bun.sleep(5_000),
			]);
			await expect(Bun.file(path.join(prefixedPath, "user-notes.txt")).text()).resolves.toBe("keep these files");
			expect(f.counts.launches).toBe(2);
		} finally {
			setEnsureLaunchWorktreeForTest(undefined, undefined);
			await f.dispose();
		}
	});

	for (const restriction of ["readOnly", "plan"] as const) {
		it(`blocks model-triggered worktree preparation under parent ${restriction}`, async () => {
			const f = await fixture("supported", false, undefined, false, true);
			let prepared = 0;
			setEnsureLaunchWorktreeForTest(undefined, async plan => {
				prepared += 1;
				return {
					enabled: true as const,
					cwd: plan.worktreePath,
					created: true,
					reused: false,
					createdBranch: false,
				};
			});
			try {
				f.context[restriction] = true;
				await expect(
					f.owner.global(
						"subsession.spawn",
						{ task: "restricted worktree", cwd: f.cwd, worktree: true },
						{ idempotencyKey: `worktree-restricted-${restriction}` },
					),
				).rejects.toMatchObject({ code: "spawn_failed" });
				expect(prepared).toBe(0);
				expect(f.counts.launches).toBe(0);
			} finally {
				setEnsureLaunchWorktreeForTest(undefined, undefined);
				await f.dispose();
			}
		});
	}

	it("blocks model-triggered worktree preparation without parent process-execution authority", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		let prepared = 0;
		let installed = 0;
		setEnsureLaunchWorktreeForTest(undefined, async plan => {
			prepared += 1;
			return {
				enabled: true as const,
				cwd: plan.worktreePath,
				created: true,
				reused: false,
				createdBranch: false,
			};
		});
		setEnsureReusableNodeModulesForTest(undefined, async () => {
			installed += 1;
			return "present";
		});
		try {
			f.context.tools = ["read", "write", "subsession"];
			f.context.processExecution = false;
			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "no-exec-authority worktree", cwd: f.cwd, worktree: true },
					{ idempotencyKey: "worktree-no-exec-authority" },
				),
			).rejects.toMatchObject({ code: "spawn_failed" });
			expect(prepared).toBe(0);
			expect(installed).toBe(0);
			expect(f.counts.launches).toBe(0);
		} finally {
			setEnsureReusableNodeModulesForTest(undefined, undefined);
			setEnsureLaunchWorktreeForTest(undefined, undefined);
			await f.dispose();
		}
	});

	it("releases durable child capacity after failed model-triggered worktree preparation", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		setEnsureLaunchWorktreeForTest(undefined, async () => {
			throw new Error("worktree_path_conflict:test");
		});
		try {
			for (let index = 0; index < HOSTED_CHILDREN_PER_ROOT; index += 1) {
				await expect(
					f.owner.global(
						"subsession.spawn",
						{ task: `failed worktree ${index}`, cwd: f.cwd, worktree: { name: `failed-${index}` } },
						{ idempotencyKey: `worktree-failed-${index}` },
					),
				).rejects.toMatchObject({ code: "spawn_failed" });
			}
			const store = await f.store();
			expect(store.claims()).toHaveLength(HOSTED_CHILDREN_PER_ROOT);
			expect(store.claims().every(claim => claim.state === "closed")).toBe(true);
			expect(await f.spawn("after-failed-worktree-preparations")).toMatchObject({ ok: true });
			expect(f.counts.launches).toBe(1);
		} finally {
			setEnsureLaunchWorktreeForTest(undefined, undefined);
			await f.dispose();
		}
	});

	it("prepares reusable node_modules for parent-spawned worktrees", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		const calls: Array<{ sourceRoot: string; worktreePath: string; signal: AbortSignal; deadlineAt: number }> = [];
		setEnsureLaunchWorktreeForTest(undefined, async plan => {
			await fs.mkdir(plan.worktreePath, { recursive: true });
			return {
				enabled: true as const,
				cwd: plan.worktreePath,
				created: true,
				reused: false,
				createdBranch: true,
				...(plan.branchName ? { branch: plan.branchName } : {}),
			};
		});
		setEnsureReusableNodeModulesForTest(undefined, async (sourceRoot, worktreePath, options) => {
			calls.push({ sourceRoot, worktreePath, signal: options.signal, deadlineAt: options.deadlineAt });
			return "present";
		});
		try {
			const response = await f.owner.global(
				"subsession.spawn",
				{ task: "dependency-ready child", cwd: f.cwd, worktree: { name: "prepare-deps" } },
				{ idempotencyKey: "worktree-prepare-deps" },
			);
			expect(response).toMatchObject({ ok: true });
			expect(calls).toHaveLength(1);
			const planned = planLaunchWorktree(f.cwd, { enabled: true, detached: false, name: "prepare-deps" });
			if (!planned.enabled) throw new Error("expected worktree plan");
			expect(calls[0]!.sourceRoot).toBe(path.resolve(planned.repoRoot));
			expect(calls[0]!.worktreePath).toBe(path.resolve(planned.worktreePath));
			expect(calls[0]!.signal.aborted).toBe(false);
			expect(calls[0]!.deadlineAt).toBeGreaterThan(Date.now());
		} finally {
			setEnsureReusableNodeModulesForTest(undefined, undefined);
			setEnsureLaunchWorktreeForTest(undefined, undefined);
			await f.dispose();
		}
	});

	it("removes a created worktree when dependency preparation times out", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		const planned = planLaunchWorktree(f.cwd, { enabled: true, detached: false, name: "dependency-timeout" });
		if (!planned.enabled) throw new Error("expected worktree plan");
		setEnsureReusableNodeModulesForTest(undefined, async () => {
			throw new DependencyPreparationTimeoutError();
		});
		try {
			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "dependency timeout", cwd: f.cwd, worktree: { name: "dependency-timeout" } },
					{ idempotencyKey: "worktree-dependency-timeout" },
				),
			).rejects.toMatchObject({ code: "dependency_preparation_timeout" });
			expect(f.counts.launches).toBe(0);
			await expect(fs.stat(planned.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
			const branches = Bun.spawnSync(["git", "branch", "--list", "dependency-timeout"], {
				cwd: f.cwd,
				stdout: "pipe",
			});
			expect(branches.stdout.toString().trim()).toBe("");
			const store = await f.store();
			expect(store.claims().every(claim => claim.state === "closed")).toBe(true);
			await expect(f.spawn("after-dependency-timeout")).resolves.toMatchObject({ ok: true });
		} finally {
			setEnsureReusableNodeModulesForTest(undefined, undefined);
			await f.dispose();
		}
	});

	it("retains a dirty worktree when parent-spawn dependency preparation fails", async () => {
		const f = await fixture("supported", false, undefined, false, true);
		const planned = planLaunchWorktree(f.cwd, {
			enabled: true,
			detached: false,
			name: "dependency-race",
		});
		if (!planned.enabled) throw new Error("expected worktree plan");
		setEnsureReusableNodeModulesForTest(undefined, async (_sourceRoot, worktreePath) => {
			await Bun.write(path.join(worktreePath, "user-save.txt"), "important\n");
			throw new DependencyPreparationTimeoutError();
		});
		try {
			await expect(
				f.owner.global(
					"subsession.spawn",
					{ task: "dependency race", cwd: f.cwd, worktree: { name: "dependency-race" } },
					{ idempotencyKey: "worktree-dependency-race" },
				),
			).rejects.toMatchObject({ code: "terminal_uncertain" });
			expect(f.counts.launches).toBe(0);
			expect(await Bun.file(path.join(planned.worktreePath, "user-save.txt")).text()).toBe("important\n");
			const store = await f.store();
			expect(store.claims().find(claim => claim.state === "prepared")?.worktree?.worktreePath).toBe(
				path.resolve(planned.worktreePath),
			);
		} finally {
			setEnsureReusableNodeModulesForTest(undefined, undefined);
			await f.dispose();
		}
	});

	it.skipIf(process.platform === "win32")(
		"does not run a configured post-checkout hook during model-triggered worktree preparation",
		async () => {
			const f = await fixture("supported", false, undefined, false, true);
			try {
				const marker = path.join(f.root, "post-checkout-ran");
				const hook = path.join(f.cwd, ".git", "hooks", "post-checkout");
				await fs.mkdir(path.dirname(hook), { recursive: true });
				await Bun.write(hook, `#!/bin/sh\necho ran >> "${marker}"\n`);
				await fs.chmod(hook, 0o755);
				const response = (await f.owner.global(
					"subsession.spawn",
					{ task: "hook-safe worktree", cwd: f.cwd, worktree: true },
					{ idempotencyKey: "worktree-hook-safe" },
				)) as { ok: true; result: { cwd: string } };
				expect(response.ok).toBe(true);
				await expect(fs.stat(response.result.cwd)).resolves.toBeTruthy();
				expect(await fs.stat(marker).catch(() => null)).toBeNull();
			} finally {
				await f.dispose();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"does not run configured Git smudge or process filters during model-triggered worktree preparation",
		async () => {
			const f = await fixture("supported", false, undefined, false, true);
			try {
				const smudgeMarker = path.join(f.root, "smudge-filter-ran");
				const processMarker = path.join(f.root, "process-filter-ran");
				const run = (...args: string[]) => {
					const result = Bun.spawnSync(["git", ...args], {
						cwd: f.cwd,
						stdout: "pipe",
						stderr: "pipe",
						env: {
							...process.env,
							GIT_CONFIG_NOSYSTEM: "1",
							GIT_AUTHOR_NAME: "Test",
							GIT_AUTHOR_EMAIL: "test@example.invalid",
							GIT_COMMITTER_NAME: "Test",
							GIT_COMMITTER_EMAIL: "test@example.invalid",
						},
					});
					if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
					return result.stdout.toString();
				};
				await Bun.write(path.join(f.cwd, ".gitattributes"), "*.txt filter=gjcsmudge\n*.proc filter=gjcprocess\n");
				await Bun.write(path.join(f.cwd, "filtered.txt"), "raw text\n");
				await Bun.write(path.join(f.cwd, "filtered.proc"), "raw process\n");
				run("add", ".gitattributes", "filtered.txt", "filtered.proc");
				run("commit", "-q", "-m", "add filtered files");
				run("config", "filter.gjcsmudge.smudge", `cat; echo ran >> "${smudgeMarker}"`);
				run("config", "filter.gjcsmudge.required", "true");
				run("config", "filter.gjcprocess.process", `sh -c 'echo ran >> "${processMarker}"; exit 1'`);
				run("config", "filter.gjcprocess.required", "true");
				const response = (await f.owner.global(
					"subsession.spawn",
					{ task: "filter-safe worktree", cwd: f.cwd, worktree: true },
					{ idempotencyKey: "worktree-filter-safe" },
				)) as { ok: true; result: { cwd: string } };
				expect(response.ok).toBe(true);
				await expect(fs.stat(response.result.cwd)).resolves.toBeTruthy();
				expect(await fs.stat(smudgeMarker).catch(() => null)).toBeNull();
				expect(await fs.stat(processMarker).catch(() => null)).toBeNull();
				expect(await Bun.file(path.join(response.result.cwd, "filtered.txt")).text()).toBe("raw text\n");
				expect(await Bun.file(path.join(response.result.cwd, "filtered.proc")).text()).toBe("raw process\n");
			} finally {
				await f.dispose();
			}
		},
	);
});
