import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AssistantMessage, getBundledModel } from "@gajae-code/ai";
import type { Rule } from "@gajae-code/coding-agent/capability/rule";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ExtensionFactory } from "@gajae-code/coding-agent/extensibility/extensions";
import { LocalProtocolHandler, resolveLocalRoot, resolveLocalUrlToPath } from "@gajae-code/coding-agent/internal-urls";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { createSecretObfuscator } from "@gajae-code/coding-agent/secrets";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDir, getLocalRootsDir, getSessionsDir, Snowflake, setAgentDir } from "@gajae-code/utils";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import { discoverAuthStorage } from "../src/sdk/session";
import { AgentStorage } from "../src/session/agent-storage";
import { tryResolveInternalUrlSync } from "../src/tui/hyperlink";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. Nothing here
// uses the broker, so run in attach-only mode where registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

function createTtsrRule(name: string): Rule {
	return {
		name,
		path: `/tmp/${name}.md`,
		content: "Avoid forbidden output",
		condition: ["forbidden"],
		scope: ["text"],
		_source: {
			provider: "test",
			providerName: "test",
			path: `/tmp/${name}.md`,
			level: "project",
		},
	};
}

const SECRET_ENV_PATTERNS = /(?:KEY|SECRET|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|OAUTH)(?:_|$)/i;
async function withClearedSecretEnv<T>(run: () => Promise<T>): Promise<T> {
	const removed: Array<[string, string]> = [];
	for (const [name, value] of Object.entries(process.env)) {
		if (!value || value.length < 8) continue;
		if (!SECRET_ENV_PATTERNS.test(name)) continue;
		removed.push([name, value]);
		delete process.env[name];
	}
	try {
		return await run();
	} finally {
		for (const [name, value] of removed) {
			process.env[name] = value;
		}
	}
}

function getAssistantText(message: AssistantMessage | undefined): string {
	if (!message) throw new Error("Expected assistant message");
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join(" ");
}

describe("createAgentSession session storage isolation", () => {
	const tempDirs: string[] = [];
	const agentDirAtStart = getAgentDir();

	beforeEach(() => {
		const isolatedAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-roots-${Snowflake.next()}-`));
		tempDirs.push(isolatedAgentDir);
		setAgentDir(isolatedAgentDir);
	});

	afterEach(async () => {
		LocalProtocolHandler.resetOverrideForTests();
		AgentRegistry.resetGlobalForTests();
		setAgentDir(agentDirAtStart);
		if (process.platform === "win32") {
			Bun.gc(true);
			await Bun.sleep(50);
		}
		for (const tempDir of tempDirs.splice(0)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("uses the provided agentDir for the default persistent session root", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-isolation-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const sessionFile = session.sessionFile;
			if (!sessionFile) {
				throw new Error("Expected session file path");
			}

			expect(sessionFile.startsWith(path.join(agentDir, "sessions"))).toBe(true);
			expect(sessionFile.startsWith(getSessionsDir())).toBe(false);
			const sessionId = session.sessionManager.getSessionId();
			const localRoot = path.join(getLocalRootsDir(agentDir), sessionId);
			expect(fs.existsSync(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).toBe(true);
			expect(fs.existsSync(path.join(getLocalRootsDir(), sessionId))).toBe(false);
		} finally {
			await session.dispose();
		}
	});
	it("records cleanup_pending when managed legacy-local retirement is durably retained", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gjc-sdk-local-resume-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);
		const initialManager = SessionManager.create(cwd, destination);
		initialManager.appendMessage({ role: "user", content: "legacy local migration", timestamp: Date.now() });
		await initialManager.flush();
		const sessionFile = initialManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted managed session path");
		await initialManager.close();

		const resumedManager = await SessionManager.open(sessionFile, destination);
		const artifactsDir = resumedManager.getArtifactsDir();
		if (!artifactsDir) throw new Error("Expected resumed managed artifacts path");
		const legacyLocalRoot = path.join(artifactsDir, "local");
		fs.mkdirSync(legacyLocalRoot, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(legacyLocalRoot, "resume.md"), "preserved", { mode: 0o600 });
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: resumedManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const localOptions = {
				getAgentDir: () => session.getSessionAgentDir(),
				getArtifactsDir: () => resumedManager.getArtifactsDir(),
				isManagedDestination: () => resumedManager.isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => resumedManager.getManagedLegacyLocalMigrationSource(),
				getSessionId: () => resumedManager.getSessionId(),
			};
			const resumedPath = resolveLocalUrlToPath("local://resume.md", localOptions);
			expect(resumedPath).toBe(path.join(resolveLocalRoot(localOptions), "resume.md"));
			expect(fs.readFileSync(resumedPath, "utf8")).toBe("preserved");
			expect(
				fs.readFileSync(path.join(resolveLocalRoot(localOptions), ".gjc-local-legacy-migrated-v1"), "utf8"),
			).toBe("cleanup_pending\n");
		} finally {
			await session.dispose();
		}
	}, 20_000);

	async function reopenUninitializedManagedSession(prefix: string) {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		const initialManager = SessionManager.create(cwd, destination);
		initialManager.appendMessage({ role: "user", content: "older session", timestamp: Date.now() });
		await initialManager.flush();
		const sessionFile = initialManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted managed session path");
		await initialManager.close();
		// This process never ran the migration gate for the reopened session's local root.
		const manager = await SessionManager.open(sessionFile, destination);
		const localOptions = {
			getArtifactsDir: () => manager.getArtifactsDir(),
			isManagedDestination: () => manager.isManagedDestination(),
			getManagedLegacyLocalMigrationSource: () => manager.getManagedLegacyLocalMigrationSource(),
			getSessionId: () => manager.getSessionId(),
		};
		tempDirs.push(resolveLocalRoot(localOptions));
		return { manager, localOptions };
	}

	it("resolves local:// synchronously for a reopened managed session that never had legacy local data", async () => {
		const { manager, localOptions } = await reopenUninitializedManagedSession("gjc-sdk-local-fresh-reopen");
		try {
			const localRoot = resolveLocalRoot(localOptions);
			// An earlier process that failed this resolution left the root behind without a marker.
			fs.mkdirSync(localRoot, { recursive: true, mode: 0o700 });
			expect(fs.existsSync(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).toBe(false);

			expect(manager.getManagedLegacyLocalMigrationSource()?.hasLegacySourceSync()).toBe(false);
			expect(resolveLocalUrlToPath("local://PLAN.md", localOptions)).toBe(path.join(localRoot, "PLAN.md"));
			expect(fs.readFileSync(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("absent\n");
		} finally {
			await manager.close();
		}
	}, 20_000);

	it("keeps refusing sync resolution for a reopened managed session whose legacy local data is unmigrated", async () => {
		const { manager, localOptions } = await reopenUninitializedManagedSession("gjc-sdk-local-legacy-reopen");
		try {
			const artifactsDir = manager.getArtifactsDir();
			if (!artifactsDir) throw new Error("Expected managed artifacts path");
			const legacyLocalRoot = path.join(artifactsDir, "local");
			fs.mkdirSync(legacyLocalRoot, { recursive: true, mode: 0o700 });
			fs.writeFileSync(path.join(legacyLocalRoot, "PLAN.md"), "legacy plan", { mode: 0o600 });

			// Without getArtifactsDir the resolver can only learn about the legacy tree from the probe.
			const probeOnlyOptions = { ...localOptions, getArtifactsDir: undefined };
			expect(manager.getManagedLegacyLocalMigrationSource()?.hasLegacySourceSync()).toBe(true);
			expect(() => resolveLocalUrlToPath("local://PLAN.md", probeOnlyOptions)).toThrow(
				"local:// legacy migration must complete before path resolution",
			);
			expect(fs.existsSync(path.join(resolveLocalRoot(localOptions), ".gjc-local-legacy-migrated-v1"))).toBe(false);
		} finally {
			await manager.close();
		}
	}, 20_000);

	it("treats a managed session as legacy-unknown while a cwd move transition is in flight", async () => {
		const { manager } = await reopenUninitializedManagedSession("gjc-sdk-local-move-window");
		try {
			expect(manager.getManagedLegacyLocalMigrationSource()?.hasLegacySourceSync()).toBe(false);
			let duringTransition: boolean | undefined;
			await manager.runExclusiveCwdMoveTransition(async () => {
				duringTransition = manager.getManagedLegacyLocalMigrationSource()?.hasLegacySourceSync();
			});
			expect(duringTransition).toBe(true);
		} finally {
			await manager.close();
		}
	}, 20_000);

	it("treats a managed session whose store binding changed as legacy-unknown", async () => {
		const { manager } = await reopenUninitializedManagedSession("gjc-sdk-local-rebound");
		try {
			const source = manager.getManagedLegacyLocalMigrationSource();
			expect(source?.hasLegacySourceSync()).toBe(false);
			const sessionDir = manager.getSessionDir();
			const moved = `${sessionDir}-rebound`;
			fs.renameSync(sessionDir, moved);
			tempDirs.push(moved);
			fs.mkdirSync(sessionDir, { recursive: true });
			expect(source?.hasLegacySourceSync()).toBe(true);
		} finally {
			await manager.close();
		}
	}, 20_000);

	it("resolves a transcript local:// link against a switch successor before its migration gate settles", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gjc-sdk-local-switch-window-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		const sessionFiles: string[] = [];
		for (const text of ["first", "second"]) {
			const created = SessionManager.create(cwd, destination);
			created.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			await created.flush();
			sessionFiles.push(created.getSessionFile()!);
			await created.close();
		}
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: await SessionManager.open(sessionFiles[0]!, destination),
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		const originalSetSessionFile = SessionManager.prototype.setSessionFile;
		let windowLink: string | undefined;
		let successorRoot: string | undefined;
		SessionManager.prototype.setSessionFile = async function (this: SessionManager, ...args) {
			const result = await originalSetSessionFile.apply(this, args);
			// The manager now reports the successor, but the switch has not run its migration gate.
			successorRoot = resolveLocalRoot({ getSessionId: () => this.getSessionId(), getAgentDir: () => agentDir });
			windowLink = tryResolveInternalUrlSync("local://notes.md");
			return result;
		};
		try {
			await session.switchSession(sessionFiles[1]!);
		} finally {
			SessionManager.prototype.setSessionFile = originalSetSessionFile;
			await session.dispose();
		}
		tempDirs.push(successorRoot!);
		expect(windowLink).toBe(path.join(successorRoot!, "notes.md"));
		expect(fs.readFileSync(path.join(successorRoot!, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("absent\n");
	}, 30_000);

	it("rejects a direct switch between ordinary and confined transcripts before changing state", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gjc-sdk-confine-switch-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);

		const persist = async (confined: boolean, content: string): Promise<string> => {
			const manager = SessionManager.create(cwd, destination, undefined, undefined, confined);
			manager.appendMessage({ role: "user", content, timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file || !fs.existsSync(file)) throw new Error("Expected persisted session path");
			await manager.close();
			return file;
		};
		const ordinaryFile = await persist(false, "ordinary");
		const confinedFile = await persist(true, "confined");

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: await SessionManager.open(ordinaryFile, destination),
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		try {
			await expect(session.switchSession(confinedFile)).rejects.toThrow(
				/Cannot switch between confined and unconfined sessions/,
			);
			expect(path.resolve(session.sessionManager.getSessionFile()!)).toBe(path.resolve(ordinaryFile));
			expect(session.sessionManager.isFilesystemConfined()).toBe(false);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("migrates a switched managed session's legacy local:// root before resolution (#2925)", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gjc-sdk-local-switch-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);

		// Session A — start here so createAgentSession initializes A's local root only.
		const sessionA = SessionManager.create(cwd, destination);
		sessionA.appendMessage({ role: "user", content: "session A", timestamp: Date.now() });
		await sessionA.flush();
		const sessionAFile = sessionA.getSessionFile();
		if (!sessionAFile) throw new Error("Expected session A path");
		await sessionA.close();

		// Session B — carry a legacy artifacts/local tree that needs verified migration.
		const sessionB = SessionManager.create(cwd, destination);
		sessionB.appendMessage({ role: "user", content: "session B", timestamp: Date.now() });
		await sessionB.flush();
		const sessionBFile = sessionB.getSessionFile();
		if (!sessionBFile) throw new Error("Expected session B path");
		const sessionBArtifacts = sessionB.getArtifactsDir();
		if (!sessionBArtifacts) throw new Error("Expected session B artifacts path");
		const legacyLocalRoot = path.join(sessionBArtifacts, "local");
		fs.mkdirSync(legacyLocalRoot, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(legacyLocalRoot, "switched.md"), "switched-bytes", { mode: 0o600 });
		await sessionB.close();

		const managerA = await SessionManager.open(sessionAFile, destination);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: managerA,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			expect(await session.switchSession(sessionBFile)).toBe(true);

			const localOptions = {
				getAgentDir: () => session.getSessionAgentDir(),
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				isManagedDestination: () => session.sessionManager.isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => session.sessionManager.getManagedLegacyLocalMigrationSource(),
				getSessionId: () => session.sessionManager.getSessionId(),
			};
			const resolved = resolveLocalUrlToPath("local://switched.md", localOptions);
			expect(resolved).toBe(path.join(resolveLocalRoot(localOptions), "switched.md"));
			expect(fs.readFileSync(resolved, "utf8")).toBe("switched-bytes");
			// Legacy source retired after verified migration (marker may be verified or cleanup_pending).
			expect(fs.existsSync(path.join(legacyLocalRoot, "switched.md"))).toBe(false);
			const marker = fs.readFileSync(
				path.join(resolveLocalRoot(localOptions), ".gjc-local-legacy-migrated-v1"),
				"utf8",
			);
			expect(marker === "verified\n" || marker === "cleanup_pending\n").toBe(true);
		} finally {
			await session.dispose();
		}
	}, 30_000);
	it("initializes the successor local:// root after newSession before resolution (#2925 follow-up)", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gjc-sdk-local-new-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);
		const manager = SessionManager.create(cwd, destination);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: manager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			expect(await session.newSession()).toBe(true);

			// The successor is a managed session with a session file, so the
			// synchronous resolver fails closed until verified legacy migration
			// ran for the *new* session identity — /new must await it like
			// cold start (#2797) and /resume (#2925).
			const localOptions = {
				getAgentDir: () => session.getSessionAgentDir(),
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				isManagedDestination: () => session.sessionManager.isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => session.sessionManager.getManagedLegacyLocalMigrationSource(),
				getSessionId: () => session.sessionManager.getSessionId(),
			};
			const resolved = resolveLocalUrlToPath("local://fresh.md", localOptions);
			expect(resolved).toBe(path.join(resolveLocalRoot(localOptions), "fresh.md"));
			const marker = fs.readFileSync(
				path.join(resolveLocalRoot(localOptions), ".gjc-local-legacy-migrated-v1"),
				"utf8",
			);
			expect(marker === "verified\n" || marker === "absent\n" || marker === "cleanup_pending\n").toBe(true);

			// Identity is only public after readiness: public getters resolve immediately
			// against the gated successor (A11). Repeated /new + fork are covered in
			// session-manager prepare/commit unit tests without extension session_switch
			// startup (which can retain identity-rotation work across rotations).
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("gates the successor local:// root before publishing the new session identity", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gjc-sdk-local-order-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);
		const manager = SessionManager.create(cwd, destination);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: manager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const predecessorSessionId = manager.getSessionId();
			// Intercept agent-identity publication and assert the successor's marker
			// already exists at each publication, so the agent, workflow-gate emitter,
			// and hooks never observe an ungated root.
			//
			// Scope: agent-identity publication after readiness. With #3138, the
			// manager keeps public getters on the predecessor until commit after
			// initializeLocalRoot(prepared), so agent publish cannot observe an
			// ungated root.
			const observations: Array<{ sessionId: string; markerExists: boolean }> = [];
			const agentState = session.agent as unknown as { sessionId: string | undefined };
			let publishedSessionId = agentState.sessionId;
			Object.defineProperty(session.agent, "sessionId", {
				configurable: true,
				get: () => publishedSessionId,
				set: (value: string | undefined) => {
					publishedSessionId = value;
					if (value && value !== predecessorSessionId) {
						observations.push({
							sessionId: value,
							markerExists: fs.existsSync(
								path.join(
									resolveLocalRoot({
										getAgentDir: () => session.getSessionAgentDir(),
										getArtifactsDir: () => manager.getArtifactsDir(),
										isManagedDestination: () => manager.isManagedDestination(),
										getSessionId: () => value,
									}),
									".gjc-local-legacy-migrated-v1",
								),
							),
						});
					}
				},
			});

			expect(await session.newSession()).toBe(true);
			const successorSessionId = manager.getSessionId();
			expect(successorSessionId).not.toBe(predecessorSessionId);
			expect(observations.length).toBeGreaterThan(0);
			expect(observations.filter(o => !o.markerExists)).toEqual([]);
			expect(observations.at(0)?.sessionId).toBe(successorSessionId);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("initializes a default local root without shadowing an explicit owner", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `gjc-sdk-local-owner-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const owned = {
			getArtifactsDir: () => path.join(tempDir, "owned-artifacts"),
			getSessionId: () => "owned-local-session",
		};
		const disposeOwned = LocalProtocolHandler.installOverride(owned);

		let session: AgentSession | undefined;
		try {
			session = (
				await createAgentSession({
					cwd,
					agentDir,
					settings: Settings.isolated(),
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
				})
			).session;
			expect(LocalProtocolHandler.resolveOptions()).toBe(owned);
			await session.dispose();
			session = undefined;
			expect(LocalProtocolHandler.resolveOptions()).toBe(owned);
		} finally {
			await session?.dispose();
			disposeOwned();
		}
	});
	it("keeps settings storage usable while default sessions dispose independently", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-shared-storage-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const settingsStorage = await AgentStorage.open(path.join(agentDir, "agent.db"));
		const options = {
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
		const first = await createAgentSession(options);
		const second = await createAgentSession(options);
		try {
			await first.session.dispose();
			await first.session.dispose();

			settingsStorage.recordModelUsage("test/shared");
			expect(settingsStorage.getModelUsageOrder()).toContain("test/shared");
			await second.session.modelRegistry.authStorage.reload();

			const laterStorage = await discoverAuthStorage(agentDir);
			try {
				await laterStorage.reload();
			} finally {
				laterStorage.close();
			}
		} finally {
			await first.session.dispose();
			await second.session.dispose();
			settingsStorage.close();
		}
	}, 20_000);

	it("releases each session's owned local:// override on dispose", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-protocol-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		const firstArtifactsDir = path.join(tempDir, "first-artifacts");
		const secondArtifactsDir = path.join(tempDir, "second-artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionOptions = {
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
		let firstSession: AgentSession | undefined;
		let secondSession: AgentSession | undefined;
		try {
			firstSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => firstArtifactsDir,
						getSessionId: () => "first-local-session",
					},
				})
			).session;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(firstArtifactsDir, "local", "note.md"),
			);

			secondSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => secondArtifactsDir,
						getSessionId: () => "second-local-session",
					},
				})
			).session;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(secondArtifactsDir, "local", "note.md"),
			);

			// Dispose the first (bottom-of-stack) override while the second remains installed;
			// only the first session's override may be removed and the second must still resolve.
			await firstSession.dispose();
			firstSession = undefined;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(secondArtifactsDir, "local", "note.md"),
			);

			// Disposing the remaining second override restores the default/fallback resolution.
			await secondSession.dispose();
			secondSession = undefined;
			expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();

			// Managed-destination sessions retain their owner-only persistent local root.
			expect(
				resolveLocalRoot({
					getArtifactsDir: () => firstArtifactsDir,
					isManagedDestination: () => true,
					getSessionId: () => "managed-owner-session",
				}),
			).toBe(path.join(getLocalRootsDir(), "managed-owner-session"));
		} finally {
			await secondSession?.dispose();
			await firstSession?.dispose();
		}
	});

	it("restores the previous session's local:// override when the top override is disposed (LIFO)", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-protocol-lifo-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		const firstArtifactsDir = path.join(tempDir, "first-artifacts");
		const secondArtifactsDir = path.join(tempDir, "second-artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionOptions = {
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
		let firstSession: AgentSession | undefined;
		let secondSession: AgentSession | undefined;
		try {
			firstSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => firstArtifactsDir,
						getSessionId: () => "first-local-session",
					},
				})
			).session;
			secondSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => secondArtifactsDir,
						getSessionId: () => "second-local-session",
					},
				})
			).session;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(secondArtifactsDir, "local", "note.md"),
			);

			// Dispose the top-of-stack (second) override; the previous (first) override must be restored.
			await secondSession.dispose();
			secondSession = undefined;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(firstArtifactsDir, "local", "note.md"),
			);

			// Disposing the last remaining override restores the default/fallback resolution.
			await firstSession.dispose();
			firstSession = undefined;
			expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();
		} finally {
			await secondSession?.dispose();
			await firstSession?.dispose();
		}
	});

	it("releases an owned local:// override when startup fails", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-protocol-failure-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		const artifactsDir = path.join(tempDir, "artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		const throwingExtension: ExtensionFactory = () => {
			throw new Error("simulated local protocol startup failure");
		};

		await expect(
			createAgentSession({
				cwd,
				agentDir,
				settings: Settings.isolated(),
				disableExtensionDiscovery: true,
				extensions: [throwingExtension],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				localProtocolOptions: {
					getArtifactsDir: () => artifactsDir,
					getSessionId: () => "failed-local-session",
				},
			}),
		).rejects.toThrow("simulated local protocol startup failure");

		expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();
	});
	it("wires the discovered TTSR manager into the created session", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-ttsr-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		const rule = createTtsrRule("sdk-ttsr-rule");
		fs.mkdirSync(cwd, { recursive: true });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings: Settings.isolated(),
			rules: [rule],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			expect(session.ttsrManager).toBeDefined();
			expect(session.ttsrManager?.checkDelta("forbidden", { source: "text" }).map(match => match.name)).toEqual([
				rule.name,
			]);
		} finally {
			await session.dispose();
		}
	});
	it("shows redaction guidance only when secrets are actually loaded", async () => {
		await withClearedSecretEnv(async () => {
			const redactionGuidance = "redacted as versioned `#GJC1_…#` tokens";
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-secrets-${Snowflake.next()}-`));
			tempDirs.push(tempDir);
			const cwd = path.join(tempDir, "project");
			const agentDir = path.join(tempDir, "agent");
			fs.mkdirSync(cwd, { recursive: true });

			const commonOptions = {
				cwd,
				agentDir,
				settings: Settings.isolated({ "secrets.enabled": true }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			};

			const withoutSecrets = await createAgentSession(commonOptions);
			try {
				expect(withoutSecrets.session.systemPrompt.join("\n")).not.toContain(redactionGuidance);
			} finally {
				await withoutSecrets.session.dispose();
			}

			fs.mkdirSync(path.join(cwd, ".gjc"), { recursive: true });
			fs.writeFileSync(path.join(cwd, ".gjc", "secrets.yml"), "- type: plain\n  content: sdk-secret-token-123456\n");

			const withSecrets = await createAgentSession(commonOptions);
			try {
				expect(withSecrets.session.systemPrompt.join("\n")).toContain(redactionGuidance);
			} finally {
				await withSecrets.session.dispose();
			}
		});
	});

	it("keeps restored assistant messages deobfuscated across reloads", async () => {
		await withClearedSecretEnv(async () => {
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-secrets-${Snowflake.next()}-`));
			tempDirs.push(tempDir);
			const cwd = path.join(tempDir, "project");
			const agentDir = path.join(tempDir, "agent");
			fs.mkdirSync(path.join(cwd, ".gjc"), { recursive: true });
			fs.writeFileSync(path.join(cwd, ".gjc", "secrets.yml"), "- type: plain\n  content: sdk-secret-token-123456\n");

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected anthropic model");

			const obfuscator = createSecretObfuscator([{ type: "plain", content: "sdk-secret-token-123456" }]);
			const initialManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
			initialManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: obfuscator.obfuscate("token sdk-secret-token-123456") }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await initialManager.flush();
			const sessionFile = initialManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await initialManager.close();
			const transcript = fs.readFileSync(sessionFile, "utf8");
			expect(transcript).not.toContain("sdk-secret-token-123456");

			const resumedManager = await SessionManager.open(sessionFile, path.dirname(sessionFile));
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				sessionManager: resumedManager,
				model,
				settings: Settings.isolated({ "secrets.enabled": true }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				expect(getAssistantText(session.messages.at(-1) as AssistantMessage | undefined)).toContain(
					"sdk-secret-token-123456",
				);
				await session.reload();
				expect(getAssistantText(session.messages.at(-1) as AssistantMessage | undefined)).toContain(
					"sdk-secret-token-123456",
				);
			} finally {
				await session.dispose();
			}
		});
	});
});
