import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { type AssistantMessage, getBundledModel, z } from "@gajae-code/ai/core";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { LoadedCustomCommand } from "@gajae-code/coding-agent/extensibility/custom-commands";
import type { Skill } from "@gajae-code/coding-agent/extensibility/skills";
import { PromptActionAutocompleteProvider } from "@gajae-code/coding-agent/modes/prompt-action-autocomplete";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import {
	createSdkComposerObservation,
	isSdkComposerObservationOperation,
	SDK_COMPOSER_LIMITS,
	type SdkComposerObservation,
	SdkComposerObservationError,
} from "@gajae-code/coding-agent/sdk/composer-observation";
import { JobObservation } from "@gajae-code/coding-agent/sdk/job-observation";
import { createAgentSession } from "@gajae-code/coding-agent/sdk/session";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { ACP_BUILTIN_SLASH_COMMANDS } from "@gajae-code/coding-agent/slash-commands/acp-builtins";
import type { AutocompleteItem } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";

interface Suggestions {
	items: AutocompleteItem[];
	prefix: string;
}

function custom(name: string, description = "Project command"): LoadedCustomCommand {
	return {
		path: "command.ts",
		resolvedPath: "/internal/project/command.ts",
		source: "project",
		command: { name, description, execute: () => undefined },
	};
}

function assistant(input: number, output: number, cost = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "private-assistant-content" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input,
			output,
			cacheRead: 2,
			cacheWrite: 3,
			totalTokens: input + output + 5,
			cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop",
		timestamp: 1,
		duration: 2000,
	};
}

function failure(action: () => unknown, code: SdkComposerObservationError["code"]): void {
	try {
		action();
		throw new Error(`Expected ${code}`);
	} catch (error) {
		expect(error).toBeInstanceOf(SdkComposerObservationError);
		if (!(error instanceof SdkComposerObservationError)) throw error;
		expect(error.code).toBe(code);
	}
}

describe("SDK composer and HUD observation", () => {
	let dir: TempDir;
	let auth: AuthStorage;
	let session: AgentSession;
	let observation: SdkComposerObservation;
	let commands: LoadedCustomCommand[];
	const restores: Array<() => void> = [];

	beforeEach(async () => {
		dir = TempDir.createSync("sdk-composer-");
		auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Missing fixture model");
		commands = [custom("project-task", "Project\ncommand\x1b[31m description")];
		const skills: Skill[] = [
			{
				name: "fixture-workflow",
				description: "Fixture workflow",
				filePath: path.join(dir.path(), "SKILL.md"),
				baseDir: dir.path(),
				source: "project",
			},
		];
		const settings = Settings.isolated({ "skills.enableSkillCommands": true });
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(dir.path()),
			settings,
			modelRegistry: new ModelRegistry(auth),
			customCommands: commands,
			skills,
			skillsSettings: settings.getGroup("skills"),
		});
		observation = createSdkComposerObservation(session);
	});

	afterEach(async () => {
		observation.dispose();
		for (const restore of restores.splice(0)) restore();
		await session.dispose();
		auth.close();
		dir.removeSync();
	});

	it("keeps HUD observations readable during real MCP admission without granting mutation authority", async () => {
		const generation = session.sessionLifecycle.generation;
		await session.withMcpControlAdmission(generation, async () => {
			expect(session.sessionLifecycle.transitioning).toBe(true);
			expect(observation.info({})).toMatchObject({ sessionGeneration: generation, sessionId: session.sessionId });
			expect(observation.catalog({}).commands.map(command => command.name)).toContain("project-task");
			const completion = await observation.complete({ text: "/project-ta", cursor: 11 });
			expect(completion.items.map(item => item.value)).toContain("project-task");
			const openedDuringAdmission = createSdkComposerObservation(session);
			try {
				expect(openedDuringAdmission.info({}).sessionGeneration).toBe(generation);
			} finally {
				openedDuringAdmission.dispose();
			}
			expect(session.isMcpControlActive).toBe(true);
			await expect(
				session.withMcpControlAdmission(generation, async () => {
					throw new Error("A second MCP mutation must not run");
				}),
			).rejects.toMatchObject({ code: "busy" });
		});
		expect(session.isMcpControlActive).toBe(false);
		expect(session.sessionLifecycle).toMatchObject({ generation, transitioning: false });
	});

	it("still refuses HUD reads during a non-MCP transition that keeps the session generation", async () => {
		const generation = session.sessionLifecycle.generation;
		expect(observation.info({}).sessionGeneration).toBe(generation);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// Hold manual compaction open at its first await, inside the transition lease.
		const abort = spyOn(session, "abort").mockImplementation(async () => {
			entered.resolve();
			await release.promise;
		});
		const compaction = session.compact().catch(() => undefined);
		try {
			await entered.promise;
			expect(session.sessionLifecycle).toMatchObject({ generation, transitioning: true });
			failure(() => observation.info({}), "session_transitioning");
			failure(() => observation.catalog({}), "session_transitioning");
			await expect(observation.complete({ text: "/project-ta", cursor: 11 })).rejects.toMatchObject({
				code: "session_transitioning",
			});
			failure(() => createSdkComposerObservation(session), "session_transitioning");
		} finally {
			release.resolve();
			await compaction;
			abort.mockRestore();
		}
		expect(session.sessionLifecycle).toMatchObject({ generation, transitioning: false });
		expect(observation.info({}).sessionGeneration).toBe(generation);
	});

	it("advertises executable SDK builtins and live dynamic commands, never UI-only builtins or internal paths", () => {
		commands.push(
			custom("model", "Must not shadow builtin"),
			custom("quit", "Not executable over SDK"),
			custom("bad\x1bname"),
		);
		const catalog = observation.catalog({});
		const builtins = new Set(ACP_BUILTIN_SLASH_COMMANDS.map(command => command.name));
		expect(catalog.commands.find(command => command.name === "model")).toMatchObject({ source: "builtin" });
		expect(
			catalog.commands.filter(command => command.source === "builtin").every(command => builtins.has(command.name)),
		).toBe(true);
		expect(catalog.commands.map(command => command.name)).not.toContain("quit");
		expect(catalog.commands.map(command => command.name)).not.toContain("bad\x1bname");
		expect(catalog.commands.find(command => command.name === "project-task")).toEqual({
			name: "project-task",
			label: "project-task",
			description: "Project command description",
			source: "prompt",
		});
		expect(catalog.commands.map(command => command.name)).toContain("skill:fixture-workflow");
		expect(JSON.stringify(catalog)).not.toContain("/internal/project");
		commands.push(custom("later-command"));
		expect(observation.catalog({}).commands.map(command => command.name)).toContain("later-command");
	});

	it("uses the shared engine for slash names, skill aliases, and builtin arguments without executing commands", async () => {
		const execute = spyOn(session, "prompt");
		restores.push(() => execute.mockRestore());
		const project = await observation.complete({ text: "/project-ta", cursor: 11 });
		expect(project.items.find(item => item.value === "project-task")).toMatchObject({
			text: "/project-task ",
			cursor: 14,
		});
		const skill = await observation.complete({ text: "/fixture-work", cursor: 13 });
		expect(skill.items.find(item => item.value === "skill:fixture-workflow")?.text).toBe("/skill:fixture-workflow ");
		const args = await observation.complete({ text: "/fast st", cursor: 8 });
		expect(args.items.find(item => item.value === "status ")?.text).toBe("/fast status ");
		expect(execute).toHaveBeenCalledTimes(0);
	});

	it("preserves leading whitespace in shared slash-command replacements", async () => {
		for (const prefix of ["  ", "\t", "\n  "]) {
			const text = `${prefix}/project-ta`;
			const result = await observation.complete({ text, cursor: text.length });
			expect(result.items.find(item => item.value === "project-task")).toMatchObject({
				text: `${prefix}/project-task `,
				cursor: prefix.length + 14,
			});
		}
	});

	it("uses real file mention completion and preserves provider replacements for quoted paths", async () => {
		await Bun.write(path.join(dir.path(), "composer evidence.ts"), "fixture");
		for (const text of ["inspect @composer", 'inspect @"composer']) {
			const result = await observation.complete({ text, cursor: text.length });
			expect(result.items.find(item => item.value.includes("composer evidence.ts"))).toMatchObject({
				text: 'inspect @"composer evidence.ts" ',
				cursor: 32,
			});
		}
	});

	it("preserves trusted native absolute and parent-path file completion outside cwd", async () => {
		using outside = TempDir.createSync("sdk-native-completion-outside-");
		await Bun.write(path.join(outside.path(), "native-outside-proof.txt"), "controlled fixture");
		const absolute = path.resolve(outside.path()).replaceAll(path.sep, "/");
		const relative = path.relative(dir.path(), outside.path()).replaceAll(path.sep, "/");
		expect(relative.startsWith("..")).toBe(true);
		for (const prefix of [absolute, relative]) {
			const text = `inspect @"${prefix}/native-out`;
			const provider = new PromptActionAutocompleteProvider([], dir.path(), []);
			const suggestions = await provider.getSuggestions([text], 0, text.length);
			const item = suggestions?.items.find(candidate => candidate.value.includes("native-outside-proof.txt"));
			if (!suggestions || !item) throw new Error("Expected controlled native outside-cwd completion");
			const replacement = provider.applyCompletion([text], 0, text.length, item, suggestions.prefix);
			const result = await observation.complete({ text, cursor: text.length });
			const actual = result.items.find(candidate => candidate.value === item.value);
			expect(actual?.value).toBe(item.value);
			expect(actual?.text).toBe(replacement.lines.join("\n"));
			expect(actual?.cursor).toBe(replacement.cursorCol);
		}
		expect(observation.info({}).cwd).toBe(session.sessionManager.getCwd());
	});

	it("sanitizes display fields only and uses exact shared-provider draft/cursor output", async () => {
		const key = "stored-key-in-exact-replacement";
		await auth.set("replacement-fixture", { type: "api_key", key });
		const item: AutocompleteItem = {
			value: `raw\t${key} file name.ts`,
			label: "\x1b[31mFile\nlabel\x1b[0m",
			description: "details\x1b]0;title\x07\nnext",
		};
		const suggestions = spyOn(PromptActionAutocompleteProvider.prototype, "getSuggestions").mockResolvedValue({
			items: [item],
			prefix: "@ra",
		});
		restores.push(() => suggestions.mockRestore());
		const text = "first line\ninspect @ra tail";
		const cursor = text.indexOf(" tail");
		const expected = new PromptActionAutocompleteProvider([], dir.path(), []).applyCompletion(
			text.split("\n"),
			1,
			"inspect @ra".length,
			item,
			"@ra",
		);
		const result = await observation.complete({ text, cursor });
		expect(result.items[0]?.value).toBe(item.value);
		expect(result.items[0]?.text).toBe(expected.lines.join("\n"));
		expect(result.items[0]?.cursor).toBe(expected.lines[0]!.length + 1 + expected.cursorCol);
		expect(result.items[0]?.label).toBe("File label");
		expect(result.items[0]?.description).not.toContain("\x1b");
	});

	it("bounds catalog and completion bytes without truncating executable replacement values", async () => {
		for (let index = 0; index < SDK_COMPOSER_LIMITS.commands + 10; index++)
			commands.push(custom(`bounded-${index}`, "한".repeat(3000)));
		const catalog = observation.catalog({});
		expect(catalog.truncated).toBe(true);
		expect(catalog.commands.length).toBeLessThanOrEqual(SDK_COMPOSER_LIMITS.commands);
		expect(new TextEncoder().encode(JSON.stringify(catalog)).byteLength).toBeLessThanOrEqual(
			SDK_COMPOSER_LIMITS.responseBytes,
		);
		const items: AutocompleteItem[] = [
			{ value: "x".repeat(SDK_COMPOSER_LIMITS.textChars + 1), label: "Oversized insertion" },
			...Array.from({ length: SDK_COMPOSER_LIMITS.completions + 1 }, (_, index) => ({
				value: `project-${index}`,
				label: "한".repeat(1000),
			})),
		];
		const suggestions = spyOn(PromptActionAutocompleteProvider.prototype, "getSuggestions").mockResolvedValue({
			items,
			prefix: "/pro",
		});
		restores.push(() => suggestions.mockRestore());
		const result = await observation.complete({ text: "/pro", cursor: 4 });
		expect(result.truncated).toBe(true);
		expect(result.items).toHaveLength(SDK_COMPOSER_LIMITS.completions);
		expect(result.items[0]?.value).toBe("project-0");
		expect(result.items[0]?.label.length).toBeLessThanOrEqual(SDK_COMPOSER_LIMITS.labelChars);
		expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(
			SDK_COMPOSER_LIMITS.responseBytes,
		);
	});

	it("rejects malformed cursors, surrogate splits, and unrecognized fields before invoking the provider", async () => {
		const suggestions = spyOn(PromptActionAutocompleteProvider.prototype, "getSuggestions");
		restores.push(() => suggestions.mockRestore());
		for (const input of [
			{ text: "/m", cursor: -1 },
			{ text: "/m", cursor: 3 },
			{ text: "/m", cursor: 0.5 },
			{ text: "/m", cursor: NaN },
			{ text: "/m", cursor: Infinity },
			{ text: "/m", cursor: "2" },
			{ text: "𐐀/m", cursor: 1 },
			{ text: "/m\0", cursor: 2 },
			{ text: "x".repeat(SDK_COMPOSER_LIMITS.textChars + 1), cursor: 0 },
			{ text: "/m", cursor: 2, cwd: "/other" },
		]) {
			await expect(observation.complete(input)).rejects.toMatchObject({ code: "invalid_input" });
		}
		failure(() => observation.catalog({ extra: true }), "invalid_input");
		failure(() => observation.info({ sessionId: "other" }), "invalid_input");
		expect(suggestions).toHaveBeenCalledTimes(0);
	});

	it("does not use the completion engine for plain prose or UI prompt actions", async () => {
		const suggestions = spyOn(PromptActionAutocompleteProvider.prototype, "getSuggestions");
		restores.push(() => suggestions.mockRestore());
		for (const text of ["ordinary prose", "inspect /project-ta", "  inspect /project-ta", "#new", ":smile", ""]) {
			expect((await observation.complete({ text, cursor: text.length })).items).toEqual([]);
		}
		expect(suggestions).toHaveBeenCalledTimes(0);
	});

	it("rejects pending completion results after cwd replacement", async () => {
		const pending = Promise.withResolvers<Suggestions | null>();
		const suggestions = spyOn(PromptActionAutocompleteProvider.prototype, "getSuggestions").mockReturnValue(
			pending.promise,
		);
		restores.push(() => suggestions.mockRestore());
		const completion = observation.complete({ text: "/model", cursor: 6 });
		const cwd = spyOn(session.sessionManager, "getCwd").mockReturnValue(path.join(dir.path(), "successor"));
		restores.push(() => cwd.mockRestore());
		pending.resolve({ items: [{ value: "model", label: "Model" }], prefix: "/model" });
		await expect(completion).rejects.toMatchObject({ code: "stale_session" });
		cwd.mockRestore();
		failure(() => observation.catalog({}), "stale_session");
	});

	it("permanently retires owner references and lifecycle cleanup registrations", async () => {
		const register = spyOn(session, "registerToolSessionTransitionCleanup");
		const bound = createSdkComposerObservation(session);
		const cleanup = register.mock.calls[0]?.[0];
		register.mockRestore();
		if (!cleanup) throw new Error("Missing transition cleanup");
		await cleanup();
		failure(() => bound.catalog({}), "stale_session");
		const original = session.sessionManager;
		const replacement = SessionManager.inMemory(dir.path());
		try {
			session.sessionManager = replacement;
			failure(() => observation.info({}), "stale_session");
		} finally {
			session.sessionManager = original;
			await replacement.close();
		}
		failure(() => observation.info({}), "stale_session");
	});

	it("cancels observation publication on disposal", async () => {
		const pending = Promise.withResolvers<Suggestions | null>();
		const suggestions = spyOn(PromptActionAutocompleteProvider.prototype, "getSuggestions").mockReturnValue(
			pending.promise,
		);
		restores.push(() => suggestions.mockRestore());
		const completion = observation.complete({ text: "/model", cursor: 6 });
		await session.dispose();
		pending.resolve({ items: [{ value: "model", label: "Model" }], prefix: "/model" });
		await expect(completion).rejects.toMatchObject({ code: "disposed" });
		expect(observation.disposed).toBe(true);
	});

	it("maps backend errors to public failures without leaking exception content", async () => {
		const suggestions = spyOn(PromptActionAutocompleteProvider.prototype, "getSuggestions").mockRejectedValue(
			new Error("secret backend detail"),
		);
		restores.push(() => suggestions.mockRestore());
		await expect(observation.complete({ text: "/model", cursor: 6 })).rejects.toMatchObject({
			code: "backend_failure",
			message: "The session completion provider failed.",
		});
	});

	it("represents unavailable thinking selection as null and projects a later selection explicitly", () => {
		let selected: string | undefined;
		Object.defineProperty(session, "thinkingLevel", { configurable: true, get: () => selected });
		try {
			expect(observation.info({}).thinkingLevel).toBeNull();
			selected = "high";
			expect(observation.info({}).thinkingLevel).toBe("high");
		} finally {
			Reflect.deleteProperty(session, "thinkingLevel");
		}
	});

	it("distinguishes inactive recorded history, active task usage, and provisional live usage", () => {
		const root = session.sessionManager.appendMessage({ role: "user", content: "private-root", timestamp: 1 });
		session.sessionManager.appendMessage(assistant(100, 40, 0.5));
		session.sessionManager.branch(root);
		const active = assistant(20, 10);
		active.content.push({ type: "toolCall", id: "private-call", name: "task", arguments: {} });
		const task = {
			role: "toolResult" as const,
			toolCallId: "private-call",
			toolName: "task",
			content: [{ type: "text" as const, text: "private-task-content" }],
			details: { usage: assistant(5, 6, 0.25).usage },
			isError: false,
			timestamp: 3,
		};
		session.sessionManager.appendMessage(active);
		session.sessionManager.appendMessage(task);
		session.agent.replaceMessages([active, task]);
		session.state.isStreaming = true;
		session.state.streamMessage = assistant(7, 8, 0.05);
		try {
			const info = observation.info({});
			expect(info.recordedTotals).toMatchObject({
				available: true,
				source: "transcript_aggregate",
				tokens: { input: 125, output: 56, cacheRead: 6, cacheWrite: 9, total: 196 },
				cost: { amount: 0.75, source: "sdk_recorded_cost" },
			});
			expect(info.activeTotals).toMatchObject({
				available: true,
				source: "active_messages",
				tokens: { input: 25, output: 16, cacheRead: 4, cacheWrite: 6, total: 51 },
				premiumRequests: null,
				cost: { amount: 0.25, source: "sdk_recorded_cost" },
			});
			expect(info.liveProgress).toMatchObject({
				available: true,
				source: "stream_partial",
				tokens: { input: 7, output: 8, total: 20 },
				cost: { amount: 0.05, source: "live_partial_cost" },
			});
			expect(info.tools).toMatchObject({ calls: 1, results: 1 });
			expect(info.hud.tokensPerSecond).toBe(5);
			expect(info.accountQuota.available).toBe(false);
			expect(info.actualBilledCost.available).toBe(false);
			expect(JSON.stringify(info)).not.toContain("private-");
		} finally {
			session.state.isStreaming = false;
			session.state.streamMessage = null;
		}
	});

	it("withholds initialized zero usage and invalid buckets without inventing usage or pricing provenance", () => {
		const zero = assistant(0, 0);
		zero.usage.cacheRead = 0;
		zero.usage.cacheWrite = 0;
		zero.usage.totalTokens = 0;
		session.sessionManager.appendMessage(zero);
		session.agent.appendMessage(zero);
		session.state.isStreaming = true;
		session.state.streamMessage = zero;
		try {
			const empty = observation.info({});
			expect(empty.recordedTotals.available).toBe(false);
			expect(empty.activeTotals.available).toBe(false);
			expect(empty.liveProgress.available).toBe(false);
			const invalid = assistant(Number.NaN, 4);
			invalid.usage.cacheRead = -1;
			invalid.usage.cacheWrite = Number.MAX_SAFE_INTEGER + 1;
			session.agent.replaceMessages([invalid]);
			expect(observation.info({}).activeTotals).toMatchObject({
				available: true,
				tokens: { input: null, output: 4, cacheRead: null, cacheWrite: null, total: null },
				premiumRequests: null,
				cost: { amount: null },
			});
		} finally {
			session.state.isStreaming = false;
			session.state.streamMessage = null;
		}
	});

	it("projects checked-out branch, persisted creation metadata and tool counts without sensitive configuration", async () => {
		await Bun.write(path.join(dir.path(), ".git", "HEAD"), "ref: refs/heads/hud-fixture\n");
		session.agent.setTools([
			{
				name: "fixture-read",
				label: "private-tool-label",
				description: "private-tool-description",
				parameters: z.object({ value: z.string() }),
				execute: async (_id, params: { value: string }) => ({
					content: [{ type: "text", text: params.value }],
					details: {},
				}),
			},
		]);
		session.state.pendingToolCalls.add("private-pending-id");
		const model = session.model;
		if (!model) throw new Error("Missing fixture model");
		session.agent.setModel({
			...model,
			baseUrl: "https://private-provider.example",
			headers: { Authorization: "private-credential" },
		});
		session.agent.setSystemPrompt(["private-system-prompt"]);
		const info = observation.info({});
		expect(info.hud.branch).toBe("hud-fixture");
		expect(info.tools).toMatchObject({ available: 1, pending: 1 });
		expect(info.metadata).toEqual({
			createdAt: session.sessionManager.getHeader()?.timestamp ?? null,
			persisted: session.sessionManager.isPersisted(),
		});
		expect(info.hud.jobs).toBeNull();
		expect(info.hud.jobsUnavailable?.available).toBe(false);
		const serialized = JSON.stringify(info);
		expect(serialized).not.toContain("private-");
		for (const field of ["sessionFile", "sessionManager", "headers", "baseUrl", "systemPrompt", "jobObservation"])
			expect(serialized).not.toContain(`"${field}"`);
	});

	it("reports persistence enablement and creation time without publishing the session file capability", async () => {
		const persisted = SessionManager.create(
			dir.path(),
			SessionManager.explicitDestination(path.join(dir.path(), "private-session-directory")),
		);
		const original = session.sessionManager;
		observation.dispose();
		session.sessionManager = persisted;
		observation = createSdkComposerObservation(session);
		try {
			const info = observation.info({});
			expect(info.metadata.persisted).toBe(true);
			expect(info.metadata.createdAt).toBe(persisted.getHeader()?.timestamp ?? null);
			expect(info.metadata.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
			expect(JSON.stringify(info)).not.toContain("private-session-directory");
		} finally {
			observation.dispose();
			session.sessionManager = original;
			await persisted.close();
		}
	});

	it("redacts stored metadata literals before display limits through a real factory session", async () => {
		const secret = "sdk-boundary-credential-for-hud";
		const cwd = path.join(dir.path(), secret, ".gjc");
		const rawLabel = `${"x".repeat(SDK_COMPOSER_LIMITS.labelChars - 12)}${secret} tail`;
		const rawId = `${"x".repeat(512 - 12)}${secret} tail`;
		const safeLabel = `${"x".repeat(SDK_COMPOSER_LIMITS.labelChars - 12)}[REDACTED] t`;
		const safeId = `${"x".repeat(512 - 12)}[REDACTED] t`;
		const branchPrefix = `${"x".repeat(120)}/${"x".repeat(123)}`;
		await Bun.write(path.join(cwd, ".git", "HEAD"), `ref: refs/heads/${branchPrefix}${secret}-tail\n`);
		const settings = Settings.isolated({ "bash.autoBackground.enabled": false });
		const registry = new ModelRegistry(auth, path.join(dir.path(), "metadata-models.yml"), settings);
		const priorJobs = AsyncJobManager.instance();
		const created = await createAgentSession({
			cwd,
			agentDir: dir.path(),
			authStorage: auth,
			modelRegistry: registry,
			settings,
			model: session.model,
			agentRegistry: new AgentRegistry(),
			sessionManager: SessionManager.inMemory(cwd),
			disableExtensionDiscovery: true,
			extensions: [],
			toolNames: [],
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			deferOptionalModelRefresh: true,
			sdkHostModeSupported: false,
			notificationHostModeSupported: false,
		});
		const observed = createSdkComposerObservation(created.session, created);
		try {
			const owner = created.session;
			const model = owner.model;
			if (!model) throw new Error("Missing factory model");
			owner.agent.setModel({ ...model, provider: rawLabel, id: rawId, name: rawLabel });
			owner.setActiveModelProfile(rawLabel);
			await owner.sessionManager.setSessionName(rawLabel, "user");
			await auth.set("metadata-boundary", { type: "api_key", key: secret });
			// Raw owner identity is not a presentation field, even if it matches a stored literal.
			await auth.set("metadata-owner", { type: "api_key", key: owner.sessionId });
			const resolveKey = spyOn(auth, "getApiKey");
			const peekKey = spyOn(auth, "peekApiKey");
			const registryKey = spyOn(registry, "getApiKey");
			const refresh = spyOn(registry, "refresh");
			try {
				const info = observed.info({});
				expect(info).toMatchObject({
					sessionId: owner.sessionId,
					sessionGeneration: owner.sessionLifecycle.generation,
					name: safeLabel,
					cwd: cwd.replace(secret, "[REDACTED]"),
					model: { provider: safeLabel, id: safeId, name: safeLabel },
					modelProfile: safeLabel,
					hud: { branch: `${branchPrefix}[REDACTED]-t` },
				});
				expect(JSON.stringify(info)).not.toContain(secret.slice(0, 12));
				expect(owner.sessionManager.getCwd()).toBe(cwd);
				expect(owner.model?.id).toBe(rawId);
				expect(observed.info({}).sessionId).toBe(owner.sessionId);

				const token = "structured-sdk-token-not-public";
				const structured = JSON.stringify({ token, project: "metadata-fixture" });
				await auth.set("metadata-left", { type: "api_key", key: "overlap-left-shared" });
				await auth.set("metadata-right", { type: "api_key", key: "shared-right-private" });
				await auth.set("metadata-structured", { type: "api_key", key: structured });
				await auth.set("metadata-controls", { type: "api_key", key: "raw\tcredential" });
				await owner.sessionManager.setSessionName(
					`safe overlap-left-shared-right-private / ${token} / ${structured}`,
					"user",
				);
				owner.setActiveModelProfile("prefix raw\tcredential suffix");
				const redacted = observed.info({});
				expect(redacted.name).toBe("safe [REDACTED] / [REDACTED] / [REDACTED]");
				expect(redacted.modelProfile).toBe("[REDACTED]");
				expect(resolveKey).not.toHaveBeenCalled();
				expect(peekKey).not.toHaveBeenCalled();
				expect(registryKey).not.toHaveBeenCalled();
				expect(refresh).not.toHaveBeenCalled();
			} finally {
				resolveKey.mockRestore();
				peekKey.mockRestore();
				registryKey.mockRestore();
				refresh.mockRestore();
			}
		} finally {
			observed.dispose();
			await created.session.dispose();
			AsyncJobManager.setInstance(priorJobs);
			await registry.dispose();
			await settings.close();
		}
	});

	it("masks normalization-reconstructed HUD credentials before caps without changing raw state", async () => {
		const secret = "alpha-secret";
		const rawSecret = "raw\tcredential";
		await auth.set("normalized-metadata", { type: "api_key", key: secret });
		await auth.set("raw-metadata", { type: "api_key", key: rawSecret });
		await auth.set("space-metadata", { type: "api_key", key: "space credential" });
		await auth.set("overlap-left", { type: "api_key", key: "overlap-left-shared" });
		await auth.set("overlap-right", { type: "api_key", key: "shared-right-private" });
		const model = session.model;
		if (!model) throw new Error("Missing fixture model");
		for (const control of ["\x1b[31m", "\x00", "\u202e"]) {
			const obscured = `alpha-${control}secret`;
			const rawLabel = `${"x".repeat(SDK_COMPOSER_LIMITS.labelChars - 12)}${obscured} tail`;
			const rawId = `${"x".repeat(512 - 12)}${obscured} tail`;
			const rawProfile = `safe ${secret} / ${obscured} / ${rawSecret} / overlap-left-sha${control}red-right-private / space\tcredential`;
			session.agent.setModel({ ...model, provider: rawLabel, id: rawId, name: rawLabel });
			session.setActiveModelProfile(rawProfile);

			const info = observation.info({});
			const safeLabel = `${"x".repeat(SDK_COMPOSER_LIMITS.labelChars - 12)}[REDACTED] t`;
			expect(info).toMatchObject({
				cwd: dir.path(),
				model: {
					provider: safeLabel,
					id: `${"x".repeat(512 - 12)}[REDACTED] t`,
					name: safeLabel,
				},
				modelProfile: "[REDACTED]",
			});
			expect(JSON.stringify(info)).not.toContain("alpha-");
			expect(info.modelProfile).not.toMatch(/[\x00\x1b\t\u202e]/);
			expect(session.model).toMatchObject({ provider: rawLabel, id: rawId, name: rawLabel });
			expect(session.getActiveModelProfile()).toBe(rawProfile);
			expect(session.sessionManager.getCwd()).toBe(dir.path());
		}

		const rawProfile = `${"x".repeat(SDK_COMPOSER_LIMITS.labelChars - 11)}alpha-\x00secret𐐀 tail`;
		session.setActiveModelProfile(rawProfile);
		const bounded = observation.info({}).modelProfile;
		expect(bounded).toBe(`${"x".repeat(SDK_COMPOSER_LIMITS.labelChars - 11)}[REDACTED]`);
		expect(bounded?.isWellFormed()).toBe(true);
		expect(session.getActiveModelProfile()).toBe(rawProfile);
		expect(auth.getAll()["normalized-metadata"]).toEqual({ type: "api_key", key: secret });
		expect(auth.getAll()["raw-metadata"]).toEqual({ type: "api_key", key: rawSecret });
	});

	it("unions raw and control-obscured overlapping HUD literals in normalized text", async () => {
		await auth.set("overlap-left", { type: "api_key", key: "overlap-left-shared" });
		await auth.set("overlap-right", { type: "api_key", key: "shared-right-private" });
		await auth.set("controlled-left", { type: "api_key", key: "controlled-left-sha\x00red" });
		await auth.set("controlled-right", { type: "api_key", key: "shared-controlled-right" });
		await auth.set("empty-normalized", { type: "api_key", key: "\x00\u202e" });
		for (const [rawProfile, expected] of [
			["overlap-left-shared-right-\x00private", "[REDACTED]"],
			["overlap-left-\x00shared-right-private", "[REDACTED]"],
			["controlled-left-sha\x00red-controlled-right", "[REDACTED]"],
			["overlap-left-sha\x00red-right-private", "safe [REDACTED] suffix"],
			["overlap-left-shared-right-private", "safe [REDACTED] suffix"],
		]) {
			session.setActiveModelProfile(`safe ${rawProfile} suffix`);
			const info = observation.info({});
			expect(info.modelProfile).toBe(expected);
			expect(session.getActiveModelProfile()).toBe(`safe ${rawProfile} suffix`);
		}
	});

	it("withholds raw HUD credentials consumed across ANSI boundaries without hiding public metadata", async () => {
		const secret = "31mvery-private-sdk-credential";
		await auth.set("ansi-boundary", { type: "api_key", key: secret });
		for (const rawProfile of [`\x1b[${secret}`, `safe \x1b[${secret} suffix`]) {
			session.setActiveModelProfile(rawProfile);
			const info = observation.info({});
			expect(info.modelProfile).toBe("[REDACTED]");
			expect(JSON.stringify(info)).not.toContain("very-private-sdk-credential");
			expect(session.getActiveModelProfile()).toBe(rawProfile);
		}
		session.setActiveModelProfile("safe \x1b[31mpublic profile\x1b[0m suffix");
		expect(observation.info({}).modelProfile).toBe("safe public profile suffix");
		session.setActiveModelProfile(`safe ${secret} suffix`);
		expect(observation.info({}).modelProfile).toBe("safe [REDACTED] suffix");
	});

	it("masks HUD credentials split by characters that display as spaces", async () => {
		const secret = "sk-abcdefghijklmnop";
		await auth.set("spaced-split", { type: "api_key", key: secret });
		for (const control of ["\t", "\n", "\r\n", "\u2028", "\u2029"]) {
			const rawProfile = `safe sk-abcdefg${control}hijklmnop suffix`;
			session.setActiveModelProfile(rawProfile);
			const info = observation.info({});
			expect(info.modelProfile).toBe("safe [REDACTED] suffix");
			expect(JSON.stringify(info)).not.toContain("hijklmnop");
			expect(session.getActiveModelProfile()).toBe(rawProfile);
		}
		session.setActiveModelProfile("safe\tpublic\nprofile");
		expect(observation.info({}).modelProfile).toBe("safe public profile");
	});

	it("withholds HUD credentials hidden from ANSI parsing by other controls", async () => {
		const secret = "sk-abcdefghijklmnop";
		await auth.set("escape-split", { type: "api_key", key: secret });
		for (const rawProfile of ["x \x1b[sk-abcdefg\x00hijklmnop y", "x \x1b[sk-abcdefg\thijklmnop y"]) {
			session.setActiveModelProfile(rawProfile);
			const info = observation.info({});
			expect(info.modelProfile).toBe("[REDACTED]");
			expect(JSON.stringify(info)).not.toContain("hijklmnop");
		}
		session.setActiveModelProfile("x \x1b[31mpublic\x00 profile\x1b[0m y");
		expect(observation.info({}).modelProfile).toBe("x public profile y");
	});

	it("keeps unavailable context and usage honest and bounds sanitized HUD display text", async () => {
		await session.sessionManager.setSessionName(`Name\x1b[31m\n\u2028\t${"𐐀".repeat(300)}`, "user");
		const context = spyOn(session, "getContextUsage").mockReturnValue({
			tokens: 123,
			contextWindow: 200000,
			percent: 0.0615,
			source: "unknown",
		});
		const recorded = spyOn(session.sessionManager, "getUsageStatistics").mockImplementation(() => {
			throw new Error("private-usage-error");
		});
		restores.push(
			() => context.mockRestore(),
			() => recorded.mockRestore(),
		);
		const info = observation.info({});
		expect(info.context).toMatchObject({ tokens: null, percent: null, source: "unknown" });
		expect(info.recordedTotals.available).toBe(false);
		expect(info.name?.length).toBeLessThanOrEqual(SDK_COMPOSER_LIMITS.labelChars);
		expect(info.name?.isWellFormed()).toBe(true);
		expect(info.name).not.toMatch(/[\x1b\n\u2028\t]/);
		expect(JSON.stringify(info)).not.toContain("private-usage-error");
	});

	it("exposes only a well-formed authoritative active SDK run token in session.info", () => {
		let token: string | undefined = "command-a:turn-a";
		Object.defineProperty(session, "activeSdkRunToken", {
			configurable: true,
			get: () => token,
		});
		restores.push(() => Reflect.deleteProperty(session, "activeSdkRunToken"));
		expect(observation.info({}).run.activeSdkRunToken).toBe("command-a:turn-a");
		token = "not a token";
		expect(observation.info({}).run.activeSdkRunToken).toBeUndefined();
		token = undefined;
		expect(observation.info({}).run.activeSdkRunToken).toBeUndefined();
	});

	it("uses archived compaction, retry, running and settling precedence", () => {
		let compacting = true;
		let retrying = true;
		let postPromptWork = true;
		Object.defineProperties(session, {
			isCompacting: { configurable: true, get: () => compacting },
			isRetrying: { configurable: true, get: () => retrying },
			hasPostPromptWork: { configurable: true, get: () => postPromptWork },
		});
		session.state.isStreaming = true;
		try {
			expect(observation.info({}).run).toMatchObject({ state: "compacting", compacting: true, retrying: true });
			compacting = false;
			expect(observation.info({}).run.state).toBe("retrying");
			retrying = false;
			expect(observation.info({}).run.state).toBe("running");
			session.state.isStreaming = false;
			expect(observation.info({}).run.state).toBe("settling");
			postPromptWork = false;
			expect(observation.info({}).run.state).toBe("idle");
		} finally {
			session.state.isStreaming = false;
			for (const field of ["isCompacting", "isRetrying", "hasPostPromptWork"])
				Reflect.deleteProperty(session, field);
		}
	});

	it("reads current owner-scoped job resources, excludes monitors, and never falls back to global jobs", async () => {
		const completed: string[] = [];
		const manager = new AsyncJobManager({
			onJobComplete: id => {
				completed.push(id);
			},
		});
		const pending = Promise.withResolvers<string>();
		manager.register("bash", "private-running-job", () => pending.promise, { ownerId: "hud-owner" });
		manager.register("bash", "private-monitor", () => pending.promise, {
			ownerId: "hud-owner",
			metadata: { monitor: true },
		});
		manager.register("task", "private-foreign-job", () => pending.promise, { ownerId: "other-owner" });
		let current: JobObservation | undefined = new JobObservation(manager, "hud-owner");
		const owned = createSdkComposerObservation(session, {
			session,
			get jobObservation() {
				return current;
			},
		});
		const original = AsyncJobManager.instance();
		AsyncJobManager.setInstance(manager);
		try {
			expect(owned.info({}).hud.jobs).toBe(1);
			expect(owned.info({}).hud.jobsUnavailable).toBeUndefined();
			expect(JSON.stringify(owned.info({}))).not.toContain("private-");
			expect(observation.info({}).hud.jobs).toBeNull();
			current.dispose();
			expect(owned.info({}).hud.jobs).toBeNull();
			current = new JobObservation(manager, "other-owner");
			expect(owned.info({}).hud.jobs).toBe(1);
			current.dispose();
			current = undefined;
			expect(owned.info({}).hud.jobsUnavailable?.available).toBe(false);
		} finally {
			AsyncJobManager.setInstance(original);
			owned.dispose();
			current?.dispose();
			pending.resolve("complete");
			await manager.dispose();
		}
	});

	it("maps mandatory HUD backend failures to public errors without exposing exception content", () => {
		const stats = spyOn(session, "getSessionStats").mockImplementation(() => {
			throw new Error("private-statistics-error");
		});
		restores.push(() => stats.mockRestore());
		failure(() => observation.info({}), "backend_failure");
	});

	it("withholds metadata when the stored-secret inventory cannot be read", () => {
		const secrets = spyOn(auth, "getAll").mockImplementation(() => {
			throw new Error("private-credential-inventory-error");
		});
		restores.push(() => secrets.mockRestore());
		failure(() => observation.info({}), "backend_failure");
	});

	it("rejects HUD publication after identity changes inside a backend getter", () => {
		const usage = spyOn(session.sessionManager, "getUsageStatistics").mockImplementation(() => {
			observation.dispose();
			throw new Error("private-backend-error");
		});
		restores.push(() => usage.mockRestore());
		failure(() => observation.info({}), "disposed");
	});

	it("projects live HUD state through session methods without exposing persistence or runtime handles", async () => {
		session.agent.appendMessage({ role: "user", content: "observe", timestamp: 1 });
		await session.sessionManager.setSessionName("Named\nconversation", "user");
		const context = spyOn(session, "getContextUsage").mockReturnValue({
			tokens: 123,
			contextWindow: 200000,
			percent: 0.0615,
			source: "provider_anchor",
		});
		const profile = spyOn(session, "getActiveModelProfile").mockReturnValue("profile\nlabel");
		restores.push(
			() => context.mockRestore(),
			() => profile.mockRestore(),
		);
		const info = observation.info({});
		expect(info).toMatchObject({
			sessionId: session.sessionId,
			name: "Named conversation",
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			modelProfile: "profile label",
			context: { tokens: 123, source: "provider_anchor" },
			stats: { userMessages: 1, totalMessages: 1 },
		});
		expect(context).toHaveBeenCalledTimes(1);
		expect(profile).toHaveBeenCalledTimes(1);
		expect(Object.keys(info)).not.toContain("sessionFile");
		expect(Object.keys(info)).not.toContain("sessionManager");
		expect(isSdkComposerObservationOperation("composer.complete")).toBe(true);
		expect(isSdkComposerObservationOperation("session.info")).toBe(true);
		expect(isSdkComposerObservationOperation("composer.execute")).toBe(false);
	});
});
