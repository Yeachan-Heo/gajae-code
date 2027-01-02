import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AttemptRunHandle } from "@gajae-code/agent-core/attempt-scope";
import type { AssistantMessage } from "@gajae-code/ai/core";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import * as sdk from "@gajae-code/coding-agent/sdk";
import {
	type CreateAgentSessionResult,
	captureSessionView,
	createAgentSession,
	type ExtensionContext,
	SessionHeldError,
	Settings,
} from "@gajae-code/coding-agent/sdk";
import { SessionManager, SessionNearLimitRewriteError } from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDir, hookFetch, setAgentDir } from "@gajae-code/utils";
import { ManagedSessionDescendantStore } from "../../coding-agent/src/session/internal/managed-session-storage";
import { AssistantBodies } from "../src/assistant-bodies";
import { isolateEnvironment } from "../src/environment-policy";
import {
	DesktopHost,
	desktopSettings,
	requiredString,
	validateDesktopSetting,
	validateQuestionAnswer,
} from "../src/host";
import { fitMessages, projectHistoryPage, projectMessages } from "../src/message-projection";
import type {
	DesktopAuthState,
	DesktopDiffResult,
	DesktopForkResult,
	DesktopFrame,
	DesktopHistory,
	DesktopProject,
	DesktopQuestion,
	DesktopRequest,
	DesktopSession,
	DesktopSnapshot,
} from "../src/protocol";
import { MAX_FRAME_BYTES, parseRequest } from "../src/protocol";
import type { ProtocolHost } from "../src/transport";
import { serveProtocol } from "../src/transport";

const encode = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
const request = (id: string, method: DesktopRequest["method"]): DesktopRequest => ({ id, method, params: {} });

describe("desktop protocol validation", () => {
	test("keeps OS launch essentials without inherited provider credentials or routing", () => {
		const environment: Record<string, string | undefined> = {
			PATH: "/usr/bin",
			SHELL: "/bin/zsh",
			LANG: "ko_KR.UTF-8",
			LC_ALL: "ko_KR.UTF-8",
			GJC_DESKTOP_DATA_DIR: "/tmp/app",
			GH_TOKEN: "github-secret",
			HF_TOKEN: "hf-secret",
			AWS_BEARER_TOKEN_KIRO: "kiro-secret",
			OPENAI_API_KEY: "openai-secret",
			ANTHROPIC_OAUTH_TOKEN: "oauth-secret",
			OPENAI_BASE_URL: "https://inherited.example",
			HTTPS_PROXY: "http://inherited.example",
			GJC_AUTH_BROKER_URL: "http://localhost:1234",
			GJC_AUTH_BROKER_TOKEN: "broker-secret",
			GJC_CONFIG_DIR: "/user/cli-config",
			AWS_SHARED_CREDENTIALS_FILE: "/user/credentials",
		};
		isolateEnvironment(environment);
		expect(environment).toEqual({
			PATH: "/usr/bin",
			SHELL: "/bin/zsh",
			LANG: "ko_KR.UTF-8",
			LC_ALL: "ko_KR.UTF-8",
			GJC_DESKTOP_DATA_DIR: "/tmp/app",
		});
	});
	test("question ownership and value validation preserve cancellation semantics", () => {
		const sessionId = "00000000-0000-4000-8000-000000000001";
		const question: DesktopQuestion = {
			id: "00000000-0000-4000-8000-000000000002",
			sessionId,
			kind: "select",
			title: "Choose",
			options: ["one", "two"],
		};
		expect(validateQuestionAnswer(question, { sessionId, value: "two" })).toBe("two");
		expect(validateQuestionAnswer(question, { sessionId, value: null })).toBeNull();
		expect(() =>
			validateQuestionAnswer(question, { sessionId: "00000000-0000-4000-8000-000000000003", value: "one" }),
		).toThrow("Question does not belong to session");
		expect(() => validateQuestionAnswer(question, { sessionId, value: "three" })).toThrow("Invalid question option");
		expect(() => validateQuestionAnswer({ ...question, kind: "confirm" }, { sessionId, value: "true" })).toThrow(
			"Invalid question answer",
		);
		expect(validateQuestionAnswer({ ...question, kind: "confirm" }, { sessionId, value: false })).toBe(false);
	});
	test("rejects malformed envelopes, arrays and oversized requests", () => {
		for (const input of [
			"null",
			"[]",
			"{",
			JSON.stringify({ id: 7, method: "bootstrap", params: {} }),
			JSON.stringify({ id: "x", method: "bootstrap", params: [] }),
		]) {
			expect(() => parseRequest(input)).toThrow();
		}
		expect(() => parseRequest(" ".repeat(MAX_FRAME_BYTES + 1))).toThrow("Request exceeds frame limit");
	});
	test("rejects empty, null-byte and overlong command values", () => {
		for (const value of [null, true, "", "  ", "a\0b", "12345"])
			expect(() => requiredString({ text: value }, "text", 4)).toThrow("Invalid text");
		expect(requiredString({ text: "test" }, "text", 4)).toBe("test");
	});
	test("projects thinking and visible text without credentials or tool arguments", () => {
		const messages = projectMessages([
			{ role: "system", content: "private instructions" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "visible reasoning", thinkingSignature: "secret" },
					{ type: "toolCall", arguments: { key: "secret" } },
					{ type: "text", text: "Visible" },
				],
				headers: { Authorization: "secret" },
			},
			{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "result" }], isError: true },
		]);
		expect(messages.map(message => [message.role, message.text])).toEqual([
			["assistant", "Visible"],
			["tool", "result"],
		]);
		expect(messages[1]?.isError).toBe(true);
		expect(JSON.stringify(messages)).not.toContain("secret");
		expect(messages[0]?.blocks).toEqual([
			{ type: "thinking", text: "visible reasoning" },
			{ type: "text", text: "Visible" },
		]);
	});
	test("bounds history and message text", () => {
		const projected = projectMessages(
			Array.from({ length: 200 }, (_, index) => ({ role: "user", content: `${index}:${"x".repeat(20_000)}` })),
		);
		expect(projected).toHaveLength(160);
		expect(projected.every(message => message.text.length <= 8000)).toBe(true);
		expect(projected.every(message => message.truncated === true)).toBe(true);
	});
	test("the explicit history page keeps every message with a larger per-message bound", () => {
		const messages = Array.from({ length: 400 }, (_, index) => ({
			role: "user" as const,
			content: `${index}:${"y".repeat(1_000)}`,
		}));
		expect(projectMessages(messages)).toHaveLength(160);
		const first = projectHistoryPage(messages, 0, 500);
		expect(first.total).toBe(400);
		expect(first.page).toHaveLength(400);
		expect(first.truncated).toBe(false);
		expect(first.page.every(message => message.text.length <= 32_000)).toBe(true);
		// Projection keeps the tail of long text but preserves message order.
		expect(first.page[0]?.id.startsWith("0:")).toBe(true);
		expect(first.page[399]?.id.startsWith("399:")).toBe(true);
		// A later page must be addressable, not empty.
		const second = projectHistoryPage(messages, 380, 50);
		expect(second.page).toHaveLength(20);
		expect(second.page[0]?.id.startsWith("380:")).toBe(true);

		// Visible indexes drive paging: hidden entries (bash, compaction summaries)
		// must not shift the offset or inflate the count.
		const interleaved = Array.from({ length: 30 }, (_, index) =>
			index % 3 === 1
				? { role: "custom", customType: "hook", content: "hidden" }
				: { role: index % 3 === 2 ? "toolResult" : "user", content: `m${index}` },
		);
		const firstPage = projectHistoryPage(interleaved, 0, 10);
		expect(firstPage.total).toBe(20);
		expect(firstPage.page.map(message => message.id)).toEqual(
			[0, 2, 3, 5, 6, 8, 9, 11, 12, 14].map(index => `${index}:`),
		);
		const nextPage = projectHistoryPage(interleaved, 10, 10);
		expect(nextPage.page.map(message => message.id)).toEqual(
			[15, 17, 18, 20, 21, 23, 24, 26, 27, 29].map(index => `${index}:`),
		);
		expect(nextPage.truncated).toBe(false);
		expect(new Set([...firstPage.page, ...nextPage.page].map(message => message.id)).size).toBe(20);
		expect(second.page[19]?.id.startsWith("399:")).toBe(true);
		// The byte budget stops a page early instead of exceeding the frame limit.
		const huge = projectHistoryPage(
			Array.from({ length: 200 }, () => ({ role: "assistant" as const, content: "z".repeat(32_000) })),
			0,
			200,
		);
		expect(huge.page.length).toBeLessThan(200);
		expect(huge.truncated).toBe(true);
		expect(huge.page.reduce((total, message) => total + message.text.length, 0)).toBeLessThanOrEqual(2_000_000);
	});

	test("projects a failed assistant turn as a visible error, not an empty bubble", () => {
		const page = projectHistoryPage(
			[
				{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
				{
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "401 The requested model does not exist or you do not have access to it.",
					timestamp: 2,
				},
			],
			0,
			10,
		);
		const failure = page.page[1];
		expect(failure?.isError).toBe(true);
		expect(failure?.text).toContain("you do not have access");
		expect(failure?.text).not.toBe("");
	});
});

describe("catalog-owned selected-entry forks with the real SDK", () => {
	let environment: NodeJS.ProcessEnv;
	let previousAgentDir: string;
	const cleanups: Array<() => Promise<void>> = [];
	const releases: Array<() => void> = [];
	const spies: Array<{ mockRestore: () => void }> = [];
	async function bounded<T>(pending: Promise<T>, label: string): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					// Generous enough for a loaded CI filesystem to finish native deletes and locks,
					// while still bounding a hung operation well inside the per-test timeout.
					timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 4_000);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}
	function heldRelease() {
		const release = Promise.withResolvers<void>();
		releases.push(() => release.resolve());
		return release;
	}
	beforeEach(() => {
		environment = { ...process.env };
		previousAgentDir = getAgentDir();
		process.env.GJC_DESKTOP_ISOLATED = "1";
		spies.push(vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined));
	});
	afterEach(async () => {
		const failures: unknown[] = [];
		try {
			while (releases.length) {
				try {
					releases.pop()!();
				} catch (error) {
					failures.push(error);
				}
			}
			while (cleanups.length) {
				try {
					await cleanups.pop()!();
				} catch (error) {
					failures.push(error);
				}
			}
		} finally {
			while (spies.length) {
				try {
					spies.pop()!.mockRestore();
				} catch (error) {
					failures.push(error);
				}
			}
			for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
			Object.assign(process.env, environment);
			setAgentDir(previousAgentDir);
		}
		if (failures.length) throw new AggregateError(failures, "Fork fixture cleanup failed");
	});
	async function launch(
		options: {
			beforeBranch?: () => Promise<{ cancel?: boolean }>;
			onSessionStart?: (context: ExtensionContext) => Promise<void>;
			assistant?: Partial<Pick<AssistantMessage, "content" | "stopReason" | "errorMessage">>;
			profileFailureSecret?: string;
			observeFrame?: (frame: DesktopFrame) => void;
			configureCandidate?: (
				result: CreateAgentSessionResult,
				dependencies: { settings: Settings; registry: ModelRegistry },
			) => void;
		} = {},
	) {
		const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-fork-")));
		const dataDir = path.join(directory, "app");
		const projectDir = path.join(directory, "project");
		await fs.mkdir(projectDir);
		await setModelPresetRegistryDisabled({ agentDir: path.join(dataDir, "agent"), disabled: true });
		const frames: DesktopFrame[] = [];
		const sessions: CreateAgentSessionResult[] = [];
		const dependencies: Array<{ settings: Settings; registry: ModelRegistry }> = [];
		const uiBindings: string[] = [];
		const entryIds: string[] = [];
		let assistantId = "";
		const texts = ["same source", "selected source\ntrailing spaces kept  ", "same source"];
		const createHost = () =>
			new DesktopHost({
				dataDir,
				emit: frame => {
					options.observeFrame?.(frame);
					frames.push(frame);
				},
				createSession: async factoryOptions => {
					const manager = factoryOptions.sessionManager;
					if (!manager) throw new Error("Expected host-owned session manager");
					const candidate = sessions.length > 0;
					if (!candidate) {
						for (const [index, text] of texts.entries()) {
							entryIds.push(manager.appendMessage({ role: "user", content: text, timestamp: index + 1 }));
							if (index === 0) {
								const assistant: AssistantMessage = {
									role: "assistant",
									content: [{ type: "text", text: "first response" }],
									api: "openai-completions",
									provider: "fixture",
									model: "fixture",
									stopReason: "stop",
									timestamp: 10,
									usage: {
										input: 0,
										output: 0,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 0,
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
									},
									...options.assistant,
								};
								assistantId = manager.appendMessage(assistant);
							}
						}
					}
					const result = await createAgentSession(
						Object.assign(factoryOptions, {
							extensions: [
								extension => {
									if (candidate && options.beforeBranch)
										extension.on("session_before_branch", () => options.beforeBranch!());
									if (options.onSessionStart)
										extension.on("session_start", (_event, context) => options.onSessionStart!(context));
								},
							],
						} satisfies typeof factoryOptions),
					);
					sessions.push(result);
					if (!candidate && options.profileFailureSecret) {
						result.session.settings.set("modelProfile.default", options.profileFailureSecret);
						result.session.activateModelProfileForControl = async () => {
							throw new Error(`profile failure ${options.profileFailureSecret}`);
						};
					}
					const ownedDependencies = { settings: result.session.settings, registry: factoryOptions.modelRegistry! };
					dependencies.push(ownedDependencies);
					if (candidate) options.configureCandidate?.(result, ownedDependencies);
					// Keep lazy lifecycle-bound getters (jobObservation/MCP) on the factory.
					const setToolUIContext = result.setToolUIContext.bind(result);
					result.setToolUIContext = (context, interactive) => {
						uiBindings.push(result.session.sessionId);
						setToolUIContext(context, interactive);
					};
					return result;
				},
			});
		let host = createHost();
		const requests = new Set<Promise<unknown>>();
		const track = <T>(pending: Promise<T>): Promise<T> => {
			requests.add(pending);
			void pending.then(
				() => requests.delete(pending),
				() => requests.delete(pending),
			);
			return pending;
		};
		let closeObserved = false;
		const close = async () => {
			const closing = host.close();
			void closing.then(
				() => {
					closeObserved = true;
				},
				() => {
					closeObserved = true;
				},
			);
			await bounded(closing, `host close (${directory})`);
		};
		cleanups.push(async () => {
			const failures: unknown[] = [];
			let closeSettled = false;
			let joined = false;
			try {
				await bounded(
					host.close().then(
						() => {
							closeSettled = true;
						},
						error => {
							closeSettled = true;
							throw error;
						},
					),
					`host cleanup (${directory})`,
				);
			} catch (error) {
				if (!closeObserved || !closeSettled) failures.push(error);
			}
			try {
				await bounded(
					Promise.all([
						Promise.allSettled([...requests]),
						Promise.all(
							sessions.map(async ({ session }) => {
								try {
									await session.awaitDisposeCompletion();
								} catch (error) {
									if (!closeObserved || !session.canReleaseDependenciesAfterDisposeFailure(error)) throw error;
								}
							}),
						),
					]),
					`actual session cleanup (${directory})`,
				);
				joined = true;
			} catch (error) {
				failures.push(error);
			}
			if (joined && closeSettled)
				await bounded(fs.rm(directory, { recursive: true, force: true }), `fixture removal (${directory})`);
			else failures.push(new Error(`Unproven teardown; fixture retained at ${directory}`));
			if (failures.length) throw new AggregateError(failures, `Fixture cleanup failed (${directory})`);
		});
		/**
		 * Sends a request a test holds open on purpose. Its hang bound starts at `result()`, once the
		 * test has let it go: counting the hold itself fails the test on a slow runner.
		 */
		const start = <T>(method: DesktopRequest["method"], params: Record<string, unknown> = {}) => {
			const id = crypto.randomUUID();
			const handling = track(host.handle(parseRequest(JSON.stringify({ id, method, params }))));
			const result = async (): Promise<T> => {
				await bounded(handling, `request ${method}`);
				const response = frames.find(frame => frame.type === "response" && frame.id === id);
				if (response?.type !== "response") throw new Error("Missing response");
				if (!response.ok) throw new Error(response.error);
				return response.result as T;
			};
			return { handling, result };
		};
		const call = <T>(method: DesktopRequest["method"], params: Record<string, unknown> = {}): Promise<T> =>
			start<T>(method, params).result();
		const restart = async () => {
			if (!closeObserved) throw new Error("Previous host close has not settled");
			await bounded(
				Promise.all(sessions.map(result => result.session.awaitDisposeCompletion())),
				"pre-restart actual teardown",
			);
			host = createHost();
			closeObserved = false;
			return call<DesktopSnapshot>("bootstrap");
		};
		const project = await call<DesktopProject>("project.open", { path: projectDir });
		if (options.profileFailureSecret)
			await expect(
				call("auth.setKey", { provider: "unknown-provider", key: options.profileFailureSecret }),
			).rejects.toThrow();
		const source = await call<DesktopSession>("session.create", { projectId: project.id });
		const sdk = sessions[0]!.session;
		const sourceFile = sdk.sessionFile!;
		const sourceBytes = await Bun.file(sourceFile).text();
		const transcriptFiles = async () =>
			(await fs.readdir(path.dirname(sourceFile))).filter(file => file.endsWith(".jsonl")).sort();
		return {
			host,
			close,
			call,
			start,
			restart,
			track,
			source,
			sdk,
			sourceFile,
			sourceBytes,
			texts,
			entryIds,
			assistantId,
			sessions,
			dependencies,
			uiBindings,
			frames,
			transcriptFiles,
			dataDir,
			projectDir,
		};
	}

	test("SDK factory keeps dependencies alive until session_start finishes during host shutdown", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const disposing = Promise.withResolvers<void>();
		const order: string[] = [];
		const createEmbedded = sdk.createEmbeddedAgentSession;
		let drainStartup: boolean | undefined;
		spies.push(
			vi.spyOn(sdk, "createEmbeddedAgentSession").mockImplementation(async options => {
				const result = await createEmbedded(options);
				if (!options.controlOnly) {
					const initialize = result.initializeUI.bind(result);
					spies.push(
						vi.spyOn(result, "initializeUI").mockImplementation(ui => {
							drainStartup = ui.drainStartupOnDispose;
							return initialize(ui);
						}),
					);
				}
				return result;
			}),
		);
		try {
			const h = await launch({
				onSessionStart: async () => {
					entered.resolve();
					await release.promise;
					order.push("startup finished");
				},
			});
			await bounded(entered.promise, "SDK session_start entry");
			const { registry, settings } = h.dependencies[0]!;
			const dispose = h.sdk.dispose.bind(h.sdk);
			spies.push(
				vi.spyOn(registry, "dispose"),
				vi.spyOn(settings, "close"),
				vi.spyOn(h.sdk, "dispose").mockImplementation(() => {
					const pending = dispose();
					disposing.resolve();
					return pending;
				}),
			);
			h.sdk.registerToolSessionCleanup(async () => {
				order.push("tool cleanup");
			});
			const closing = h.close().then(() => {
				order.push("host closed");
			});
			await bounded(Promise.race([disposing.promise, closing]), "SDK disposal during session_start");
			expect(drainStartup).toBe(true);
			expect(order).toEqual([]);
			expect(registry.dispose).not.toHaveBeenCalled();
			expect(settings.close).not.toHaveBeenCalled();
			release.resolve();
			await bounded(closing, "host shutdown after session_start");
			await bounded(h.sdk.awaitDisposeCompletion(), "actual SDK teardown after session_start");
			expect(order).toEqual(["startup finished", "tool cleanup", "host closed"]);
			expect(registry.dispose).toHaveBeenCalledTimes(1);
			expect(settings.close).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
		}
	});

	test("SDK factory initialization publishes an interactive session_start without blocking creation", async () => {
		const entered = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<boolean>();
		let starts = 0;
		const h = await launch({
			onSessionStart: async context => {
				starts++;
				entered.resolve();
				answered.resolve(await context.ui.confirm("SDK startup", "Continue?"));
			},
		});
		await bounded(entered.promise, "SDK session_start entry");
		const selected = await h.call<DesktopSession>("session.select", { sessionId: h.source.id });
		expect(selected.question?.title).toBe("SDK startup");
		expect(h.uiBindings).toHaveLength(1);
		expect(starts).toBe(1);
		await h.call("question.answer", { sessionId: h.source.id, questionId: selected.question!.id, value: true });
		expect(await bounded(answered.promise, "SDK session_start answer")).toBe(true);
		await h.call("session.select", { sessionId: h.source.id });
		expect(starts).toBe(1);
	});

	test("global settings writes go through SDK config control and update existing session scopes", async () => {
		const h = await launch();
		const next = !h.sdk.settings.get("compaction.enabled");
		await h.call("settings.set", { path: "compaction.enabled", value: next });
		expect(h.sdk.settings.getGlobal("compaction.enabled")).toBe(next);
		expect(h.sdk.settings.get("compaction.enabled")).toBe(next);
		const settings = await h.call<Array<{ path: string; value: unknown }>>("settings.get");
		expect(settings.find(item => item.path === "compaction.enabled")?.value).toBe(next);
		await h.close();
		await h.restart();
		const persisted = await h.call<Array<{ path: string; value: unknown }>>("settings.get");
		expect(persisted.find(item => item.path === "compaction.enabled")?.value).toBe(next);
	});

	test("context clear renews SDK composer, preferences and frozen diff observations", async () => {
		const h = await launch();
		const git = Bun.spawn(["git", "init", h.projectDir], { stdout: "pipe", stderr: "pipe" });
		expect(await git.exited).toBe(0);
		await Bun.write(path.join(h.projectDir, "change.txt"), "before clear\n");
		const generation = h.sdk.sessionLifecycle.generation;
		await h.call("composer.complete", {
			sessionId: h.source.id,
			sessionGeneration: generation,
			text: "/cle",
			cursor: 4,
		});
		await h.call("preferences.get", { sessionId: h.source.id });
		const clear = { sessionId: h.source.id, text: "/clear" };
		await expect(h.call("command.run", clear)).rejects.toThrow("explicit confirmation");
		await expect(h.call("command.run", { ...clear, confirm: "true" })).rejects.toThrow("explicit confirmation");
		await expect(h.call("prompt", clear)).rejects.toThrow("explicit confirmation");
		await expect(h.call("prompt", { ...clear, confirm: true })).rejects.toThrow("Unknown attachment input field");
		await expect(h.call("command.run", { ...clear, text: "/clear extra", confirm: true })).rejects.toThrow(
			"explicit confirmation",
		);
		expect(h.sdk.sessionLifecycle.generation).toBe(generation);
		await h.call("command.run", { ...clear, confirm: true });
		expect(h.sdk.sessionLifecycle.generation).toBeGreaterThan(generation);
		const current = h.sdk.sessionLifecycle.generation;
		const completions = await h.call<{ items: Array<{ text: string }> }>("composer.complete", {
			sessionId: h.source.id,
			sessionGeneration: current,
			text: "/cle",
			cursor: 4,
		});
		expect(completions.items.some(item => item.text.trim() === "/clear")).toBe(true);
		const preferences = await h.call<{ roles: unknown[] }>("preferences.get", { sessionId: h.source.id });
		expect(preferences.roles.length).toBeGreaterThan(0);
		const diffs = await h.call<DesktopDiffResult>("diff.get", { sessionId: h.source.id });
		expect(diffs.files.find(file => file.path === "change.txt")?.patch).toContain("before clear");
		await expect(
			h.call("composer.complete", {
				sessionId: h.source.id,
				sessionGeneration: generation,
				text: "/cle",
				cursor: 4,
			}),
		).rejects.toThrow("Session changed");
	});

	test("diff.get keeps SDK withheld, per-file truncation and omitted-file state without exposing refs", async () => {
		const h = await launch();
		const git = Bun.spawn(["git", "init", h.projectDir], { stdout: "pipe", stderr: "pipe" });
		expect(await git.exited).toBe(0);
		await Bun.write(path.join(h.projectDir, "credentials.txt"), "token=do-not-show\n");
		await Bun.write(path.join(h.projectDir, "big.txt"), `${"x".repeat(79)}\n`.repeat(500));
		// More changed files than the SDK's 100-file limit; the f-* tail sorts past it.
		for (let index = 0; index < 110; index++)
			await Bun.write(path.join(h.projectDir, `f-${String(index).padStart(3, "0")}.txt`), `${index}\n`);
		const status = Bun.spawn(["git", "-C", h.projectDir, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const changed = (await new Response(status.stdout).text()).split("\0").filter(Boolean).length;
		expect(await status.exited).toBe(0);
		const diff = await h.call<DesktopDiffResult>("diff.get", { sessionId: h.source.id });
		expect(Object.keys(diff).sort()).toEqual(["files", "omittedFiles"]);
		expect(diff.files).toHaveLength(100);
		expect(diff.omittedFiles).toBe(changed - 100);
		expect(diff.omittedFiles).toBeGreaterThanOrEqual(12);
		for (const file of diff.files)
			expect(Object.keys(file).sort()).toEqual(["patch", "path", "status", "truncated", "withheld"]);
		expect(diff.files.find(file => file.path === "credentials.txt")).toEqual({
			path: "credentials.txt",
			status: "??",
			patch: "",
			withheld: true,
			truncated: false,
		});
		const big = diff.files.find(file => file.path === "big.txt");
		expect(big).toMatchObject({ withheld: false, truncated: true });
		expect(big!.patch.length).toBeLessThanOrEqual(32_000);
		expect(big!.patch).not.toContain("[Diff truncated");
		expect(diff.files.find(file => file.path === "f-000.txt")).toMatchObject({ withheld: false, truncated: false });
		expect(diff.files.some(file => file.path === "f-109.txt")).toBe(false);
	});

	test.each([
		"stop",
		"length",
	] as const)("answer display and copy return complete canonical %s text beyond frame previews", async stopReason => {
		const first = `처음\n${"긴 답변 ".repeat(150_000)}`;
		const last = "last answer block  \n";
		const h = await launch({
			assistant: {
				stopReason,
				content: [
					{ type: "text", text: first },
					{ type: "thinking", thinking: "do not copy thinking", thinkingSignature: "provider metadata" },
					{ type: "text", text: last },
				],
			},
		});
		const session = h.host.snapshot().sessions.find(item => item.id === h.source.id)!;
		const answer = session.messages.find(message => message.role === "assistant")!;
		const copy = { entryId: h.assistantId, sessionGeneration: h.sdk.sessionLifecycle.generation };
		expect(answer.copy).toEqual(copy);
		expect(answer.entryId).toBeUndefined();
		const checkBody = async (row: typeof answer, history: boolean) => {
			expect(row.truncated).toBeUndefined();
			const ref = row.bodyRef!;
			expect(ref.chunks.length).toBeGreaterThan(2);
			let serialized = "";
			for (const [index, hash] of ref.chunks.entries()) {
				const part = await h.call<{ text: string }>("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index,
					hash,
					history,
				});
				serialized += part.text;
			}
			expect(JSON.parse(serialized)).toEqual({
				text: `${first}\n${last}`,
				blocks: [
					{ type: "text", text: first },
					{ type: "thinking", text: "do not copy thinking" },
					{ type: "text", text: last },
				],
			});
			await expect(
				h.call("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index: 0,
					hash: "stale",
					history,
				}),
			).rejects.toThrow("answer has changed");
		};
		await checkBody(answer, false);
		const history = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const historyAnswer = history.messages.find(message => message.role === "assistant")!;
		expect(historyAnswer.copy).toEqual(copy);
		await checkBody(historyAnswer, true);
		expect(fitMessages([{ ...answer, bodyRef: undefined, text: first }], 1_000).messages[0]?.copy).toEqual(copy);
		// A same-object streaming publication must not inherit persisted copy authority.
		const canonical = h.sdk.messages.find(message => message.role === "assistant")!;
		expect(
			projectMessages([canonical], text => text, 500_000, {
				sessionGeneration: copy.sessionGeneration,
				streamingMessage: canonical,
			})[0]?.copy,
		).toBeUndefined();
		expect(
			projectMessages([{ ...canonical }], text => text, 500_000, {
				sessionGeneration: copy.sessionGeneration,
			})[0]?.copy,
		).toBeUndefined();
		const result = await h.call<{ text: string }>("message.copyText", { sessionId: h.source.id, ...copy });
		expect(result.text).toBe(`${first}\n${last}`);
		expect(result.text).not.toContain("do not copy thinking");
		expect(result.text).not.toContain("provider metadata");
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
	});

	test("history page references refresh through history.get after redaction expiry while live re-emission stays readable", async () => {
		const secret = "history-page-secret";
		const text = `secret ${secret}\n${"긴 답변 ".repeat(15_000)}`;
		const h = await launch({ assistant: { stopReason: "stop", content: [{ type: "text", text }] } });
		const read = async (row: DesktopSession["messages"][number], history: boolean) => {
			const ref = row.bodyRef!;
			let serialized = "";
			for (const [index, hash] of ref.chunks.entries()) {
				const part = await h.call<{ text: string }>("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index,
					hash,
					history,
				});
				serialized += part.text;
			}
			return JSON.parse(serialized) as { text: string };
		};
		const page = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const stale = page.messages.find(message => message.role === "assistant")!;
		expect((await read(stale, true)).text).toContain(secret);
		await expect(h.call("auth.setKey", { provider: "unknown-provider", key: secret })).rejects.toThrow();
		const live = h.frames.findLast(frame => frame.type === "session" && frame.session.id === h.source.id);
		if (live?.type !== "session") throw new Error("Missing refreshed live session frame");
		const refreshedLive = live.session.messages.find(message => message.role === "assistant")!;
		expect(refreshedLive.bodyRef?.secretEpoch).toBeGreaterThan(stale.bodyRef!.secretEpoch);
		const liveText = (await read(refreshedLive, false)).text;
		expect(liveText).toContain("[redacted]");
		expect(liveText).not.toContain(secret);
		await expect(read(stale, true)).rejects.toThrow("answer has changed");
		const refreshedPage = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const refreshedHistory = refreshedPage.messages.find(message => message.role === "assistant")!;
		expect(refreshedHistory.bodyRef?.secretEpoch).toBe(refreshedLive.bodyRef?.secretEpoch);
		expect((await read(refreshedHistory, true)).text).toContain("[redacted]");
		// Retrying the expired reference does not silently switch to the refreshed page.
		await expect(read(stale, true)).rejects.toThrow("answer has changed");
	});

	test("history page references follow the issuing owner across Release and take-back", async () => {
		const text = `소유권\n${"긴 답변 ".repeat(15_000)}`;
		const h = await launch({ assistant: { stopReason: "stop", content: [{ type: "text", text }] } });
		const read = async (row: DesktopSession["messages"][number]) => {
			const ref = row.bodyRef!;
			let serialized = "";
			for (const [index, hash] of ref.chunks.entries()) {
				const part = await h.call<{ text: string }>("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index,
					hash,
					history: true,
				});
				serialized += part.text;
			}
			return JSON.parse(serialized) as { text: string };
		};
		const livePage = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const liveAnswer = livePage.messages.find(message => message.role === "assistant")!;
		expect((await read(liveAnswer)).text).toContain("소유권");
		const released = await h.call<{ released: boolean }>("session.release", { sessionId: h.source.id });
		expect(released.released).toBe(true);
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		const readOnlyPage = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const readOnlyAnswer = readOnlyPage.messages.find(message => message.role === "assistant")!;
		expect((await read(readOnlyAnswer)).text).toContain("소유권");
		// Re-issuing the same page from the new view must not revive the previous view's reference.
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		// Selecting while the user's explicit Release stands joins it, stays released and attaches no writer.
		const stillReleased = await h.call<DesktopSession>("session.select", { sessionId: h.source.id });
		expect(stillReleased.connection).toEqual({ state: "released" });
		expect(stillReleased.writerId).toBeUndefined();
		expect(h.sessions).toHaveLength(1);
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		expect((await read(readOnlyAnswer)).text).toContain("소유권");
		await h.call("session.continue", { sessionId: h.source.id });
		await expect(read(readOnlyAnswer)).rejects.toThrow("answer has changed");
		const liveAgain = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const liveAgainAnswer = liveAgain.messages.find(message => message.role === "assistant")!;
		await expect(read(readOnlyAnswer)).rejects.toThrow("answer has changed");
		expect((await read(liveAgainAnswer)).text).toContain("소유권");
	});

	test("discarded history owners are not rebound to a replacement reading another page", async () => {
		const text = `소유권\n${"긴 답변 ".repeat(15_000)}`;
		const h = await launch({ assistant: { stopReason: "stop", content: [{ type: "text", text }] } });
		const read = async (row: DesktopSession["messages"][number]) => {
			const ref = row.bodyRef!;
			let serialized = "";
			for (const [index, hash] of ref.chunks.entries()) {
				const part = await h.call<{ text: string }>("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index,
					hash,
					history: true,
				});
				serialized += part.text;
			}
			return JSON.parse(serialized) as { text: string };
		};
		const livePage = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const liveAnswer = livePage.messages.find(message => message.role === "assistant")!;
		expect((await read(liveAnswer)).text).toContain("소유권");
		await h.call("session.release", { sessionId: h.source.id });
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		// The replacement owner reads a different page, which must not revive the discarded ref.
		const readOnlyOther = await h.call<DesktopHistory>("history.get", {
			sessionId: h.source.id,
			offset: 0,
			limit: 1,
		});
		expect(readOnlyOther.messages).toHaveLength(1);
		expect(readOnlyOther.messages[0]?.bodyRef).toBeUndefined();
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		const readOnlyPage = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const readOnlyAnswer = readOnlyPage.messages.find(message => message.role === "assistant")!;
		expect((await read(readOnlyAnswer)).text).toContain("소유권");
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		const stillReleased = await h.call<DesktopSession>("session.select", { sessionId: h.source.id });
		expect(stillReleased.connection).toEqual({ state: "released" });
		expect(stillReleased.writerId).toBeUndefined();
		expect(h.sessions).toHaveLength(1);
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		expect((await read(readOnlyAnswer)).text).toContain("소유권");
		await h.call("session.continue", { sessionId: h.source.id });
		await expect(read(readOnlyAnswer)).rejects.toThrow("answer has changed");
		const liveOther = await h.call<DesktopHistory>("history.get", {
			sessionId: h.source.id,
			offset: 0,
			limit: 1,
		});
		expect(liveOther.messages).toHaveLength(1);
		await expect(read(readOnlyAnswer)).rejects.toThrow("answer has changed");
		const liveAgain = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const liveAgainAnswer = liveAgain.messages.find(message => message.role === "assistant")!;
		await expect(read(readOnlyAnswer)).rejects.toThrow("answer has changed");
		expect((await read(liveAgainAnswer)).text).toContain("소유권");
	});

	test("reuses chunks within one issuance and separates identical content in a new issuance", () => {
		const base = "a".repeat(150_000);
		const first = new AssistantBodies("s", 1);
		const initial = first.project({ id: "m", role: "assistant", text: base }).bodyRef!;
		const extended = first.project({ id: "m", role: "assistant", text: `${base}tail` }).bodyRef!;
		expect(extended.chunks.slice(0, 2)).toEqual(initial.chunks.slice(0, 2));
		const reissued = new AssistantBodies("s", 1).project({ id: "m", role: "assistant", text: base }).bodyRef!;
		expect(reissued.chunks).not.toEqual(initial.chunks);
	});

	test("normal body references are bound to the issuing view across Release and take-back", async () => {
		const text = `소유권\n${"긴 답변 ".repeat(15_000)}`;
		const h = await launch({ assistant: { stopReason: "stop", content: [{ type: "text", text }] } });
		const read = async (row: DesktopSession["messages"][number]) => {
			const ref = row.bodyRef!;
			let serialized = "";
			for (const [index, hash] of ref.chunks.entries()) {
				const part = await h.call<{ text: string }>("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index,
					hash,
				});
				serialized += part.text;
			}
			return JSON.parse(serialized) as { text: string };
		};
		const liveAnswer = h.source.messages.find(message => message.role === "assistant")!;
		expect(liveAnswer.bodyRef).toBeDefined();
		expect((await read(liveAnswer)).text).toContain("긴 답변");
		const released = await h.call<{ released: boolean; session: DesktopSession }>("session.release", {
			sessionId: h.source.id,
		});
		expect(released.released).toBe(true);
		const readOnlyAnswer = released.session.messages.find(message => message.role === "assistant")!;
		expect(readOnlyAnswer.bodyRef).toBeDefined();
		expect(readOnlyAnswer.bodyRef!.chunks).not.toEqual(liveAnswer.bodyRef!.chunks);
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		expect((await read(readOnlyAnswer)).text).toContain("긴 답변");
		const stillReleased = await h.call<DesktopSession>("session.select", { sessionId: h.source.id });
		expect(stillReleased.connection).toEqual({ state: "released" });
		expect(stillReleased.writerId).toBeUndefined();
		expect(h.sessions).toHaveLength(1);
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		expect((await read(readOnlyAnswer)).text).toContain("긴 답변");
		const taken = await h.call<DesktopSession>("session.continue", { sessionId: h.source.id });
		const liveAgainAnswer = taken.messages.find(message => message.role === "assistant")!;
		expect(liveAgainAnswer.bodyRef!.chunks).not.toEqual(readOnlyAnswer.bodyRef!.chunks);
		await expect(read(readOnlyAnswer)).rejects.toThrow("answer has changed");
		await expect(read(liveAnswer)).rejects.toThrow("answer has changed");
		expect((await read(liveAgainAnswer)).text).toContain("긴 답변");
	});

	test("registers stored credentials together before publishing one redacted generation", async () => {
		const access = "oauth-access-value-0123456789";
		const refresh = "oauth-refresh-value-0123456789";
		const disposable = "sk-disposable-minimax-0123456789";
		const h = await launch({
			assistant: { stopReason: "stop", content: [{ type: "text", text: `shown ${access} and ${refresh}` }] },
		});
		const initialEpoch = h.source.secretEpoch;
		if (typeof initialEpoch !== "number") throw new Error("Missing session secret epoch");
		expect(h.host.snapshot().sessions.find(item => item.id === h.source.id)?.secretEpoch).toBe(initialEpoch);
		await h.sdk.modelRegistry.authStorage.set("minimax-code", { type: "api_key", key: disposable });
		await h.sdk.modelRegistry.authStorage.set("google-antigravity", {
			type: "oauth",
			access,
			refresh,
			expires: Date.now() + 3_600_000,
			email: "batch@example.com",
		});
		const accounts = await h.call<Array<{ id: string }>>("auth.accounts.list", { provider: "minimax-code" });
		expect(accounts).toHaveLength(1);
		const epochBefore = h.host.snapshot().sessions.find(item => item.id === h.source.id)?.secretEpoch;
		if (typeof epochBefore !== "number") throw new Error("Missing session secret epoch");
		const before = h.frames.length;
		await h.call("auth.accounts.remove", { provider: "minimax-code", accountId: accounts[0]!.id });
		const emitted = h.frames.slice(before);
		expect(JSON.stringify(emitted)).not.toContain(access);
		expect(JSON.stringify(emitted)).not.toContain(refresh);
		expect(JSON.stringify(emitted)).not.toContain(disposable);
		const snapshotFrame = emitted.find(frame => frame.type === "snapshot");
		if (snapshotFrame?.type !== "snapshot") throw new Error("Missing refreshed snapshot frame");
		const snapshotEpoch = snapshotFrame.snapshot.sessions.find(item => item.id === h.source.id)?.secretEpoch;
		if (typeof snapshotEpoch !== "number") throw new Error("Missing snapshot secret epoch");
		expect(snapshotEpoch).toBeGreaterThan(epochBefore);
		expect(JSON.stringify(snapshotFrame)).toContain("[redacted]");
		const sessionFrame = emitted.find(frame => frame.type === "session" && frame.session.id === h.source.id);
		if (sessionFrame?.type !== "session") throw new Error("Missing refreshed session frame");
		expect(sessionFrame.session.secretEpoch).toBe(snapshotEpoch);
	});

	test("redacts an existing answer body while a stored sign-in waits on authorization status", async () => {
		const key = "sk-body-before-settlement-0123456789";
		const text = `shown ${key}\n${"긴 답변 ".repeat(15_000)}`;
		const fetchHook = hookFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== "https://api.minimax.io/v1/chat/completions")
				throw new Error(`Unexpected validation endpoint: ${url}`);
			expect(init?.method).toBe("POST");
			return Response.json({});
		});
		cleanups.push(async () => fetchHook[Symbol.dispose]());
		const h = await launch({ assistant: { stopReason: "stop", content: [{ type: "text", text }] } });
		const readBody = async (row: DesktopSession["messages"][number]) => {
			const ref = row.bodyRef!;
			let serialized = "";
			for (const [index, hash] of ref.chunks.entries()) {
				const part = await h.call<{ text: string }>("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index,
					hash,
				});
				serialized += part.text;
			}
			return JSON.parse(serialized) as { text: string };
		};
		const original = h.source.messages.find(message => message.role === "assistant")!;
		expect(original.bodyRef).toBeDefined();
		const initialEpoch = original.bodyRef!.secretEpoch;
		expect((await readBody(original)).text).toContain(key);

		const refreshProvider = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockResolvedValue(undefined);
		spies.push(refreshProvider);
		const realExecute = sdk.AuthorizationControls.prototype.execute;
		const statusGate = Promise.withResolvers<void>();
		releases.push(() => statusGate.resolve());
		let statusGated = false;
		const execute = vi.spyOn(sdk.AuthorizationControls.prototype, "execute").mockImplementation(async function (
			this: sdk.AuthorizationControls,
			operation,
			input,
		) {
			const result = await realExecute.call(this, operation, input);
			if (operation === "auth.status" && !statusGated) {
				statusGated = true;
				await statusGate.promise;
			}
			return result;
		});
		spies.push(execute);

		const flow = await h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" });
		let waiting: DesktopAuthState | undefined;
		for (let attempt = 0; attempt < 200; attempt++) {
			const state = await h.call<DesktopAuthState | null>("auth.state");
			if (state?.id === flow.id && state.status === "waiting") {
				waiting = state;
				break;
			}
			await Bun.sleep(5);
		}
		const prompt = waiting?.prompt;
		if (!prompt) throw new Error("Expected a sign-in prompt");
		const before = h.frames.length;
		const answered = await h.call<DesktopAuthState>("auth.answer", {
			flowId: flow.id,
			promptId: prompt.id,
			value: key,
		});
		expect(answered).toMatchObject({ id: flow.id, status: "authorizing" });

		let refreshed: DesktopSession | undefined;
		for (let attempt = 0; attempt < 400; attempt++) {
			const frame = h.frames
				.slice(before)
				.findLast(frame => frame.type === "session" && frame.session.id === h.source.id);
			const epoch = frame?.type === "session" ? frame.session.secretEpoch : undefined;
			if (statusGated && typeof epoch === "number" && epoch > initialEpoch && frame?.type === "session") {
				refreshed = frame.session;
				break;
			}
			await Bun.sleep(5);
		}
		if (!refreshed) throw new Error("Existing answer body was not redacted while status settlement waited");
		expect(h.sdk.modelRegistry.authStorage.get("minimax-code")).toMatchObject({ type: "api_key", key });
		const latestAuth = h.frames
			.slice(before)
			.flatMap(frame => (frame.type === "auth" ? [frame.auth.status] : []))
			.at(-1);
		expect(latestAuth).toBe("authorizing");
		expect(JSON.stringify(h.frames.slice(before))).not.toContain(key);
		const refreshedAnswer = refreshed.messages.find(message => message.role === "assistant")!;
		expect(refreshedAnswer.bodyRef).toBeDefined();
		expect(refreshedAnswer.bodyRef!.secretEpoch).toBeGreaterThan(initialEpoch);
		const refreshedBody = await readBody(refreshedAnswer);
		expect(refreshedBody.text).toContain("[redacted]");
		expect(refreshedBody.text).not.toContain(key);
		await expect(readBody(original)).rejects.toThrow("answer has changed");
		const snapshot = h.frames.slice(before).findLast(frame => frame.type === "snapshot");
		if (snapshot?.type !== "snapshot") throw new Error("Missing redacted snapshot while waiting");
		expect(snapshot.snapshot.sessions.find(item => item.id === h.source.id)?.secretEpoch).toBeGreaterThan(
			initialEpoch,
		);
		const snapshotAnswer = snapshot.snapshot.sessions
			.find(item => item.id === h.source.id)
			?.messages.find(message => message.id === original.id);
		if (!snapshotAnswer?.bodyRef) throw new Error("Missing refreshed snapshot body reference");
		expect(await readBody(snapshotAnswer)).toEqual(refreshedBody);

		statusGate.resolve();
		let complete: DesktopAuthState | undefined;
		for (let attempt = 0; attempt < 400; attempt++) {
			const frame = h.frames
				.slice(before)
				.findLast(frame => frame.type === "auth" && frame.auth.id === flow.id && frame.auth.status === "complete");
			if (frame?.type === "auth") {
				complete = frame.auth;
				break;
			}
			await Bun.sleep(5);
		}
		expect(complete).toEqual({ id: flow.id, provider: "minimax-code", status: "complete" });
	});

	test("answer copy excludes thinking-only, tool, partial, error and unknown terminal messages", async () => {
		const h = await launch();
		const manager = h.sdk.sessionManager;
		const base = h.sdk.messages.find(message => message.role === "assistant") as AssistantMessage;
		const variants: unknown[] = [
			{ ...base, content: [{ type: "thinking", thinking: "thinking only" }] },
			{ ...base, content: [{ type: "text", text: " \n " }] },
			{ ...base, stopReason: "toolUse" },
			{
				...base,
				content: [
					{ type: "text", text: "before tool" },
					{ type: "toolCall", id: "tool", name: "read", arguments: {} },
				],
			},
			{ ...base, stopReason: "aborted" },
			{ ...base, stopReason: "error", errorMessage: "provider failed" },
			{ ...base, errorMessage: "provider failed despite stop" },
			{ ...base, stopReason: undefined },
			{
				role: "toolResult",
				toolCallId: "tool",
				toolName: "read",
				content: [{ type: "text", text: "tool text" }],
				isError: false,
				timestamp: 10,
			},
		];
		const ids = variants.map(value => manager.appendMessage(value as AssistantMessage));
		h.sdk.agent.replaceMessages(manager.buildSessionContext().messages);
		const history = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		expect(
			history.messages
				.filter(message => message.role !== "user" && message.copy)
				.map(message => message.copy!.entryId),
		).toEqual([h.assistantId]);
		for (const entryId of ids)
			await expect(
				h.call("message.copyText", {
					sessionId: h.source.id,
					sessionGeneration: h.sdk.sessionLifecycle.generation,
					entryId,
				}),
			).rejects.toThrow("no longer available for copying");
	});

	test("answer copy requires canonical active-branch identity and current session ownership", async () => {
		const h = await launch();
		const sessionGeneration = h.sdk.sessionLifecycle.generation;
		const copy = (entryId: string, generation = sessionGeneration) =>
			h.call<{ text: string }>("message.copyText", {
				sessionId: h.source.id,
				sessionGeneration: generation,
				entryId,
			});
		const answer = h.source.messages.find(message => message.role === "assistant")!;
		await expect(copy(answer.id)).rejects.toThrow("active conversation branch");
		await expect(copy(h.assistantId, sessionGeneration + 1)).rejects.toThrow("Session changed");
		await expect(copy(h.assistantId, Number.NaN)).rejects.toThrow("Invalid sessionGeneration");
		const canonical = h.sdk.sessionManager.getEntry(h.assistantId);
		if (canonical?.type !== "message" || canonical.message.role !== "assistant")
			throw new Error("Missing canonical assistant");
		const inactiveId = h.sdk.sessionManager.appendMessage(canonical.message);
		h.sdk.sessionManager.branch(h.entryIds.at(-1)!);
		await expect(copy(inactiveId)).rejects.toThrow("active conversation branch");
		expect(await copy(h.assistantId)).toEqual({ text: "first response" });
		await h.call("project.close", { projectId: h.source.projectId });
		await expect(copy(h.assistantId)).rejects.toThrow("Workspace is closed");
		expect(h.sessions).toHaveLength(1);
	});

	test("answer copy fences SDK retirement while waiting for initialized ownership", async () => {
		const h = await launch();
		const reading = h.call("message.copyText", {
			sessionId: h.source.id,
			sessionGeneration: h.sdk.sessionLifecycle.generation,
			entryId: h.assistantId,
		});
		// handle() yields to initialization before dispatch. Retire the actual SDK owner
		// in that microtask gap, without substituting the host's initializer.
		h.sdk.dispose();
		await expect(reading).rejects.toThrow("Session changed");
		expect(h.sessions).toHaveLength(1);
	});

	test("prompt copy returns the exact persisted user text, not the bounded preview", async () => {
		const h = await launch();
		const manager = h.sdk.sessionManager;
		const long = `${"prompt line\n".repeat(1_000)}  trailing  `;
		const longId = manager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: long },
				{ type: "image", mimeType: "image/png", data: "QkJC" },
				{ type: "text", text: "after image" },
			],
			timestamp: 20,
		});
		const imageOnlyId = manager.appendMessage({
			role: "user",
			content: [{ type: "image", mimeType: "image/png", data: "QkJC" }],
			timestamp: 21,
		});
		h.sdk.agent.replaceMessages(manager.buildSessionContext().messages);
		const sessionGeneration = h.sdk.sessionLifecycle.generation;
		const session = h.host.snapshot().sessions.find(item => item.id === h.source.id)!;
		const prompts = session.messages.filter(message => message.role === "user");
		expect(prompts.map(message => message.copy?.entryId)).toEqual([...h.entryIds, longId, undefined]);
		expect(prompts.every(message => !message.copy || message.copy.sessionGeneration === sessionGeneration)).toBe(
			true,
		);
		expect(prompts.at(-2)!.truncated).toBe(true);
		const copy = (entryId: string) =>
			h.call<{ text: string }>("message.copyText", { sessionId: h.source.id, sessionGeneration, entryId });
		expect(await copy(h.entryIds[1]!)).toEqual({ text: "selected source\ntrailing spaces kept  " });
		expect(await copy(longId)).toEqual({ text: `${long}\nafter image` });
		await expect(copy(imageOnlyId)).rejects.toThrow("no longer available for copying");
	});

	test("answer copy redacts the whole text once without emitting thinking or credentials", async () => {
		const secret = "copy-secret\nacross-blocks";
		const h = await launch({
			assistant: {
				content: [
					{ type: "text", text: "before copy-secret" },
					{ type: "thinking", thinking: "excluded reasoning" },
					{ type: "text", text: "across-blocks and redacted after" },
				],
			},
		});
		// A second boundary redaction would corrupt the replacement into [[redacted]].
		await expect(h.call("auth.setKey", { provider: "unknown-provider", key: "redacted" })).rejects.toThrow();
		await expect(h.call("auth.setKey", { provider: "unknown-provider", key: secret })).rejects.toThrow();
		const result = await h.call<{ text: string }>("message.copyText", {
			sessionId: h.source.id,
			sessionGeneration: h.sdk.sessionLifecycle.generation,
			entryId: h.assistantId,
		});
		expect(result).toEqual({ text: "before [redacted] and [redacted] after" });
		const response = h.frames.findLast(frame => frame.type === "response" && frame.ok);
		expect(JSON.stringify(response)).not.toContain(secret);
		expect(JSON.stringify(response)).not.toContain("excluded reasoning");
	});

	test("masks explicitly supplied short credentials but leaves keyless placeholder values alone", async () => {
		const shortKey = "abc123";
		const h = await launch({
			assistant: {
				content: [{ type: "text", text: `key ${shortKey} and placeholder none` }],
			},
		});
		await expect(h.call("auth.setKey", { provider: "unknown-provider", key: shortKey })).rejects.toThrow();
		const result = await h.call<{ text: string }>("message.copyText", {
			sessionId: h.source.id,
			sessionGeneration: h.sdk.sessionLifecycle.generation,
			entryId: h.assistantId,
		});
		expect(result).toEqual({ text: "key [redacted] and placeholder none" });
	});

	test("answer copy enforces the exact serialized success frame including id and newline", async () => {
		const id = 'copy-boundary-한글-"';
		const emptyFrame = { type: "response", id, ok: true, result: { text: "" } };
		const available = MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify(emptyFrame), "utf8") - 1;
		// Newlines need two JSON bytes each, although their raw UTF-8 text uses one.
		const text = `${"\n".repeat(10)}${"x".repeat(available - 20)}`;
		const h = await launch({ assistant: { content: [{ type: "text", text }] } });
		const params = {
			sessionId: h.source.id,
			sessionGeneration: h.sdk.sessionLifecycle.generation,
			entryId: h.assistantId,
		};
		await h.host.handle({ id, method: "message.copyText", params });
		const accepted = h.frames.find(frame => frame.type === "response" && frame.id === id);
		if (accepted?.type !== "response" || !accepted.ok) throw new Error("Expected exact-boundary success");
		expect(accepted.result).toEqual({ text });
		expect(encode(accepted).byteLength).toBe(MAX_FRAME_BYTES);
		const oversizedId = `${id}x`;
		await h.host.handle({ id: oversizedId, method: "message.copyText", params });
		const rejected = h.frames.find(frame => frame.type === "response" && frame.id === oversizedId);
		expect(rejected).toEqual({
			type: "response",
			id: oversizedId,
			ok: false,
			error: "The complete message exceeds the desktop copy frame limit (8 MiB).",
		});
	});

	test("redacts thinking and withholds secret-bearing previews across DTOs and emitted frames", async () => {
		const h = await launch();
		// At least 8 characters: shorter values are placeholders the Host never masks.
		await expect(h.call("auth.setKey", { provider: "unknown-provider", key: "QUFBQUFB" })).rejects.toThrow();
		const existing = h.sdk.messages.find(message => message.role === "assistant") as AssistantMessage;
		h.sdk.agent.state.messages.push({
			...existing,
			content: [
				{ type: "thinking", thinking: "secret QUFBQUFB", thinkingSignature: "signature-secret" },
				{ type: "image", mimeType: "image/png", data: "QUFBQUFB" },
				{ type: "image", mimeType: "image/png", data: "QkJC" },
			],
		} as unknown as AssistantMessage);
		const snapshot = h.host.snapshot();
		const history = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		for (const message of [
			snapshot.sessions.find(session => session.id === h.source.id)!.messages.at(-1)!,
			history.messages.at(-1)!,
		]) {
			expect(message.blocks).toEqual([
				{ type: "thinking", text: "secret [redacted]" },
				{ type: "image-unavailable", reason: "Image preview is unavailable for security reasons." },
				{ type: "image", mimeType: "image/png", data: "QkJC" },
			]);
			expect(JSON.stringify(message)).not.toContain("signature-secret");
		}
		const frame = h.frames.findLast(
			frame =>
				frame.type === "response" &&
				frame.ok &&
				!!frame.result &&
				typeof frame.result === "object" &&
				"messages" in frame.result,
		);
		expect(frame).toBeDefined();
		expect(JSON.stringify(frame)).not.toContain("QUFBQUFB");
		expect(JSON.stringify(frame)).toContain("QkJC");
		await h.call("bootstrap");
		const snapshotFrame = h.frames.findLast(frame => frame.type === "snapshot");
		expect(snapshotFrame).toBeDefined();
		expect(JSON.stringify(snapshotFrame)).not.toContain("QUFBQUFB");
		expect(JSON.stringify(snapshotFrame)).toContain("QkJC");
	});

	test("redacts config credentials and structured API-key tokens from every credential source", async () => {
		const configSecret = "sk-config-override-0123456789";
		const structuredToken = "sk-structured-token-0123456789";
		const structured = JSON.stringify({ token: structuredToken, kind: "fixture" });
		const h = await launch({
			assistant: { content: [{ type: "text", text: `config ${configSecret} structured ${structuredToken}` }] },
		});
		const auth = h.sdk.modelRegistry.authStorage;
		auth.setConfigApiKey("fixture", configSecret);
		await auth.set("fixture-structured", { type: "api_key", key: structured });
		const history = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		for (const shown of [JSON.stringify(h.host.snapshot()), JSON.stringify(history)]) {
			expect(shown).not.toContain(configSecret);
			expect(shown).not.toContain(structuredToken);
			expect(shown).toContain("[redacted]");
		}
	});

	test("redacts credentials split by unicode format controls and strips the concealment characters", async () => {
		const secret = "sk-format-obfuscated-0123456789";
		const obfuscated = `${secret.slice(0, 4)}\u200e${secret.slice(4, 10)}\u200d${secret.slice(10)}`;
		const h = await launch({
			assistant: { content: [{ type: "text", text: `value ${obfuscated} end` }] },
			profileFailureSecret: secret,
		});
		const history = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		for (const shown of [JSON.stringify(h.host.snapshot()), JSON.stringify(history), JSON.stringify(h.frames)]) {
			expect(shown).not.toContain(secret);
			expect(shown).not.toContain("\u200e");
			expect(shown).not.toContain("\u200d");
			expect(shown).toContain("value [redacted] end");
		}
	});

	test("learns a refreshed OAuth access token before projecting provider output", async () => {
		const oldAccess = "oauth-old-access-0123456789";
		const newAccess = "oauth-refreshed-access-0123456789";
		const h = await launch({ assistant: { content: [{ type: "text", text: `token ${newAccess}` }] } });
		const auth = h.sdk.modelRegistry.authStorage;
		await auth.set("minimax-code", {
			type: "oauth",
			access: oldAccess,
			refresh: "oauth-refresh-old-0123456789",
			expires: Date.now() - 1_000,
		});
		// An ordinary refresh replaces the stored access token outside any desktop command.
		await auth.set("minimax-code", {
			type: "oauth",
			access: newAccess,
			refresh: "oauth-refresh-new-0123456789",
			expires: Date.now() + 3_600_000,
		});
		const history = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		for (const shown of [JSON.stringify(h.host.snapshot()), JSON.stringify(history)]) {
			expect(shown).not.toContain(newAccess);
			expect(shown).toContain("[redacted]");
		}
	});

	test("redacts default profile candidate failure notices in direct snapshots", async () => {
		const secret = "profile-credential-unique";
		const h = await launch({ profileFailureSecret: secret });
		const snapshot = h.host.snapshot();
		const notice = snapshot.sessions
			.find(session => session.id === h.source.id)!
			.messages.find(message => message.id.startsWith("profile:"));
		expect(notice?.text).toContain("[redacted]");
		expect(notice?.text).not.toContain(secret);
		expect(JSON.stringify(h.frames)).not.toContain(secret);
	});

	test.each([0, 1, 2])("branches before persisted user entry %s without rotating the source", async index => {
		const h = await launch();
		const sourceIdentity = h.sdk.sessionId;
		const sourceGeneration = h.sdk.sessionLifecycle.generation;
		const history = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const users = history.messages.filter(message => message.role === "user");
		expect(users.map(message => message.entryId)).toEqual(h.entryIds);
		expect(users[index]?.id).not.toBe(h.entryIds[index]);
		expect(history.messages.find(message => message.role === "assistant")?.entryId).toBeUndefined();
		expect(projectMessages([{ role: "user", content: "synthetic", timestamp: 1 }])[0]?.entryId).toBeUndefined();
		const fork = await h.call<DesktopForkResult>("session.fork", {
			sessionId: h.source.id,
			entryId: users[index]!.entryId,
		});
		if (fork.cancelled) throw new Error("Unexpected cancellation");
		expect(fork.selectedText).toBe(h.texts[index]!);
		expect(fork.session.id).not.toBe(h.source.id);
		const child = h.sessions[1]!.session;
		expect(child).not.toBe(h.sdk);
		expect(child.sessionId).not.toBe(sourceIdentity);
		expect(child.sessionFile).not.toBe(h.sourceFile);
		expect(child.sessionLifecycle.generation).toBeGreaterThan(0);
		expect(h.sdk.sessionId).toBe(sourceIdentity);
		expect(h.sdk.sessionFile).toBe(h.sourceFile);
		expect(h.sdk.sessionLifecycle.generation).toBe(sourceGeneration);
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		const copied = await h.call<DesktopHistory>("history.get", { sessionId: fork.session.id });
		const expected = history.messages.slice(
			0,
			history.messages.findIndex(message => message.entryId === h.entryIds[index]),
		);
		expect(copied.messages.map(message => [message.role, message.text])).toEqual(
			expected.map(message => [message.role, message.text]),
		);
		expect(copied.messages.some(message => message.entryId === h.entryIds[index])).toBe(false);
		const header: { parentSession: string } = JSON.parse((await Bun.file(child.sessionFile!).text()).split("\n")[0]!);
		expect(header.parentSession).not.toBe(h.sourceFile);
		expect(await Bun.file(header.parentSession).exists()).toBe(true);
		expect(await h.transcriptFiles()).toHaveLength(3);
		const snapshot = await h.call<DesktopSnapshot>("bootstrap");
		expect(snapshot.sessions.map(session => session.id).sort()).toEqual([h.source.id, fork.session.id].sort());
		expect(h.uiBindings).toEqual([sourceIdentity, child.sessionId]);
		const selected = await h.call<DesktopSession>("session.select", { sessionId: h.source.id });
		// The fixture model is missing from the registry on resume. Its warning is display-only.
		const warningId = `model:${h.source.id}`;
		expect(selected.messages.filter(message => message.id === warningId)).toEqual([
			{
				id: warningId,
				role: "system",
				isError: true,
				text: "Saved model fixture/fixture is no longer registered. Select a model with /model before sending a message.",
			},
		]);
		expect(selected.messages.filter(message => message.id !== warningId)).toEqual(history.messages);
	});

	test("successful fork does not run a fallible source finalizer after committing the child", async () => {
		const h = await launch();
		const flush = h.sdk.sessionManager.flush.bind(h.sdk.sessionManager);
		let sourceFlushes = 0;
		const sourceFlush = vi.spyOn(h.sdk.sessionManager, "flush").mockImplementation(async () => {
			if (++sourceFlushes > 1) throw new Error("unexpected post-commit source flush");
			await flush();
		});
		spies.push(sourceFlush);
		try {
			const fork = await h.call<DesktopForkResult>("session.fork", {
				sessionId: h.source.id,
				entryId: h.entryIds[1],
			});
			if (fork.cancelled) throw new Error("Unexpected cancellation");
			expect(fork.selectedText).toBe(h.texts[1]!);
			expect(sourceFlushes).toBe(1);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id).sort()).toEqual(
				[h.source.id, fork.session.id].sort(),
			);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		} finally {
			sourceFlush.mockRestore();
		}
	});

	test("explicit whole-copy fork returns the same DTO without calling branch", async () => {
		const h = await launch({
			configureCandidate: result => {
				spies.push(vi.spyOn(result.session, "branch"));
			},
		});
		const fork = await h.call<DesktopForkResult>("session.fork", { sessionId: h.source.id });
		if (fork.cancelled) throw new Error("Unexpected cancellation");
		expect(fork.selectedText).toBe("");
		expect(h.sessions[1]!.session.branch).not.toHaveBeenCalled();
		expect(fork.session.messages.map(message => message.text)).toEqual(
			h.source.messages.map(message => message.text),
		);
		expect(await h.transcriptFiles()).toHaveLength(2);
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
	});

	test("rejects display, malformed, unknown and non-user IDs before constructing any candidate", async () => {
		const h = await launch();
		const files = await h.transcriptFiles();
		for (const entryId of [null, "", "0:1", "unknown", h.assistantId, 123]) {
			await expect(h.call("session.fork", { sessionId: h.source.id, entryId })).rejects.toThrow();
			expect(h.sessions).toHaveLength(1);
			expect(await h.transcriptFiles()).toEqual(files);
		}
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
	});

	test.each([true, false])("applies a default profile only on the published fork (cancel=%s)", async cancel => {
		const activations: string[] = [];
		let privateId = "";
		const h = await launch({
			beforeBranch: async () => ({ cancel }),
			configureCandidate: (result, { registry }) => {
				privateId = result.session.sessionId;
				const profile = { name: "fork-default", source: "user" as const, requiredProviders: [], modelMapping: {} };
				spies.push(vi.spyOn(registry, "getModelProfiles").mockReturnValue(new Map([[profile.name, profile]])));
				result.session.settings.set("modelProfile.default", profile.name);
				const activate = result.session.setDefaultModelProfileForControl.bind(result.session);
				spies.push(
					vi.spyOn(result.session, "setDefaultModelProfileForControl").mockImplementation((name, options) => {
						activations.push(result.session.sessionId);
						return activate(name, options);
					}),
				);
			},
		});
		const before = await h.transcriptFiles();
		const result = await h.call<DesktopForkResult>("session.fork", {
			sessionId: h.source.id,
			entryId: h.entryIds[0],
		});
		expect(result.cancelled).toBe(cancel);
		expect(activations).not.toContain(privateId);
		expect(activations).toEqual(cancel ? [] : [h.sessions[1]!.session.sessionId]);
		if (cancel) expect(await h.transcriptFiles()).toEqual(before);
	});

	test("hook cancellation publishes nothing and awaits private-candidate disposal", async () => {
		const entered = Promise.withResolvers<void>();
		const releaseBranch = heldRelease();
		const disposing = Promise.withResolvers<void>();
		const releaseDisposal = heldRelease();
		const h = await launch({
			beforeBranch: async () => {
				entered.resolve();
				await releaseBranch.promise;
				return { cancel: true };
			},
			configureCandidate: result => {
				result.session.registerToolSessionCleanup(async () => {
					disposing.resolve();
					await releaseDisposal.promise;
				});
			},
		});
		const files = await h.transcriptFiles();
		let settled = false;
		const pending = h
			.call<DesktopForkResult>("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] })
			.finally(() => {
				settled = true;
			});
		void pending.catch(() => {});
		try {
			await bounded(entered.promise, "branch hook entry");
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([
				h.source.id,
			]);
			expect(h.uiBindings).toHaveLength(1);
			await expect(h.call("prompt", { sessionId: h.source.id, text: "must not queue" })).rejects.toThrow(
				"session change",
			);
			releaseBranch.resolve();
			await bounded(disposing.promise, "candidate disposal entry");
			expect(settled).toBe(false);
			releaseDisposal.resolve();
			expect(await pending).toEqual({ cancelled: true });
			expect(await h.transcriptFiles()).toEqual(files);
			const catalog: SavedCatalog = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
			expect(catalog.released).toBeUndefined();
			expect(h.sessions[1]!.session.sessionLifecycle.disposed).toBe(true);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
			expect(h.frames.some(frame => frame.type === "session" && frame.session.id !== h.source.id)).toBe(false);
		} finally {
			releaseBranch.resolve();
			releaseDisposal.resolve();
			await pending;
		}
	});

	test.each(["same id", "different id"] as const)("cancelled fork preserves a replacement with %s", async identity => {
		let file = "";
		let replacement = "";
		const h = await launch({
			beforeBranch: async () => ({ cancel: true }),
			configureCandidate: result => {
				result.session.registerToolSessionCleanup(async () => {
					file = result.session.sessionFile!;
					const original = await Bun.file(file).text();
					replacement =
						identity === "same id" ? original : original.replace(result.session.sessionId, "other-session");
					await Bun.write(`${file}.replacement`, replacement);
					await fs.rename(`${file}.replacement`, file);
				});
			},
		});
		await expect(h.call("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] })).rejects.toThrow(
			identity === "same id"
				? "Fork transcript changed before cleanup"
				: "Transcript header id does not match authorization",
		);
		expect(replacement.length).toBeGreaterThan(0);
		expect(await Bun.file(file).text()).toBe(replacement);
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
	});

	test("rejects publication if the source SDK identity changes while a candidate hook awaits", async () => {
		const entered = Promise.withResolvers<void>();
		const release = heldRelease();
		const h = await launch({
			beforeBranch: async () => {
				entered.resolve();
				await release.promise;
				return {};
			},
		});
		const pending = h.start("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] });
		let identityChange: Promise<boolean> | undefined;
		try {
			await bounded(entered.promise, "branch hook entry");
			const previousIdentity = h.sdk.sessionId;
			identityChange = h.track(h.sdk.newSession());
			expect(await bounded(identityChange, "source identity change")).toBe(true);
			expect(h.sdk.sessionId).not.toBe(previousIdentity);
			release.resolve();
			await expect(pending.result()).rejects.toThrow("Source session changed while forking");
			expect(h.sessions[1]!.session.sessionLifecycle.disposed).toBe(true);
			expect(await Bun.file(h.sessions[1]!.session.sessionFile!).exists()).toBe(false);
			expect(h.uiBindings).toEqual([previousIdentity, h.sdk.sessionId]);
			expect(h.uiBindings).not.toContain(h.sessions[1]!.session.sessionId);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([
				h.source.id,
			]);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		} finally {
			release.resolve();
			await bounded(
				Promise.allSettled([pending.handling, ...(identityChange ? [identityChange] : [])]),
				"identity race completion",
			);
		}
	});

	test("uncertain candidate disposal reports failure and retains its owned transcript", async () => {
		let restoreDisposal: (() => void) | undefined;
		const h = await launch({
			beforeBranch: async () => ({ cancel: true }),
			configureCandidate: (result, owned) => {
				spies.push(vi.spyOn(owned.registry, "dispose"), vi.spyOn(owned.settings, "close"));
				const unavailable = new Error("disposal unavailable");
				const disposal = vi.spyOn(result.session, "dispose").mockRejectedValue(unavailable);
				const completion = vi.spyOn(result.session, "awaitDisposeCompletion").mockRejectedValue(unavailable);
				restoreDisposal = () => {
					disposal.mockRestore();
					completion.mockRestore();
				};
				spies.push(disposal, completion);
				releases.push(restoreDisposal);
			},
		});
		try {
			await expect(h.call("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] })).rejects.toThrow(
				"Session fork and owned cleanup failed",
			);
			expect(await Bun.file(h.sessions[1]!.session.sessionFile!).exists()).toBe(true);
			expect(h.uiBindings).toHaveLength(1);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([
				h.source.id,
			]);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
			expect(h.dependencies[1]!.registry.dispose).not.toHaveBeenCalled();
			expect(h.dependencies[1]!.settings.close).not.toHaveBeenCalled();
		} finally {
			restoreDisposal?.();
		}
		await h.close();
		expect(h.dependencies[1]!.registry.dispose).toHaveBeenCalledTimes(1);
		expect(h.dependencies[1]!.settings.close).toHaveBeenCalledTimes(1);
	});

	test.each([
		"unpublished",
		"rolled-back publication",
		"failed session load",
	] as const)("%s retains dependencies and shutdown ownership past the SDK disposal deadline", async ownership => {
		const disposing = Promise.withResolvers<void>();
		const closingStarted = Promise.withResolvers<void>();
		const release = heldRelease();
		const ownedFiles = new Set<string>();
		const h = await launch({
			beforeBranch: ownership === "unpublished" ? async () => ({ cancel: true }) : undefined,
			configureCandidate: (result, owned) => {
				ownedFiles.add(result.session.sessionFile!);
				result.session.subscribeSessionIdentityChanges(() => {
					ownedFiles.add(result.session.sessionFile!);
				});
				spies.push(vi.spyOn(owned.registry, "dispose"), vi.spyOn(owned.settings, "close"));
				result.session.setDisposeTimeoutForTests(10);
				result.session.registerToolSessionCleanup(async () => {
					disposing.resolve();
					await release.promise;
				});
				const dispose = result.session.dispose.bind(result.session);
				let calls = 0;
				spies.push(
					vi.spyOn(result.session, "dispose").mockImplementation(() => {
						if (++calls === (ownership === "unpublished" ? 3 : 2)) closingStarted.resolve();
						return dispose();
					}),
				);
				if (ownership !== "unpublished") {
					spies.push(
						vi.spyOn(result, "setToolUIContext").mockImplementation(() => {
							throw new Error("UI binding failed");
						}),
					);
				}
			},
		});
		const pending =
			ownership === "failed session load"
				? h.call("session.create", { projectId: h.source.projectId })
				: h.call("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] });
		const outcome = pending.then(
			value => ({ value, error: undefined }),
			error => ({ value: undefined, error }),
		);
		let close: Promise<void> | undefined;
		try {
			await bounded(disposing.promise, "candidate disposal entry");
			expect(String((await outcome).error)).toContain(
				ownership === "failed session load"
					? "Session publication and owned cleanup failed"
					: "Session fork and owned cleanup failed",
			);
			expect(h.dependencies[1]!.registry.dispose).not.toHaveBeenCalled();
			expect(h.dependencies[1]!.settings.close).not.toHaveBeenCalled();
			for (const file of ownedFiles) expect(await Bun.file(file).exists()).toBe(true);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([
				h.source.id,
			]);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
			let settled = false;
			close = h.close().finally(() => {
				settled = true;
			});
			const closed = close.then(
				() => undefined,
				error => error,
			);
			await bounded(closingStarted.promise, "shutdown disposal entry");
			expect(settled).toBe(false);
			expect(h.dependencies[1]!.registry.dispose).not.toHaveBeenCalled();
			expect(h.dependencies[1]!.settings.close).not.toHaveBeenCalled();
			release.resolve();
			expect(String(await closed)).toContain("Desktop shutdown failed");
			await bounded(h.sessions[1]!.session.awaitDisposeCompletion(), "candidate actual disposal");
			expect(h.dependencies[1]!.registry.dispose).toHaveBeenCalledTimes(1);
			expect(h.dependencies[1]!.settings.close).toHaveBeenCalledTimes(1);
			for (const file of ownedFiles) expect(await Bun.file(file).exists()).toBe(true);
		} finally {
			release.resolve();
			await bounded(Promise.allSettled([pending, ...(close ? [close] : [])]), "held disposal request completion");
			await bounded(h.sessions[1]!.session.awaitDisposeCompletion(), "candidate actual disposal");
		}
	});

	test.each([
		"failed session load",
		"rolled-back fork",
	] as const)("%s keeps teardown view suppression when retained cleanup retries", async ownership => {
		let restoreDisposal: (() => void) | undefined;
		const h = await launch({
			configureCandidate: (result, owned) => {
				spies.push(vi.spyOn(owned.registry, "dispose"), vi.spyOn(owned.settings, "close"));
				spies.push(
					vi.spyOn(result, "setToolUIContext").mockImplementation(() => {
						throw new Error("UI binding failed");
					}),
				);
				const unavailable = new Error("disposal unavailable");
				const disposal = vi.spyOn(result.session, "dispose").mockRejectedValue(unavailable);
				const completion = vi.spyOn(result.session, "awaitDisposeCompletion").mockRejectedValue(unavailable);
				restoreDisposal = () => {
					disposal.mockRestore();
					completion.mockRestore();
				};
				spies.push(disposal, completion);
				releases.push(restoreDisposal);
			},
		});
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const rename = fs.rename;
		let catalogWrites = 0;
		spies.push(
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (String(to) === catalogPath) catalogWrites++;
				return rename(from, to);
			}),
		);
		try {
			await expect(
				ownership === "failed session load"
					? h.call("session.create", { projectId: h.source.projectId })
					: h.call("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] }),
			).rejects.toThrow(
				ownership === "failed session load"
					? "Session publication and owned cleanup failed"
					: "Session fork and owned cleanup failed",
			);
		} finally {
			restoreDisposal?.();
		}
		// The provisional exclusion precedes SDK publication. The verified path, child row,
		// and rollback each require a separate durable write before the cleanup retry.
		const compensationWrites = ownership === "failed session load" ? 1 : 4;
		expect(catalogWrites).toBe(compensationWrites);
		const candidate = h.sessions[1]!.session;
		expect(candidate.sessionLifecycle.disposed).toBe(false);
		expect(h.dependencies[1]!.registry.dispose).not.toHaveBeenCalled();
		expect(h.dependencies[1]!.settings.close).not.toHaveBeenCalled();
		// Make the retained, still-live SDK owner observably capturable even for an
		// initially empty failed load. This public append never requests a model turn.
		await candidate.sendCustomMessage({
			customType: "retained-cleanup-view",
			content: "must not publish a teardown view on retry",
			display: false,
		});
		expect(captureSessionView(candidate).leafEntryId).not.toBeNull();
		await h.close();
		// Only the legitimate source owner saves its settled view during shutdown.
		expect(catalogWrites).toBe(compensationWrites + 1);
		expect(candidate.sessionLifecycle.disposed).toBe(true);
		expect(h.dependencies[1]!.registry.dispose).toHaveBeenCalledTimes(1);
		expect(h.dependencies[1]!.settings.close).toHaveBeenCalledTimes(1);
		const catalog: SavedCatalog = await Bun.file(catalogPath).json();
		expect(catalog.sessions.map(session => session.id)).toEqual([h.source.id]);
		if (ownership === "rolled-back fork") expect(catalog.released).toHaveLength(1);
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
	});

	test("failed durable catalog rollback preserves both fork identities referenced by the last saved catalog", async () => {
		const h = await launch({
			configureCandidate: result => {
				spies.push(
					vi.spyOn(result, "setToolUIContext").mockImplementation(() => {
						throw new Error("UI binding failed");
					}),
				);
			},
		});
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const rename = fs.rename;
		let childPublished = false;
		const save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath) {
				const next: SavedCatalog = await Bun.file(String(from)).json();
				if (childPublished && next.sessions.length === 1) throw new Error("catalog rollback failed");
				childPublished = next.sessions.length === 2;
			}
			return rename(from, to);
		});
		spies.push(save);
		try {
			await expect(h.call("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] })).rejects.toThrow(
				"Session fork and owned cleanup failed",
			);
			expect(childPublished).toBe(true);
			await bounded(h.sessions[1]!.session.awaitDisposeCompletion(), "candidate actual disposal");
			const catalog: { sessions: Array<{ id: string; file: string; scope?: string }> } =
				await Bun.file(catalogPath).json();
			expect(catalog.sessions).toHaveLength(2);
			const successor = catalog.sessions.find(session => session.id !== h.source.id)!;
			// The source conversation lives in the shared SDK store, so its fork does too.
			expect(successor.scope).toBe("managed");
			const successorFile = path.join(h.dataDir, "agent", "sessions", successor.file);
			expect(successorFile).toBe(h.sessions[1]!.session.sessionFile!);
			expect(await Bun.file(successorFile).exists()).toBe(true);
			const header: { parentSession: string } = JSON.parse((await Bun.file(successorFile).text()).split("\n")[0]!);
			expect(await Bun.file(header.parentSession).exists()).toBe(true);
			expect(await h.transcriptFiles()).toHaveLength(3);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([
				h.source.id,
			]);
		} finally {
			save.mockRestore();
		}
		await expect(h.close()).rejects.toThrow("Desktop shutdown failed");
	});

	test("successful catalog writes do not erase earlier persistence failures at shutdown", async () => {
		const h = await launch();
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const rename = fs.rename;
		const failures = [new Error("first catalog failure"), new Error("second catalog failure")];
		let catalogWrites = 0;
		const save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath) {
				const write = catalogWrites++;
				if (write === 0 || write === 2) throw failures[write / 2]!;
			}
			return rename(from, to);
		});
		spies.push(save);
		try {
			for (const failure of failures) {
				await expect(h.call("session.star", { sessionId: h.source.id, starred: true })).rejects.toThrow(
					failure.message,
				);
				await h.call("session.star", { sessionId: h.source.id, starred: false });
			}
			expect(catalogWrites).toBe(4);
			const catalog: { sessions: Array<{ id: string; starred: boolean }> } = await Bun.file(catalogPath).json();
			expect(catalog.sessions.find(session => session.id === h.source.id)?.starred).toBe(false);
		} finally {
			save.mockRestore();
		}
		await expect(h.close()).rejects.toEqual(
			new AggregateError(failures, "Desktop shutdown failed to clean up all SDK resources"),
		);
		expect(h.sdk.sessionLifecycle.disposed).toBe(true);
	});

	test("failed deletion catalog save preserves the transcript and supports restart recovery", async () => {
		const h = await launch();
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const before = await Bun.file(catalogPath).text();
		const rename = fs.rename;
		let catalogWrites = 0;
		const save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath) {
				catalogWrites++;
				throw new Error("deletion catalog save failed");
			}
			return rename(from, to);
		});
		spies.push(save);
		try {
			await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow(
				"deletion catalog save failed",
			);
			expect(catalogWrites).toBe(1);
			expect(h.sdk.sessionLifecycle.disposed).toBe(true);
			await bounded(h.sdk.awaitDisposeCompletion(), "deleted session actual disposal");
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
			expect(await Bun.file(catalogPath).text()).toBe(before);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([
				h.source.id,
			]);
		} finally {
			save.mockRestore();
		}
		await expect(h.close()).rejects.toThrow("Desktop shutdown failed");
		expect((await h.restart()).sessions.map(session => session.id)).toEqual([h.source.id]);
		const recovered = await h.call<DesktopSession>("session.select", { sessionId: h.source.id });
		expect(recovered.messages).toEqual(h.source.messages);
		await h.call("session.delete", { sessionId: h.source.id });
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
		expect((await Bun.file(catalogPath).json()).sessions).toEqual([]);
	});

	test("deleting a missing live transcript disposes its SDK owner before forgetting the conversation", async () => {
		const h = await launch();
		await fs.rm(h.sourceFile);
		await h.call("session.delete", { sessionId: h.source.id });
		expect(h.sdk.sessionLifecycle.disposed).toBe(true);
		await bounded(h.sdk.awaitDisposeCompletion(), "missing transcript actual disposal");
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
		expect((await Bun.file(path.join(h.dataDir, "catalog.json")).json()).sessions).toEqual([]);
		expect((await h.call<DesktopSnapshot>("bootstrap")).sessions).toEqual([]);
		await h.close();
		expect((await h.restart()).sessions).toEqual([]);
	});

	test("delayed deletion rejects retired owner answer reads without reissuing bodies", async () => {
		const text = `퇴역\n${"긴 답변 ".repeat(15_000)}`;
		const h = await launch({ assistant: { stopReason: "stop", content: [{ type: "text", text }] } });
		const read = async (row: DesktopSession["messages"][number], history = false) => {
			const ref = row.bodyRef!;
			let serialized = "";
			for (const [index, hash] of ref.chunks.entries()) {
				const part = await h.call<{ text: string }>("message.body", {
					sessionId: ref.sessionId,
					messageId: row.id,
					index,
					hash,
					...(history ? { history: true } : {}),
				});
				serialized += part.text;
			}
			return JSON.parse(serialized) as { text: string };
		};
		const liveAnswer = h.source.messages.find(message => message.role === "assistant")!;
		expect(liveAnswer.bodyRef).toBeDefined();
		expect((await read(liveAnswer)).text).toContain("긴 답변");
		const liveHistory = await h.call<DesktopHistory>("history.get", { sessionId: h.source.id });
		const historyAnswer = liveHistory.messages.find(message => message.role === "assistant")!;
		expect(historyAnswer.bodyRef).toBeDefined();
		expect((await read(historyAnswer, true)).text).toContain("긴 답변");
		const entered = Promise.withResolvers<void>();
		const release = heldRelease();
		const dispose = h.sdk.dispose.bind(h.sdk);
		spies.push(
			vi.spyOn(h.sdk, "dispose").mockImplementation(async () => {
				entered.resolve();
				await release.promise;
				return dispose();
			}),
		);
		const deletion = h.start("session.delete", { sessionId: h.source.id });
		await bounded(entered.promise, "deletion disposal entry");
		const before = h.frames.length;
		try {
			await expect(read(liveAnswer)).rejects.toThrow("Session not open");
			await expect(read(historyAnswer, true)).rejects.toThrow("Session not open");
			await expect(h.call("history.get", { sessionId: h.source.id })).rejects.toThrow("Session changed");
			const snapshot = h.host.snapshot().sessions.find(session => session.id === h.source.id);
			expect(snapshot?.messages.some(message => message.bodyRef)).toBe(false);
			for (const frame of h.frames.slice(before)) {
				if (frame.type !== "session") continue;
				expect(frame.session.messages.filter(message => message.bodyRef)).toEqual([]);
			}
		} finally {
			release.resolve();
		}
		await deletion.result();
		expect(h.sdk.sessionLifecycle.disposed).toBe(true);
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
	});

	test("wrapped ownership refusal during delete restores the catalog row and release marker", async () => {
		const h = await launch();
		const remove = vi
			.spyOn(SessionManager, "deleteManagedCandidate")
			.mockRejectedValueOnce(new Error("delete refused", { cause: new SessionHeldError("held-session") }));
		spies.push(remove);
		try {
			await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow(
				"open for writing in another gjc process",
			);
			const catalog: SavedCatalog = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
			expect(catalog.sessions.map(session => session.id)).toEqual([h.source.id]);
			expect(catalog.released ?? []).not.toContain(catalog.sessions[0]!.sessionId);
			expect(await Bun.file(h.sourceFile).exists()).toBe(true);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toContain(
				h.source.id,
			);
		} finally {
			remove.mockRestore();
		}
		await h.close();
	});

	test("artifact deletion failure keeps the row recoverable and replays at startup", async () => {
		const h = await launch();
		// Inject failure at the SDK's verified managed deletion boundary.
		const remove = vi
			.spyOn(SessionManager, "deleteManagedCandidate")
			.mockRejectedValue(new Error("artifact cleanup failed"));
		spies.push(remove);
		try {
			await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow("artifact cleanup failed");
			expect(remove).toHaveBeenCalledTimes(1);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
			const catalog: SavedCatalog = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
			expect(catalog.sessions.map(session => session.id)).toEqual([h.source.id]);
			expect(catalog.pendingDeletes?.map(deletion => deletion.id)).toEqual([h.source.id]);
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toContain(
				h.source.id,
			);
		} finally {
			remove.mockRestore();
		}
		await h.close();
		expect((await h.restart()).sessions).toEqual([]);
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
	});

	test("an interrupted deletion replays its persisted intent at startup", async () => {
		const h = await launch();
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const catalog = (await Bun.file(catalogPath).json()) as SavedCatalog & {
			sessions: Array<{ id: string; file?: string; scope?: string; sessionId?: string }>;
		};
		const row = catalog.sessions[0]!;
		await h.close();
		const stat = await fs.stat(h.sourceFile);
		const transcriptFingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		await Bun.write(
			catalogPath,
			JSON.stringify({
				...catalog,
				pendingDeletes: [
					{
						id: row.id,
						file: row.file!,
						scope: row.scope,
						sessionId: row.sessionId,
						transcriptFingerprint,
					},
				],
			}),
		);
		expect(await Bun.file(h.sourceFile).exists()).toBe(true);
		const restarted = await h.restart();
		expect(restarted.sessions).toEqual([]);
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
		const saved = (await Bun.file(catalogPath).json()) as SavedCatalog;
		expect(saved.pendingDeletes).toBeUndefined();
	});

	test("a failed deletion refuses reopening and replay preserves a transcript changed afterwards", async () => {
		const h = await launch();
		const remove = vi
			.spyOn(SessionManager, "deleteManagedCandidate")
			.mockRejectedValue(new Error("artifact cleanup failed"));
		spies.push(remove);
		try {
			await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow("artifact cleanup failed");
		} finally {
			remove.mockRestore();
		}
		const before = await Bun.file(h.sourceFile).text();
		await expect(h.call("prompt", { sessionId: h.source.id, text: "must not open" })).rejects.toThrow(
			"pending deletion",
		);
		await expect(h.call("session.select", { sessionId: h.source.id })).resolves.toMatchObject({ id: h.source.id });
		await Bun.write(h.sourceFile, `${before}\nchanged after failed delete`);
		await h.close();
		const restarted = await h.restart();
		expect(restarted.sessions.map(session => session.id)).toContain(h.source.id);
		expect(await Bun.file(h.sourceFile).text()).toContain("changed after failed delete");
		const saved = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as SavedCatalog;
		expect(saved.pendingDeletes).toBeUndefined();
	});

	type SavedCatalog = {
		sessions: Array<{ id: string; sessionId?: string }>;
		released?: string[];
		pendingDeletes?: Array<{
			id: string;
			file: string;
			scope?: string;
			sessionId?: string;
			transcriptFingerprint?: string;
		}>;
	};
	/** Forks the source at a selected entry: the branch row plus the released full copy it was cut from. */
	async function launchWithBranch() {
		const h = await launch();
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const fork = await h.call<DesktopForkResult>("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] });
		if (fork.cancelled) throw new Error("Expected a committed fork");
		const catalog: SavedCatalog = await Bun.file(catalogPath).json();
		expect(catalog.sessions.map(session => session.id)).toEqual([h.source.id, fork.session.id]);
		const sourceId = catalog.sessions[0]!.sessionId!;
		const branchId = catalog.sessions[1]!.sessionId!;
		expect(catalog.released).toHaveLength(1);
		const ancestorId = catalog.released![0]!;
		expect(new Set([sourceId, branchId, ancestorId]).size).toBe(3);
		return { h, catalogPath, fork: fork.session, sourceId, branchId, ancestorId };
	}

	test("a failed shared deletion stays recoverable while a retained fork ancestor stays hidden", async () => {
		const { h, catalogPath, fork, branchId, ancestorId } = await launchWithBranch();
		const remove = vi
			.spyOn(SessionManager, "deleteManagedCandidate")
			.mockRejectedValue(new Error("artifact cleanup failed"));
		spies.push(remove);
		try {
			await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow("artifact cleanup failed");
		} finally {
			remove.mockRestore();
		}
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		const failed: SavedCatalog = await Bun.file(catalogPath).json();
		expect(failed.sessions.map(session => session.id)).toEqual([h.source.id, fork.id]);
		expect(failed.released).toEqual([ancestorId]);
		expect(failed.pendingDeletes?.map(deletion => deletion.id)).toEqual([h.source.id]);
		await h.close();
		// Startup replays the interrupted deletion, while the retained fork ancestor stays hidden.
		expect((await h.restart()).sessions.map(session => session.id)).toEqual([fork.id]);
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
		await h.call("session.delete", { sessionId: fork.id });
		const deleted: SavedCatalog = await Bun.file(catalogPath).json();
		expect(deleted.sessions).toEqual([]);
		expect(deleted.released).toEqual([ancestorId]);
		expect(deleted.released).not.toContain(branchId);
		await h.close();
		expect((await h.restart()).sessions).toEqual([]);
	});

	test("a failed first deletion save restores the row in place and its released identities", async () => {
		const { h, catalogPath, fork, sourceId, ancestorId } = await launchWithBranch();
		const before = await Bun.file(catalogPath).text();
		const rename = fs.rename;
		let catalogWrites = 0;
		const save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath && ++catalogWrites === 1) throw new Error("deletion catalog save failed");
			return rename(from, to);
		});
		spies.push(save);
		try {
			await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow(
				"deletion catalog save failed",
			);
			expect(await Bun.file(catalogPath).text()).toBe(before);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		} finally {
			save.mockRestore();
		}
		// The next save writes the restored state: the row back in its place, no identity released for it.
		await h.call("session.star", { sessionId: fork.id, starred: true });
		const restored: SavedCatalog = await Bun.file(catalogPath).json();
		expect(restored.sessions.map(session => session.id)).toEqual([h.source.id, fork.id]);
		expect(restored.released).toEqual([ancestorId]);
		await h.call("session.delete", { sessionId: h.source.id });
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
		const deleted: SavedCatalog = await Bun.file(catalogPath).json();
		expect(deleted.sessions.map(session => session.id)).toEqual([fork.id]);
		expect(deleted.released).toEqual([ancestorId]);
		expect(deleted.released).not.toContain(sourceId);
		await expect(h.close()).rejects.toThrow("Desktop shutdown failed");
		expect((await h.restart()).sessions.map(session => session.id)).toEqual([fork.id]);
	});

	test("a project reorder queued behind a failing deletion save keeps the restored row on disk and after restart", async () => {
		const { h, catalogPath, fork, ancestorId } = await launchWithBranch();
		const secondDir = path.join(path.dirname(h.projectDir), "second");
		await fs.mkdir(secondDir);
		const second = await h.call<DesktopProject>("project.open", { path: secondDir });
		const order = h.host.snapshot().projects.map(project => project.id);
		expect(order).toHaveLength(2);
		expect(order[1]).toBe(second.id);
		const reversed = [...order].reverse();
		const rename = fs.rename;
		const entered = Promise.withResolvers<void>();
		const failDeletion = heldRelease();
		let catalogWrites = 0;
		const save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath && ++catalogWrites === 1) {
				entered.resolve();
				await failDeletion.promise;
				throw new Error("deletion catalog save failed");
			}
			return rename(from, to);
		});
		spies.push(save);
		try {
			const deletion = h.start("session.delete", { sessionId: h.source.id });
			await bounded(entered.promise, "deletion catalog save entry");
			expect(h.host.snapshot().sessions.map(session => session.id)).toEqual([h.source.id, fork.id]);
			// Enqueued while the deletion save is held: its save is queued behind the one about to fail.
			const reorder = h.start("project.reorder", { ids: reversed });
			const deadline = Date.now() + 2_000;
			while (
				!Bun.deepEquals(
					h.host.snapshot().projects.map(project => project.id),
					reversed,
				)
			) {
				if (Date.now() > deadline) throw new Error("Timed out: project reorder applied");
				await Bun.sleep(1);
			}
			expect(catalogWrites).toBe(1);
			failDeletion.resolve();
			await expect(deletion.result()).rejects.toThrow("deletion catalog save failed");
			await reorder.result();
			expect(catalogWrites).toBe(2);
		} finally {
			save.mockRestore();
		}
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		const snapshot = h.host.snapshot();
		expect(snapshot.sessions.map(session => session.id)).toEqual([h.source.id, fork.id]);
		expect(snapshot.projects.map(project => project.id)).toEqual(reversed);
		// The queued reorder save must carry the restored row, not the deletion's stale catalog.
		const saved: SavedCatalog & { projects: Array<{ id: string }> } = await Bun.file(catalogPath).json();
		expect(saved.sessions.map(session => session.id)).toEqual([h.source.id, fork.id]);
		expect(saved.released).toEqual([ancestorId]);
		expect(saved.projects.map(project => project.id)).toEqual(reversed);
		await expect(h.close()).rejects.toThrow("Desktop shutdown failed");
		const restarted = await h.restart();
		expect(restarted.sessions.map(session => session.id)).toEqual([h.source.id, fork.id]);
		expect(restarted.projects.map(project => project.id)).toEqual(reversed);
	});

	test("two concurrent deletes of a missing transcript can only roll back the row once", async () => {
		const h = await launch();
		await h.close();
		await h.restart();
		await fs.rm(h.sourceFile);
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const rename = fs.rename;
		const fail = heldRelease();
		const entered = Promise.withResolvers<void>();
		let writes = 0;
		const save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath && ++writes === 1) {
				entered.resolve();
				await fail.promise;
				throw new Error("deletion catalog save failed");
			}
			return rename(from, to);
		});
		spies.push(save);
		try {
			const deletes = [1, 2].map(() => h.start("session.delete", { sessionId: h.source.id }));
			await bounded(entered.promise, "first delete reached save");
			await bounded(Promise.race(deletes.map(request => request.handling)), "stale delete refused");
			const reorder = h.start("project.reorder", { ids: h.host.snapshot().projects.map(item => item.id) });
			fail.resolve();
			const outcomes = await Promise.allSettled(deletes.map(request => request.result()));
			expect(
				outcomes.map(result => (result.status === "rejected" ? result.reason.message : "success")).sort(),
			).toEqual(["Session not found", "deletion catalog save failed"]);
			await reorder.result();
			expect(writes).toBe(2);
		} finally {
			fail.resolve();
			save.mockRestore();
		}
		const saved: SavedCatalog = await Bun.file(catalogPath).json();
		expect(saved.sessions.map(row => row.id)).toEqual([h.source.id]);
		await expect(h.close()).rejects.toThrow("Desktop shutdown failed");
		expect((await h.restart()).sessions.map(row => row.id)).toEqual([h.source.id]);
	});

	async function interruptFinalDeletionSave(transcript: "present" | "already absent") {
		const h = await launch();
		if (transcript === "already absent") {
			await h.close();
			await h.restart();
			await fs.rm(h.sourceFile);
		}
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const rename = fs.rename;
		let catalogWrites = 0;
		const save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath && ++catalogWrites === 2) throw new Error("release cleanup save failed");
			return rename(from, to);
		});
		spies.push(save);
		try {
			await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow(
				"release cleanup save failed",
			);
			expect(catalogWrites).toBe(2);
		} finally {
			save.mockRestore();
		}
		expect(await Bun.file(h.sourceFile).exists()).toBe(false);
		expect((await h.call<DesktopSnapshot>("bootstrap")).sessions).toEqual([]);
		await expect(h.close()).rejects.toThrow("Desktop shutdown failed");
		const saved: SavedCatalog = await Bun.file(catalogPath).json();
		expect(saved.sessions.map(session => session.id)).toEqual([h.source.id]);
		expect(saved.pendingDeletes?.map(deletion => deletion.id)).toEqual([h.source.id]);
		const intent = saved.pendingDeletes![0]!;
		expect(intent.sessionId).toBe(h.sdk.sessionManager.getSessionId());
		if (transcript === "already absent") expect(intent.transcriptFingerprint).toBeUndefined();
		else expect(intent.transcriptFingerprint).toEqual(expect.any(String));
		return { h, catalogPath };
	}

	test.each([
		"present",
		"already absent",
	] as const)("a failed save after a completed deletion reports it without bringing the row back (transcript %s)", async transcript => {
		const { h, catalogPath } = await interruptFinalDeletionSave(transcript);
		expect((await h.restart()).sessions).toEqual([]);
		const saved: SavedCatalog = await Bun.file(catalogPath).json();
		expect(saved.sessions).toEqual([]);
		expect(saved.pendingDeletes).toBeUndefined();
	});

	test("startup preserves an unknown spill and retries the missing transcript deletion once it is gone", async () => {
		const h = await launch();
		await h.close();
		await h.restart();
		await fs.rm(h.sourceFile);
		const spill = `${h.sourceFile}.spill.unknown`;
		await Bun.write(spill, "unapproved payload");
		await expect(h.call("session.delete", { sessionId: h.source.id })).rejects.toThrow();
		await h.close();
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const saved: SavedCatalog = await Bun.file(catalogPath).json();
		expect(saved.pendingDeletes?.map(item => item.id)).toEqual([h.source.id]);
		expect(saved.pendingDeletes![0]!.transcriptFingerprint).toBeUndefined();
		expect((await h.restart()).sessions.map(row => row.id)).toEqual([h.source.id]);
		expect(await Bun.file(spill).text()).toBe("unapproved payload");
		const retained: SavedCatalog = await Bun.file(catalogPath).json();
		expect(retained.sessions.map(row => row.id)).toEqual([h.source.id]);
		expect(retained.pendingDeletes).toEqual(saved.pendingDeletes);
		await h.close();
		await fs.rm(spill);
		expect((await h.restart()).sessions).toEqual([]);
		const cleaned: SavedCatalog = await Bun.file(catalogPath).json();
		expect(cleaned.sessions).toEqual([]);
		expect(cleaned.pendingDeletes).toBeUndefined();
	});

	test("startup preserves a same-ID transcript restored after a deletion requested without a fingerprint", async () => {
		const { h } = await interruptFinalDeletionSave("already absent");
		await Bun.write(h.sourceFile, h.sourceBytes);
		expect((await h.restart()).sessions.map(row => row.id)).toEqual([h.source.id]);
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
	});

	test.each([
		"snapshot",
		"session",
	] as const)("%s publication transport failure retains the committed fork and its live owner", async failedFrameType => {
		let publishedChild = false;
		let failed = false;
		const h = await launch({
			observeFrame: frame => {
				if (frame.type === "snapshot" && frame.snapshot.sessions.length === 2) publishedChild = true;
				if (publishedChild && !failed && frame.type === failedFrameType) {
					failed = true;
					throw new Error("transport unavailable after fork commit");
				}
			},
		});
		await expect(h.call("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] })).rejects.toThrow(
			"transport unavailable after fork commit",
		);
		expect(failed).toBe(true);
		const catalog: { sessions: Array<{ id: string }> } = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
		expect(catalog.sessions).toHaveLength(2);
		expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id).sort()).toEqual(
			catalog.sessions.map(session => session.id).sort(),
		);
		expect(await h.transcriptFiles()).toHaveLength(3);
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		expect(h.sessions[1]!.session.sessionLifecycle.disposed).toBe(false);
		const childId = catalog.sessions.find(session => session.id !== h.source.id)!.id;
		expect((await h.call<DesktopSession>("session.select", { sessionId: childId })).id).toBe(childId);
		expect(h.sessions).toHaveLength(2);
		await h.close();
		expect((await h.restart()).sessions.map(session => session.id).sort()).toEqual(
			catalog.sessions.map(session => session.id).sort(),
		);
	});

	test("reserves a private fork's opening owner while durable publication is held", async () => {
		const h = await launch();
		const saving = Promise.withResolvers<string>();
		const release = heldRelease();
		const rename = fs.rename;
		const catalogPath = path.join(h.dataDir, "catalog.json");
		let held = false;
		spies.push(
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (String(to) === catalogPath && !held) {
					const catalog: SavedCatalog = await Bun.file(String(from)).json();
					const child = catalog.sessions.find(session => session.id !== h.source.id);
					if (!child) return rename(from, to);
					held = true;
					saving.resolve(child.id);
					await release.promise;
				}
				return rename(from, to);
			}),
		);
		const pending = h.start<DesktopForkResult>("session.fork", { sessionId: h.source.id, entryId: h.entryIds[1] });
		let selection: Promise<DesktopSession> | undefined;
		try {
			const forkId = await bounded(saving.promise, "fork catalog save entry");
			expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([
				h.source.id,
			]);
			selection = h.call<DesktopSession>("session.select", { sessionId: forkId });
			void selection.catch(() => {});
			release.resolve();
			const fork = await pending.result();
			if (fork.cancelled) throw new Error("Unexpected cancellation");
			expect((await selection).id).toBe(fork.session.id);
			expect(h.sessions).toHaveLength(2);
			expect(h.uiBindings).toEqual([h.sdk.sessionId, h.sessions[1]!.session.sessionId]);
		} finally {
			release.resolve();
			await bounded(
				Promise.allSettled([pending.handling, ...(selection ? [selection] : [])]),
				"publication selection completion",
			);
		}
	});

	test.each([0, 1])("post-commit failure at entry %s removes the copy but never a reserved path", async index => {
		let candidateId = "";
		let successorFile = "";
		const h = await launch({
			configureCandidate: result => {
				candidateId = result.session.sessionId;
				result.session.subscribeSessionIdentityChanges(() => {
					successorFile = result.session.sessionFile!;
				});
				let attempts = 0;
				result.session.registerToolSessionTransitionCleanup(() => {
					if (attempts++ === 0) throw new Error("branch cleanup failed");
				});
			},
		});
		const files = await h.transcriptFiles();
		await expect(h.call("session.fork", { sessionId: h.source.id, entryId: h.entryIds[index] })).rejects.toThrow(
			"Tool session transition cleanup failed.",
		);
		expect(h.sessions[1]!.session.sessionId).not.toBe(candidateId);
		expect(successorFile).not.toBe("");
		expect(await Bun.file(successorFile).exists()).toBe(false);
		expect(await h.transcriptFiles()).toEqual(files);
		expect(h.uiBindings).toHaveLength(1);
		expect((await h.call<DesktopSnapshot>("bootstrap")).sessions.map(session => session.id)).toEqual([h.source.id]);
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
	});

	test("a certified over-cap transcript refusal releases factory dependencies and the control owner once while shutdown reports it", async () => {
		let control: sdk.EmbeddedAgentSessionResult | undefined;
		let factory: sdk.EmbeddedAgentSessionResult | undefined;
		const createEmbedded = sdk.createEmbeddedAgentSession;
		spies.push(
			vi.spyOn(sdk, "createEmbeddedAgentSession").mockImplementation(async options => {
				const result = await createEmbedded(options);
				if (options.controlOnly) control = result;
				else factory = result;
				return result;
			}),
		);
		const h = await launch();
		if (!control) throw new Error("Expected the hidden control owner");
		if (!factory) throw new Error("Expected the embedded session factory");
		const owned = h.dependencies[0]!;
		const factoryRelease = vi.spyOn(factory, "releaseResources");
		const registryDispose = vi.spyOn(owned.registry, "dispose");
		const settingsClose = vi.spyOn(owned.settings, "close");
		const controlDispose = vi.spyOn(control.session, "dispose");
		const controlRelease = vi.spyOn(control, "releaseResources");
		spies.push(factoryRelease, registryDispose, settingsClose, controlDispose, controlRelease);
		// The managed store refuses every whole-transcript replacement as over the per-file cap.
		// The Host's published transcript rewrites through the identity-bound replacement;
		// a predecessor-less rewrite uses the plain one. Both stay refused through shutdown.
		const store = ManagedSessionDescendantStore.prototype;
		const refusals: string[] = [];
		const replace = vi.spyOn(store, "replaceSync").mockImplementation(() => {
			refusals.push("replaceSync");
			throw new Error("content_too_large");
		});
		const replaceExpected = vi.spyOn(store, "replaceExpectedIdentitySync").mockImplementation(() => {
			refusals.push("replaceExpectedIdentitySync");
			throw new Error("content_too_large");
		});
		let shutdown: unknown;
		let disposal: unknown;
		try {
			// Force a full rewrite: the refusal leaves rewrite debt that shutdown's close must pay.
			await expect(h.sdk.sessionManager.rewriteEntries()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			expect(refusals.length).toBeGreaterThan(0);
			expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
			expect(factoryRelease).not.toHaveBeenCalled();

			await expect(h.call("shutdown")).rejects.toThrow("Session changes were not saved");
			await h.close().catch(error => {
				shutdown = error;
			});
			await h.sdk.awaitDisposeCompletion().catch(error => {
				disposal = error;
			});
		} finally {
			replace.mockRestore();
			replaceExpected.mockRestore();
		}
		// The SDK reached a terminal, certified disposal failure: the over-cap close is the only
		// unfinished step, and every other teardown step completed.
		expect(h.sdk.sessionLifecycle.disposed).toBe(true);
		expect(disposal).toBeInstanceOf(AggregateError);
		expect((disposal as AggregateError).errors[0].cause).toBeInstanceOf(SessionNearLimitRewriteError);
		expect(h.sdk.canReleaseDependenciesAfterDisposeFailure(disposal)).toBe(true);
		// Shutdown still reports the unsaved transcript, by the SDK's exact terminal error...
		expect(shutdown).toBeInstanceOf(AggregateError);
		expect((shutdown as AggregateError).message).toContain("Session changes were not saved");
		expect((shutdown as AggregateError).errors).toContain(disposal);
		// ...yet the retained owner released the factory and its borrowed dependencies exactly once,
		expect(factoryRelease).toHaveBeenCalledTimes(1);
		expect(registryDispose).toHaveBeenCalledTimes(1);
		expect(settingsClose).toHaveBeenCalledTimes(1);
		// and no borrower remains, so the hidden control owner retires too.
		expect(controlDispose).toHaveBeenCalledTimes(1);
		expect(controlRelease).toHaveBeenCalledTimes(1);
		expect(control.session.sessionLifecycle.disposed).toBe(true);
		// The refused rewrite never replaced, and teardown never deleted, the durable transcript.
		expect(await Bun.file(h.sourceFile).text()).toBe(h.sourceBytes);
		const catalog: { sessions: Array<{ id: string }> } = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
		expect(catalog.sessions.map(session => session.id)).toEqual([h.source.id]);
	});

	test("a failed-turn banner survives unrelated operations and refused prompts, then clears when a replacement run starts", async () => {
		const h = await launch();
		const listeners = new Set<Parameters<typeof h.sdk.subscribe>[0]>();
		const subscribe = h.sdk.subscribe.bind(h.sdk);
		spies.push(
			vi.spyOn(h.sdk, "subscribe").mockImplementation((listener, options) => {
				listeners.add(listener);
				const unsubscribe = subscribe(listener, options);
				return () => {
					listeners.delete(listener);
					unsubscribe();
				};
			}),
			vi.spyOn(h.sdk, "generateAutoSessionTitle").mockResolvedValue({ kind: "skipped", reason: "disabled" }),
		);
		const emit = (event: Parameters<Parameters<typeof h.sdk.subscribe>[0]>[0]) => {
			for (const listener of [...listeners]) listener(event);
		};
		let mode: "fail" | "refuse" | "commit-refuse" | "accept" = "fail";
		const prompt = vi.spyOn(h.sdk, "prompt").mockImplementation(async (_text, options) => {
			if (mode === "refuse") throw new Error("preflight refused");
			await options?.onPreflightAcceptCommit?.();
			if (mode === "commit-refuse") throw new Error("stopped after preflight commit");
			const scope = { lineage: "main", generation: 0, attemptId: `${mode}-turn` } as const;
			const handle: AttemptRunHandle = { logicalRunId: 1, scope };
			await options?.onRunAccepted?.(handle);
			if (mode === "accept") return;
			emit({
				type: "agent_end",
				scope,
				stopReason: "completed",
				messages: [
					{
						role: "assistant",
						stopReason: "error",
						content: [],
						api: "openai-completions",
						provider: "fixture",
						model: "fixture",
						timestamp: 1,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				],
			} as Parameters<Parameters<typeof h.sdk.subscribe>[0]>[0]);
		});
		spies.push(prompt);
		const sessionState = async () => {
			const snapshot = await h.call<DesktopSnapshot>("bootstrap");
			const session = snapshot.sessions.find(item => item.id === h.source.id);
			if (!session) throw new Error("Missing desktop session");
			return session;
		};
		await expect(h.call("prompt", { sessionId: h.source.id, text: "failed turn" })).rejects.toThrow("Prompt failed");
		const failed = await sessionState();
		expect(failed).toMatchObject({ status: "error", error: "Prompt failed" });
		const owner = failed.errorOwner;
		expect(owner).toBeTruthy();
		await h.call("session.rename", { sessionId: h.source.id, title: "Renamed after failure" });
		expect(await sessionState()).toMatchObject({
			title: "Renamed after failure",
			status: "error",
			error: "Prompt failed",
			errorOwner: owner,
		});
		mode = "refuse";
		await expect(h.call("prompt", { sessionId: h.source.id, text: "refused prompt" })).rejects.toThrow(
			"preflight refused",
		);
		expect(await sessionState()).toMatchObject({
			status: "error",
			error: "Prompt failed",
			errorOwner: owner,
		});
		mode = "commit-refuse";
		await expect(h.call("prompt", { sessionId: h.source.id, text: "stopped after commit" })).rejects.toThrow(
			"stopped after preflight commit",
		);
		expect(await sessionState()).toMatchObject({
			status: "error",
			error: "Prompt failed",
			errorOwner: owner,
		});
		mode = "accept";
		await h.call("prompt", { sessionId: h.source.id, text: "replacement prompt" });
		const accepted = await sessionState();
		expect(accepted.error).toBeUndefined();
		expect(accepted.errorOwner).toBeUndefined();
	});
});

describe("desktop settings surface", () => {
	const settings = () => Settings.isolated({ "compaction.enabled": true, "retry.maxRetries": 3 });
	test("exposes schema scalars while withholding free-form, structured and secret paths", () => {
		const items = desktopSettings(settings());
		expect(items.length).toBeGreaterThan(2);
		const paths = new Set(items.map(item => item.path));
		expect(paths.has("compaction.enabled")).toBe(true);
		expect(paths.has("retry.maxRetries")).toBe(true);
		expect(paths.has("session.ownership.mode")).toBe(false);
		expect(paths.has("notifications.enabled")).toBe(false);
		expect(items.some(item => item.path === "theme.dark")).toBe(false);
		expect(items.some(item => /token|secret|password|credential/i.test(item.path))).toBe(false);
		expect(items.every(item => ["boolean", "number", "enum"].includes(item.type))).toBe(true);
		// Notification delivery is terminal/host-owned: a headless desktop host cannot
		// deliver bells or Telegram messages, so those settings must be refused. Assert
		// through validation: isolated settings cannot persist anywhere, which would
		// make a `writable === false` check pass for every path.
		expect(() => validateDesktopSetting("notifications.terminalBell", true)).toThrow("terminal UI");
		expect(() => validateDesktopSetting("notifications.enabled", true)).toThrow("terminal UI");
		// Terminal-only settings stay visible but are not writable from the desktop.
		const uiLanguage = items.find(item => item.path === "ui.language");
		if (uiLanguage) expect(uiLanguage.writable).toBe(false);
	});
	test("validates writes against the schema instead of accepting arbitrary values", () => {
		for (const mode of ["off", "observe", "enforce"]) {
			expect(() => validateDesktopSetting("session.ownership.mode", mode)).toThrow("not editable");
		}
		expect(validateDesktopSetting("compaction.enabled", false)).toBe("compaction.enabled");
		expect(validateDesktopSetting("retry.maxRetries", 2)).toBe("retry.maxRetries");
		expect(() => validateDesktopSetting("compaction.enabled", "yes")).toThrow("Setting requires a boolean");
		expect(() => validateDesktopSetting("retry.maxRetries", Number.NaN)).toThrow("Setting requires a number");
		expect(() => validateDesktopSetting("theme.dark", "red-claw")).toThrow(
			"Setting is not editable from the desktop host",
		);
		expect(() => validateDesktopSetting("not.a.path", true)).toThrow("Unknown setting path");
		expect(() => validateDesktopSetting("ui.language", "xx")).toThrow(
			"Setting only affects the terminal UI and cannot be changed from the desktop host",
		);
		// Enum validation still rejects an unknown choice for an app-effective enum.
		expect(() => validateDesktopSetting("compaction.strategy", "nonsense")).toThrow(
			"Setting value is not a valid choice",
		);
		expect(validateDesktopSetting("compaction.strategy", "off")).toBe("compaction.strategy");
	});
});

describe("concurrent JSONL transport", () => {
	test.each([
		"abort",
		"operator.abort",
		"operator.fold",
		"btw.cancel",
		"btw.close",
		"question.answer",
		"gate.presented",
		"gate.retired",
		"auth.answer",
		"auth.cancel",
		"shutdown",
	] as const)("admits %s when ordinary request capacity is exhausted", async method => {
		const blocked = Promise.withResolvers<void>();
		const calls: string[] = [];
		const frames: DesktopFrame[] = [];
		const host: ProtocolHost = {
			async handle(command) {
				calls.push(command.method);
				if (command.method === "prompt") await blocked.promise;
			},
			async close() {
				calls.push("close");
				blocked.resolve();
			},
		};
		async function* input() {
			for (let index = 0; index < 128; index++) yield encode(request(`prompt-${index}`, "prompt"));
			yield encode(request("overflow", "bootstrap"));
			yield encode(request("control", method));
		}
		await serveProtocol(input(), host, frame => frames.push(frame));
		expect(calls).toEqual([...Array.from({ length: 128 }, () => "prompt"), method, "close"]);
		expect(frames).toEqual([
			{
				type: "response",
				id: "overflow",
				ok: false,
				error: "Too many concurrent requests",
				deliveryDisposition: "refused",
			},
		]);
	});
	test("delivers question answers and abort while prompt is unresolved", async () => {
		const prompt = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const calls: string[] = [];
		const host: ProtocolHost = {
			async handle(command) {
				calls.push(command.method);
				if (command.method === "prompt") await prompt.promise;
				if (command.method === "question.answer") answered.resolve();
				if (command.method === "abort") {
					prompt.resolve();
					aborted.resolve();
				}
			},
			async close() {
				calls.push("close");
				prompt.resolve();
			},
		};
		async function* input() {
			yield encode(request("p", "prompt"));
			yield encode(request("q", "question.answer"));
			await answered.promise;
			yield encode(request("a", "abort"));
			await aborted.promise;
		}
		await serveProtocol(input(), host, () => {});
		expect(calls).toEqual(["prompt", "question.answer", "abort", "close"]);
	});
	test("EOF closes before joining pending prompt so cancellation cannot deadlock", async () => {
		const pending = Promise.withResolvers<void>();
		let cancelled = false;
		const host: ProtocolHost = {
			async handle() {
				await pending.promise;
			},
			async close() {
				cancelled = true;
				pending.resolve();
			},
		};
		async function* input() {
			yield encode(request("p", "prompt"));
		}
		await serveProtocol(input(), host, () => {});
		expect(cancelled).toBe(true);
	});
	test("rejects duplicate in-flight IDs without invoking the command twice", async () => {
		const pending = Promise.withResolvers<void>();
		const frames: DesktopFrame[] = [];
		let count = 0;
		const host: ProtocolHost = {
			async handle() {
				count++;
				await pending.promise;
			},
			async close() {
				pending.resolve();
			},
		};
		async function* input() {
			yield encode(request("same", "prompt"));
			yield encode(request("same", "prompt"));
		}
		await serveProtocol(input(), host, frame => frames.push(frame));
		expect(count).toBe(1);
		expect(frames).toEqual([{ type: "response", id: "same", ok: false, error: "Request ID already in flight" }]);
	});
	test("handles split UTF-8 and a valid final line without newline", async () => {
		const frames: DesktopFrame[] = [];
		const commands: DesktopRequest[] = [];
		const host: ProtocolHost = {
			async handle(command) {
				commands.push(command);
			},
			async close() {},
		};
		const bytes = new TextEncoder().encode(JSON.stringify({ id: "utf8", method: "prompt", params: { text: "🦀" } }));
		async function* input() {
			for (const byte of bytes) yield Uint8Array.of(byte);
		}
		await serveProtocol(input(), host, frame => frames.push(frame));
		expect(frames).toEqual([]);
		expect(commands).toEqual([{ id: "utf8", method: "prompt", params: { text: "🦀" } }]);
	});
	test("a malformed line retires bytewise input before a following UTF-8 command", async () => {
		const frames: DesktopFrame[] = [];
		const commands: DesktopRequest[] = [];
		let closes = 0;
		const host: ProtocolHost = {
			async handle(command) {
				commands.push(command);
			},
			async close() {
				closes++;
			},
		};
		const bytes = new TextEncoder().encode(
			`null\n${JSON.stringify({ id: "utf8", method: "prompt", params: { text: "🦀" } })}`,
		);
		async function* input() {
			for (const byte of bytes) yield Uint8Array.of(byte);
		}
		await serveProtocol(input(), host, frame => frames.push(frame));
		expect(frames).toEqual([{ type: "fatal", error: "Invalid protocol request" }]);
		expect(commands).toEqual([]);
		expect(closes).toBe(1);
	});
});
