import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage, getBundledModel } from "@gajae-code/ai";
import { TempDir } from "@gajae-code/utils";
import { runSessionHost } from "../src/commands/sdk";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { TreeSelectorComponent } from "../src/modes/components/tree-selector";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import { deriveLifecycleDeadlines } from "../src/sdk/broker/lifecycle";
import { PersistentParentBrokerConnection } from "../src/sdk/lifecycle/parent-connection";
import { createLifecycleAgentSession } from "../src/sdk/lifecycle-session";
import { readRetainedSessionMetadata, readSessionMetadata } from "../src/sdk/session-readonly/metadata";
import { bindSessionSubsessions, createSubsessionService } from "../src/sdk/subsession-bootstrap";
import {
	isSpawnRelationV1,
	readSubsessionLinks,
	SPAWN_RELATION_VERSION,
	type SpawnRelationV1,
	SUBSESSION_LINK_CUSTOM_TYPE,
} from "../src/sdk/subsession-relation";
import {
	resolveRetainedTranscriptLinks,
	type SubsessionChild,
	type SubsessionParentAuthority,
	SubsessionService,
	type SubsessionTurn,
} from "../src/sdk/subsession-service";
import { SessionManager, type SessionTreeNode } from "../src/session/session-manager";

beforeAll(() => initTheme());

function relation(overrides: Partial<SpawnRelationV1> & { childSessionId: string }): SpawnRelationV1 {
	return {
		version: SPAWN_RELATION_VERSION,
		relationId: `relation-${overrides.childSessionId}`,
		parentSessionId: "parent-session",
		rootSessionId: "parent-session",
		label: `Child ${overrides.childSessionId}`,
		createdAt: 1_000,
		workspace: {
			cwd: `/workspace/${overrides.childSessionId}`,
			worktreeRoot: null,
		},
		...overrides,
	};
}

function childFor(sessionId: string, relationValue?: SpawnRelationV1): SubsessionChild {
	const initialTurn: SubsessionTurn = Object.freeze({
		clientRef: `${sessionId}-seed`,
		commandId: `${sessionId}-command`,
		turnId: `${sessionId}-turn`,
	});
	return {
		sessionId,
		cwd: `/workspace/${sessionId}`,
		transcriptRef: `session:${sessionId}`,
		initialTurn,
		...(relationValue === undefined ? {} : { relation: relationValue }),
		prompt: async (_, clientRef) => ({ clientRef, commandId: `${clientRef}-command`, turnId: `${clientRef}-turn` }),
		steer: async () => "queued",
		result: async () => ({ status: "in_flight" }),
		read: async () => ({ entries: [], truncated: false, retentionGap: false }),
		subscribe: () => () => {},
		cancelTurn: async () => "cancelled",
		close: async () => "closed",
	};
}

function sessionFile(id: string, messages: string[], cwd = `/workspace/${id}`): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2025-01-01T00:00:00.000Z" }),
		...messages,
	].join("\n")}\n`;
}

function sessionCwdFile(
	id: string,
	cwd: string,
	options: { patchCwd?: string; spawnProvenance?: SpawnRelationV1; body?: string } = {},
): string {
	const records = [
		JSON.stringify({
			type: "session",
			version: 5,
			id,
			cwd,
			timestamp: "2025-01-01T00:00:00.000Z",
			...(options.spawnProvenance === undefined ? {} : { spawnProvenance: options.spawnProvenance }),
		}),
	];
	if (options.body !== undefined) records.push(messageRecord(`${id}-body`, options.body));
	if (options.patchCwd !== undefined)
		records.push(JSON.stringify({ type: "header_patch", patch: { cwd: options.patchCwd } }));
	return `${records.join("\n")}\n`;
}

function messageRecord(id: string, text: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: "2025-01-01T00:00:01.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	});
}

function treeNode(id: string): SessionTreeNode {
	return {
		entry: {
			type: "message",
			id,
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			message: { role: "user", content: id } as never,
		},
		children: [],
	};
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 1_000 && !predicate(); attempt += 1) await Promise.resolve();
	if (!predicate()) throw new Error("Condition was not reached.");
}

describe("durable subsession graph and recovery", () => {
	test("reads valid deduplicated parent links in creation order", () => {
		const older = relation({ childSessionId: "older", createdAt: 10, relationId: "same" });
		const newer = relation({ childSessionId: "newer", createdAt: 20, relationId: "newer" });
		const entries = [
			{ type: "custom", customType: SUBSESSION_LINK_CUSTOM_TYPE, data: newer },
			{ type: "custom", customType: SUBSESSION_LINK_CUSTOM_TYPE, data: older },
			{ type: "custom", customType: SUBSESSION_LINK_CUSTOM_TYPE, data: older },
			{
				type: "custom",
				customType: SUBSESSION_LINK_CUSTOM_TYPE,
				data: { ...newer, workspace: { cwd: "relative" } },
			},
		];
		expect(readSubsessionLinks(entries).map(item => item.childSessionId)).toEqual(["older", "newer"]);
		expect(isSpawnRelationV1(older)).toBe(true);
		expect(isSpawnRelationV1({ ...older, version: 2 })).toBe(false);
	});

	test("rejects transcript relations whose child session id is not canonical", () => {
		const crafted = relation({ childSessionId: "child;touch /tmp/pwn", relationId: "crafted" });
		expect(isSpawnRelationV1(crafted)).toBe(false);
		expect(readSubsessionLinks([{ type: "custom", customType: SUBSESSION_LINK_CUSTOM_TYPE, data: crafted }])).toEqual(
			[],
		);
	});

	test("accepts persisted relations with absolute locators from another operating system", () => {
		const windowsDrive = relation({
			childSessionId: "windows-child",
			createdAt: 10,
			workspace: {
				cwd: "C:\\workspace\\windows-child",
				worktreeRoot: "C:\\workspace\\windows-child",
				worktree: {
					path: "C:\\workspace\\windows-child",
					name: "task-a",
					branch: "task-a",
					created: true,
					reused: false,
				},
			},
		});
		const windowsUnc = relation({
			childSessionId: "unc-child",
			createdAt: 20,
			workspace: {
				cwd: "\\\\server\\share\\windows-child",
				worktreeRoot: "\\\\server\\share\\windows-child",
			},
		});
		expect(isSpawnRelationV1(windowsDrive)).toBe(true);
		expect(isSpawnRelationV1(windowsUnc)).toBe(true);
		expect(
			isSpawnRelationV1(
				relation({
					childSessionId: "drive-relative",
					workspace: { cwd: "C:repo", worktreeRoot: null },
				}),
			),
		).toBe(false);
		expect(
			isSpawnRelationV1(
				relation({
					childSessionId: "relative-worktree",
					workspace: { cwd: "/workspace/child", worktreeRoot: null, worktree: { path: "relative" } },
				}),
			),
		).toBe(false);
		expect(
			readSubsessionLinks([
				{ type: "custom", customType: SUBSESSION_LINK_CUSTOM_TYPE, data: windowsUnc },
				{ type: "custom", customType: SUBSESSION_LINK_CUSTOM_TYPE, data: windowsDrive },
			]).map(link => link.childSessionId),
		).toEqual(["windows-child", "unc-child"]);
	});

	test("writes child provenance into the fresh session header and metadata projection", async () => {
		using temp = TempDir.createSync("@gjc-spawn-provenance-");
		const provenance = relation({
			childSessionId: "child-header",
			workspace: {
				cwd: "/workspace/child-header",
				worktreeRoot: "/workspace/child-header",
				worktree: {
					path: "/workspace/child-header",
					name: "task-a",
					branch: "task-a",
					created: true,
					reused: false,
				},
			},
		});
		const manager = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(temp.path()),
			undefined,
			undefined,
			false,
			{ spawnProvenance: provenance },
		);
		const file = manager.getSessionFile();
		expect(file).toBeDefined();
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		manager.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, provenance);
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ready" }],
			timestamp: 2,
		} as never);
		await manager.flush();
		const records = (await Bun.file(file!).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(records[0]?.spawnProvenance).toEqual(provenance);
		expect(records.some(record => record.customType === SUBSESSION_LINK_CUSTOM_TYPE)).toBe(true);
		const metadata = await readSessionMetadata([file!]);
		expect(metadata[0]?.spawnProvenance).toEqual(provenance);
	});

	test("forwards lifecycle request provenance into lifecycle session construction", async () => {
		using temp = TempDir.createSync("@gjc-lifecycle-forward-");
		const cwd = path.join(temp.path(), "workspace");
		const agentDir = path.join(temp.path(), "agent");
		const stateRoot = path.join(cwd, ".gjc", "state");
		const sessionId = "lifecycle-forward-child";
		const effectMarker = "lifecycle-forward-marker";
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(
			path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`),
			JSON.stringify({ pid: process.pid, effectMarker, incarnation: "test-incarnation" }),
		);
		const names = [
			"GJC_AGENT_DIR",
			"GJC_STATE_ROOT",
			"GJC_LIFECYCLE_REQUEST_ID",
			"GJC_SDK_LIFECYCLE_REQUEST",
			"GJC_SESSION_ID",
		] as const;
		const previous = names.map(name => process.env[name]);
		const provenance = relation({ childSessionId: sessionId });
		let received: unknown;
		try {
			process.env.GJC_AGENT_DIR = agentDir;
			process.env.GJC_STATE_ROOT = stateRoot;
			process.env.GJC_LIFECYCLE_REQUEST_ID = effectMarker;
			process.env.GJC_SESSION_ID = sessionId;
			process.env.GJC_SDK_LIFECYCLE_REQUEST = JSON.stringify({
				operation: "session.create",
				sessionId,
				cwd,
				stateRoot,
				effectMarker,
				spawnProvenance: provenance,
				...deriveLifecycleDeadlines(1_000, 10_000),
			});
			await expect(
				runSessionHost({
					cwd,
					now: () => 1_000,
					sleep: async ms => {
						if (ms > 0) await new Promise<void>(() => {});
					},
					processIncarnation: () => "test-incarnation",
					createLifecycleAgentSession: async (options, owner) => {
						if (!owner) throw new Error("Expected lifecycle startup owner.");
						expect(options?.sessionManager).toBeUndefined();
						received = options?.spawnProvenance;
						return {
							capability: owner.capability,
							rollback: owner.rollback,
							failure: owner.capability.normalizeFailure("registration", "failed", "controlled capture stop"),
							cleanupComplete: true,
						};
					},
				}),
			).rejects.toThrow("controlled capture stop");
			expect(received).toEqual(provenance);
		} finally {
			names.forEach((name, index) => {
				const value = previous[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
		}
	});

	test("writes spawn provenance into persistent lifecycle-created child headers and metadata", async () => {
		using temp = TempDir.createSync("@gjc-lifecycle-header-");
		const cwd = path.join(temp.path(), "workspace");
		const agentDir = path.join(temp.path(), "agent");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const sessionId = "lifecycle-header-child";
		const provenance = relation({
			childSessionId: sessionId,
			parentSessionId: "lifecycle-parent",
			rootSessionId: "lifecycle-parent",
		});
		const previous = [process.env.GJC_LIFECYCLE_REQUEST_ID, process.env.GJC_SESSION_ID];
		const authStorage = await AuthStorage.create(":memory:");
		const settings = Settings.isolated();
		process.env.GJC_LIFECYCLE_REQUEST_ID = "lifecycle-header-marker";
		process.env.GJC_SESSION_ID = sessionId;
		try {
			const created = await createLifecycleAgentSession({
				cwd,
				agentDir,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				toolNames: [],
				spawnProvenance: provenance,
			});
			if ("failure" in created) throw new Error(`Lifecycle session construction failed: ${created.failure.message}`);
			try {
				const manager = created.session.sessionManager;
				expect(manager.getSessionId()).toBe(sessionId);
				await manager.ensureOnDisk();
				const file = manager.getSessionFile();
				expect(file).toBeDefined();
				const records = (await Bun.file(file!).text())
					.trim()
					.split("\n")
					.map(line => JSON.parse(line) as Record<string, unknown>);
				expect(records[0]?.id).toBe(sessionId);
				expect(records[0]?.spawnProvenance).toEqual(provenance);
				const metadata = await readSessionMetadata([file!]);
				expect(metadata[0]?.spawnProvenance).toEqual(provenance);
			} finally {
				await created.session.dispose();
			}
		} finally {
			authStorage.close();
			await settings.close().catch(() => {});
			if (previous[0] === undefined) delete process.env.GJC_LIFECYCLE_REQUEST_ID;
			else process.env.GJC_LIFECYCLE_REQUEST_ID = previous[0];
			if (previous[1] === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous[1];
		}
	});

	test("records the parent transcript link after spawn and forwards explicit worktree metadata", async () => {
		using temp = TempDir.createSync("@gjc-subsession-link-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "sessions")),
		);
		const provenance = relation({
			childSessionId: "live-child",
			label: "Worktree child",
			spawningToolCallId: "tool-1",
			workspace: {
				cwd: "/workspace/live-child",
				worktreeRoot: "/workspace/live-child",
				worktree: {
					path: "/workspace/live-child",
					name: "task-a",
					branch: "task-a",
					created: true,
					reused: false,
				},
			},
		});
		const requests: unknown[] = [];
		const authority: SubsessionParentAuthority = {
			async spawn(input) {
				requests.push(input);
				return childFor("live-child", provenance);
			},
		};
		const service = new SubsessionService(
			authority,
			{ connect: async () => {}, assertCurrent: () => {}, close: async () => {} },
			{ sessionManager: parent, allowPersistedChildren: true },
		);
		try {
			const receipt = await service.spawn({
				requestKey: "call-1",
				prompt: "start",
				label: "Worktree child",
				worktree: { name: "task-a" },
				spawningToolCallId: "tool-1",
			});
			expect(receipt.sessionId).toBe("live-child");
			expect(requests).toEqual([
				{
					requestKey: "call-1",
					prompt: "start",
					label: "Worktree child",
					worktree: { name: "task-a" },
					spawningToolCallId: "tool-1",
				},
			]);
			expect(readSubsessionLinks(parent.getEntries()).map(link => link.relationId)).toEqual([provenance.relationId]);
			expect(service.knownChildLinks()).toEqual([
				{
					sessionId: "live-child",
					label: "Worktree child",
					cwd: "/workspace/live-child",
					hostState: "open",
					relation: provenance,
				},
			]);
		} finally {
			await service.dispose();
		}
	});

	test("reconciles broker relations after restart into closed, offline and unavailable children", async () => {
		using temp = TempDir.createSync("@gjc-subsession-reconcile-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const closedFile = path.join(temp.path(), "closed.jsonl");
		const offlineFile = path.join(temp.path(), "offline.jsonl");
		await Bun.write(
			closedFile,
			sessionFile("closed-child", [messageRecord("m1", "closed history")], "/workspace/closed"),
		);
		await Bun.write(
			offlineFile,
			sessionFile("offline-child", [messageRecord("m2", "offline history")], "/workspace/offline"),
		);
		const closedRelation = relation({
			childSessionId: "closed-child",
			label: "Closed child",
			createdAt: 100,
			workspace: {
				cwd: "/workspace/closed",
				worktreeRoot: "/workspace/closed",
				worktree: { path: "/workspace/closed", name: "task-closed", branch: "task-closed" },
			},
		});
		const offlineRelation = relation({
			childSessionId: "offline-child",
			label: "Offline child",
			createdAt: 200,
			workspace: { cwd: "/workspace/offline", worktreeRoot: null },
		});
		const unavailableRelation = relation({
			childSessionId: "unavailable-child",
			label: "Deleted child",
			createdAt: 300,
			workspace: { cwd: "/workspace/missing", worktreeRoot: null },
		});
		let relationCalls = 0;
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => {
					relationCalls++;
					return {
						ok: true,
						result: {
							relations: [
								{ relation: closedRelation, closeState: "closed" },
								{ relation: offlineRelation, closeState: "active" },
								{ relation: unavailableRelation, closeState: "uncertain" },
							],
						},
					};
				},
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const list = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockImplementation(async cwd => {
			if (cwd === "/workspace/closed")
				return [{ id: "closed-child", path: closedFile, cwd: "/workspace/closed" }] as never;
			if (cwd === "/workspace/offline")
				return [{ id: "offline-child", path: offlineFile, cwd: "/workspace/offline" }] as never;
			return [];
		});
		try {
			const retained = await service.loadRetainedChildren();
			expect(relationCalls).toBe(1);
			expect(retained).toEqual([
				{
					sessionId: "closed-child",
					label: "Closed child",
					cwd: "/workspace/closed",
					hostState: "closed",
					relation: closedRelation,
					sessionFile: closedFile,
				},
				{
					sessionId: "offline-child",
					label: "Offline child",
					cwd: "/workspace/offline",
					hostState: "offline",
					relation: offlineRelation,
					sessionFile: offlineFile,
				},
				{
					sessionId: "unavailable-child",
					label: "Deleted child",
					cwd: "/workspace/missing",
					hostState: "unavailable",
					relation: unavailableRelation,
				},
			]);
			expect(service.knownChildLinks().map(child => [child.sessionId, child.hostState])).toEqual([
				["closed-child", "closed"],
				["offline-child", "offline"],
				["unavailable-child", "unavailable"],
			]);
			expect(readSubsessionLinks(parent.getEntries()).map(link => link.childSessionId)).toEqual([
				"closed-child",
				"offline-child",
				"unavailable-child",
			]);
			await service.loadRetainedChildren();
			expect(readSubsessionLinks(parent.getEntries())).toHaveLength(3);
			expect(service.retainedRoster()).toHaveLength(3);
		} finally {
			list.mockRestore();
			await service.dispose();
		}
	});

	test("overlapping retained loads ending in reverse order keep the newer result without a stale roster change", async () => {
		using temp = TempDir.createSync("@gjc-subsession-retained-overlap-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const overlapRelation = relation({ childSessionId: "overlap-child", createdAt: 10 });
		const olderFile = path.join(temp.path(), "older.jsonl");
		const newerFile = path.join(temp.path(), "newer.jsonl");
		await Bun.write(olderFile, sessionFile("overlap-child", [messageRecord("older", "older history")]));
		await Bun.write(newerFile, sessionFile("overlap-child", [messageRecord("newer", "newer history")]));
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({
					ok: true,
					result: { relations: [{ relation: overlapRelation, closeState: "active" }] },
				}),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const inventories: PromiseWithResolvers<readonly unknown[]>[] = [];
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockImplementation(async () => {
			const deferred = Promise.withResolvers<readonly unknown[]>();
			inventories.push(deferred);
			return (await deferred.promise) as never;
		});
		const rosterChanges: Array<string | undefined> = [];
		const unsubscribe = service.onRosterChange(() => {
			rosterChanges.push(service.retainedRoster()[0]?.sessionFile);
		});
		try {
			const olderLoad = service.loadRetainedChildren();
			await waitFor(() => inventories.length === 1);
			const newerLoad = service.loadRetainedChildren();
			await waitFor(() => inventories.length === 2);
			inventories[1]!.resolve([
				{ id: "overlap-child", path: newerFile, cwd: "/workspace/overlap-child", spawnProvenance: overlapRelation },
			]);
			expect(await newerLoad).toMatchObject([{ sessionId: "overlap-child", sessionFile: newerFile }]);
			expect(rosterChanges).toEqual([newerFile]);
			inventories[0]!.resolve([
				{ id: "overlap-child", path: olderFile, cwd: "/workspace/overlap-child", spawnProvenance: overlapRelation },
			]);
			expect(await olderLoad).toMatchObject([{ sessionId: "overlap-child", sessionFile: newerFile }]);
			expect(service.retainedRoster()).toMatchObject([{ sessionId: "overlap-child", sessionFile: newerFile }]);
			expect(rosterChanges).toEqual([newerFile]);
		} finally {
			unsubscribe();
			scoped.mockRestore();
			await service.dispose();
		}
	});

	test("overlapping retained loads ending in start order both publish", async () => {
		using temp = TempDir.createSync("@gjc-subsession-retained-order-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const orderRelation = relation({ childSessionId: "order-child", createdAt: 10 });
		const firstFile = path.join(temp.path(), "first.jsonl");
		const secondFile = path.join(temp.path(), "second.jsonl");
		await Bun.write(firstFile, sessionFile("order-child", [messageRecord("first", "first history")]));
		await Bun.write(secondFile, sessionFile("order-child", [messageRecord("second", "second history")]));
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({
					ok: true,
					result: { relations: [{ relation: orderRelation, closeState: "active" }] },
				}),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const inventories: PromiseWithResolvers<readonly unknown[]>[] = [];
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockImplementation(async () => {
			const deferred = Promise.withResolvers<readonly unknown[]>();
			inventories.push(deferred);
			return (await deferred.promise) as never;
		});
		const rosterChanges: Array<string | undefined> = [];
		const unsubscribe = service.onRosterChange(() => {
			rosterChanges.push(service.retainedRoster()[0]?.sessionFile);
		});
		try {
			const firstLoad = service.loadRetainedChildren();
			await waitFor(() => inventories.length === 1);
			const secondLoad = service.loadRetainedChildren();
			await waitFor(() => inventories.length === 2);
			inventories[0]!.resolve([
				{ id: "order-child", path: firstFile, cwd: "/workspace/order-child", spawnProvenance: orderRelation },
			]);
			expect(await firstLoad).toMatchObject([{ sessionId: "order-child", sessionFile: firstFile }]);
			expect(rosterChanges).toEqual([firstFile]);
			inventories[1]!.resolve([
				{ id: "order-child", path: secondFile, cwd: "/workspace/order-child", spawnProvenance: orderRelation },
			]);
			expect(await secondLoad).toMatchObject([{ sessionId: "order-child", sessionFile: secondFile }]);
			expect(service.retainedRoster()).toMatchObject([{ sessionId: "order-child", sessionFile: secondFile }]);
			expect(rosterChanges).toEqual([firstFile, secondFile]);
		} finally {
			unsubscribe();
			scoped.mockRestore();
			await service.dispose();
		}
	});

	test("a retained load that ends after dispose publishes nothing", async () => {
		using temp = TempDir.createSync("@gjc-subsession-retained-disposed-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const disposedRelation = relation({ childSessionId: "disposed-child", createdAt: 10 });
		const disposedFile = path.join(temp.path(), "disposed.jsonl");
		await Bun.write(disposedFile, sessionFile("disposed-child", [messageRecord("disposed", "disposed history")]));
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({
					ok: true,
					result: { relations: [{ relation: disposedRelation, closeState: "active" }] },
				}),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const inventories: PromiseWithResolvers<readonly unknown[]>[] = [];
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockImplementation(async () => {
			const deferred = Promise.withResolvers<readonly unknown[]>();
			inventories.push(deferred);
			return (await deferred.promise) as never;
		});
		let rosterChanges = 0;
		const unsubscribe = service.onRosterChange(() => {
			rosterChanges += 1;
		});
		try {
			const load = service.loadRetainedChildren();
			await waitFor(() => inventories.length === 1);
			await service.dispose();
			inventories[0]!.resolve([
				{
					id: "disposed-child",
					path: disposedFile,
					cwd: "/workspace/disposed-child",
					spawnProvenance: disposedRelation,
				},
			]);
			expect(await load).toEqual([]);
			expect(service.retainedRoster()).toEqual([]);
			expect(rosterChanges).toBe(0);
		} finally {
			unsubscribe();
			scoped.mockRestore();
			await service.dispose();
		}
	});

	test("resolves retained worktree transcripts by session id after the worktree directory is removed", async () => {
		using temp = TempDir.createSync("@gjc-subsession-removed-worktree-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const retainedFile = path.join(temp.path(), "worktree-child.jsonl");
		await Bun.write(
			retainedFile,
			sessionFile("worktree-child", [messageRecord("m1", "kept history")], "/workspace/removed-worktree"),
		);
		const worktreeRelation = relation({
			childSessionId: "worktree-child",
			label: "Removed worktree child",
			workspace: {
				cwd: "/workspace/removed-worktree",
				worktreeRoot: "/workspace/removed-worktree",
				worktree: { path: "/workspace/removed-worktree", name: "task-removed", branch: "task-removed" },
			},
		});
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({
					ok: true,
					result: { relations: [{ relation: worktreeRelation, closeState: "closed" }] },
				}),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		let inventoryAgentDir: string | undefined;
		const inventory = spyOn(SessionManager, "listAll").mockImplementation(async (_storage, agentDir) => {
			inventoryAgentDir = agentDir;
			return [{ id: "worktree-child", path: retainedFile, cwd: "/workspace/removed-worktree" } as never];
		});
		try {
			const retained = await service.loadRetainedChildren();
			expect(inventoryAgentDir).toBe(temp.path());
			expect(retained).toEqual([
				{
					sessionId: "worktree-child",
					label: "Removed worktree child",
					cwd: "/workspace/removed-worktree",
					hostState: "closed",
					relation: worktreeRelation,
					sessionFile: retainedFile,
				},
			]);
			expect(service.knownChildLinks()).toMatchObject([
				{ sessionId: "worktree-child", hostState: "closed", sessionFile: retainedFile },
			]);
			expect(readSubsessionLinks(parent.getEntries()).map(link => link.childSessionId)).toEqual(["worktree-child"]);
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("closed live child with a saved transcript resolves through the retained summary path", async () => {
		using temp = TempDir.createSync("@gjc-closed-live-child-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const closedFile = path.join(temp.path(), "closed-live.jsonl");
		await Bun.write(closedFile, sessionFile("closed-live", [messageRecord("m1", "closed live history")]));
		const closedRelation = relation({ childSessionId: "closed-live", label: "Closed live child" });
		let closeCalls = 0;
		const child: SubsessionChild = {
			...childFor("closed-live", closedRelation),
			close: async () => {
				closeCalls += 1;
				return "closed";
			},
		};
		const service = new SubsessionService(
			{ spawn: async () => child },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({
					ok: true,
					result: { relations: [{ relation: closedRelation, closeState: "closed" }] },
				}),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([
			{ id: "closed-live", path: closedFile, cwd: "/workspace/closed-live" } as never,
		]);
		try {
			const receipt = await service.spawn({
				requestKey: "closed-live-open",
				prompt: "work",
				label: "Closed live child",
			});
			expect(await service.cancel(receipt.handle, { scope: "session" })).toBe("closed");
			expect(closeCalls).toBe(1);
			await service.loadRetainedChildren();
			expect(service.focusRoster().some(child => child.sessionId === "closed-live")).toBe(false);
			expect(service.retainedRoster()).toContainEqual({
				sessionId: "closed-live",
				label: "Closed live child",
				cwd: "/workspace/closed-live",
				hostState: "closed",
				relation: closedRelation,
				sessionFile: closedFile,
			});
			expect(service.knownChildLinks()).toMatchObject([
				{ sessionId: "closed-live", hostState: "closed", sessionFile: closedFile },
			]);
			const registry = new SessionObserverRegistry();
			registry.setMainSession();
			const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
				hosted: () => [
					{
						sessionId: "open-other",
						label: "Open other",
						cwd: "/workspace/open-other",
						hostState: "open",
						handle: "open-other-handle",
						turn: { clientRef: "open-other-ref", commandId: "cmd", turnId: "turn" },
					},
					...service.focusRoster(),
					...service.retainedRoster(),
				],
			});
			expect(overlay.focusChild("closed-live")).toBe(true);
			const view = Bun.stripANSI(overlay.render(100).join("\n"));
			expect(view).toContain("closed live history");
			expect(view).toContain("Read-only retained transcript");
			overlay.dispose();
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("tree selector toggles to the child graph and opens a retained child by session id", () => {
		const selected: string[] = [];
		const copiedAttach: string[] = [];
		const onSelect = (sessionId: string) => selected.push(sessionId);
		const child = relation({
			childSessionId: "worktree-child",
			label: "Cross worktree child",
			workspace: {
				cwd: "/workspace/worktree-child",
				worktreeRoot: "/workspace/worktree-child",
				worktree: { path: "/workspace/worktree-child", name: "task-graph", branch: "task-graph" },
			},
		});
		const selector = new TreeSelectorComponent(
			[treeNode("entry-a")],
			"entry-a",
			40,
			() => {},
			() => {},
			undefined,
			"default",
			{
				children: [
					{
						sessionId: "worktree-child",
						label: "Cross worktree child",
						cwd: "/workspace/worktree-child",
						hostState: "offline",
						relation: child,
						sessionFile: "/tmp/does-not-matter.jsonl",
					},
					{
						sessionId: "deleted-child",
						label: "Deleted child",
						cwd: "/workspace/deleted",
						hostState: "unavailable",
					},
				],
				onSelect: onSelect,
				onAttach: sessionId => {
					copiedAttach.push(`gjc attach ${sessionId}`);
				},
				attachAgentDir: "/tmp/gjc agent",
			},
		);
		selector.handleInput("\t");
		const rendered = Bun.stripANSI(selector.render(120).join("\n"));
		expect(rendered).toContain("Cross worktree child (worktree-child)");
		expect(rendered).toContain("worktree task-graph (task-graph)");
		expect(rendered).toContain("deleted-child");
		expect(rendered).toContain("(1/2)");
		expect(rendered).toContain(
			"Attach from another terminal: gjc attach worktree-child --agent-dir '/tmp/gjc agent'  a:copy command",
		);
		selector.handleInput("a");
		expect(copiedAttach).toEqual(["gjc attach worktree-child"]);
		expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain(
			"Copied attach command: gjc attach worktree-child --agent-dir '/tmp/gjc agent'",
		);
		selector.handleInput("\n");
		expect(selected).toEqual(["worktree-child"]);
		selector.handleInput("\x1b");
		expect(selected).toEqual(["worktree-child"]);
	});

	test("tree selector refuses attach commands for non-canonical child session ids", () => {
		const copiedAttach: string[] = [];
		const selector = new TreeSelectorComponent(
			[treeNode("entry-a")],
			"entry-a",
			40,
			() => {},
			() => {},
			undefined,
			"default",
			{
				children: [
					{
						sessionId: "crafted-child;touch /tmp/pwn",
						label: "Crafted child",
						cwd: "/workspace/crafted",
						hostState: "unavailable",
					},
				],
				onSelect: () => {},
				onAttach: sessionId => {
					copiedAttach.push(`gjc attach ${sessionId}`);
				},
			},
		);
		selector.handleInput("\t");
		const rendered = Bun.stripANSI(selector.render(120).join("\n"));
		expect(rendered).not.toContain("gjc attach");
		expect(rendered).not.toContain("a:copy command");
		selector.handleInput("a");
		expect(copiedAttach).toEqual([]);
		expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain(
			"Attach command unavailable for this session id.",
		);
	});

	test("tree selector hides attach commands for closed children", () => {
		const copiedAttach: string[] = [];
		const selector = new TreeSelectorComponent(
			[treeNode("entry-a")],
			"entry-a",
			40,
			() => {},
			() => {},
			undefined,
			"default",
			{
				children: [
					{
						sessionId: "closed-child",
						label: "Closed child",
						cwd: "/workspace/closed",
						hostState: "closed",
					},
				],
				onSelect: () => {},
				onAttach: sessionId => {
					copiedAttach.push(`gjc attach ${sessionId}`);
				},
				attachAgentDir: "/tmp/gjc agent",
			},
		);
		selector.handleInput("\t");
		const rendered = Bun.stripANSI(selector.render(120).join("\n"));
		expect(rendered).toContain("Closed child (closed-child)");
		expect(rendered).not.toContain("gjc attach");
		expect(rendered).not.toContain("a:copy command");
		selector.handleInput("a");
		expect(copiedAttach).toEqual([]);
		expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain(
			"Attach command unavailable for a closed child session.",
		);
	});

	test("tree selector attach copy waits for delivery and reports failure", async () => {
		const pending: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
		let renders = 0;
		const selector = new TreeSelectorComponent(
			[treeNode("entry-a")],
			"entry-a",
			40,
			() => {},
			() => {},
			undefined,
			"default",
			{
				children: [
					{
						sessionId: "worktree-child",
						label: "Cross worktree child",
						cwd: "/workspace/worktree-child",
						hostState: "offline",
					},
				],
				onSelect: () => {},
				onAttach: () => {
					const deferred = Promise.withResolvers<void>();
					pending.push(deferred);
					return deferred.promise;
				},
				attachAgentDir: "/tmp/gjc agent",
				requestRender: () => {
					renders += 1;
				},
			},
		);
		selector.handleInput("\t");
		selector.handleInput("a");
		await Promise.resolve();
		expect(pending).toHaveLength(1);
		const waiting = Bun.stripANSI(selector.render(120).join("\n"));
		expect(waiting).toContain("Copying attach command: gjc attach worktree-child --agent-dir '/tmp/gjc agent'");
		expect(waiting).not.toContain("Copied attach command:");
		const rendersBeforeResolve = renders;
		pending[0]!.resolve();
		await Bun.sleep(0);
		expect(renders).toBeGreaterThan(rendersBeforeResolve);
		expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain(
			"Copied attach command: gjc attach worktree-child --agent-dir '/tmp/gjc agent'",
		);
		selector.handleInput("a");
		await Promise.resolve();
		expect(pending).toHaveLength(2);
		pending[1]!.reject(new Error("ssh clipboard delivery failed"));
		await Bun.sleep(0);
		const failed = Bun.stripANSI(selector.render(120).join("\n"));
		expect(failed).toContain("Failed to copy attach command:");
		expect(failed).toContain("ssh clipboard delivery failed");
		expect(failed).not.toContain("Copied attach command:");
	});

	test("tree selector reconciles durable relations before assembling the child graph", async () => {
		using temp = TempDir.createSync("@gjc-tree-reconcile-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const fakeSession = {
			isDisposed: false,
			registerToolSessionTransitionCleanup: () => () => {},
		} as never;
		const loadGate = Promise.withResolvers<void>();
		let loadFinished = false;
		const load = spyOn(SubsessionService.prototype, "loadRetainedChildren").mockImplementation(async () => {
			await loadGate.promise;
			loadFinished = true;
			return [];
		});
		const known = spyOn(SubsessionService.prototype, "knownChildLinks").mockImplementation(() => {
			expect(loadFinished).toBe(true);
			return [];
		});
		const cleanup = bindSessionSubsessions(fakeSession, {
			agentDir: temp.path(),
			cwd: temp.path(),
			sessionManager: parent,
			allowPersistedChildren: true,
			grant: { revoke: () => {} } as never,
			jobs: { manager: {} as never, ownerId: "tree-reconcile" },
		});
		const editorContainer = { clear: () => {}, addChild: () => {}, detachChild: () => {} };
		const ctx = {
			settings: { get: () => undefined, getAgentDir: () => temp.path() },
			editorContainer,
			editor: {},
			keybindings: { getDisplayString: () => "" },
			ui: { setFocus: () => {}, requestRender: () => {}, terminal: { rows: 40 } },
			session: fakeSession,
			sessionManager: parent,
			isStopped: () => false,
			showStatus: () => {},
			restoreComposer: () => {},
		} as never;
		try {
			const pending = new SelectorController(ctx).showTreeSelector();
			await Bun.sleep(0);
			expect(load).toHaveBeenCalledTimes(1);
			expect(known).not.toHaveBeenCalled();
			loadGate.resolve();
			await pending;
			expect(known).toHaveBeenCalledTimes(1);
		} finally {
			load.mockRestore();
			known.mockRestore();
			await cleanup();
		}
	});

	test("hub overlay opens a retained transcript read-only and handles an incomplete trailing record", async () => {
		using temp = TempDir.createSync("@gjc-retained-overlay-");
		const file = path.join(temp.path(), "retained.jsonl");
		await Bun.write(
			file,
			`${sessionFile("retained-child", [messageRecord("m1", "retained history")])}{"type":"message","id":"partial"`,
		);
		const retained = {
			sessionId: "retained-child",
			label: "Offline retained child",
			cwd: "/workspace/retained",
			hostState: "offline" as const,
			relation: relation({ childSessionId: "retained-child" }),
			sessionFile: file,
		};
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], { hosted: () => [retained] });
		const view = () => Bun.stripANSI(overlay.render(100).join("\n"));
		expect(view()).toContain("retained history");
		expect(view()).toContain("Offline retained child");
		expect(view()).toContain("[GJC]");
		expect(view()).not.toContain("partial");
		overlay.handleInput("i");
		expect(view()).not.toContain("Prompt");
	});

	test("keeps the newest 256 transcript links consistently across readers", async () => {
		using temp = TempDir.createSync("@gjc-link-window-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		for (let index = 0; index < 300; index += 1) {
			parent.appendCustomEntry(
				SUBSESSION_LINK_CUSTOM_TYPE,
				relation({
					childSessionId: `child-${String(index).padStart(3, "0")}`,
					relationId: `rel-${index}`,
					createdAt: index + 1,
				}),
			);
		}
		const links = readSubsessionLinks(parent.getEntries());
		expect(links).toHaveLength(256);
		expect(links[0]?.childSessionId).toBe("child-044");
		expect(links[255]?.childSessionId).toBe("child-299");
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{ connect: async () => {}, assertCurrent: () => {}, close: async () => {} },
			{ sessionManager: parent, allowPersistedChildren: true },
		);
		try {
			const known = service.knownChildLinks();
			expect(known).toHaveLength(256);
			expect(known[0]?.sessionId).toBe("child-044");
			expect(known[255]?.sessionId).toBe("child-299");
		} finally {
			await service.dispose();
		}
	});

	test("resolves linked child transcripts read-only when Broker reconciliation fails or omits a relation", async () => {
		using temp = TempDir.createSync("@gjc-link-offline-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linkedFile = path.join(temp.path(), "linked-child.jsonl");
		await Bun.write(linkedFile, sessionFile("linked-child", [messageRecord("m1", "linked history")]));
		const linked = relation({ childSessionId: "linked-child", label: "Linked child" });
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([
			{ id: "linked-child", path: linkedFile, cwd: "/workspace/linked-child" } as never,
		]);
		const unavailable = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => {
					throw new Error("broker unavailable");
				},
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const omitting = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({
					ok: true,
					result: {
						relations: [{ relation: relation({ childSessionId: "broker-other" }), closeState: "closed" }],
					},
				}),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		try {
			const expected = [
				{
					sessionId: "linked-child",
					label: "Linked child",
					cwd: "/workspace/linked-child",
					hostState: "offline" as const,
					relation: linked,
					sessionFile: linkedFile,
				},
			];
			const resolved = await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path());
			expect(resolved).toEqual(expected);
			expect("handle" in resolved[0]!).toBe(false);
			expect(await unavailable.loadRetainedChildren()).toEqual(expected);
			expect(unavailable.knownChildLinks()).toMatchObject([
				{ sessionId: "linked-child", hostState: "offline", sessionFile: linkedFile },
			]);
			const omitted = await omitting.loadRetainedChildren();
			expect(omitted.find(child => child.sessionId === "linked-child")).toEqual(expected[0]);
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
			await unavailable.dispose();
			await omitting.dispose();
		}
	});

	test("resolves a linked child transcript whose relation has another platform's locator", async () => {
		using temp = TempDir.createSync("@gjc-link-mixed-os-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linkedFile = path.join(temp.path(), "linked-child.jsonl");
		await Bun.write(
			linkedFile,
			sessionFile("linked-child", [messageRecord("m1", "linked history")], "C:\\workspace\\linked-child"),
		);
		const linked = relation({
			childSessionId: "linked-child",
			label: "Windows child",
			workspace: { cwd: "C:\\workspace\\linked-child", worktreeRoot: "C:\\workspace\\linked-child" },
		});
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([
			{ id: "linked-child", path: linkedFile, cwd: "C:\\workspace\\linked-child" } as never,
		]);
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => {
					throw new Error("broker unavailable");
				},
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		try {
			const expected = [
				{
					sessionId: "linked-child",
					label: "Windows child",
					cwd: "C:\\workspace\\linked-child",
					hostState: "offline" as const,
					relation: linked,
					sessionFile: linkedFile,
				},
			];
			expect(await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path())).toEqual(expected);
			expect(await service.loadRetainedChildren()).toEqual(expected);
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("production subsession wiring forwards Broker relation recovery", async () => {
		using temp = TempDir.createSync("@gjc-bootstrap-relations-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linkedFile = path.join(temp.path(), "broker-child.jsonl");
		await Bun.write(linkedFile, sessionFile("broker-child", [messageRecord("m1", "broker history")]));
		const brokerRelation = relation({ childSessionId: "broker-child", label: "Broker child" });
		const connect = spyOn(PersistentParentBrokerConnection.prototype, "connect").mockResolvedValue();
		const assertCurrent = spyOn(PersistentParentBrokerConnection.prototype, "assertCurrent").mockImplementation(
			() => {},
		);
		const relations = spyOn(PersistentParentBrokerConnection.prototype, "relations").mockResolvedValue({
			ok: true,
			result: { relations: [{ relation: brokerRelation, closeState: "closed" }] },
		});
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([
			{ id: "broker-child", path: linkedFile, cwd: "/workspace/broker-child" } as never,
		]);
		const service = createSubsessionService(
			{
				agentDir: temp.path(),
				cwd: temp.path(),
				sessionManager: parent,
				allowPersistedChildren: true,
				grant: { revoke: () => {} } as never,
				jobs: { manager: {} as never, ownerId: "bootstrap-relations" },
			},
			() => ({ start: async () => {}, stop: async () => {} }) as never,
		);
		try {
			expect(await service.loadRetainedChildren()).toEqual([
				{
					sessionId: "broker-child",
					label: "Broker child",
					cwd: "/workspace/broker-child",
					hostState: "closed",
					relation: brokerRelation,
					sessionFile: linkedFile,
				},
			]);
			expect(relations).toHaveBeenCalledTimes(1);
			expect(readSubsessionLinks(parent.getEntries()).map(link => link.childSessionId)).toEqual(["broker-child"]);
		} finally {
			connect.mockRestore();
			assertCurrent.mockRestore();
			relations.mockRestore();
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("disambiguates duplicate session ids by relation workspace/provenance and marks remaining ambiguity unavailable", async () => {
		using temp = TempDir.createSync("@gjc-duplicate-transcripts-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const duplicate = relation({
			childSessionId: "duplicate-child",
			label: "Duplicate child",
			workspace: {
				cwd: "/workspace/duplicate-child",
				worktreeRoot: "/workspace/duplicate-child",
				worktree: { path: "/workspace/duplicate-child", name: "dup", branch: "dup" },
			},
		});
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, duplicate);
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const wrongWorkspace = path.join(temp.path(), "wrong-workspace.jsonl");
		const matchingWorkspace = path.join(temp.path(), "matching-workspace.jsonl");
		const matchingProvenance = path.join(temp.path(), "matching-provenance.jsonl");
		const copiedAmbiguous = path.join(temp.path(), "copied-ambiguous.jsonl");
		const inventory = spyOn(SessionManager, "listAll");
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => {
					throw new Error("broker unavailable");
				},
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		try {
			await Bun.write(wrongWorkspace, sessionCwdFile("duplicate-child", "/workspace/other"));
			await Bun.write(matchingWorkspace, sessionCwdFile("duplicate-child", "/workspace/duplicate-child"));
			await Bun.write(matchingProvenance, sessionCwdFile("duplicate-child", "/workspace/other"));
			await Bun.write(copiedAmbiguous, sessionCwdFile("duplicate-child", "/workspace/duplicate-child"));
			inventory.mockResolvedValue([
				{ id: "duplicate-child", path: wrongWorkspace, cwd: "/workspace/other" } as never,
				{ id: "duplicate-child", path: matchingWorkspace, cwd: "/workspace/duplicate-child" } as never,
			]);
			expect((await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path()))[0]).toMatchObject({
				hostState: "offline",
				sessionFile: matchingWorkspace,
			});
			inventory.mockResolvedValue([
				{ id: "duplicate-child", path: wrongWorkspace, cwd: "/workspace/other" } as never,
				{
					id: "duplicate-child",
					path: matchingProvenance,
					cwd: "/workspace/other",
					spawnProvenance: duplicate,
				} as never,
			]);
			expect((await service.loadRetainedChildren())[0]).toMatchObject({
				hostState: "offline",
				sessionFile: matchingProvenance,
			});
			inventory.mockResolvedValue([
				{ id: "duplicate-child", path: matchingWorkspace, cwd: "/workspace/duplicate-child" } as never,
				{ id: "duplicate-child", path: copiedAmbiguous, cwd: "/workspace/duplicate-child" } as never,
			]);
			const resolved = await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path());
			expect(resolved[0]?.hostState).toBe("unavailable");
			expect(resolved[0]?.sessionFile).toBeUndefined();
			const retained = await service.loadRetainedChildren();
			expect(retained[0]?.hostState).toBe("unavailable");
			expect(retained[0]?.sessionFile).toBeUndefined();
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("disambiguates duplicate unproven transcripts by effective trailing cwd patches", async () => {
		using temp = TempDir.createSync("@gjc-duplicate-patched-cwd-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const duplicate = relation({
			childSessionId: "patched-duplicate-child",
			label: "Patched duplicate child",
			workspace: {
				cwd: "/workspace/patched-duplicate-child",
				worktreeRoot: null,
			},
		});
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, duplicate);
		const stalePath = path.join(temp.path(), "stale-header.jsonl");
		const movedPath = path.join(temp.path(), "moved-header.jsonl");
		const header = (cwd: string) =>
			JSON.stringify({
				type: "session",
				version: 5,
				id: "patched-duplicate-child",
				cwd,
				timestamp: "2025-01-01T00:00:00.000Z",
			});
		const patch = (cwd: string) => JSON.stringify({ type: "header_patch", patch: { cwd } });
		await Bun.write(
			stalePath,
			`${[header("/workspace/patched-duplicate-child"), patch("/workspace/other")].join("\n")}\n`,
		);
		await Bun.write(
			movedPath,
			`${[header("/workspace/other"), patch("/workspace/patched-duplicate-child")].join("\n")}\n`,
		);
		const inventory = spyOn(SessionManager, "listAll").mockImplementation(async () =>
			readRetainedSessionMetadata([stalePath, movedPath]),
		);
		try {
			const resolved = await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path());
			expect(resolved[0]).toMatchObject({ hostState: "offline", sessionFile: movedPath });
		} finally {
			inventory.mockRestore();
		}
	});

	test("resolves a sole unproven child whose trailing cwd patch moves into the relation workspace", async () => {
		using temp = TempDir.createSync("@gjc-sole-moved-in-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linked = relation({ childSessionId: "moved-in-child", label: "Moved in child" });
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const file = path.join(temp.path(), "moved-in.jsonl");
		await Bun.write(
			file,
			sessionCwdFile("moved-in-child", "/workspace/other", {
				patchCwd: "/workspace/moved-in-child",
			}),
		);
		const candidate = { id: "moved-in-child", path: file, cwd: "/workspace/other" } as never;
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([candidate]);
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({ ok: true, result: { relations: [{ relation: linked }] } }),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		try {
			expect(await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path())).toMatchObject([
				{ hostState: "offline", sessionFile: file },
			]);
			expect(await service.loadRetainedChildren()).toMatchObject([
				{ sessionId: "moved-in-child", hostState: "offline", sessionFile: file },
			]);
			scoped.mockResolvedValue([candidate]);
			inventory.mockResolvedValue([]);
			expect(await service.loadRetainedChildren()).toMatchObject([
				{ sessionId: "moved-in-child", hostState: "offline", sessionFile: file },
			]);
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("does not match a sole unproven child whose trailing cwd patch moves away", async () => {
		using temp = TempDir.createSync("@gjc-sole-moved-away-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linked = relation({ childSessionId: "moved-away-child", label: "Moved away child" });
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const file = path.join(temp.path(), "moved-away.jsonl");
		await Bun.write(
			file,
			sessionCwdFile("moved-away-child", "/workspace/moved-away-child", {
				patchCwd: "/workspace/elsewhere",
			}),
		);
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([
			{ id: "moved-away-child", path: file, cwd: "/workspace/moved-away-child" } as never,
		]);
		try {
			const resolved = await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path());
			expect(resolved[0]).toMatchObject({ hostState: "unavailable" });
			expect(resolved[0]?.sessionFile).toBeUndefined();
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
		}
	});

	test("does not match an unreadable unproven candidate", async () => {
		using temp = TempDir.createSync("@gjc-unreadable-candidate-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linked = relation({ childSessionId: "unreadable-child", label: "Unreadable child" });
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const missing = path.join(temp.path(), "missing-transcript.jsonl");
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([
			{ id: "unreadable-child", path: missing, cwd: "/workspace/unreadable-child" } as never,
		]);
		try {
			const resolved = await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path());
			expect(resolved[0]).toMatchObject({ hostState: "unavailable" });
			expect(resolved[0]?.sessionFile).toBeUndefined();
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
		}
	});

	test("resolves duplicate unproven candidates split across scoped and agent path lists", async () => {
		using temp = TempDir.createSync("@gjc-split-path-lists-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linked = relation({ childSessionId: "split-duplicate-child", label: "Split duplicate child" });
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const scopedFile = path.join(temp.path(), "scoped.jsonl");
		const agentFile = path.join(temp.path(), "agent.jsonl");
		await Bun.write(
			scopedFile,
			sessionCwdFile("split-duplicate-child", "/workspace/split-duplicate-child", {
				patchCwd: "/workspace/other",
			}),
		);
		await Bun.write(
			agentFile,
			sessionCwdFile("split-duplicate-child", "/workspace/other", {
				patchCwd: "/workspace/split-duplicate-child",
			}),
		);
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([
			{ id: "split-duplicate-child", path: scopedFile, cwd: "/workspace/split-duplicate-child" } as never,
		]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([
			{ id: "split-duplicate-child", path: agentFile, cwd: "/workspace/other" } as never,
		]);
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({ ok: true, result: { relations: [{ relation: linked }] } }),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		try {
			expect(await service.loadRetainedChildren()).toMatchObject([
				{ sessionId: "split-duplicate-child", hostState: "offline", sessionFile: agentFile },
			]);
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("unrelated duplicates and provenance-bearing sessions cause no full metadata read", async () => {
		using temp = TempDir.createSync("@gjc-no-full-metadata-read-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linked = relation({ childSessionId: "proven-child", label: "Proven child" });
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const unrelatedA = path.join(temp.path(), "unrelated-a.jsonl");
		const unrelatedB = path.join(temp.path(), "unrelated-b.jsonl");
		const provenFile = path.join(temp.path(), "proven.jsonl");
		const body = "X".repeat(80 * 1024);
		await Bun.write(unrelatedA, sessionCwdFile("unrelated-dup", "/workspace/unrelated", { body }));
		await Bun.write(unrelatedB, sessionCwdFile("unrelated-dup", "/workspace/unrelated", { body }));
		await Bun.write(
			provenFile,
			sessionCwdFile("proven-child", "/workspace/proven-child", { spawnProvenance: linked, body }),
		);
		const inventory = spyOn(SessionManager, "listAll").mockImplementation(async () =>
			readRetainedSessionMetadata([unrelatedA, unrelatedB, provenFile]),
		);
		const realOpen = fs.open.bind(fs);
		let largeReads = 0;
		const openSpy = spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof fs.open>) => {
			const handle = await realOpen(...args);
			const originalRead = handle.read.bind(handle);
			Object.defineProperty(handle, "read", {
				configurable: true,
				value: async (...readArgs: Parameters<typeof handle.read>) => {
					const result = await originalRead(...readArgs);
					if (result.bytesRead > 4096) largeReads++;
					return result;
				},
			});
			return handle;
		}) as typeof fs.open);
		try {
			expect(await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path())).toMatchObject([
				{ sessionId: "proven-child", hostState: "offline", sessionFile: provenFile },
			]);
			expect(largeReads).toBe(0);
		} finally {
			openSpy.mockRestore();
			inventory.mockRestore();
		}
	});

	test("inventory cache keys case-only Windows workspace paths separately", async () => {
		using temp = TempDir.createSync("@gjc-case-cache-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const upperRelation = relation({
			childSessionId: "case-upper",
			label: "Case upper",
			workspace: { cwd: "C:\\workspace\\CaseA", worktreeRoot: null },
		});
		const lowerRelation = relation({
			childSessionId: "case-lower",
			label: "Case lower",
			workspace: { cwd: "C:\\workspace\\casea", worktreeRoot: null },
		});
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, upperRelation);
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, lowerRelation);
		const seeded = [upperRelation, lowerRelation].map((item, index) => ({
			id: item.childSessionId,
			path: path.join(temp.path(), `child-${index}.jsonl`),
			cwd: item.workspace.cwd,
			spawnProvenance: item,
		}));
		for (const session of seeded)
			await Bun.write(
				session.path,
				sessionCwdFile(session.id, session.cwd, { spawnProvenance: session.spawnProvenance }),
			);
		const scopedCalls: string[] = [];
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockImplementation(async cwd => {
			scopedCalls.push(cwd);
			return seeded.filter(session => session.cwd === cwd) as never;
		});
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue(seeded as never);
		const service = new SubsessionService(
			{ spawn: async () => childFor("unused") },
			{
				connect: async () => {},
				assertCurrent: () => {},
				close: async () => {},
				relations: async () => ({
					ok: true,
					result: { relations: [{ relation: upperRelation }, { relation: lowerRelation }] },
				}),
			},
			{ sessionManager: parent, agentDir: temp.path() },
		);
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
			const retained = await service.loadRetainedChildren();
			expect(retained.map(child => child.sessionId)).toEqual(["case-lower", "case-upper"]);
			expect(scopedCalls).toContain("C:\\workspace\\CaseA");
			expect(scopedCalls).toContain("C:\\workspace\\casea");
		} finally {
			Object.defineProperty(process, "platform", platformDescriptor);
			scoped.mockRestore();
			inventory.mockRestore();
			await service.dispose();
		}
	});

	test("requires a sole unproven transcript to match the relation workspace", async () => {
		using temp = TempDir.createSync("@gjc-foreign-singleton-");
		const parent = SessionManager.create(
			temp.path(),
			SessionManager.explicitDestination(path.join(temp.path(), "parent-sessions")),
		);
		const linked = relation({ childSessionId: "foreign-child", label: "Foreign child" });
		parent.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, linked);
		const wrongFile = path.join(temp.path(), "wrong-workspace.jsonl");
		const provenFile = path.join(temp.path(), "proven-workspace.jsonl");
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll");
		try {
			await Bun.write(wrongFile, sessionCwdFile("foreign-child", "/workspace/unrelated"));
			await Bun.write(provenFile, sessionCwdFile("foreign-child", "/workspace/unrelated"));
			inventory.mockResolvedValue([{ id: "foreign-child", path: wrongFile, cwd: "/workspace/unrelated" } as never]);
			const unrelated = await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path());
			expect(unrelated[0]).toMatchObject({ hostState: "unavailable" });
			expect(unrelated[0]?.sessionFile).toBeUndefined();

			inventory.mockResolvedValue([
				{
					id: "foreign-child",
					path: provenFile,
					cwd: "/workspace/unrelated",
					spawnProvenance: linked,
				} as never,
			]);
			const proven = await resolveRetainedTranscriptLinks(parent.getEntries(), temp.path());
			expect(proven[0]).toMatchObject({ hostState: "offline", sessionFile: provenFile });
		} finally {
			scoped.mockRestore();
			inventory.mockRestore();
		}
	});

	test("graph labels drop control characters and bidi controls", () => {
		const selector = new TreeSelectorComponent(
			[treeNode("entry-a")],
			"entry-a",
			40,
			() => {},
			() => {},
			undefined,
			"default",
			{
				children: [
					{
						sessionId: "crafted-child",
						label: "safe\x08bell\x07\u202Eevil\nrow",
						cwd: "/workspace/crafted",
						hostState: "offline",
					},
				],
				onSelect: () => {},
			},
		);
		selector.handleInput("\t");
		const rendered = Bun.stripANSI(selector.render(120).join("\n"));
		expect(rendered).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/);
		expect(rendered).not.toContain("\u202E");
		expect(rendered).toContain("safebellevil row");
	});
});
