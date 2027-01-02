import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ConfiguredModelChain,
	type DefaultModelSelectionStage,
	type SessionContext,
	SessionManager,
	SessionManagerTestHooks,
} from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import {
	ManagedAppendNoSpaceError,
	ManagedCommittedMutationError,
	ManagedSessionDescendantStore,
} from "../src/session/internal/managed-session-storage";

const tempDirs: string[] = [];
const itPosix = it.skipIf(process.platform === "win32");

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-configured-model-chain-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true });
});

function chain(entries: string[], origin = "model_selection"): ConfiguredModelChain {
	return {
		role: "default",
		entries,
		origin,
		identity: "profile-id",
		explicitHead: true,
	};
}

async function findSidecarCommit(rootDir: string): Promise<string | undefined> {
	const stack = [rootDir];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		let entries: fs.Dirent[];
		try {
			entries = await fsPromises.readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const candidate = path.join(dir, entry.name);
			if (entry.isDirectory()) stack.push(candidate);
			else if (entry.isFile() && entry.name === ".session-memory.spill.commit") return candidate;
		}
	}
	return undefined;
}

describe("SessionManager configured model chain persistence", () => {
	it("normalizes signed Windows devices when promoting an explicit preserved selection", async () => {
		const root = makeTempDir();
		const sessionFile = path.join(root, "explicit-signed-device.jsonl");
		const initial = await SessionManager.open(sessionFile);
		try {
			initial.appendMessage({ role: "user", content: "before selection", timestamp: Date.now() });
			await initial.flush();
		} finally {
			await initial.close();
		}
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const rawLstat = fs.lstatSync.bind(fs);
		const rawStat = fs.statSync.bind(fs);
		const rawFstat = fs.fstatSync.bind(fs);
		const rawOpen = fs.openSync.bind(fs);
		const descriptors = new Map<number, string>();
		const target = path.resolve(sessionFile);
		const signed = (stat: fs.BigIntStats): fs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as fs.BigIntStats;
		const open = spyOn(fs, "openSync").mockImplementation(((
			targetPath: fs.PathLike,
			flags: fs.OpenMode,
			mode?: fs.Mode,
		) => {
			const descriptor = rawOpen(targetPath, flags, mode);
			descriptors.set(descriptor, path.resolve(String(targetPath)));
			return descriptor;
		}) as typeof fs.openSync);
		const lstat = spyOn(fs, "lstatSync").mockImplementation(((
			targetPath: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawLstat(targetPath, options) as fs.BigIntStats;
			if (typeof stat.dev !== "bigint" || !stat.isFile() || path.resolve(String(targetPath)) !== target) return stat;
			return signed(stat);
		}) as typeof fs.lstatSync);
		const statSync = spyOn(fs, "statSync").mockImplementation(((
			targetPath: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawStat(targetPath, options) as fs.BigIntStats;
			if (typeof stat.dev !== "bigint" || !stat.isFile() || path.resolve(String(targetPath)) !== target) return stat;
			return signed(stat);
		}) as typeof fs.statSync);
		const fstat = spyOn(fs, "fstatSync").mockImplementation(((descriptor: number, options?: fs.StatSyncOptions) => {
			const stat = rawFstat(descriptor, options) as fs.BigIntStats;
			if (typeof stat.dev !== "bigint" || !stat.isFile() || descriptors.get(descriptor) !== target) return stat;
			return signed(stat);
		}) as typeof fs.fstatSync);
		try {
			const session = await SessionManager.open(sessionFile);
			try {
				const rawReadRangeSync = FileSessionStorage.prototype.readRangeSync;
				const readRange = spyOn(FileSessionStorage.prototype, "readRangeSync").mockImplementation(function (
					this: FileSessionStorage,
					pathname: string,
					start: number,
					length: number,
				) {
					if (pathname.includes(".default-selection.tmp"))
						Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
					return rawReadRangeSync.call(this, pathname, start, length);
				});
				let stage: DefaultModelSelectionStage;
				SessionManagerTestHooks.forceColdSelectionAppend = true;
				try {
					stage = await session.stageDefaultModelSelection("openai/gpt", "high", {
						appendThinkingLevel: true,
						appendTemporaryModelChange: false,
						configuredDefaultChain: ["openai/gpt:high"],
						configuredDefaultChainIdentity: "session-local-preserved-global-profile",
						preserveGlobalProfile: true,
					});
				} finally {
					SessionManagerTestHooks.forceColdSelectionAppend = undefined;
					readRange.mockRestore();
					if (platform) Object.defineProperty(process, "platform", platform);
				}
				expect(stage.explicitAppendExpectation?.dev).toBe(0xffffffffn);
			} finally {
				await session.close();
			}
		} finally {
			fstat.mockRestore();
			statSync.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("appends and reloads configured chains without sticky controller fields", async () => {
		const root = makeTempDir();
		const session = SessionManager.create(root, path.join(root, "sessions"));
		session.appendConfiguredModelChain({
			...chain(["anthropic/claude", "openai/gpt"]),
			activeIndex: 1,
			attemptsUsed: 2,
		} as ConfiguredModelChain);

		await session.ensureOnDisk();
		await session.flush();
		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await session.close();

		const persisted = await Bun.file(sessionFile).text();
		expect(persisted).toContain('"type":"configured_model_chain"');
		expect(persisted).not.toContain("activeIndex");
		expect(persisted).not.toContain("attemptsUsed");
		expect(persisted).not.toContain("attempts");

		const reopened = await SessionManager.open(sessionFile);
		try {
			expect(reopened.buildSessionContext().configuredModelChains).toEqual({
				default: chain(["anthropic/claude", "openai/gpt"]),
			});
		} finally {
			await reopened.close();
		}
	});

	it("preserves the global profile only for explicitly marked default model selections", () => {
		const session = SessionManager.inMemory();
		const legacy = { ...chain(["openai/gpt"]), identity: "session-local-preserved-global-profile" };
		session.appendConfiguredModelChain(legacy);
		expect(session.buildSessionContext().configuredModelChains.default).toEqual(legacy);

		const selected = { ...chain(["openai/gpt"]), preserveGlobalProfile: true } as const;
		session.appendConfiguredModelChain(selected);
		expect(session.buildSessionContext().configuredModelChains.default).toEqual(selected);
		session.appendConfiguredModelChain({ ...selected, role: "small" });
		session.appendConfiguredModelChain({ ...selected, origin: "profile_activation" });
		expect(session.buildSessionContext().configuredModelChains).toEqual({
			default: chain(["openai/gpt"], "profile_activation"),
			small: { ...chain(["openai/gpt"]), role: "small" },
		});
	});

	it("uses the newest configured assignment on a branch", () => {
		const session = SessionManager.inMemory();
		session.appendConfiguredModelChain(chain(["anthropic/claude"]));
		session.appendConfiguredModelChain(chain(["openai/gpt", "google/gemini"], "profile_activation"));

		expect(session.buildSessionContext().configuredModelChains.default).toEqual(
			chain(["openai/gpt", "google/gemini"], "profile_activation"),
		);
	});

	it("restores the prior configured assignment after branching before the newer assignment", () => {
		const session = SessionManager.inMemory();
		const firstAssignmentId = session.appendConfiguredModelChain(chain(["anthropic/claude"]));
		session.appendConfiguredModelChain(chain(["openai/gpt"]));

		session.branch(firstAssignmentId);
		session.appendMessage({ role: "user", content: "retry from this point", timestamp: Date.now() });

		expect(session.buildSessionContext().configuredModelChains.default).toEqual(chain(["anthropic/claude"]));
	});

	it("synthesizes one-entry configured chains when loading legacy single-model sessions", async () => {
		const root = makeTempDir();
		const session = SessionManager.create(root, path.join(root, "sessions"));
		session.appendModelChange("anthropic/claude", "default");
		session.appendModelChange("openai/gpt", "small");
		await session.ensureOnDisk();
		await session.flush();
		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await session.close();

		const reopened = await SessionManager.open(sessionFile);
		try {
			expect(reopened.buildSessionContext().configuredModelChains).toEqual({
				default: {
					role: "default",
					entries: ["anthropic/claude"],
					origin: "legacy_session",
					explicitHead: true,
				},
				small: {
					role: "small",
					entries: ["openai/gpt"],
					origin: "legacy_session",
					explicitHead: true,
				},
			});
		} finally {
			await reopened.close();
		}
	});

	it("synthesizes a legacy chain only for roles without a configured entry", () => {
		const session = SessionManager.inMemory();
		session.appendConfiguredModelChain(chain(["anthropic/claude", "openai/gpt"]));
		session.appendModelChange("anthropic/claude", "default");
		session.appendModelChange("openai/gpt", "small");

		expect(session.buildSessionContext().configuredModelChains).toEqual({
			default: chain(["anthropic/claude", "openai/gpt"]),
			small: {
				role: "small",
				entries: ["openai/gpt"],
				origin: "legacy_session",
				explicitHead: true,
			},
		});
	});

	it("clears a configured chain so legacy model assignments are synthesized again", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude", "default");
		session.appendConfiguredModelChain(chain(["openai/gpt", "google/gemini"]));
		session.appendConfiguredModelChain({
			...chain([]),
			origin: "rollback",
			cleared: true,
		});

		expect(session.buildSessionContext().configuredModelChains.default).toEqual({
			role: "default",
			entries: ["anthropic/claude"],
			origin: "legacy_session",
			explicitHead: true,
		});
	});

	it("replays an explicit default-model clear without reviving legacy model identity", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude", "default");
		session.clearModelRole("default");

		expect(session.buildSessionContext().models.default).toBeUndefined();
		expect(session.buildSessionContext().configuredModelChains.default).toBeUndefined();
	});

	itPosix("reports not_promoted after restoring a managed bounded cold selection append", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "project");
		fs.mkdirSync(cwd);
		const storage = new FileSessionStorage();
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"), storage);
		const initial = SessionManager.create(cwd, destination, storage);
		let sessionFile: string;
		try {
			initial.appendMessage({ role: "user", content: "before selection", timestamp: Date.now() });
			initial.appendModelChange("anthropic/claude", "default");
			const kept = initial.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			initial.appendMessage({ role: "user", content: "tail", timestamp: Date.now() });
			initial.appendCompaction("summary", undefined, kept, 10_000);
			await initial.ensureOnDisk();
			await initial.flush();
			initial.setSessionMemoryMode("enabled");
			sessionFile = initial.getSessionFile() ?? "";
			expect(sessionFile).not.toBe("");
		} finally {
			await initial.close();
		}

		const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
		try {
			expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
			const before = await Bun.file(sessionFile).text();
			const stage = await cold.stageDefaultModelSelection("openai/gpt", "high", {
				appendThinkingLevel: true,
				appendTemporaryModelChange: false,
				configuredDefaultChain: ["openai/gpt:high"],
				configuredDefaultChainIdentity: "session-local-preserved-global-profile",
				preserveGlobalProfile: true,
			});
			let failure: ManagedCommittedMutationError | undefined;
			const append = ManagedSessionDescendantStore.prototype.appendExpectedSync;
			const spy = spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync").mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof append>
			) {
				const receipt = append.apply(this, args);
				failure = new ManagedCommittedMutationError("append", new ManagedAppendNoSpaceError(receipt.identity));
				throw failure;
			});
			try {
				const result = cold.promoteDefaultModelSelection(stage);
				expect(failure).toBeDefined();
				expect(result.kind).toBe("not_promoted");
				if (result.kind === "not_promoted") expect(result.error).toBe(failure);
			} finally {
				spy.mockRestore();
			}
			expect(await Bun.file(sessionFile).text()).toBe(before);
			expect(cold.buildSessionContext().models.default).toBe("anthropic/claude");
		} finally {
			await cold.close();
		}
	});

	itPosix(
		"preserves the latest thinking selection across chain replacement on managed bounded cold reopen",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			fs.mkdirSync(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before selections", timestamp: Date.now() });
				await initial.ensureOnDisk();
				await initial.flush();
				const firstStage = await initial.stageDefaultModelSelection("anthropic/claude", "high", {
					appendThinkingLevel: true,
					appendTemporaryModelChange: false,
					configuredDefaultChain: ["anthropic/claude:high"],
					configuredDefaultChainIdentity: "session-local-preserved-global-profile",
					preserveGlobalProfile: true,
				});
				expect(initial.promoteDefaultModelSelection(firstStage)).toEqual({ kind: "promoted" });
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			// Simulate an interrupted write that left only the chain record carrying High,
			// without the standalone thinking entry or the model-change receipt.
			const persistedLines = (await Bun.file(sessionFile).text()).split("\n").filter(line => line.length > 0);
			const firstChainIndex = persistedLines.findIndex(line => {
				try {
					return (JSON.parse(line) as { type?: unknown }).type === "configured_model_chain";
				} catch {
					return false;
				}
			});
			if (firstChainIndex < 0) throw new Error("Expected the first configured chain record");
			storage.writeTextSync(sessionFile, `${persistedLines.slice(0, firstChainIndex + 1).join("\n")}\n`);

			const resumed = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(resumed.buildSessionContext().thinkingLevel).toBe("high");
				const secondStage = await resumed.stageDefaultModelSelection("openai/gpt", "high", {
					appendThinkingLevel: false,
					appendTemporaryModelChange: false,
					configuredDefaultChain: ["openai/gpt:high"],
					configuredDefaultChainIdentity: "session-local-preserved-global-profile",
					preserveGlobalProfile: true,
				});
				expect(resumed.promoteDefaultModelSelection(secondStage)).toEqual({ kind: "promoted" });
				const keptId = resumed.appendMessage({
					role: "user",
					content: "kept after the two selections",
					timestamp: Date.now(),
				});
				resumed.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				resumed.appendCompaction("summary", undefined, keptId, 10_000);
				resumed.setSessionMemoryMode("enabled");
				expect(resumed.getSessionMemoryStats()).toMatchObject({
					coldRetirementActive: true,
					sidecarIneligible: false,
				});
			} finally {
				await resumed.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats()).toMatchObject({
					coldRetirementActive: true,
					lazyReopenSucceeded: true,
					lastReopenTransition: { kind: "rebuild", reason: "bounded_first_open" },
				});
				coldContext = cold.buildSessionContext();
				expect(coldContext.thinkingLevel).toBe("high");
				expect(coldContext.models.default).toBe("openai/gpt");
				expect(coldContext.configuredModelChains.default).toEqual({
					role: "default",
					entries: ["openai/gpt:high"],
					origin: "model_selection",
					identity: "session-local-preserved-global-profile",
					preserveGlobalProfile: true,
					explicitHead: true,
				});
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);

	itPosix(
		"preserves the latest thinking selection when the compaction boundary splits the selections on managed bounded cold reopen",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			fs.mkdirSync(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before selections", timestamp: Date.now() });
				await initial.ensureOnDisk();
				await initial.flush();
				const firstStage = await initial.stageDefaultModelSelection("anthropic/claude", "high", {
					appendThinkingLevel: true,
					appendTemporaryModelChange: false,
					configuredDefaultChain: ["anthropic/claude:high"],
					configuredDefaultChainIdentity: "session-local-preserved-global-profile",
					preserveGlobalProfile: true,
				});
				expect(initial.promoteDefaultModelSelection(firstStage)).toEqual({ kind: "promoted" });
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			// Simulate an interrupted write that left only the chain record carrying High,
			// without the standalone thinking entry or the model-change receipt.
			const persistedLines = (await Bun.file(sessionFile).text()).split("\n").filter(line => line.length > 0);
			const firstChainIndex = persistedLines.findIndex(line => {
				try {
					return (JSON.parse(line) as { type?: unknown }).type === "configured_model_chain";
				} catch {
					return false;
				}
			});
			if (firstChainIndex < 0) throw new Error("Expected the first configured chain record");
			storage.writeTextSync(sessionFile, `${persistedLines.slice(0, firstChainIndex + 1).join("\n")}\n`);

			const resumed = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(resumed.buildSessionContext().thinkingLevel).toBe("high");
				const keptId = resumed.appendMessage({
					role: "user",
					content: "first kept after the first selection",
					timestamp: Date.now(),
				});
				const secondStage = await resumed.stageDefaultModelSelection("openai/gpt", "high", {
					appendThinkingLevel: false,
					appendTemporaryModelChange: false,
					configuredDefaultChain: ["openai/gpt:high"],
					configuredDefaultChainIdentity: "session-local-preserved-global-profile",
					preserveGlobalProfile: true,
				});
				expect(resumed.promoteDefaultModelSelection(secondStage)).toEqual({ kind: "promoted" });
				resumed.appendCompaction("summary", undefined, keptId, 10_000);
				resumed.setSessionMemoryMode("enabled");
				expect(resumed.getSessionMemoryStats()).toMatchObject({
					coldRetirementActive: true,
					sidecarIneligible: false,
				});
			} finally {
				await resumed.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats()).toMatchObject({
					coldRetirementActive: true,
					lazyReopenSucceeded: true,
					lastReopenTransition: { kind: "rebuild", reason: "bounded_first_open" },
				});
				coldContext = cold.buildSessionContext();
				expect(coldContext.thinkingLevel).toBe("high");
				expect(coldContext.models.default).toBe("openai/gpt");
				expect(coldContext.configuredModelChains.default).toEqual({
					role: "default",
					entries: ["openai/gpt:high"],
					origin: "model_selection",
					identity: "session-local-preserved-global-profile",
					preserveGlobalProfile: true,
					explicitHead: true,
				});
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);

	itPosix(
		"preserves staged role-selection provenance when compaction splits the bounded replay",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fsPromises.mkdir(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);
			const imageSelector = "anthropic/claude-opus-5-6";
			const profileState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: {
					modelRoles: { image: imageSelector },
					agentModelOverrides: {},
				},
			};

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before role selection", timestamp: Date.now() });
				await initial.ensureOnDisk();
				await initial.flush();
				const stage = await initial.stageDefaultModelSelection(imageSelector, "off", {
					appendThinkingLevel: true,
					appendTemporaryModelChange: false,
					configuredDefaultChain: [imageSelector],
					configuredDefaultChainOrigin: "profile-activation",
					configuredDefaultChainIdentity: "session-a",
					selectionRole: "image",
					sessionModelProfileState: profileState,
				});
				expect(initial.promoteDefaultModelSelection(stage)).toEqual({ kind: "promoted" });
				const keptId = initial.appendMessage({
					role: "user",
					content: "kept after role selection",
					timestamp: Date.now(),
				});
				initial.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				initial.appendCompaction("summary", undefined, keptId, 10_000);
				initial.setSessionMemoryMode("enabled");
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
				coldContext = cold.buildSessionContext();
				expect(coldContext.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(imageSelector);
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(
					imageSelector,
				);
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);

	it("preserves a completed base-format staged role cycle that introduces the first session profile state", async () => {
		const root = makeTempDir();
		const session = SessionManager.create(root, path.join(root, "sessions"));
		const imageSelector = "anthropic/claude-opus-5-6";
		const profileState = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: { image: imageSelector }, agentModelOverrides: {} },
		};
		try {
			session.appendMessage({ role: "user", content: "before selection", timestamp: Date.now() });
			// No prior session profile state exists: the base-format role cycle bootstraps it
			// through its state-bearing profile-activation chain and direct default/role pair.
			session.appendConfiguredModelChain({
				role: "default",
				entries: [imageSelector],
				origin: "profile-activation",
				identity: "session-a",
				explicitHead: true,
				cleared: false,
				sessionModelProfileState: profileState,
			});
			session.appendThinkingLevelChange("off");
			session.appendModelChange(imageSelector, "default");
			session.appendModelChange(imageSelector, "image");
			const context = session.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(imageSelector);
		} finally {
			await session.close();
		}
	});

	it("retires an ambiguous unchanged ordered role override after a base-format role cycle", async () => {
		const root = makeTempDir();
		const session = SessionManager.create(root, path.join(root, "sessions"));
		const imageSelector = "anthropic/claude-opus-5-6";
		const orderedImageChain = [`${imageSelector}:high`, "openai/gpt-4o"];
		const profileState = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: { image: orderedImageChain }, agentModelOverrides: {} },
		};
		try {
			session.appendMessage({ role: "user", content: "before selection", timestamp: Date.now() });
			session.appendSessionModelProfileState(profileState);
			await session.ensureOnDisk();
			await session.flush();
			// Base-format role cycle that restaged the already-configured override unchanged,
			// followed by thinking, default model_change and role model_change entries. Without
			// an operation id or a role-state delta this is indistinguishable from a base
			// default-only stage followed by an interrupted role write; replay retires the override.
			session.appendConfiguredModelChain({
				role: "default",
				entries: orderedImageChain,
				origin: "profile-activation",
				identity: "session-a",
				explicitHead: true,
				cleared: false,
				sessionModelProfileState: profileState,
			});
			session.appendThinkingLevelChange("high");
			session.appendModelChange(imageSelector, "default");
			session.appendModelChange(imageSelector, "image");
			const context = session.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.modelRoles.image).toBeUndefined();
		} finally {
			await session.close();
		}
	});

	it("retires an ambiguous unchanged override when staged chain/model evidence matches an interrupted role write", async () => {
		const root = makeTempDir();
		const session = SessionManager.create(root, path.join(root, "sessions"));
		const imageSelector = "anthropic/claude-opus-5-6";
		const staleHighSelector = `${imageSelector}:high`;
		const profileState = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: { image: staleHighSelector }, agentModelOverrides: {} },
		};
		try {
			session.appendMessage({ role: "user", content: "before selection", timestamp: Date.now() });
			session.appendSessionModelProfileState(profileState);
			await session.ensureOnDisk();
			await session.flush();
			// Ambiguous predecessor-format write: a default-only profile stage restaged the
			// existing B:high image override followed by an interrupted legacy role selection
			// of B:low (role model_change appends the shared model B before its role chain).
			// No independent durable evidence proves the role cycle completed, so replay
			// retires the override instead of restoring the stale B:high selector.
			session.appendConfiguredModelChain({
				role: "default",
				entries: [staleHighSelector],
				origin: "profile-activation",
				identity: "session-a",
				explicitHead: true,
				cleared: false,
				sessionModelProfileState: profileState,
			});
			session.appendThinkingLevelChange("high");
			session.appendModelChange(imageSelector, "default");
			// Interrupted base setModel(model, role): role model_change without its role chain.
			session.appendModelChange(imageSelector, "image");
			const context = session.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.modelRoles.image).toBeUndefined();
		} finally {
			await session.close();
		}
	});

	it("retires an equal-list saved override after a head default-only stage and an interrupted legacy role write", async () => {
		const root = makeTempDir();
		const session = SessionManager.create(root, path.join(root, "sessions"));
		const imageSelector = "anthropic/claude-opus-5-6";
		const profileState = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: { image: imageSelector }, agentModelOverrides: {} },
		};
		try {
			session.appendMessage({ role: "user", content: "before selection", timestamp: Date.now() });
			await session.ensureOnDisk();
			await session.flush();
			const stage = await session.stageDefaultModelSelection(imageSelector, "off", {
				appendThinkingLevel: false,
				appendTemporaryModelChange: false,
				configuredDefaultChain: [imageSelector],
				configuredDefaultChainOrigin: "profile-activation",
				configuredDefaultChainIdentity: "session-a",
				sessionModelProfileState: profileState,
			});
			expect(session.promoteDefaultModelSelection(stage)).toEqual({ kind: "promoted" });
			// A downgraded base setModel(model, role) append interrupted before its role chain.
			session.appendModelChange(imageSelector, "image");
			const context = session.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.modelRoles.image).toBeUndefined();
		} finally {
			await session.close();
		}
	});

	itPosix(
		"retires a legacy staged role override across an omitted non-provider parent on compacted replay",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fsPromises.mkdir(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);
			const imageSelector = "anthropic/claude-opus-5-6";
			const staleOrderedImageChain = [`${imageSelector}:high`, "openai/gpt-4o"];
			const baseState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			};
			const profileState = {
				...baseState,
				roleOverrides: { modelRoles: { image: staleOrderedImageChain }, agentModelOverrides: {} },
			};

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before role selection", timestamp: Date.now() });
				initial.appendSessionModelProfileState(baseState);
				await initial.ensureOnDisk();
				await initial.flush();
				// Base-format default-only staging chain and default model_change. The
				// staged chain introduced the stale image override relative to the prior
				// persisted state.
				initial.appendConfiguredModelChain({
					role: "default",
					entries: staleOrderedImageChain,
					origin: "profile-activation",
					identity: "session-a",
					explicitHead: true,
					cleared: false,
					sessionModelProfileState: profileState,
				});
				initial.appendThinkingLevelChange("high");
				initial.appendModelChange(imageSelector, "default");
				// An ordinary message between the staged default write and the interrupted
				// legacy role model_change is a real parent barrier. Compaction provider-state
				// projection omits it; synthetic reparenting must not fabricate pairing.
				initial.appendMessage({ role: "user", content: "intervening message", timestamp: Date.now() });
				initial.appendModelChange(imageSelector, "image");
				const keptId = initial.appendMessage({
					role: "user",
					content: "kept after role write",
					timestamp: Date.now(),
				});
				initial.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				initial.appendCompaction("summary", undefined, keptId, 10_000);
				initial.setSessionMemoryMode("enabled");
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
				coldContext = cold.buildSessionContext();
				expect(coldContext.sessionModelProfileState?.roleOverrides.modelRoles.image).toBeUndefined();
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(
					eager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image,
				).toBeUndefined();
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);

	itPosix(
		"rejects a legacy provider-state sidecar commit and rebuilds missing role model changes",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const sessionDir = path.join(root, "sessions");
			await fsPromises.mkdir(cwd, { recursive: true });
			await fsPromises.mkdir(sessionDir, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.explicitDestination(sessionDir);
			const imageSelector = "anthropic/claude-opus-5-6";
			const profileState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: { modelRoles: { image: imageSelector }, agentModelOverrides: {} },
			};
			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before role selection", timestamp: Date.now() });
				await initial.ensureOnDisk();
				await initial.flush();
				// Prior profile state without the image override; the staged chain below
				// introduces it, which is independent evidence the role cycle completed.
				initial.appendSessionModelProfileState({
					...profileState,
					roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
				});
				// Base-format completed staged role cycle without correlation metadata.
				initial.appendConfiguredModelChain({
					role: "default",
					entries: [imageSelector],
					origin: "profile-activation",
					identity: "session-a",
					explicitHead: true,
					cleared: false,
					sessionModelProfileState: profileState,
				});
				initial.appendThinkingLevelChange("off");
				initial.appendModelChange(imageSelector, "default");
				initial.appendModelChange(imageSelector, "image");
				const keptId = initial.appendMessage({
					role: "user",
					content: "kept after role selection",
					timestamp: Date.now(),
				});
				initial.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				initial.appendCompaction("summary", undefined, keptId, 10_000);
				initial.setSessionMemoryMode("enabled");
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			const markerPath = await findSidecarCommit(root);
			if (!markerPath) throw new Error("Expected a sidecar commit marker");
			const marker = JSON.parse(await Bun.file(markerPath).text());
			expect(marker.providerStateKeyVersion).toBe(5);
			delete marker.providerStateKeyVersion;
			const lastModelChange = [...marker.providerStateEntries]
				.reverse()
				.find((entry: { type?: string }) => entry.type === "model_change");
			marker.providerStateEntries = marker.providerStateEntries.filter(
				(entry: { type?: string; id?: string }) =>
					entry.type !== "model_change" || entry.id === lastModelChange?.id,
			);
			await Bun.write(markerPath, `${JSON.stringify(marker)}\n`);

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
				coldContext = cold.buildSessionContext();
				expect(coldContext.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(imageSelector);
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(
					imageSelector,
				);
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}

			const rebuilt = JSON.parse(await Bun.file(markerPath).text());
			expect(rebuilt.providerStateKeyVersion).toBe(5);
			expect(
				rebuilt.providerStateEntries.filter((entry: { type?: string }) => entry.type === "model_change"),
			).toHaveLength(2);
		},
		60_000,
	);

	itPosix(
		"preserves predecessor role staging provenance across bounded reduction after a later default write",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fsPromises.mkdir(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);
			const imageSelector = "anthropic/claude-opus-5-6";
			const previousProfileState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			};
			const profileState = {
				...previousProfileState,
				roleOverrides: {
					modelRoles: { image: imageSelector },
					agentModelOverrides: {},
				},
			};

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before role selection", timestamp: Date.now() });
				initial.appendSessionModelProfileState(previousProfileState);
				await initial.ensureOnDisk();
				await initial.flush();
				// Predecessor-format completed role cycle without correlation metadata. The
				// staged chain introduces the image override relative to the prior state.
				initial.appendConfiguredModelChain({
					role: "default",
					entries: [imageSelector],
					origin: "profile-activation",
					identity: "session-a",
					explicitHead: true,
					cleared: false,
					sessionModelProfileState: profileState,
				});
				initial.appendThinkingLevelChange("off");
				initial.appendModelChange(imageSelector, "default");
				initial.appendModelChange(imageSelector, "image");
				// A later default-only write must not evict the paired default model_change
				// from bounded provider state.
				initial.appendModelChange("anthropic/claude-sonnet-4-5", "default");
				const keptId = initial.appendMessage({
					role: "user",
					content: "kept after role selection",
					timestamp: Date.now(),
				});
				initial.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				initial.appendCompaction("summary", undefined, keptId, 10_000);
				initial.setSessionMemoryMode("enabled");
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
				coldContext = cold.buildSessionContext();
				expect(coldContext.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(imageSelector);
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(
					imageSelector,
				);
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);

	itPosix(
		"preserves a completed legacy role override across bounded reduction after a later thinking change",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fsPromises.mkdir(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);
			const imageSelector = "anthropic/claude-opus-5-6";
			const previousProfileState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			};
			const profileState = {
				...previousProfileState,
				roleOverrides: { modelRoles: { image: imageSelector }, agentModelOverrides: {} },
			};

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before role selection", timestamp: Date.now() });
				initial.appendSessionModelProfileState(previousProfileState);
				await initial.ensureOnDisk();
				await initial.flush();
				initial.appendConfiguredModelChain({
					role: "default",
					entries: [imageSelector],
					origin: "profile-activation",
					identity: "session-a",
					explicitHead: true,
					cleared: false,
					sessionModelProfileState: profileState,
				});
				initial.appendThinkingLevelChange("high");
				initial.appendModelChange(imageSelector, "default");
				initial.appendModelChange(imageSelector, "image");
				// A later thinking change replaces the only retained thinking entry unless the
				// intermediate legacy staging link is preserved in bounded provider state.
				initial.appendThinkingLevelChange("low");
				const keptId = initial.appendMessage({
					role: "user",
					content: "kept after thinking change",
					timestamp: Date.now(),
				});
				initial.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				initial.appendCompaction("summary", undefined, keptId, 10_000);
				initial.setSessionMemoryMode("enabled");
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
				coldContext = cold.buildSessionContext();
				expect(coldContext.thinkingLevel).toBe("low");
				expect(coldContext.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(imageSelector);
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext().thinkingLevel).toBe("low");
				expect(eager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(
					imageSelector,
				);
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);

	itPosix(
		"preserves the prior staged profile state across bounded reduction of repeated legacy role cycles",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fsPromises.mkdir(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);
			const imageSelectorA = "anthropic/claude-opus-5-6";
			const imageSelectorB = "openai/gpt-4o";
			const baseState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			};
			const stateA = {
				...baseState,
				roleOverrides: { modelRoles: { image: imageSelectorA }, agentModelOverrides: {} },
			};
			const stateB = {
				...baseState,
				roleOverrides: { modelRoles: { image: imageSelectorB }, agentModelOverrides: {} },
			};

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before role cycles", timestamp: Date.now() });
				initial.appendSessionModelProfileState(stateA);
				await initial.ensureOnDisk();
				await initial.flush();
				const appendLegacyCycle = (selector: string, state: typeof stateA): void => {
					initial.appendConfiguredModelChain({
						role: "default",
						entries: [selector],
						origin: "profile-activation",
						identity: "session-a",
						explicitHead: true,
						cleared: false,
						sessionModelProfileState: state,
					});
					initial.appendThinkingLevelChange("off");
					initial.appendModelChange(selector, "default");
					initial.appendModelChange(selector, "image");
				};
				// Persisted custom state A, followed by completed predecessor-format cycles
				// A -> B -> A. Bounded reduction keeps only the final chain unless the
				// predecessor profile state is preserved, so the final A would otherwise
				// be compared with the stale original A and retired as unchanged.
				appendLegacyCycle(imageSelectorB, stateB);
				appendLegacyCycle(imageSelectorA, stateA);
				const keptId = initial.appendMessage({
					role: "user",
					content: "kept after role cycles",
					timestamp: Date.now(),
				});
				initial.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				initial.appendCompaction("summary", undefined, keptId, 10_000);
				initial.setSessionMemoryMode("enabled");
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
				coldContext = cold.buildSessionContext();
				expect(coldContext.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(imageSelectorA);
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(
					imageSelectorA,
				);
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);

	itPosix(
		"preserves correlated staged role-selection provenance after a later default-only model change",
		async () => {
			const root = makeTempDir();
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fsPromises.mkdir(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			const destination = SessionManager.managedDestination(cwd, agentDir, storage);
			const imageSelector = "anthropic/claude-opus-5-6";
			const profileState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: {
					modelRoles: { image: imageSelector },
					agentModelOverrides: {},
				},
			};

			const initial = SessionManager.create(cwd, destination, storage);
			let sessionFile = "";
			try {
				initial.appendMessage({ role: "user", content: "before role selection", timestamp: Date.now() });
				await initial.ensureOnDisk();
				await initial.flush();
				const stage = await initial.stageDefaultModelSelection(imageSelector, "off", {
					appendThinkingLevel: true,
					appendTemporaryModelChange: false,
					configuredDefaultChain: [imageSelector],
					configuredDefaultChainOrigin: "profile-activation",
					configuredDefaultChainIdentity: "session-a",
					selectionRole: "image",
					sessionModelProfileState: profileState,
				});
				expect(initial.promoteDefaultModelSelection(stage)).toEqual({ kind: "promoted" });
				// A later default-only write replaces the paired default model_change entry
				// in bounded provider state, moving the role entry next to its staged chain.
				initial.appendModelChange("anthropic/claude-sonnet-4-5", "default");
				const keptId = initial.appendMessage({
					role: "user",
					content: "kept after role selection",
					timestamp: Date.now(),
				});
				initial.appendMessage({ role: "user", content: "kept tail", timestamp: Date.now() });
				initial.appendCompaction("summary", undefined, keptId, 10_000);
				initial.setSessionMemoryMode("enabled");
				sessionFile = initial.getSessionFile() ?? "";
				expect(sessionFile).not.toBe("");
			} finally {
				await initial.close();
			}

			const cold = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "enabled");
			let coldContext: SessionContext;
			try {
				expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
				coldContext = cold.buildSessionContext();
				expect(coldContext.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(imageSelector);
			} finally {
				await cold.close();
			}

			const eager = await SessionManager.open(sessionFile, destination, storage, "copy-retain", "off");
			try {
				expect(eager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(
					imageSelector,
				);
				expect(eager.buildSessionContext()).toEqual(coldContext);
			} finally {
				await eager.close();
			}
		},
		60_000,
	);
});
