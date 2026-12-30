import { describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effort } from "@gajae-code/ai/model-thinking";
import { TempDir } from "@gajae-code/utils";
import {
	buildDurableModelProfileRoleWritePatch,
	commitDurableModelProfileOwnership,
	commitDurableModelProfileOwnershipWithResult,
	createModelProfileMaterializationReceiptDigest,
	type DurableModelProfileOwnership,
	type DurableModelProfileOwnershipStore,
	InvalidModelProfileOwnershipError,
	isInterruptedModelProfileMaterialization,
	MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS,
	type ModelProfileOwnershipMarker,
	readDurableModelProfileMaterializationReceipt,
	readDurableModelProfileOwnership,
	readDurableModelProfileOwnershipFromRaw,
	resolveEffectiveModelProfileMarker,
	resolveOwnedModelProfileName,
	UnresolvedModelProfileOwnershipError,
	validateDurableModelProfileOwnership,
	withModelProfileMaterializationReceiptDigest,
} from "../src/config/model-profile-ownership";
import { ModelRegistry } from "../src/config/model-registry";
import type { ModelProfileConfig } from "../src/config/models-config-schema";
import { Settings, type SettingsAtomicPatch } from "../src/config/settings";
import { validateSettingPatch } from "../src/config/settings-schema";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const inherit: ModelProfileOwnershipMarker = { kind: "inherit" };
const cleared: ModelProfileOwnershipMarker = { kind: "cleared" };
const profileA: ModelProfileOwnershipMarker = { kind: "profile", profile: "profile-a" };
const profileB: ModelProfileOwnershipMarker = { kind: "profile", profile: "profile-b" };

describe("model-profile ownership contract", () => {
	it.each([
		[inherit, inherit, inherit],
		[inherit, cleared, cleared],
		[inherit, profileA, profileA],
		[cleared, inherit, cleared],
		[cleared, cleared, cleared],
		[cleared, profileA, cleared],
		[profileA, inherit, profileA],
		[profileA, cleared, profileA],
		[profileA, profileB, profileA],
	] as const)("resolves session %o over durable %o", (session, durableMarker, expected) => {
		const durable: DurableModelProfileOwnership = { schemaVersion: 1, version: 7, marker: durableMarker };
		expect(resolveEffectiveModelProfileMarker(session, durable)).toEqual(expected);
	});

	it("uses the durable marker only when the session explicitly inherits", () => {
		const durable = { schemaVersion: 1, version: 3, marker: profileA } as const;
		expect(resolveEffectiveModelProfileMarker(undefined, durable)).toEqual(profileA);
		expect(resolveEffectiveModelProfileMarker(inherit, durable)).toEqual(profileA);
	});

	it("keeps legacy modelProfile.default readable as version zero without writing during reconciliation", () => {
		expect(readDurableModelProfileOwnershipFromRaw({ modelProfile: { default: "profile-a" } })).toEqual({
			schemaVersion: 1,
			version: 0,
			marker: profileA,
		});
		expect(readDurableModelProfileOwnershipFromRaw({})).toEqual({
			schemaVersion: 1,
			version: 0,
			marker: inherit,
		});
	});

	it("rejects a malformed owned record instead of treating it as absence", () => {
		const invalid = { schemaVersion: 1, version: 4, marker: { kind: "profile" } };
		expect(validateDurableModelProfileOwnership(invalid)).toBeUndefined();
		expect(() => readDurableModelProfileOwnershipFromRaw({ modelProfile: { ownership: invalid } })).toThrow(
			InvalidModelProfileOwnershipError,
		);
	});

	it("rejects a stale ownership write and preserves the newer durable winner", async () => {
		const newerRecord = { schemaVersion: 1, version: 3, marker: profileB };
		const raw = { modelProfile: { ownership: newerRecord, default: "profile-b" } };
		const store: DurableModelProfileOwnershipStore = {
			getGlobal: (path: "modelProfile.ownership" | "modelProfile.default") =>
				path === "modelProfile.default" ? "profile-a" : undefined,
			commitAtomicBatchWithCurrent: async buildPatches => {
				await buildPatches(raw);
			},
		};

		await expect(commitDurableModelProfileOwnership(store, profileA)).rejects.toThrow(
			expect.objectContaining({
				code: "model_profile_ownership_conflict",
				expectedVersion: 0,
				actualVersion: 3,
			}),
		);
		expect(raw.modelProfile.ownership).toEqual(newerRecord);
		expect(() => resolveOwnedModelProfileName(profileA, new Map())).toThrow(UnresolvedModelProfileOwnershipError);
	});

	it("resolves the legacy codex-standard alias without overriding a custom shadow", () => {
		const codexProfiles = new Map([["codex-medium", {}]]);
		const shadowingProfiles = new Map([
			["codex-standard", {}],
			["codex-medium", {}],
		]);

		expect(resolveOwnedModelProfileName({ kind: "profile", profile: "codex-standard" }, codexProfiles)).toBe(
			"codex-medium",
		);
		expect(resolveOwnedModelProfileName({ kind: "profile", profile: "codex-standard" }, shadowingProfiles)).toBe(
			"codex-standard",
		);
	});

	it("commits the durable marker and its legacy projection atomically", async () => {
		const settings = Settings.isolated({
			"modelProfile.default": "profile-a",
			modelRoles: { default: "ordinary/default" },
		});
		const next = await commitDurableModelProfileOwnership(settings, profileB, [
			{ path: "modelRoles", op: "set", value: { default: "updated/default" } },
		]);

		expect(next).toEqual({ schemaVersion: 1, version: 1, marker: profileB });
		expect(
			readDurableModelProfileOwnershipFromRaw({
				modelProfile: { ownership: next, default: "profile-b" },
			}),
		).toEqual(next);
		expect(settings.getGlobal("modelProfile.default")).toBe("profile-b");
		expect(readDurableModelProfileOwnership(settings)).toEqual(next);
		expect(settings.getGlobal("modelRoles")).toEqual({ default: "updated/default" });
	});

	it("rejects invalid markers before durable ownership writes", async () => {
		const settings = Settings.isolated();
		await expect(commitDurableModelProfileOwnership(settings, { kind: "profile", profile: " " })).rejects.toThrow(
			InvalidModelProfileOwnershipError,
		);
		expect(readDurableModelProfileOwnership(settings)).toMatchObject({ version: 0, marker: inherit });
	});

	it("rejects generic writes to both the default projection and its ownership record", () => {
		expect(validateSettingPatch({ "modelProfile.default": "codex-medium" })).toEqual([
			{
				path: "modelProfile.default",
				detail: "Model-profile defaults must be changed through profile selection, not config.patch.",
			},
		]);
		expect(
			validateSettingPatch({ "modelProfile.ownership": { schemaVersion: 1, version: 1, marker: profileA } }),
		).toHaveLength(1);
		expect(
			validateSettingPatch({
				"modelProfile.roleWrites": { schemaVersion: 1, generations: { "modelRoles:default": 1 } },
			}),
		).toEqual([
			{
				path: "modelProfile.roleWrites",
				detail: "The model-profile role-write record is internal and cannot be patched generically.",
			},
		]);
	});

	it("compacts retired durable role-write entries instead of rejecting valid role writes", async () => {
		const generations = Object.fromEntries(
			Array.from({ length: MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS }, (_, index) => [
				`modelRoles:role-${index}`,
				1,
			]),
		);
		const settings = Settings.isolated({
			modelRoles: { default: "provider/model", "role-0": "provider/initial" },
			"modelProfile.roleWrites": { schemaVersion: 1, generations },
		});
		settings.setGlobalModelRole("role-0", "provider/updated");
		expect(settings.getGlobal("modelRoles")?.["role-0"]).toBe("provider/updated");
		const afterFirst = settings.getGlobal("modelProfile.roleWrites") as unknown as {
			generations: Record<string, number>;
		};
		expect(afterFirst.generations).toEqual({ "modelRoles:role-0": 2 });
		expect(() => settings.setGlobalModelRole("fresh-role", "provider/fresh")).not.toThrow();
		await settings.commitAtomicBatchWithCurrent(() => [
			{ path: "modelRoles", op: "set", value: { fresh: "provider/fresh" } },
		]);
		expect(settings.getGlobal("modelRoles")).toEqual({ fresh: "provider/fresh" });
		const finalGenerations = (
			settings.getGlobal("modelProfile.roleWrites") as unknown as { generations: Record<string, number> }
		).generations;
		expect(finalGenerations["modelRoles:fresh"]).toBe(1);
		expect(Object.keys(finalGenerations).length).toBeLessThanOrEqual(MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS);
	});

	it("allows more than the historical ledger cap of active custom role keys", async () => {
		const roleCount = MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS + 8;
		const roles = Object.fromEntries(
			Array.from({ length: roleCount }, (_, index) => [`custom-${index}`, "provider/model"]),
		);
		const settings = Settings.isolated({ modelRoles: roles });
		await expect(
			settings.commitAtomicBatchWithCurrent(() => [
				{ path: "modelRoles", op: "set", value: { ...roles, added: "provider/model" } },
			]),
		).resolves.toBeDefined();
		const ledger = settings.getGlobal("modelProfile.roleWrites") as unknown as {
			generations: Record<string, number>;
		};
		expect(Object.keys(ledger.generations)).toHaveLength(roleCount + 1);
	});

	it("rebases ordinary role saves against the locked durable generation ledger", async () => {
		const tempDir = TempDir.createSync("@gjc-profile-role-write-rebase-");
		const configPath = path.join(tempDir.path(), "config.yml");
		let stale: Settings | undefined;
		let writer: Settings | undefined;
		let reader: Settings | undefined;
		try {
			await Bun.write(
				configPath,
				JSON.stringify({
					modelRoles: { default: "provider/default" },
					task: { agentModelOverrides: { executor: "provider/executor" } },
				}),
			);
			stale = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			writer = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			await writer.setGlobalModelRoleAndFlush("default", "provider/default");
			expect(writer.getGlobal("modelProfile.roleWrites") as unknown).toEqual({
				schemaVersion: 1,
				generations: { "modelRoles:default": 1 },
			});
			// The stale instance still holds the pre-write ledger snapshot and writes a
			// different role through the ordinary setter.
			stale.setAgentModelOverride("critic", "provider/critic");
			await stale.flushOrThrow();
			reader = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			expect(reader.getGlobal("modelProfile.roleWrites") as unknown).toEqual({
				schemaVersion: 1,
				generations: {
					"modelRoles:default": 1,
					"task.agentModelOverrides:critic": 1,
				},
			});
		} finally {
			for (const settings of [reader, writer, stale]) await settings?.close().catch(() => undefined);
			tempDir.removeSync();
		}
	});

	it("rejects extra patches that could overwrite the owner record or its projection", async () => {
		const settings = Settings.isolated();
		const patches: SettingsAtomicPatch[] = [
			{ path: "modelProfile.ownership", op: "set", value: { schemaVersion: 1, version: 1, marker: profileA } },
			{ path: "modelProfile.default", op: "set", value: "profile-b" },
		];
		for (const patch of patches) {
			await expect(commitDurableModelProfileOwnership(settings, profileA, [patch])).rejects.toThrow(
				"Durable ownership extra patches cannot target",
			);
		}
		expect(readDurableModelProfileOwnership(settings)).toMatchObject({ version: 0, marker: inherit });
	});

	it("requires the legacy default projection to match an owned durable record", () => {
		expect(() =>
			readDurableModelProfileOwnershipFromRaw({
				modelProfile: {
					ownership: { schemaVersion: 1, version: 2, marker: profileA },
					default: "profile-b",
				},
			}),
		).toThrow(InvalidModelProfileOwnershipError);
	});

	it("reconciles an already committed durable clear without a second version write", async () => {
		const settings = Settings.isolated({ "modelProfile.default": "profile-a" });
		const committed = await commitDurableModelProfileOwnership(settings, cleared);
		const retried = await commitDurableModelProfileOwnership(settings, cleared);

		expect(committed.version).toBe(1);
		expect(retried).toEqual(committed);
		expect(readDurableModelProfileOwnership(settings)).toEqual(committed);
	});

	it("does not advance ownership when an identical durable extra patch is retried", async () => {
		const settings = Settings.isolated({ "modelProfile.default": "profile-a" });
		const extraPatches = [{ path: "defaultThinkingLevel" as const, op: "set" as const, value: "high" }];
		const first = await commitDurableModelProfileOwnershipWithResult(settings, profileA, extraPatches);
		const retried = await commitDurableModelProfileOwnershipWithResult(settings, profileA, extraPatches);

		expect(first).toEqual({
			ownership: { schemaVersion: 1, version: 1, marker: profileA },
			wrote: true,
		});
		expect(retried).toEqual({ ownership: first.ownership, wrote: false });
		expect(readDurableModelProfileOwnership(settings)).toEqual(first.ownership);
	});

	it("rejects a stale in-memory retry even when the newer durable marker matches", async () => {
		const expected = { schemaVersion: 1 as const, version: 1, marker: profileA };
		const actual = { schemaVersion: 1 as const, version: 2, marker: cleared };
		let lockReads = 0;
		let patches: readonly unknown[] | undefined;
		const store: DurableModelProfileOwnershipStore = {
			getGlobal: path => (path === "modelProfile.ownership" ? expected : "profile-a"),
			commitAtomicBatchWithCurrent: async buildPatches => {
				lockReads++;
				patches = await buildPatches({ modelProfile: { ownership: actual } });
			},
		};

		await expect(commitDurableModelProfileOwnershipWithResult(store, cleared)).rejects.toMatchObject({
			code: "model_profile_ownership_conflict",
			expectedVersion: 1,
			actualVersion: 2,
			actualMarker: cleared,
		});

		expect(lockReads).toBe(1);
		expect(patches).toBeUndefined();
	});

	it("rejects an observed-owner ABA even when the profile name returns to the requested owner", async () => {
		const settings = Settings.isolated();
		const observed = await commitDurableModelProfileOwnership(settings, profileA);
		await commitDurableModelProfileOwnership(settings, profileB);
		const winner = await commitDurableModelProfileOwnership(settings, profileA);
		const validate = vi.fn();
		await expect(
			commitDurableModelProfileOwnershipWithResult(settings, profileA, [], validate, observed),
		).rejects.toMatchObject({
			code: "model_profile_ownership_conflict",
			expectedVersion: observed.version,
			actualVersion: winner.version,
		});
		expect(validate).not.toHaveBeenCalled();
		expect(readDurableModelProfileOwnership(settings)).toEqual(winner);
	});

	it("rejects a same-version different-marker winner without applying extra patches", async () => {
		const settings = Settings.isolated();
		const observed = await commitDurableModelProfileOwnership(settings, profileA);
		const winner = { ...observed, marker: profileB };
		await settings.commitAtomicBatch([
			{ path: "modelProfile.ownership", op: "set", value: winner },
			{ path: "modelProfile.default", op: "set", value: "profile-b" },
		]);
		await expect(
			commitDurableModelProfileOwnershipWithResult(
				settings,
				profileA,
				[{ path: "modelRoles", op: "set", value: {} }],
				undefined,
				observed,
			),
		).rejects.toMatchObject({
			code: "model_profile_ownership_conflict",
			expectedVersion: observed.version,
			actualVersion: observed.version,
			actualMarker: profileB,
		});
		expect(readDurableModelProfileOwnership(settings)).toEqual(winner);
		expect(settings.getGlobal("modelRoles")).toBeUndefined();
	});

	it("locked validation rejection publishes no ownership, projection, or extra patches", async () => {
		const settings = Settings.isolated({ modelRoles: { default: "original/model" } });
		const observed = await commitDurableModelProfileOwnership(settings, profileA);
		const rejected = new Error("request no longer bound");
		const validate = vi.fn(() => {
			throw rejected;
		});
		await expect(
			commitDurableModelProfileOwnershipWithResult(
				settings,
				profileB,
				[{ path: "modelRoles", op: "set", value: {} }],
				validate,
				observed,
			),
		).rejects.toBe(rejected);
		expect(validate).toHaveBeenCalledTimes(1);
		expect(readDurableModelProfileOwnership(settings)).toEqual(observed);
		expect(settings.getGlobal("modelProfile.default")).toBe("profile-a");
		expect(settings.getGlobal("modelRoles")).toEqual({ default: "original/model" });
	});

	it("same-name retries with changed extra patches advance the version", async () => {
		const settings = Settings.isolated();
		const first = await commitDurableModelProfileOwnershipWithResult(settings, profileA, [
			{ path: "defaultThinkingLevel", op: "set", value: Effort.Low },
		]);
		const next = await commitDurableModelProfileOwnershipWithResult(
			settings,
			profileA,
			[{ path: "defaultThinkingLevel", op: "set", value: Effort.High }],
			undefined,
			first.ownership,
		);
		expect(next).toEqual({ ownership: { ...first.ownership, version: first.ownership.version + 1 }, wrote: true });
		expect(settings.getGlobal("defaultThinkingLevel")).toBe(Effort.High);
	});

	it("exhausted ownership versions reject without clearing assignments or changing the owner", async () => {
		const exhausted = { schemaVersion: 1 as const, version: Number.MAX_SAFE_INTEGER, marker: profileA };
		const settings = Settings.isolated({
			"modelProfile.ownership": exhausted,
			"modelProfile.default": "profile-a",
			modelRoles: { default: "original/model" },
		});
		await expect(
			commitDurableModelProfileOwnershipWithResult(
				settings,
				profileB,
				[{ path: "modelRoles", op: "set", value: {} }],
				undefined,
				exhausted,
			),
		).rejects.toThrow("version is exhausted");
		expect(readDurableModelProfileOwnership(settings)).toEqual(exhausted);
		expect(settings.getGlobal("modelRoles")).toEqual({ default: "original/model" });
	});

	it("reports a completed profile deletion when an unrelated setting changes during the models write", async () => {
		const tempDir = TempDir.createSync("@gjc-profile-ownership-delete-");
		const settings = Settings.isolated({ temperature: 0.2 });
		const modelsDir = path.join(tempDir.path(), "models");
		const modelsPath = path.join(modelsDir, "models.yml");
		const profile: ModelProfileConfig = {
			display_name: "First",
			required_providers: ["my-oai"],
			model_mapping: { default: "my-oai/gpt-custom" },
		};
		const otherProfile: ModelProfileConfig = {
			display_name: "Second",
			required_providers: ["anthropic"],
			model_mapping: { default: "anthropic/claude" },
		};
		let authStorage: AuthStorage | undefined;
		let registry: ModelRegistry | undefined;
		let deletion: Promise<ModelProfileConfig> | undefined;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			registry = new ModelRegistry(authStorage, modelsPath, settings, { automaticRefresh: false });
			await registry.saveCustomModelProfile("first", profile);
			await registry.saveCustomModelProfile("second", otherProfile);
			const originalConfig = await Bun.file(modelsPath).text();
			const realpath = fs.realpath;
			let paused = false;
			const realpathSpy = vi.spyOn(fs, "realpath").mockImplementation((async (target, options) => {
				if (!paused && typeof target === "string" && target === modelsDir) {
					paused = true;
					entered.resolve();
					await release.promise;
				}
				const encoding = typeof options === "string" ? options : options?.encoding;
				return encoding === "buffer" ? realpath(target, { encoding: "buffer" }) : realpath(target, { encoding });
			}) as typeof fs.realpath);
			try {
				deletion = registry.deleteCustomModelProfile("first");
				await Promise.race([
					entered.promise,
					deletion.then(() => {
						throw new Error("Deletion completed without reaching the models write pause");
					}),
				]);
				expect(await Bun.file(modelsPath).text()).toBe(originalConfig);
				settings.set("temperature", 0.9);
				release.resolve();

				expect(await deletion).toEqual(profile);
				const parsed = Bun.YAML.parse(await Bun.file(modelsPath).text()) as {
					profiles: Record<string, ModelProfileConfig>;
				};
				expect(parsed.profiles.first).toBeUndefined();
				expect(parsed.profiles.second).toEqual(otherProfile);
				expect(registry.getModelProfile("first")).toBeUndefined();
				expect(registry.getModelProfile("second")?.displayName).toBe("Second");
				expect(settings.getGlobal("temperature")).toBe(0.9);
			} finally {
				release.resolve();
				await deletion?.catch(() => undefined);
				realpathSpy.mockRestore();
			}
		} finally {
			try {
				await registry?.dispose();
			} finally {
				authStorage?.close();
				try {
					await settings.close();
				} finally {
					tempDir.removeSync();
				}
			}
		}
	});

	it("preserves a profile claimed by a synchronous settings write during deletion", async () => {
		const tempDir = TempDir.createSync("@gjc-profile-ownership-delete-race-");
		const modelsDir = path.join(tempDir.path(), "models");
		const modelsPath = path.join(modelsDir, "models.yml");
		const configPath = path.join(tempDir.path(), "config.yml");
		const profile: ModelProfileConfig = {
			display_name: "First",
			required_providers: ["my-oai"],
			model_mapping: { default: "my-oai/gpt-custom" },
		};
		let settings: Settings | undefined;
		let authStorage: AuthStorage | undefined;
		let registry: ModelRegistry | undefined;
		let deletion: Promise<ModelProfileConfig> | undefined;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			settings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			registry = new ModelRegistry(authStorage, modelsPath, settings, {
				automaticRefresh: false,
				agentDir: tempDir.path(),
			});
			await registry.saveCustomModelProfile("first", profile);
			expect(registry.getModelProfile("first")?.displayName).toBe("First");
			expect(readDurableModelProfileOwnership(settings)).toEqual({ schemaVersion: 1, version: 0, marker: inherit });
			const originalConfig = await Bun.file(modelsPath).text();
			const realpath = fs.realpath;
			let paused = false;
			const realpathSpy = vi.spyOn(fs, "realpath").mockImplementation((async (target, options) => {
				if (!paused && typeof target === "string" && target === modelsDir) {
					paused = true;
					entered.resolve();
					await release.promise;
				}
				const encoding = typeof options === "string" ? options : options?.encoding;
				return encoding === "buffer" ? realpath(target, { encoding: "buffer" }) : realpath(target, { encoding });
			}) as typeof fs.realpath);
			try {
				deletion = registry.deleteCustomModelProfile("first");
				await Promise.race([
					entered.promise,
					deletion.then(() => {
						throw new Error("Deletion completed without reaching the models write pause");
					}),
				]);
				expect(await Bun.file(modelsPath).text()).toBe(originalConfig);
				settings.set("modelProfile.default", "first");
				release.resolve();
				const outcome = await deletion.then(
					value => ({ status: "fulfilled" as const, value }),
					error => ({ status: "rejected" as const, error }),
				);
				await settings.flushOrThrow();

				const models = Bun.YAML.parse(await Bun.file(modelsPath).text()) as {
					profiles?: Record<string, ModelProfileConfig>;
				};
				const config = Bun.YAML.parse(await Bun.file(configPath).text()) as {
					modelProfile?: { default?: string; ownership?: unknown };
				};
				expect(config.modelProfile?.default).toBe("first");
				expect(readDurableModelProfileOwnership(settings)).toEqual({
					schemaVersion: 1,
					version: 0,
					marker: { kind: "profile", profile: "first" },
				});
				expect(readDurableModelProfileOwnershipFromRaw(config)).toEqual(readDurableModelProfileOwnership(settings));
				// A successful owner write must never be left pointing at a deleted profile.
				expect(models.profiles?.first).toEqual(profile);
				expect(registry.getModelProfile("first")?.displayName).toBe("First");
				expect(outcome.status).toBe("rejected");
				if (outcome.status === "rejected") {
					expect(outcome.error).toMatchObject({ code: "model_profile_replacement_required" });
				}
			} finally {
				release.resolve();
				await deletion?.catch(() => undefined);
				realpathSpy.mockRestore();
			}
		} finally {
			try {
				await registry?.dispose();
			} finally {
				authStorage?.close();
				try {
					await settings?.close();
				} finally {
					tempDir.removeSync();
				}
			}
		}
	});

	it("persists ownership markers through transcript reopen", async () => {
		const tempDir = TempDir.createSync("@gjc-profile-ownership-transcript-");
		let manager: SessionManager | undefined;
		let reopened: SessionManager | undefined;
		try {
			manager = SessionManager.create(tempDir.path(), tempDir.path());
			manager.appendModelProfileOwnershipMarker(profileA);
			manager.appendMessage({ role: "user", content: "old context", timestamp: 1 });
			const firstKeptEntryId = manager.appendMessage({ role: "user", content: "kept context", timestamp: 2 });
			manager.appendCompaction("summary", undefined, firstKeptEntryId, 100);
			await manager.ensureOnDisk();
			await manager.flush();
			manager.setSessionMemoryMode("enabled");
			expect(manager.getSessionMemoryStats().coldRetirementActive).toBe(true);
			const contextSnapshot = manager.buildSessionContext();
			contextSnapshot.modelProfileOwnershipMarker = cleared;
			expect(manager.buildSessionContext().modelProfileOwnershipMarker).toEqual(profileA);
			manager.appendContextClearEntry();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await manager.close();
			manager = undefined;

			reopened = await SessionManager.open(sessionFile);
			reopened.setSessionMemoryMode("enabled");
			expect(reopened.buildSessionContext().modelProfileOwnershipMarker).toEqual(profileA);
		} finally {
			await manager?.close();
			await reopened?.close();
			tempDir.removeSync();
		}
	});

	it("rejects an invalid ownership marker before appending it", async () => {
		const manager = SessionManager.inMemory();
		try {
			expect(() => manager.appendModelProfileOwnershipMarker({ kind: "profile", profile: " " })).toThrow(
				InvalidModelProfileOwnershipError,
			);
			expect(manager.getModelProfileOwnershipMarker()).toBeUndefined();
		} finally {
			await manager.close();
		}
	});
});

describe("model-profile materialization receipt evidence", () => {
	const defaultKey = "modelRoles:default";
	const clearedOwnership: DurableModelProfileOwnership = { schemaVersion: 1, version: 1, marker: cleared };
	const savedChain = { entries: ["test/old-head"], origin: "modelRoles", explicitHead: true };

	function receiptPatch(generations: Record<string, number>, digest: number): SettingsAtomicPatch {
		return withModelProfileMaterializationReceiptDigest(
			{
				path: "modelProfile.roleWrites",
				op: "set",
				value: { schemaVersion: 1, generations },
			},
			digest,
		)!;
	}

	function ledgerValue(patch: SettingsAtomicPatch | undefined): unknown {
		if (patch?.op !== "set") throw new Error("Expected a ledger set patch");
		return patch.value;
	}

	it("retains the bound default-role generation as durable receipt evidence", () => {
		const written = ledgerValue(receiptPatch({ [defaultKey]: 3 }, 12345));
		expect(readDurableModelProfileMaterializationReceipt(written)).toEqual({
			digest: expect.any(Number),
			defaultRoleGeneration: 3,
		});

		// An opaque writer that bumps the default generation while preserving the
		// receipt keys must no longer validate: the retained generation is evidence.
		const preserved = structuredClone(written) as { generations: Record<string, number> };
		preserved.generations[defaultKey] = 4;
		expect(readDurableModelProfileMaterializationReceipt(preserved)).toBeUndefined();
	});

	it("keeps receipt evidence across unrelated role writes and drops it on a default write", () => {
		const current = { modelProfile: { roleWrites: ledgerValue(receiptPatch({ [defaultKey]: 2 }, 99)) } };
		const unrelated = buildDurableModelProfileRoleWritePatch(current, [["modelRoles", "fast"]]);
		expect(readDurableModelProfileMaterializationReceipt(ledgerValue(unrelated))).toEqual({
			digest: expect.any(Number),
			defaultRoleGeneration: 2,
		});

		const defaultWrite = buildDurableModelProfileRoleWritePatch(current, [["modelRoles", "default"]]);
		expect(readDurableModelProfileMaterializationReceipt(ledgerValue(defaultWrite))).toBeUndefined();
	});

	it("never infers an interrupted materialization from a receiptless ledger", () => {
		expect(
			isInterruptedModelProfileMaterialization({
				sessionId: "session-a",
				transcriptIdentity: "/tmp/session-a.jsonl",
				persistedChain: savedChain,
				ownership: clearedOwnership,
				receiptDigest: undefined,
				currentDefaultEntries: ["test/new-head", "test/new-fallback"],
			}),
		).toBe(false);
		expect(
			isInterruptedModelProfileMaterialization({
				sessionId: "session-a",
				transcriptIdentity: "/tmp/session-a.jsonl",
				persistedChain: savedChain,
				ownership: clearedOwnership,
				receiptDigest: undefined,
				currentDefaultEntries: ["test/new-head"],
			}),
		).toBe(false);
	});

	it("binds receipt evidence to the source transcript file", () => {
		const committedDefaultEntries = ["test/new-head", "test/new-fallback"];
		const input = {
			sessionId: "session-a",
			previousChainEntryId: "entry-1",
			ownershipVersion: clearedOwnership.version,
			previousChain: savedChain,
			committedDefaultEntries,
		};
		const digest = createModelProfileMaterializationReceiptDigest({
			...input,
			transcriptIdentity: "/tmp/session-a.jsonl",
		});
		expect(digest).toBeDefined();
		expect(
			createModelProfileMaterializationReceiptDigest({
				...input,
				transcriptIdentity: "/tmp/session-b.jsonl",
			}),
		).not.toBe(digest);
		expect(
			createModelProfileMaterializationReceiptDigest({ ...input, transcriptIdentity: undefined }),
		).toBeUndefined();
		const written = ledgerValue(receiptPatch({ [defaultKey]: 0 }, digest!));
		const receiptDigest = readDurableModelProfileMaterializationReceipt(written);
		expect(receiptDigest).toBeDefined();
		const evidence = {
			sessionId: "session-a",
			persistedChain: savedChain,
			persistedChainEntryId: "entry-1",
			ownership: clearedOwnership,
			receiptDigest,
			currentDefaultEntries: committedDefaultEntries,
		};
		expect(
			isInterruptedModelProfileMaterialization({
				...evidence,
				transcriptIdentity: "/tmp/session-a.jsonl",
			}),
		).toBe(true);
		expect(
			isInterruptedModelProfileMaterialization({
				...evidence,
				transcriptIdentity: "/tmp/session-b.jsonl",
			}),
		).toBe(false);
	});

	it("recognizes a legacy v1 receipt bound to the same transcript identity", () => {
		const committedDefaultEntries = ["test/new-head", "test/new-fallback"];
		const transcriptIdentity = "/tmp/session-a.jsonl";
		const legacyDigest = Number.parseInt(
			createHash("sha256")
				.update(
					JSON.stringify([
						"gjc.model-profile.materialization-receipt.v1",
						"session-a",
						transcriptIdentity,
						"entry-1",
						"default",
						["test/old-head"],
						"modelRoles",
						null,
						true,
						false,
						committedDefaultEntries,
						clearedOwnership.version,
					]),
				)
				.digest("hex")
				.slice(0, 13),
			16,
		);
		const written = ledgerValue(receiptPatch({ [defaultKey]: 0 }, legacyDigest));
		const receiptDigest = readDurableModelProfileMaterializationReceipt(written);
		expect(receiptDigest).toBeDefined();
		const evidence = {
			sessionId: "session-a",
			persistedChain: savedChain,
			persistedChainEntryId: "entry-1",
			ownership: clearedOwnership,
			receiptDigest,
			currentDefaultEntries: committedDefaultEntries,
		};
		expect(isInterruptedModelProfileMaterialization({ ...evidence, transcriptIdentity })).toBe(true);
		expect(
			isInterruptedModelProfileMaterialization({
				...evidence,
				transcriptIdentity: "/tmp/session-b.jsonl",
			}),
		).toBe(false);
	});
});
