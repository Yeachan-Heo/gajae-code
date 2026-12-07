/**
 * Tests for ExtensionRunner - conflict detection, error handling, tool wrapping.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import type { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	discoverAndLoadExtensions,
	ExtensionRuntime,
	loadExtensionFromFactory,
} from "@gajae-code/coding-agent/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
	testSetExtensionHandlerTimeoutMs,
	testSetSessionShutdownHandlerTimeoutMs,
} from "@gajae-code/coding-agent/extensibility/extensions/runner";
import {
	createCustomToolSettings,
	createExtensionSettings,
	type ExtensionContext,
} from "@gajae-code/coding-agent/extensibility/extensions/types";

import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { EventBus } from "@gajae-code/coding-agent/utils/event-bus";
import { getProjectAgentDir, logger, TempDir } from "@gajae-code/utils";
import { tagProviderRequestHandler } from "../src/extensibility/extensions/function-hooks-internal";

describe("ExtensionRunner", () => {
	let tempDir: TempDir;
	let extensionsDir: string;
	let sessionManager: SessionManager;
	let modelRegistry: ModelRegistry;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-runner-test-");
		extensionsDir = path.join(getProjectAgentDir(tempDir.path()), "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		sessionManager = SessionManager.inMemory();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
		testSetSessionShutdownHandlerTimeoutMs(SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);
		authStorage.close();
		if (process.platform === "win32") {
			Bun.gc(true);
			await Bun.sleep(50);
		}
		await tempDir.remove();
	});

	const loadTestExtensions = async (configuredPaths: string[] = []) => {
		const result = await discoverAndLoadExtensions([extensionsDir, ...configuredPaths], tempDir.path());
		const testRoots = [
			extensionsDir,
			...configuredPaths.map(configuredPath => path.resolve(tempDir.path(), configuredPath)),
		];
		const isTestScoped = (candidate: string): boolean =>
			testRoots.some(root => {
				const relative = path.relative(path.resolve(root), path.resolve(candidate));
				return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
			});
		return {
			...result,
			extensions: result.extensions.filter(extension => isTestScoped(extension.path)),
			errors: result.errors.filter(error => isTestScoped(error.path)),
		};
	};

	it("rebinds future UI contexts without redirecting captured contexts or duplicating errors", () => {
		const runner = new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry);
		const firstNotify = vi.fn();
		const nextNotify = vi.fn();
		const onError = vi.fn();
		runner.onError(onError);
		const first = { ...runner.getUIContext(), notify: firstNotify };
		const next = { ...runner.getUIContext(), notify: nextNotify };
		runner.setUIContext(first);
		const captured = runner.createContext();
		runner.setUIContext(next);
		const current = runner.createContext();
		captured.ui.notify("captured context");
		current.ui.notify("fresh context");
		runner.emitError({ extensionPath: "owned-fixture", event: "input", error: "one failure" });
		expect(firstNotify).toHaveBeenCalledTimes(1);
		expect(firstNotify).toHaveBeenCalledWith("captured context");
		expect(nextNotify).toHaveBeenCalledTimes(1);
		expect(nextNotify).toHaveBeenCalledWith("fresh context");
		expect(onError).toHaveBeenCalledTimes(1);
		expect(captured.ui).toBe(first);
		expect(current.ui).toBe(next);
	});

	describe("safe tool resolver", () => {
		it("exposes the authoritative session settings to extension contexts", () => {
			const settings = {
				get: (path: string) => (path === "modelRoles" ? { image: "openai/gpt-image-2" } : undefined),
				getCwd: () => tempDir.path(),
				getModelRole: (role: string) => (role === "image" ? "openai/gpt-image-2" : undefined),
			} as Settings;
			const runner = new ExtensionRunner(
				[],
				{ flagValues: new Map(), pendingProviderRegistrations: [] } as never,
				tempDir.path(),
				sessionManager,
				modelRegistry,
				undefined,
				settings,
			);

			const exposed = runner.createContext().settings;
			expect(exposed).not.toBe(settings);
			expect(exposed?.get("modelRoles")).toEqual({ image: "openai/gpt-image-2" });
			expect(exposed?.getModelRole("image")).toBe("openai/gpt-image-2");
			expect(exposed?.get("searxng.token")).toBeUndefined();
			const compatibility = createCustomToolSettings(settings);
			expect(compatibility.getCwd()).toBe(tempDir.path());
			expect(compatibility.get("searxng.token")).toBeUndefined();
			expect(() => compatibility.set("theme.dark", "dark")).toThrow();
		});

		it("clones and deep-freezes nested facade and aggregate returns", () => {
			const backing = {
				modelRoles: {
					image: ["openai/gpt-image-2", "openrouter/google/gemini-3-pro-image-preview"],
				},
				rules: [{ pattern: "git push", tool: "bash" }],
				shell: { shell: "/bin/bash", args: ["-lc"], env: { TEST_SETTING: "original" } },
			};
			const settings = {
				get: (path: string) => {
					if (path === "modelRoles") return backing.modelRoles;
					if (path === "bashInterceptor.patterns") return backing.rules;
					return undefined;
				},
				getCwd: () => tempDir.path(),
				getModelRole: (role: string) => (role === "image" ? backing.modelRoles.image : undefined),
				getModelRoles: () => backing.modelRoles,
				getBashInterceptorRules: () => backing.rules,
				getShellConfig: () => backing.shell,
			} as unknown as Settings;

			const extensionSettings = createExtensionSettings(settings);
			const exposedRoles = extensionSettings.get("modelRoles") as { image: string[] };
			const exposedRole = extensionSettings.getModelRole("image") as string[];
			expect(exposedRoles).not.toBe(backing.modelRoles);
			expect(exposedRoles.image).not.toBe(backing.modelRoles.image);
			expect(Object.isFrozen(exposedRoles)).toBe(true);
			expect(Object.isFrozen(exposedRoles.image)).toBe(true);
			expect(exposedRole).not.toBe(backing.modelRoles.image);
			expect(Object.isFrozen(exposedRole)).toBe(true);
			expect(() => exposedRoles.image.push("mutated")).toThrow();
			expect(() => exposedRole.push("mutated")).toThrow();

			const compatibility = createCustomToolSettings(settings);
			const aggregateRoles = compatibility.getModelRoles() as { image: string[] };
			const aggregateRules = compatibility.getBashInterceptorRules();
			const aggregateShell = compatibility.getShellConfig();
			expect(aggregateRoles).not.toBe(backing.modelRoles);
			expect(Object.isFrozen(aggregateRoles)).toBe(true);
			expect(Object.isFrozen(aggregateRoles.image)).toBe(true);
			expect(aggregateRules).not.toBe(backing.rules);
			expect(Object.isFrozen(aggregateRules)).toBe(true);
			expect(Object.isFrozen(aggregateRules[0])).toBe(true);
			expect(aggregateShell).not.toBe(backing.shell);
			expect(Object.isFrozen(aggregateShell)).toBe(true);
			expect(Object.isFrozen(aggregateShell.env)).toBe(true);
			expect(() => aggregateRoles.image.push("mutated")).toThrow();
			expect(() => {
				if (aggregateRules[0]) aggregateRules[0].pattern = "mutated";
			}).toThrow();
			expect(() => {
				if (aggregateShell.env) aggregateShell.env.TEST_SETTING = "mutated";
			}).toThrow();
			expect(() => Reflect.set(compatibility, "mutated", true)).toThrow();
			expect(() => Reflect.deleteProperty(compatibility, "mutated")).toThrow();
			expect(() => Object.defineProperty(compatibility, "mutated", { value: true })).toThrow();
			expect(() => Object.setPrototypeOf(compatibility, null)).toThrow();
			expect(backing).toEqual({
				modelRoles: { image: ["openai/gpt-image-2", "openrouter/google/gemini-3-pro-image-preview"] },
				rules: [{ pattern: "git push", tool: "bash" }],
				shell: { shell: "/bin/bash", args: ["-lc"], env: { TEST_SETTING: "original" } },
			});
		});

		it("exposes the live credential session identity to extension contexts", () => {
			const runner = new ExtensionRunner(
				[],
				{ flagValues: new Map(), pendingProviderRegistrations: [] } as never,
				tempDir.path(),
				sessionManager,
				modelRegistry,
				undefined,
				undefined,
				() => "credential-session-1",
			);

			expect(runner.createContext().credentialSessionId).toBe("credential-session-1");
		});

		it("exposes only tool safe-summary metadata through extension context", () => {
			const safeSummary = (kind: "args" | "result", value: unknown) =>
				kind === "args" ? `safe:${String(value)}` : undefined;
			const resolver = vi.fn((name: string) =>
				name === "safe-tool"
					? { safeSummary, safeSummaryFields: { args: ["path"], result: ["status"] } }
					: undefined,
			);
			const runner = new ExtensionRunner(
				[],
				{ flagValues: new Map(), pendingProviderRegistrations: [] } as never,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			runner.initialize({} as never, { resolveTool: resolver } as never);

			const ctx = runner.createContext();
			expect(ctx.resolveTool("safe-tool")).toEqual({
				safeSummary,
				safeSummaryFields: { args: ["path"], result: ["status"] },
			});
			expect(ctx.resolveTool("unknown-tool")).toBeUndefined();
			expect(resolver).toHaveBeenCalledWith("safe-tool");
			expect(resolver).toHaveBeenCalledWith("unknown-tool");
		});

		it("forwards skill lifecycle hooks through the extension context", async () => {
			const runner = new ExtensionRunner(
				[],
				{ flagValues: new Map(), pendingProviderRegistrations: [] } as never,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const invokeSkill = vi.fn(async () => ({ name: "fixture-skill", path: "/fixture/SKILL.md" }));
			runner.initialize({} as never, { invokeSkill } as never);
			const options = {
				onPreflightAccepted: vi.fn(),
				onPreflightAcceptCommit: vi.fn(async () => {}),
				onSkillPrepared: vi.fn(),
				preflightSignal: new AbortController().signal,
			};

			await runner.createContext().invokeSkill?.("fixture-skill", "argument", options);

			expect(invokeSkill).toHaveBeenCalledWith("fixture-skill", "argument", options);
		});
	});

	describe("shortcut conflicts", () => {
		it("warns when extension shortcut conflicts with built-in", async () => {
			const extCode = `
				export default function(pi) {
					pi.registerShortcut("ctrl+c", {
						description: "Conflicts with built-in",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "conflict.ts"), extCode);

			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const shortcuts = runner.getShortcuts();

			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("conflicts with built-in"), expect.any(Object));
			expect(shortcuts.has("ctrl+c")).toBe(false);

			warnSpy.mockRestore();
		});

		it("warns when two extensions register same shortcut", async () => {
			// Use a non-reserved shortcut
			const extCode1 = `
				export default function(pi) {
					pi.registerShortcut("ctrl+shift+x", {
						description: "First extension",
						handler: async () => {},
					});
				}
			`;
			const extCode2 = `
				export default function(pi) {
					pi.registerShortcut("ctrl+shift+x", {
						description: "Second extension",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "ext1.ts"), extCode1);
			fs.writeFileSync(path.join(extensionsDir, "ext2.ts"), extCode2);

			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const shortcuts = runner.getShortcuts();

			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("shortcut conflict"), expect.any(Object));
			// Last one wins
			expect(shortcuts.has("ctrl+shift+x")).toBe(true);

			warnSpy.mockRestore();
		});
	});

	describe("tool collection", () => {
		it("collects tools from multiple extensions", async () => {
			const toolCode = (name: string) => `
				export default function(pi) {
					const { Type } = pi.typebox;
					pi.registerTool({
						name: "${name}",
						label: "${name}",
						description: "Test tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "tool-a.ts"), toolCode("tool_a"));
			fs.writeFileSync(path.join(extensionsDir, "tool-b.ts"), toolCode("tool_b"));

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const tools = runner.getAllRegisteredTools();

			expect(tools.length).toBe(2);
			expect(tools.map(t => t.definition.name).sort()).toEqual(["tool_a", "tool_b"]);
		});
	});

	describe("command collection", () => {
		it("collects commands from multiple extensions", async () => {
			const cmdCode = (name: string) => `
				export default function(pi) {
					pi.registerCommand("${name}", {
						description: "Test command",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "cmd-a.ts"), cmdCode("cmd-a"));
			fs.writeFileSync(path.join(extensionsDir, "cmd-b.ts"), cmdCode("cmd-b"));

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const commands = runner.getRegisteredCommands();

			expect(commands.length).toBe(2);
			expect(commands.map(c => c.name).sort()).toEqual(["cmd-a", "cmd-b"]);
		});

		it("gets command by name", async () => {
			const cmdCode = `
				export default function(pi) {
					pi.registerCommand("my-cmd", {
						description: "My command",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "cmd.ts"), cmdCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			const cmd = runner.getCommand("my-cmd");
			expect(cmd).toBeDefined();
			expect(cmd?.name).toBe("my-cmd");
			expect(cmd?.description).toBe("My command");

			const missing = runner.getCommand("not-exists");
			expect(missing).toBeUndefined();
		});

		it("prefers later-loaded explicit extensions for conflicting commands", async () => {
			const deployCommand = (description: string) => `
				export default function(pi) {
					pi.registerCommand("deploy", {
						description: "${description}",
						handler: async () => {},
					});
				}
			`;

			fs.writeFileSync(path.join(extensionsDir, "discovered-deploy.ts"), deployCommand("Discovered deploy"));
			const explicitExtensionPath = path.join(tempDir.path(), "explicit-deploy.ts");
			fs.writeFileSync(explicitExtensionPath, deployCommand("Explicit deploy"));

			const result = await loadTestExtensions([explicitExtensionPath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			const commands = runner.getRegisteredCommands();
			expect(commands).toHaveLength(1);
			expect(commands[0]?.description).toBe("Explicit deploy");

			const command = runner.getCommand("deploy");
			expect(command?.description).toBe("Explicit deploy");
		});

		it("namespaces extension commands that collide with built-ins without warning", async () => {
			const commandCode = `
				export default function(pi) {
					pi.registerCommand("notify", {
						description: "Extension notification",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "notify.ts"), commandCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			try {
				const commands = runner.getRegisteredCommands(new Set(["notify"]));
				expect(commands.map(command => command.name)).toEqual(["extension:notify"]);
				expect(runner.getCommand("extension:notify")?.name).toBe("extension:notify");
				expect(runner.getCommandDiagnostics()).toEqual([
					expect.objectContaining({
						type: "info",
						message: expect.stringContaining("renamed to 'extension:notify'"),
					}),
				]);
				expect(warnSpy).not.toHaveBeenCalled();
			} finally {
				warnSpy.mockRestore();
			}
		});

		it("keeps a collision alias resolvable after an unreserved command refresh", async () => {
			const commandCode = `
				export default function(pi) {
					pi.registerCommand("notify", {
						description: "Extension notification",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "notify-refresh.ts"), commandCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			runner.getRegisteredCommands(new Set(["notify"]));
			runner.getRegisteredCommands();

			const refreshedAlias = runner.getCommand("extension:notify");
			expect(refreshedAlias?.name).toBe("extension:notify");
			expect(refreshedAlias?.description).toBe("Extension notification");
		});
	});

	describe("error handling", () => {
		it("calls error listeners when handler throws", async () => {
			const extCode = `
				export default function(pi) {
					pi.on("context", async () => {
						throw new Error("Handler error!");
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "throws.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(err => {
				errors.push(err);
			});

			// Emit context event which will trigger the throwing handler
			await runner.emitContext([]);

			expect(errors.length).toBe(1);
			expect(errors[0].error).toContain("Handler error!");
			expect(errors[0].event).toBe("context");
		});
	});

	describe("message renderers", () => {
		it("gets message renderer by type", async () => {
			const extCode = `
				export default function(pi) {
					pi.registerMessageRenderer("my-type", (message, options, theme) => null);
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "renderer.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			const renderer = runner.getMessageRenderer("my-type");
			expect(renderer).toBeDefined();

			const missing = runner.getMessageRenderer("not-exists");
			expect(missing).toBeUndefined();
		});
	});

	describe("flags", () => {
		it("collects flags from extensions", async () => {
			const extCode = `
				export default function(pi) {
					pi.registerFlag("--my-flag", {
						description: "My flag",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "with-flag.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const flags = runner.getFlags();

			expect(flags.has("--my-flag")).toBe(true);
		});

		it("can set flag values", async () => {
			const extCode = `
				export default function(pi) {
					pi.registerFlag("--test-flag", {
						description: "Test flag",
						handler: async () => {},
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "flag.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			// Setting a flag value should not throw
			runner.setFlagValue("--test-flag", true);

			// The flag values are stored in the shared runtime
			expect(result.runtime.flagValues.get("--test-flag")).toBe(true);
		});
	});

	describe("before_provider_request chaining", () => {
		it("executes provider-scoped handlers only for the matching provider after registration", async () => {
			const runtime = new ExtensionRuntime();
			let calls = 0;
			const extension = await loadExtensionFromFactory(
				api => {
					api.on(
						"before_provider_request",
						tagProviderRequestHandler("openai", event => {
							calls += 1;
							return { ...(event.payload as Record<string, unknown>), sanitized: true };
						}),
					);
				},
				tempDir.path(),
				new EventBus(),
				runtime,
				"provider-scoped-test",
			);
			const runner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
			let currentModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			runner.initialize({} as never, { getModel: () => currentModel } as never);
			await expect(runner.emitBeforeProviderRequest({ original: true })).resolves.toEqual({ original: true });
			expect(calls).toBe(0);
			currentModel = getBundledModel("openai", "gpt-4o");
			await expect(runner.emitBeforeProviderRequest({ original: true })).resolves.toEqual({
				original: true,
				sanitized: true,
			});
			expect(calls).toBe(1);
		});

		it("chains payload replacements across handlers in load order", async () => {
			const extCode1 = `
				export default function(pi) {
					pi.on("before_provider_request", async (event) => {
						const payload = event.payload as { chain?: string[] };
						return { ...payload, chain: [...(payload.chain ?? []), "ext1"] };
					});
				}
			`;
			const extCode2 = `
				export default function(pi) {
					pi.on("before_provider_request", async (event) => {
						const payload = event.payload as { chain?: string[] };
						return { ...payload, chain: [...(payload.chain ?? []), "ext2"] };
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "payload-1.ts"), extCode1);
			fs.writeFileSync(path.join(extensionsDir, "payload-2.ts"), extCode2);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			const payload = await runner.emitBeforeProviderRequest({ chain: ["base"] });
			expect(payload).toEqual({ chain: ["base", "ext1", "ext2"] });
		});

		it("keeps chaining after handler errors", async () => {
			const extCode1 = `
				export default function(pi) {
					pi.on("before_provider_request", async () => {
						throw new Error("payload failed");
					});
				}
			`;
			const extCode2 = `
				export default function(pi) {
					pi.on("before_provider_request", async (event) => {
						const payload = event.payload as { preserved?: boolean };
						return { ...payload, preserved: true };
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "payload-error.ts"), extCode1);
			fs.writeFileSync(path.join(extensionsDir, "payload-ok.ts"), extCode2);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(err => {
				errors.push(err);
			});

			const payload = await runner.emitBeforeProviderRequest({ original: true });
			expect(payload).toEqual({ original: true, preserved: true });
			expect(errors).toHaveLength(1);
			expect(errors[0]?.event).toBe("before_provider_request");
			expect(errors[0]?.error).toContain("payload failed");
		});
	});

	describe("before_agent_start prompt results", () => {
		it("applies the shipped pirate example's systemPrompt result", async () => {
			const piratePath = path.resolve(import.meta.dirname, "../examples/extensions/pirate.ts");
			const result = await loadTestExtensions([piratePath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const pirateCommand = runner.getCommand("pirate");
			if (!pirateCommand) throw new Error("Expected pirate example command");

			await pirateCommand.handler("", runner.createCommandContext());
			const promptResult = await runner.emitBeforeAgentStart("hello", undefined, ["base prompt"]);

			expect(promptResult?.systemPrompt).toHaveLength(2);
			expect(promptResult?.systemPrompt?.[0]).toBe("base prompt");
			expect(promptResult?.systemPrompt?.[1]).toContain("PIRATE MODE");
		});

		it("reports unsupported result fields instead of dropping them silently", async () => {
			const extensionPath = path.join(extensionsDir, "unsupported-before-agent-start.ts");
			fs.writeFileSync(
				extensionPath,
				`export default function(pi) {
					pi.on("before_agent_start", async () => ({ systemPromptAppend: "ignored" }));
				}`,
			);
			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(error => errors.push(error));

			const promptResult = await runner.emitBeforeAgentStart("hello", undefined, ["base prompt"]);

			expect(promptResult).toBeUndefined();
			expect(errors).toEqual([
				{
					extensionPath,
					event: "before_agent_start",
					error: "Unsupported before_agent_start result field(s): systemPromptAppend. Supported fields: message, systemPrompt.",
				},
			]);
		});
	});

	describe("after_provider_response", () => {
		it("calls handlers with response metadata and reports handler errors without throwing", async () => {
			const eventsPath = path.join(tempDir.path(), "after-provider-response-events.jsonl");
			const extCode = `
			import * as fs from "node:fs";

			export default function(pi) {
				pi.on("after_provider_response", async (event) => {
					fs.appendFileSync(
						${JSON.stringify(eventsPath)},
						JSON.stringify({
							status: event.status,
							headers: event.headers,
							requestId: event.requestId,
							metadata: event.metadata,
						}) + "\\n",
					);
				});

				pi.on("after_provider_response", async () => {
					throw new Error("response failed");
				});

				pi.on("after_provider_response", async (event) => {
					fs.appendFileSync(
						${JSON.stringify(eventsPath)},
						JSON.stringify({ afterError: event.status }) + "\\n",
					);
				});
			}
		`;
			fs.writeFileSync(path.join(extensionsDir, "after-provider-response.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(err => {
				errors.push(err);
			});

			await runner.emitAfterProviderResponse({
				status: 202,
				headers: { "x-request-id": "req_123", "content-type": "text/event-stream" },
				requestId: "req_123",
				metadata: { provider: "test" },
			});

			const events = fs
				.readFileSync(eventsPath, "utf8")
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(events).toEqual([
				{
					status: 202,
					headers: { "x-request-id": "req_123", "content-type": "text/event-stream" },
					requestId: "req_123",
					metadata: { provider: "test" },
				},
				{ afterError: 202 },
			]);
			expect(errors).toHaveLength(1);
			expect(errors[0]?.event).toBe("after_provider_response");
			expect(errors[0]?.error).toContain("response failed");
		});
	});

	describe("tool_result chaining", () => {
		it("chains content modifications across handlers", async () => {
			const extCode1 = `
				export default function(pi) {
					pi.on("tool_result", async (event) => {
						return {
							content: [...event.content, { type: "text", text: "ext1" }],
						};
					});
				}
			`;
			const extCode2 = `
				export default function(pi) {
					pi.on("tool_result", async (event) => {
						return {
							content: [...event.content, { type: "text", text: "ext2" }],
						};
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "tool-result-1.ts"), extCode1);
			fs.writeFileSync(path.join(extensionsDir, "tool-result-2.ts"), extCode2);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			const chained = await runner.emitToolResult({
				type: "tool_result",
				toolName: "my_tool",
				toolCallId: "call-1",
				input: {},
				content: [{ type: "text", text: "base" }],
				details: { initial: true },
				isError: false,
			});

			expect(chained).toBeDefined();
			const chainedContent = chained?.content;
			expect(chainedContent).toBeDefined();
			expect(chainedContent![0]).toEqual({ type: "text", text: "base" });
			expect(chainedContent).toHaveLength(3);
			const appendedText = chainedContent!
				.slice(1)
				.filter((item): item is { type: "text"; text: string } => item.type === "text")
				.map(item => item.text);
			expect(appendedText.sort()).toEqual(["ext1", "ext2"]);
		});

		it("preserves previous modifications when later handlers return partial patches", async () => {
			const extCode1 = `
				export default function(pi) {
					pi.on("tool_result", async () => {
						return {
							content: [{ type: "text", text: "first" }],
							details: { source: "ext1" },
						};
					});
				}
			`;
			const extCode2 = `
				export default function(pi) {
					pi.on("tool_result", async () => {
						return {
							isError: true,
						};
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "tool-result-partial-1.ts"), extCode1);
			fs.writeFileSync(path.join(extensionsDir, "tool-result-partial-2.ts"), extCode2);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			const chained = await runner.emitToolResult({
				type: "tool_result",
				toolName: "my_tool",
				toolCallId: "call-2",
				input: {},
				content: [{ type: "text", text: "base" }],
				details: { initial: true },
				isError: false,
			});

			expect(chained).toEqual({
				content: [{ type: "text", text: "first" }],
				details: { source: "ext1" },
				isError: true,
			});
		});
	});

	describe("handler timeouts", () => {
		it("preserves live context accessors and writable signal semantics", async () => {
			let currentModel = { id: "first-model" };
			const observedModels: string[] = [];
			const extension = {
				path: "live-context-extension",
				handlers: new Map([
					[
						"session_start",
						[
							async (_event: unknown, ctx: ExtensionContext) => {
								expect(ctx.signal).toBeInstanceOf(AbortSignal);
								const descriptor = Object.getOwnPropertyDescriptor(ctx, "signal");
								expect(descriptor).toMatchObject({
									configurable: true,
									enumerable: true,
									value: ctx.signal,
									writable: true,
								});
								const replacementSignal = new AbortController().signal;
								expect(() => {
									ctx.signal = replacementSignal;
								}).not.toThrow();
								expect(ctx.signal).toBe(replacementSignal);
								observedModels.push(ctx.model?.id ?? "missing");
								currentModel = { id: "second-model" };
								observedModels.push(ctx.model?.id ?? "missing");
							},
						],
					],
				]),
			};
			const runner = new ExtensionRunner(
				[extension as never],
				{ flagValues: new Map(), pendingProviderRegistrations: [] } as never,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			runner.initialize({} as never, { getModel: () => currentModel } as never);

			await expect(runner.emit({ type: "session_start" })).resolves.toBeUndefined();
			expect(observedModels).toEqual(["first-model", "second-model"]);
		});

		it("does not evaluate unused context accessors before the handler error boundary", async () => {
			const handler = vi.fn(async (_event: unknown, ctx: ExtensionContext) => {
				expect(ctx.signal).toBeInstanceOf(AbortSignal);
			});
			const extension = {
				path: "lazy-context-extension",
				handlers: new Map([["session_start", [handler]]]),
			};
			const runner = new ExtensionRunner(
				[extension as never],
				{ flagValues: new Map(), pendingProviderRegistrations: [] } as never,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			runner.initialize(
				{} as never,
				{
					getModel: () => {
						throw new Error("model accessor must stay lazy");
					},
				} as never,
			);

			await expect(runner.emit({ type: "session_start" })).resolves.toBeUndefined();
			expect(handler).toHaveBeenCalledTimes(1);
		});
		it("times out session_start handlers, emits an error, and continues to sibling extensions", async () => {
			const hangExtensionPath = path.join(tempDir.path(), "hang-session-start.ts");
			const fastExtensionPath = path.join(tempDir.path(), "fast-session-start.ts");
			const markerPath = path.join(tempDir.path(), "session-start-marker.txt");
			fs.writeFileSync(
				hangExtensionPath,
				`
					export default function(pi) {
						pi.on("session_start", async () => {
							await new Promise(() => {});
						});
					}
				`,
			);
			fs.writeFileSync(
				fastExtensionPath,
				`
					import * as fs from "node:fs";

					export default function(pi) {
						pi.on("session_start", async () => {
							fs.appendFileSync(${JSON.stringify(markerPath)}, "fast\\n");
						});
					}
				`,
			);

			const result = await loadTestExtensions([hangExtensionPath, fastExtensionPath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(err => {
				errors.push(err);
			});
			testSetExtensionHandlerTimeoutMs(10);

			const startedAt = performance.now();
			await runner.emit({ type: "session_start" });
			const elapsedMs = performance.now() - startedAt;

			expect(elapsedMs).toBeGreaterThanOrEqual(8);
			expect(elapsedMs).toBeLessThan(150);
			expect(fs.readFileSync(markerPath, "utf8")).toBe("fast\n");
			expect(warnSpy).toHaveBeenCalledWith("Extension handler timed out", {
				extensionPath: hangExtensionPath,
				event: "session_start",
				timeoutMs: 10,
			});
			expect(errors).toEqual([
				{
					extensionPath: hangExtensionPath,
					event: "session_start",
					error: "handler timed out after 10ms",
				},
			]);

			warnSpy.mockRestore();
		});
		it("waits for session_shutdown handlers beyond the ordinary timeout", async () => {
			const shutdownExtensionPath = path.join(tempDir.path(), "slow-session-shutdown.ts");
			const markerPath = path.join(tempDir.path(), "session-shutdown-marker.txt");
			fs.writeFileSync(
				shutdownExtensionPath,
				`
					export default function(pi) {
						pi.on("session_shutdown", async () => {
							await new Promise(resolve => setTimeout(resolve, 30));
							await Bun.write(${JSON.stringify(markerPath)}, "drained\\n");
						});
					}
				`,
			);
			const result = await loadTestExtensions([shutdownExtensionPath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			testSetExtensionHandlerTimeoutMs(10);
			try {
				await runner.emit({ type: "session_shutdown" });
				expect(fs.readFileSync(markerPath, "utf8")).toBe("drained\n");
				expect(warnSpy).not.toHaveBeenCalledWith("Extension handler timed out", expect.any(Object));
			} finally {
				warnSpy.mockRestore();
			}
		});
		it("bounds session_shutdown handlers at the shutdown timeout ceiling", async () => {
			const shutdownExtensionPath = path.join(tempDir.path(), "hung-session-shutdown.ts");
			fs.writeFileSync(
				shutdownExtensionPath,
				`
					export default function(pi) {
						pi.on("session_shutdown", async () => {
							await new Promise(() => {});
						});
					}
				`,
			);
			const result = await loadTestExtensions([shutdownExtensionPath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			testSetSessionShutdownHandlerTimeoutMs(50);
			try {
				const startedAt = performance.now();
				await runner.emit({ type: "session_shutdown" });
				const elapsedMs = performance.now() - startedAt;
				expect(elapsedMs).toBeGreaterThanOrEqual(40);
				expect(elapsedMs).toBeLessThan(500);
				expect(warnSpy).toHaveBeenCalledWith("Extension handler timed out", expect.any(Object));
			} finally {
				warnSpy.mockRestore();
			}
		});

		it("does not emit timeout errors for fast handlers", async () => {
			const extPath = path.join(tempDir.path(), "fast-timeout.ts");
			fs.writeFileSync(
				extPath,
				`
					export default function(pi) {
						pi.on("session_start", async () => "ok");
					}
				`,
			);

			const result = await loadTestExtensions([extPath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(err => {
				errors.push(err);
			});
			testSetExtensionHandlerTimeoutMs(10);

			await runner.emit({ type: "session_start" });
			await Bun.sleep(20);

			expect(warnSpy).not.toHaveBeenCalledWith("Extension handler timed out", expect.any(Object));
			expect(errors).toEqual([]);

			warnSpy.mockRestore();
		});
	});

	describe("system prompt boundary", () => {
		it("returns a defensive copy so extension mutation cannot touch the live prompt", async () => {
			const extCode = `
				export default function(pi) {
					pi.on("session_start", async (_event, ctx) => {
						const prompt = ctx.getSystemPrompt();
						if (prompt[0] !== "base prompt block") {
							throw new Error("expected the live prompt content");
						}
						prompt[0] = "mutated-by-extension";
						prompt.push("appended-by-extension");
					});
				}
			`;
			const explicitExtensionPath = path.join(tempDir.path(), "system-prompt-mutation.ts");
			fs.writeFileSync(explicitExtensionPath, extCode);

			const livePrompt = ["base prompt block", "second block"];
			const result = await loadTestExtensions([explicitExtensionPath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			runner.initialize(
				{
					sendMessage: () => {},
					sendUserMessage: () => {},
					appendEntry: () => {},
					setLabel: () => {},
					getActiveTools: () => [],
					getAllTools: () => [],
					resolveTool: () => undefined,
					setActiveTools: async () => {},
					getCommands: () => [],
					setModel: async () => false,
					getThinkingLevel: () => undefined,
					setThinkingLevel: () => {},
					getThinkingVisibility: () => "visible",
					setThinkingVisibility: () => {},
					cycleThinkingLevel: async () => undefined,
					setThinkingLevelForControl: async () => {},
					setThinkingVisibilityForControl: async () => {},
					setModelTemporaryForControl: async () => false,
					fetchUsageReportsForControl: async () => null,
					getThinkingScopeForControl: () => "global config",
					getSessionName: () => sessionManager.getSessionName(),
					setSessionName: async () => {},
				},
				{
					getModel: () => undefined,
					isIdle: () => true,
					abort: () => {},
					hasPendingMessages: () => false,
					shutdown: async () => {},
					getContextUsage: () => undefined,
					compact: async () => {},
					getSystemPrompt: () => livePrompt,
				},
			);

			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(err => {
				errors.push(err);
			});

			await runner.emit({ type: "session_start" });

			expect(errors).toEqual([]);
			expect(livePrompt).toEqual(["base prompt block", "second block"]);

			// The command context inherits the same defensive-copy getter.
			const commandPrompt = runner.createCommandContext().getSystemPrompt();
			commandPrompt[0] = "mutated-via-command-context";
			expect(livePrompt).toEqual(["base prompt block", "second block"]);
		});
	});

	describe("session name API", () => {
		it("lets extensions read and set the session name after initialization", async () => {
			const extCode = `
				export default function(pi) {
					pi.on("session_start", async () => {
						if (pi.getSessionName() !== undefined) {
							throw new Error("expected unnamed session");
						}
						await pi.setSessionName("Named by extension");
					});
				}
			`;
			const explicitExtensionPath = path.join(tempDir.path(), "session-name.ts");
			fs.writeFileSync(explicitExtensionPath, extCode);

			const result = await loadTestExtensions([explicitExtensionPath]);
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			runner.initialize(
				{
					sendMessage: () => {},
					sendUserMessage: () => {},
					appendEntry: () => {},
					setLabel: () => {},
					getActiveTools: () => [],
					getAllTools: () => [],
					resolveTool: () => undefined,
					setActiveTools: async () => {},
					getCommands: () => [],
					setModel: async () => false,
					getThinkingLevel: () => undefined,
					setThinkingLevel: () => {},
					getThinkingVisibility: () => "visible",
					setThinkingVisibility: () => {},
					cycleThinkingLevel: async () => undefined,
					setThinkingLevelForControl: async () => {},
					setThinkingVisibilityForControl: async () => {},
					setModelTemporaryForControl: async () => false,
					fetchUsageReportsForControl: async () => null,
					getThinkingScopeForControl: () => "global config",
					getSessionName: () => sessionManager.getSessionName(),
					setSessionName: async name => {
						await sessionManager.setSessionName(name);
					},
				},
				{
					getModel: () => undefined,
					isIdle: () => true,
					abort: () => {},
					hasPendingMessages: () => false,
					shutdown: async () => {},
					getContextUsage: () => undefined,
					compact: async () => {},
					getSystemPrompt: () => [],
				},
			);

			await runner.emit({ type: "session_start" });

			expect(sessionManager.getSessionName()).toBe("Named by extension");
			expect(sessionManager.getHeader()?.title).toBe("Named by extension");
		});

		it("routes counted pending-message queues without exposing side-turn execution", async () => {
			const extCode = `
				export default function(pi) {
					pi.on("session_start", () => {});
				}
			`;
			const explicitExtensionPath = path.join(tempDir.path(), "pending-counts.ts");
			fs.writeFileSync(explicitExtensionPath, extCode);
			const result = await loadTestExtensions([explicitExtensionPath]);
			const runtimeActions = {
				sendMessage: () => {},
				sendUserMessage: () => {},
				appendEntry: () => {},
				setLabel: () => {},
				getActiveTools: () => [],
				getAllTools: () => [],
				resolveTool: () => undefined,
				setActiveTools: async () => {},
				getCommands: () => [],
				setModel: async () => false,
				getThinkingLevel: () => undefined,
				setThinkingLevel: () => {},
				getThinkingVisibility: () => "visible" as const,
				setThinkingVisibility: () => {},
				cycleThinkingLevel: async () => undefined,
				setThinkingLevelForControl: async () => {},
				setThinkingVisibilityForControl: async () => {},
				setModelTemporaryForControl: async () => false,
				fetchUsageReportsForControl: async () => null,
				getThinkingScopeForControl: () => "global config" as const,
				getSessionName: () => undefined,
				setSessionName: async () => {},
			};
			const baseContextActions = {
				getModel: () => undefined,
				isIdle: () => true,
				abort: () => {},
				hasPendingMessages: () => true,
				shutdown: async () => {},
				getContextUsage: () => undefined,
				compact: async () => {},
				getSystemPrompt: () => [],
			};

			// Wired: the counted provider is surfaced verbatim on the created context.
			const wired = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const earlyContext = wired.createContext();
			expect("runEphemeralTurn" in earlyContext).toBe(false);
			wired.initialize(runtimeActions, {
				...baseContextActions,
				getPendingMessageCounts: () => ({ steering: 2, followUp: 1, nextTurn: 3 }),
			});
			expect(wired.createContext().getPendingMessageCounts()).toEqual({ steering: 2, followUp: 1, nextTurn: 3 });

			// Omitted: every initialize applies the explicit zero fallback, never a stale provider.
			wired.initialize(runtimeActions, baseContextActions);
			expect(wired.createContext().getPendingMessageCounts()).toEqual({ steering: 0, followUp: 0, nextTurn: 0 });
		});

		it("keeps session naming unavailable during extension load", async () => {
			const extCode = `
				export default function(pi) {
					pi.getSessionName();
				}
			`;
			const explicitExtensionPath = path.join(tempDir.path(), "session-name-load.ts");
			fs.writeFileSync(explicitExtensionPath, extCode);

			const result = await loadTestExtensions([explicitExtensionPath]);
			const loadError = result.errors.find(error => error.path.includes("session-name-load.ts"));

			expect(loadError).toBeDefined();
			expect(loadError?.error).toContain("Extension runtime not initialized");
		});
	});

	describe("hasHandlers", () => {
		it("returns true when handlers exist for event type", async () => {
			const extCode = `
				export default function(pi) {
					pi.on("tool_call", async () => undefined);
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "handler.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			expect(runner.hasHandlers("tool_call")).toBe(true);
			expect(runner.hasHandlers("agent_end")).toBe(false);
		});

		it("returns true for other indexed event types and false when no handlers exist", async () => {
			let result = await loadTestExtensions();
			let runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			expect(runner.hasHandlers("before_provider_request")).toBe(false);

			const extCode = `
				export default function(pi) {
					pi.on("before_provider_request", async (event) => event.payload);
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "before-provider-request-handler.ts"), extCode);

			result = await loadTestExtensions();
			runner = new ExtensionRunner(result.extensions, result.runtime, tempDir.path(), sessionManager, modelRegistry);

			expect(runner.hasHandlers("before_provider_request")).toBe(true);
		});

		it("reports message_update handlers for agent-session fast path predicate", async () => {
			let result = await loadTestExtensions();
			let runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			expect(runner.hasHandlers("message_update")).toBe(false);

			const extCode = `
				export default function(pi) {
					pi.on("message_update", async () => undefined);
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "message-update-handler.ts"), extCode);

			result = await loadTestExtensions();
			runner = new ExtensionRunner(result.extensions, result.runtime, tempDir.path(), sessionManager, modelRegistry);

			expect(runner.hasHandlers("message_update")).toBe(true);
		});
	});

	describe("handler dispatch index", () => {
		it("returns without creating context when an event has no handlers", async () => {
			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const messages = [{ role: "user", content: "hello" }] as Parameters<ExtensionRunner["emitContext"]>[0];
			const createContextSpy = vi.spyOn(runner, "createContext");

			await expect(runner.emitContext(messages)).resolves.toBe(messages);

			expect(createContextSpy).not.toHaveBeenCalled();
		});

		it("preserves extension order then handler order within each extension", async () => {
			const orderPath = path.join(tempDir.path(), "order.json");
			const extensionCode = (labels: string[]) => `
				import * as fs from "node:fs";

				export default function(pi) {
					${labels
						.map(
							label => `pi.on("session_start", async () => {
								const order = fs.existsSync(${JSON.stringify(orderPath)})
									? JSON.parse(fs.readFileSync(${JSON.stringify(orderPath)}, "utf8"))
									: [];
								order.push(${JSON.stringify(label)});
								fs.writeFileSync(${JSON.stringify(orderPath)}, JSON.stringify(order));
							});`,
						)
						.join("\n")}
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "ordered-a.ts"), extensionCode(["a1", "a2"]));
			fs.writeFileSync(path.join(extensionsDir, "ordered-b.ts"), extensionCode(["b1", "b2"]));

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			await runner.emit({ type: "session_start" });

			expect(JSON.parse(fs.readFileSync(orderPath, "utf8"))).toEqual(["a1", "a2", "b1", "b2"]);
		});
	});

	describe("credential_disabled", () => {
		it("delivers credential_disabled events to subscribed extensions with the typed payload", async () => {
			const eventsPath = path.join(tempDir.path(), "credential-disabled-events.jsonl");
			const extCode = `
				import * as fs from "node:fs";

				export default function(pi) {
					pi.on("credential_disabled", async (event) => {
						fs.appendFileSync(
							${JSON.stringify(eventsPath)},
							JSON.stringify({
								type: event.type,
								provider: event.provider,
								disabledCause: event.disabledCause,
							}) + "\\n",
						);
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "credential-disabled.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			await runner.emit({ type: "credential_disabled", provider: "anthropic", disabledCause: "invalid_grant" });

			const events = fs
				.readFileSync(eventsPath, "utf8")
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(events).toEqual([
				{ type: "credential_disabled", provider: "anthropic", disabledCause: "invalid_grant" },
			]);
		});

		it("isolates subscriber failures so other handlers still receive the event", async () => {
			const eventsPath = path.join(tempDir.path(), "credential-disabled-isolated.jsonl");
			const ext1Code = `
				export default function(pi) {
					pi.on("credential_disabled", async () => {
						throw new Error("subscriber exploded");
					});
				}
			`;
			const ext2Code = `
				import * as fs from "node:fs";

				export default function(pi) {
					pi.on("credential_disabled", async (event) => {
						fs.appendFileSync(
							${JSON.stringify(eventsPath)},
							JSON.stringify({ provider: event.provider }) + "\\n",
						);
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "ext1-credential-disabled-throws.ts"), ext1Code);
			fs.writeFileSync(path.join(extensionsDir, "ext2-credential-disabled-records.ts"), ext2Code);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError(err => {
				errors.push(err);
			});

			await runner.emit({ type: "credential_disabled", provider: "anthropic", disabledCause: "invalid_grant" });

			const events = fs
				.readFileSync(eventsPath, "utf8")
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(events).toEqual([{ provider: "anthropic" }]);
			expect(errors).toHaveLength(1);
			expect(errors[0]?.event).toBe("credential_disabled");
			expect(errors[0]?.error).toContain("subscriber exploded");
		});

		it("is a no-op when no extension subscribes", async () => {
			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			expect(runner.hasHandlers("credential_disabled")).toBe(false);
			await expect(
				runner.emit({ type: "credential_disabled", provider: "anthropic", disabledCause: "invalid_grant" }),
			).resolves.toBeUndefined();
		});

		it("caps the pre-initialize buffer and drops oldest events under pressure", async () => {
			const eventsPath = path.join(tempDir.path(), "credential-disabled-cap.jsonl");
			const extCode = `
				import * as fs from "node:fs";

				export default function(pi) {
					pi.on("credential_disabled", async (event) => {
						fs.appendFileSync(
							${JSON.stringify(eventsPath)},
							JSON.stringify({ provider: event.provider }) + "\\n",
						);
					});
				}
			`;
			fs.writeFileSync(path.join(extensionsDir, "credential-disabled-cap.ts"), extCode);

			const result = await loadTestExtensions();
			const runner = new ExtensionRunner(
				result.extensions,
				result.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);

			// Push 33 events while uninitialized — the 1st should be dropped.
			for (let i = 0; i < 33; i++) {
				await runner.emitCredentialDisabled({ provider: `provider-${i}`, disabledCause: "invalid_grant" });
			}

			runner.initialize(
				{
					sendMessage: () => {},
					sendUserMessage: () => {},
					appendEntry: () => {},
					setLabel: () => {},
					getActiveTools: () => [],
					getAllTools: () => [],
					resolveTool: () => undefined,
					setActiveTools: async () => {},
					getCommands: () => [],
					setModel: async () => false,
					getThinkingLevel: () => undefined,
					setThinkingLevel: () => {},
					getThinkingVisibility: () => "visible",
					setThinkingVisibility: () => {},
					cycleThinkingLevel: async () => undefined,
					setThinkingLevelForControl: async () => {},
					setThinkingVisibilityForControl: async () => {},
					setModelTemporaryForControl: async () => false,
					fetchUsageReportsForControl: async () => null,
					getThinkingScopeForControl: () => "global config",
					getSessionName: () => sessionManager.getSessionName(),
					setSessionName: async () => {},
				},
				{
					getModel: () => undefined,
					isIdle: () => true,
					abort: () => {},
					hasPendingMessages: () => false,
					shutdown: async () => {},
					getContextUsage: () => undefined,
					compact: async () => {},
					getSystemPrompt: () => [],
				},
			);

			// Drain microtasks so the fire-and-forget emit() calls inside initialize() complete.
			for (let i = 0; i < 5; i++) await Promise.resolve();

			const events = fs
				.readFileSync(eventsPath, "utf8")
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(events).toHaveLength(32);
			// Drop-oldest policy: provider-0 was evicted, provider-1 survived as the head.
			expect(events[0]?.provider).toBe("provider-1");
		});
	});
});
