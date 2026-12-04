import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { getBundledModel } from "@gajae-code/ai";
import { TempDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { assistantMsg, userMsg } from "./utilities";

describe("compaction candidates under a session-activated profile", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let modelRegistry: ModelRegistry;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-compaction-profile-default-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (session) {
			await session.dispose();
		}
		authStorage?.close();
		tempDir.removeSync();
	});

	async function createSession() {
		const globalDefault = getBundledModel("openai-codex", "gpt-5.4-mini");
		const profileDefault = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!globalDefault || !profileDefault) {
			throw new Error("Expected bundled test models to exist");
		}

		const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });
		// Set the global default to globalDefault
		settings.setModelRole("default", `${globalDefault.provider}/${globalDefault.id}`);

		const agent = new Agent({
			initialState: {
				model: profileDefault,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey(globalDefault.provider, "openai-token");
		authStorage.setRuntimeApiKey(profileDefault.provider, "anthropic-token");

		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		// Mock getAvailable to return both models so they can be resolved, regardless of credentials
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [globalDefault, profileDefault]);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		session.subscribe(() => {});

		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			session.agent.appendMessage(user);
			session.sessionManager.appendMessage(user);
			session.agent.appendMessage(assistant);
			session.sessionManager.appendMessage(assistant);
		}

		return { globalDefault, profileDefault };
	}

	it("compaction candidates do not include global default when profile-activated default differs", async () => {
		const { globalDefault, profileDefault } = await createSession();

		// Verify the initial state: global default is set, profile default is the current model
		const globalDefaultKey = `${globalDefault.provider}/${globalDefault.id}`;
		const profileDefaultKey = `${profileDefault.provider}/${profileDefault.id}`;

		// The session is currently using the profile default model
		if (!session.model) throw new Error("Session has no model");
		expect(session.model.id).toBe(profileDefault.id);

		// Activate the profile to set its default chain
		session.setConfiguredModelChain("default", [profileDefaultKey], "profile-activation", "test-profile");

		// Make all candidates fail during compaction
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (_preparation, model) => {
			const key = `${model.provider}/${model.id}`;
			// All candidates fail
			// An auth failure is what walks the candidate chain past the session model.
			throw new Error(`auth_unavailable: no auth available for ${key}`);
		});

		// Attempt compaction - this should try candidates and eventually fail
		const error = await session.compact().catch(err => err);

		// Verify the error happened (expected since all candidates fail)
		expect(error).toBeInstanceOf(Error);

		// Get the list of candidates that were tried
		const triedModels = compactSpy.mock.calls.map(([, model]) => `${model.provider}/${model.id}`);

		// This is the key assertion: when a profile has been activated with a different default,
		// the global modelRoles.default should NOT be included in compaction candidates
		expect(triedModels).toContain(profileDefaultKey);
		expect(triedModels).not.toContain(globalDefaultKey);

		compactSpy.mockRestore();
	});

	it("keeps the global default as a candidate when no profile owns the default chain", async () => {
		const { globalDefault } = await createSession();
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (_preparation, model) => {
			throw new Error(`auth_unavailable: no auth available for ${model.provider}/${model.id}`);
		});

		await session.compact().catch(error => error);

		const triedModels = compactSpy.mock.calls.map(([, model]) => `${model.provider}/${model.id}`);
		expect(triedModels).toContain(`${globalDefault.provider}/${globalDefault.id}`);
	});
});
