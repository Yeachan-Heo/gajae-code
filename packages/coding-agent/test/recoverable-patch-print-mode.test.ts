/** Print-mode recoverable-patch exposure on exhausted HTTP 429 exits (#8688). */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Message } from "@gajae-code/ai";
import { createMockModel, registerMockApi } from "@gajae-code/ai/providers/mock";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { runPrintMode } from "../src/modes/print-mode";
import { createAgentSession } from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { MAX_RECOVERABLE_BASELINE_FILE_BYTES } from "../src/session/recoverable-patch";
import { SessionManager } from "../src/session/session-manager";

const dirs: string[] = [];
const savedPatchFileEnv = process.env.GJC_RECOVERABLE_PATCH_FILE;
const savedTmpdir = process.env.TMPDIR;
const savedTemp = process.env.TEMP;

function tempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), `gjc-recoverable-print-${prefix}-`));
	dirs.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function initRepoAt(repo: string): string {
	mkdirSync(repo, { recursive: true });
	git(repo, ["init", "-q"]);
	git(repo, ["config", "user.email", "test@example.com"]);
	git(repo, ["config", "user.name", "test"]);
	writeFileSync(path.join(repo, "tracked.txt"), "line-1\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-qm", "init"]);
	return repo;
}

function initRepo(): string {
	return initRepoAt(tempDir("repo"));
}

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "draft" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
		...overrides,
	};
}

function installStreamMocks(): { stdout: string[]; stderr: string[] } {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const invoke = (args: unknown[], error?: Error): void => {
		const callback = args[args.length - 1];
		if (typeof callback === "function") callback(error);
	};
	vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
		const chunk = args[0];
		if (typeof chunk === "string" && chunk.length > 0) stdout.push(chunk);
		invoke(args);
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation((...args: unknown[]) => {
		stderr.push(String(args[0]));
		invoke(args);
		return true;
	});
	return { stdout, stderr };
}

function createTrackingSession(options: {
	cwd: string | { value: string };
	onPrompt: (append: (message: Message) => void, moveTo: (target: string) => Promise<void>) => void | Promise<void>;
	onDispose?: () => void;
	settleOwnedJobs?: () => Promise<boolean>;
	confined?: boolean;
}): { session: AgentSession; onDisposeEvents: string[] } {
	const initialCwd = options.cwd;
	let fixedCwd = typeof initialCwd === "string" ? initialCwd : null;
	const currentCwd = (): string => (typeof initialCwd === "string" ? fixedCwd! : initialCwd.value);
	type MoveListener = (move: {
		previousCwd: string;
		newCwd: string;
		previousSessionFile: string | undefined;
	}) => void | Promise<void>;
	const moveListeners = new Set<MoveListener>();
	const moveTo = async (target: string): Promise<void> => {
		const previousCwd = currentCwd();
		if (typeof initialCwd === "string") fixedCwd = target;
		else initialCwd.value = target;
		for (const listener of [...moveListeners]) {
			await listener({ previousCwd, newCwd: target, previousSessionFile: undefined });
		}
	};
	const messages: Message[] = [];
	const manager = SessionManager.inMemory(currentCwd());
	let onEvent: ((event: unknown) => void) | undefined;
	const onDisposeEvents: string[] = [];
	const append = (message: Message): void => {
		messages.push(message);
		manager.appendMessage(message);
	};
	const session = {
		configWarnings: [],
		agent: {
			beforeToolCall: undefined as ((context: unknown, signal?: AbortSignal) => unknown) | undefined,
		},
		state: { messages },
		sessionManager: {
			getHeader: () => undefined,
			getCwd: () => currentCwd(),
			isFilesystemConfined: () => options.confined ?? false,
			getLeafId: () => manager.getLeafId(),
			getBranch: () => manager.getBranch(),
			getEntry: (id: string) => manager.getEntry(id),
			registerAfterMoveListener: (listener: MoveListener) => {
				moveListeners.add(listener);
				return () => {
					moveListeners.delete(listener);
				};
			},
		},
		extensionRunner: undefined,
		setSlashCommands: () => {},
		settleOwnedJobsForWorkspaceSnapshot: async () => options.settleOwnedJobs?.() ?? true,
		subscribe: (listener: (event: unknown) => void) => {
			onEvent = listener;
			return () => {
				onEvent = undefined;
			};
		},
		prompt: async () => {
			const user: Message = { role: "user", content: [{ type: "text", text: "prompt" }], timestamp: Date.now() };
			append(user);
			await options.onPrompt(message => {
				append(message);
				onEvent?.({ type: "message_end", message });
			}, moveTo);
		},
		dispose: async () => {
			onDisposeEvents.push("dispose:start");
			options.onDispose?.();
			onDisposeEvents.push("dispose:end");
		},
	} as unknown as AgentSession;
	return { session, onDisposeEvents };
}

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = 0;
	if (savedPatchFileEnv === undefined) delete process.env.GJC_RECOVERABLE_PATCH_FILE;
	else process.env.GJC_RECOVERABLE_PATCH_FILE = savedPatchFileEnv;
	if (savedTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = savedTmpdir;
	if (savedTemp === undefined) delete process.env.TEMP;
	else process.env.TEMP = savedTemp;
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("print-mode recoverable patch on exhausted 429", () => {
	it("exposes only metadata before teardown, preserves exit status, and never logs patch contents", async () => {
		const repo = initRepo();
		const replay = tempDir("replay");
		cpSync(repo, replay, { recursive: true });
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		let patchPresentAtDispose = false;
		let metadataPresentAtDispose = false;
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				writeFileSync(path.join(repo, "new-file.txt"), "created by the run\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
			onDispose: () => {
				patchPresentAtDispose = existsSync(patchPath);
				metadataPresentAtDispose = streams.stderr.some(line => line.includes("Recoverable patch written to"));
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		expect(patchPresentAtDispose).toBe(true);
		expect(metadataPresentAtDispose).toBe(true);
		expect(tracking.onDisposeEvents).toEqual(["dispose:start", "dispose:end"]);
		expect(streams.stderr.join("")).toContain(`Recoverable patch written to ${patchPath}`);
		const patch = readFileSync(patchPath, "utf8");
		expect(patch).toContain("+run-edit");
		expect(patch).toContain("+created by the run");
		const visibleOutput = [...streams.stdout, ...streams.stderr].join("");
		expect(visibleOutput).not.toContain("run-edit");
		expect(visibleOutput).not.toContain("created by the run");

		const patchFile = path.join(tempDir("apply"), "run.patch");
		writeFileSync(patchFile, patch);
		git(replay, ["apply", "--check", patchFile]);
		git(replay, ["apply", patchFile]);
		expect(readFileSync(path.join(replay, "tracked.txt"), "utf8")).toBe("line-1\nrun-edit\n");
		expect(readFileSync(path.join(replay, "new-file.txt"), "utf8")).toBe("created by the run\n");
	});

	it("emits JSON patch metadata without patch contents while keeping the 429 failure", async () => {
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorMessage: "rate limited",
						transportFailure: { kind: "transport", status: 429 },
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { type?: string; status?: string; file?: string; error?: string });
		const failed = events.find(event => event.type === "message_end");
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(failed).toBeDefined();
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patch", file: patchPath });
		expect(JSON.stringify(events)).not.toContain("+run-edit");
	});

	it("does not emit recovery metadata after a transient 429 recovers into a successful run", async () => {
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
				append(makeAssistantMessage({ content: [{ type: "text", text: "recovered answer" }] }));
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(0);
		expect(streams.stdout.join("")).toContain("recovered answer");
		expect([...streams.stdout, ...streams.stderr].join("")).not.toContain("Recoverable patch");
		expect(existsSync(patchPath)).toBe(false);
	});

	it("does not recover a non-429 structured error whose message mentions rate limits", async () => {
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 503,
						errorMessage: "upstream unavailable: rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(false);
		expect([...streams.stdout, ...streams.stderr].join("")).not.toContain("Recoverable patch");
	});

	it("still writes the recovery artifact when the terminal stderr diagnostic fails", async () => {
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		vi.spyOn(process.stderr, "write").mockImplementation((...args: unknown[]) => {
			const chunk = String(args[0]);
			streams.stderr.push(chunk);
			const callback = args[args.length - 1];
			if (typeof callback === "function")
				callback(chunk.includes("rate limit exceeded") ? new Error("EIO") : undefined);
			return true;
		});
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		let rejection: unknown;
		try {
			await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });
		} catch (error) {
			rejection = error;
		}

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
		expect(String(rejection)).toContain("EIO");
	});

	it("keeps the default artifact outside the workspace when TMPDIR points inside it", async () => {
		const repo = initRepo();
		const insideTmp = path.join(repo, "tmp");
		mkdirSync(insideTmp);
		process.env.TMPDIR = insideTmp;
		process.env.TEMP = insideTmp;
		delete process.env.GJC_RECOVERABLE_PATCH_FILE;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		const reported = streams.stderr.find(line => line.includes("Recoverable patch written to "));
		expect(reported).toBeDefined();
		const file = reported!.split("Recoverable patch written to ")[1]!.split(" (")[0]!;
		const dir = path.dirname(file);
		try {
			expect(path.relative(repo, file).startsWith("..")).toBe(true);
			expect(readFileSync(file, "utf8")).toContain("+run-edit");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports an artifact write failure distinctly from a collection failure without masking the 429 status", async () => {
		const repo = initRepo();
		const directoryTarget = tempDir("patch-dir");
		process.env.GJC_RECOVERABLE_PATCH_FILE = directoryTarget;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { type?: string; status?: string; error?: string });
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "write-failed" });
		expect(recovered?.error?.length ?? 0).toBeGreaterThan(0);
		expect(streams.stderr.join("")).toContain("Recoverable patch could not be written");
	});

	it("recovers edits made by a real AgentSession before exhausted 429 retries terminate the run", async () => {
		const repo = initRepo();
		const replay = tempDir("replay");
		cpSync(repo, replay, { recursive: true });
		const agentDir = tempDir("agent");
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		registerMockApi();
		const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
		let calls = 0;
		const mock = createMockModel({
			handler: () => {
				calls += 1;
				if (calls === 1) {
					return {
						content: [
							{
								type: "toolCall" as const,
								name: "write",
								arguments: { path: "tracked.txt", content: "line-1\nrun-edit\n" },
							},
						],
					};
				}
				return {
					content: [],
					stopReason: "error" as const,
					transportFailure: { kind: "transport" as const, status: 429 },
				};
			},
		});
		authStorage.setRuntimeApiKey(mock.model.provider, "test-key");
		try {
			const created = await createAgentSession({
				cwd: repo,
				agentDir,
				sessionManager: SessionManager.inMemory(repo),
				authStorage,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": true,
					"retry.maxRetries": 1,
					"retry.baseDelayMs": 1,
					"retry.maxDelayMs": 1,
					"async.enabled": false,
				}),
				model: mock.model,
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				sdkHostModeSupported: false,
				notificationHostModeSupported: false,
				toolNames: ["write"],
			});

			await runPrintMode(created.session, { mode: "text", initialMessage: "edit tracked.txt" });

			expect(process.exitCode).toBe(1);
			expect(calls).toBe(3);
			expect(existsSync(patchPath)).toBe(true);
			expect(streams.stderr.join("")).toContain(`Recoverable patch written to ${patchPath}`);
			const patchFile = path.join(tempDir("apply"), "run.patch");
			writeFileSync(patchFile, readFileSync(patchPath));
			git(replay, ["apply", "--check", patchFile]);
			git(replay, ["apply", patchFile]);
			expect(readFileSync(path.join(replay, "tracked.txt"), "utf8")).toBe("line-1\nrun-edit\n");
		} finally {
			authStorage.close();
		}
	});

	it("reports empty net changes separately from a collection failure", async () => {
		const repo = initRepo();
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		expect(streams.stderr.join("")).toContain("No net workspace changes to recover.");
	});

	it("writes the default artifact into a private per-user directory", async () => {
		const repo = initRepo();
		delete process.env.GJC_RECOVERABLE_PATCH_FILE;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		const reported = streams.stderr.find(line => line.includes("Recoverable patch written to "));
		expect(reported).toBeDefined();
		const file = reported!.split("Recoverable patch written to ")[1]!.split(" (")[0]!;
		const dir = path.dirname(file);
		try {
			// Not a predictable name in the shared temp directory: the artifact lives in
			// its own private directory (0700 on POSIX; on Windows the directory gets a
			// verified current-user-only DACL), and the file is 0600.
			expect(dir).not.toBe(os.tmpdir());
			if (process.platform !== "win32") {
				expect(statSync(dir).mode & 0o777).toBe(0o700);
				expect(statSync(file).mode & 0o777).toBe(0o600);
			}
			expect(reported).toContain("unowned baseline-to-snapshot worktree delta");
			expect(readFileSync(file, "utf8")).toContain("+run-edit");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("captures the workspace a committed cwd move entered", async () => {
		const outer = tempDir("outer");
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		installStreamMocks();
		const cwd = { value: outer };
		let calls = 0;
		const tracking = createTrackingSession({
			cwd,
			onPrompt: append => {
				calls += 1;
				if (calls === 1) {
					// The session commits a cwd move from a non-work-tree into a repository.
					cwd.value = repo;
					append(makeAssistantMessage({ content: [{ type: "text", text: "moved" }] }));
					return;
				}
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "one", messages: ["two"] });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
	});

	it("reports unavailable scopes alongside recovered patches after a move", async () => {
		const outer = tempDir("outer");
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const cwd = { value: outer };
		let calls = 0;
		const tracking = createTrackingSession({
			cwd,
			onPrompt: async (append, moveTo) => {
				calls += 1;
				if (calls === 1) {
					writeFileSync(path.join(outer, "lost.txt"), "edit before move\n");
					await moveTo(repo);
					append(makeAssistantMessage({ content: [{ type: "text", text: "moved" }] }));
					return;
				}
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "one", messages: ["two"] });

		expect(process.exitCode).toBe(1);
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patches", partial: true });
		expect(recovered?.unavailable).toEqual([
			{ workspace: outer, reason: "workspace is not a git work tree with a baseline commit" },
		]);
		expect(streams.stderr.join("")).toContain("Recoverable patch is incomplete");
	});

	it("captures the destination baseline at an in-prompt move before edits and exhausted 429", async () => {
		const outer = tempDir("outer");
		const repo = initRepo();
		const replay = tempDir("replay");
		cpSync(repo, replay, { recursive: true });
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		installStreamMocks();
		const cwd = { value: outer };
		const tracking = createTrackingSession({
			cwd,
			onPrompt: async (append, moveTo) => {
				await moveTo(repo);
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "move, edit, then fail" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		const patch = readFileSync(patchPath, "utf8");
		expect(patch).toContain("+run-edit");
		const patchFile = path.join(tempDir("apply"), "run.patch");
		writeFileSync(patchFile, patch);
		git(replay, ["apply", "--check", patchFile]);
		git(replay, ["apply", patchFile]);
		expect(readFileSync(path.join(replay, "tracked.txt"), "utf8")).toBe("line-1\nrun-edit\n");
	});

	it("writes separate root-scoped artifacts with a workspace mapping for multiple repositories", async () => {
		const repoA = initRepo();
		const repoB = initRepo();
		const replayA = tempDir("replay-a");
		const replayB = tempDir("replay-b");
		cpSync(repoA, replayA, { recursive: true });
		cpSync(repoB, replayB, { recursive: true });
		const patchDir = tempDir("patch");
		const patchBase = path.join(patchDir, "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchBase;
		const streams = installStreamMocks();
		const cwd = { value: repoA };
		let calls = 0;
		const tracking = createTrackingSession({
			cwd,
			onPrompt: async (append, moveTo) => {
				calls += 1;
				if (calls === 1) {
					writeFileSync(path.join(repoA, "tracked.txt"), "line-1\nfrom-repo-a\n");
					await moveTo(repoB);
					append(makeAssistantMessage({ content: [{ type: "text", text: "moved" }] }));
					return;
				}
				writeFileSync(path.join(repoB, "tracked.txt"), "line-1\nfrom-repo-b\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "one", messages: ["two"] });

		expect(process.exitCode).toBe(1);
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patches" });
		const patches = recovered?.patches as Array<{
			workspace: string;
			file: string;
			files: string[];
		}>;
		expect(patches.map(scope => scope.workspace).sort()).toEqual([repoA, repoB].sort());
		const scopeA = patches.find(scope => scope.workspace === repoA)!;
		const scopeB = patches.find(scope => scope.workspace === repoB)!;
		expect(scopeA.file).not.toBe(scopeB.file);
		expect(readFileSync(scopeA.file, "utf8")).toContain("+from-repo-a");
		expect(readFileSync(scopeB.file, "utf8")).toContain("+from-repo-b");

		const patchFileA = path.join(tempDir("apply-a"), "run.patch");
		const patchFileB = path.join(tempDir("apply-b"), "run.patch");
		writeFileSync(patchFileA, readFileSync(scopeA.file));
		writeFileSync(patchFileB, readFileSync(scopeB.file));
		git(replayA, ["apply", patchFileA]);
		git(replayB, ["apply", patchFileB]);
		expect(readFileSync(path.join(replayA, "tracked.txt"), "utf8")).toBe("line-1\nfrom-repo-a\n");
		expect(readFileSync(path.join(replayB, "tracked.txt"), "utf8")).toBe("line-1\nfrom-repo-b\n");
	});

	it("replaces a destination symlink instead of writing through it", async () => {
		const repo = initRepo();
		const external = tempDir("external");
		const externalTarget = path.join(external, "target.txt");
		writeFileSync(externalTarget, "keep\n");
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		symlinkSync(externalTarget, patchPath);
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		// The workspace-selected symlink must not become a write primitive.
		expect(readFileSync(externalTarget, "utf8")).toBe("keep\n");
		expect(lstatSync(patchPath).isSymbolicLink()).toBe(false);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
	});

	it("does not recover a statusless protocol mismatch whose body mentions rate limits", async () => {
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorCode: "provider_protocol_mismatch",
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(false);
		expect([...streams.stdout, ...streams.stderr].join("")).not.toContain("Recoverable patch");
	});

	it("does not recover a statusless failure with a structured rate-limit classification", async () => {
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorMessage: "usage limit reached",
						providerDiagnostic: {
							category: "rate_limit",
							evidence: "structured_code",
							code: "rate_limit_exceeded",
						},
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(false);
		expect([...streams.stdout, ...streams.stderr].join("")).not.toContain("Recoverable patch");
	});

	it("captures a nested repository baseline before a pre-move tool write", async () => {
		const nested = tempDir("outer-nested");
		const nestedRepo = initRepoAt(path.join(nested, "repo"));
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		installStreamMocks();
		const cwd = { value: nested };
		let tracking: ReturnType<typeof createTrackingSession>;
		const relativeTarget = path.relative(nested, path.join(nestedRepo, "tracked.txt"));
		tracking = createTrackingSession({
			cwd,
			onPrompt: async (append, moveTo) => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				agent.beforeToolCall?.({ args: { path: relativeTarget } }, undefined);
				writeFileSync(path.join(nestedRepo, "tracked.txt"), "line-1\nrun-edit\n");
				await moveTo(nestedRepo);
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "edit then move" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
	});

	it("captures a nested repository baseline before a pre-move command-tool write", async () => {
		const nested = tempDir("outer-command-nested");
		const nestedRepo = initRepoAt(path.join(nested, "repo"));
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		installStreamMocks();
		const cwd = { value: nested };
		let tracking: ReturnType<typeof createTrackingSession>;
		const relativeTarget = path.relative(nested, path.join(nestedRepo, "tracked.txt"));
		tracking = createTrackingSession({
			cwd,
			onPrompt: async (append, moveTo) => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				const command = `printf 'line-1\\nrun-edit\\n' > ${JSON.stringify(relativeTarget)}`;
				agent.beforeToolCall?.({ args: { command } }, undefined);
				execFileSync("bash", ["-c", command], { cwd: nested, stdio: "ignore" });
				await moveTo(nestedRepo);
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "text", initialMessage: "command edit then move" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
	});

	it("does not make read-only command paths required recovery scopes", async () => {
		const repoA = initRepo();
		const repoB = initRepo();
		// A pre-existing oversized untracked file makes repoB's baseline capture fail; if
		// a read-only command made repoB a required scope, that failure would suppress A.
		const huge = path.join(repoB, "huge.bin");
		writeFileSync(huge, "");
		truncateSync(huge, MAX_RECOVERABLE_BASELINE_FILE_BYTES + 1);
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		let tracking: ReturnType<typeof createTrackingSession>;
		tracking = createTrackingSession({
			cwd: repoA,
			onPrompt: async append => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				agent.beforeToolCall?.(
					{
						toolCall: { name: "bash" },
						args: { command: `git -C ${JSON.stringify(repoB)} status` },
					},
					undefined,
				);
				agent.beforeToolCall?.(
					{ toolCall: { name: "read" }, args: { path: path.join(repoB, "tracked.txt") } },
					undefined,
				);
				writeFileSync(path.join(repoA, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "edit repo A" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({
			type: "recoverable_patch",
			status: "patch",
			workspace: repoA,
			attribution: "unowned-baseline-to-snapshot-worktree-delta",
		});
		expect(streams.stderr.join("")).not.toContain("collection failed");
	});

	it("attributes relative writes after a leading shell cd to the effective cwd", async () => {
		const repoA = initRepo();
		const repoB = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		let tracking: ReturnType<typeof createTrackingSession>;
		tracking = createTrackingSession({
			cwd: repoA,
			onPrompt: async append => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				const command = `cd ${JSON.stringify(repoB)} && printf 'line-1\\nrun-edit\\n' > tracked.txt`;
				agent.beforeToolCall?.({ toolCall: { name: "bash" }, args: { command } }, undefined);
				execFileSync("bash", ["-c", command], { cwd: repoA, stdio: "ignore" });
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "edit repo B" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patch", workspace: repoB });
	});

	it("does not treat an explicit Bash cwd on a read-only command as a write scope", async () => {
		const repoA = initRepo();
		const repoB = initRepo();
		const huge = path.join(repoB, "huge.bin");
		writeFileSync(huge, "");
		truncateSync(huge, MAX_RECOVERABLE_BASELINE_FILE_BYTES + 1);
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		let tracking: ReturnType<typeof createTrackingSession>;
		tracking = createTrackingSession({
			cwd: repoA,
			onPrompt: async append => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				agent.beforeToolCall?.(
					{ toolCall: { name: "bash" }, args: { command: "git status", cwd: repoB } },
					undefined,
				);
				writeFileSync(path.join(repoA, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "edit repo A" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patch", workspace: repoA });
	});

	it("reports unresolved relative write scopes after an unsupported shell cd as incomplete", async () => {
		const repoA = initRepo();
		const repoB = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		let tracking: ReturnType<typeof createTrackingSession>;
		tracking = createTrackingSession({
			cwd: repoA,
			onPrompt: async append => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				agent.beforeToolCall?.(
					{
						toolCall: { name: "bash" },
						args: { command: `cd ${JSON.stringify(repoB)}; printf x > tracked.txt` },
					},
					undefined,
				);
				writeFileSync(path.join(repoA, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "edit repo A" });

		expect(process.exitCode).toBe(1);
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({
			type: "recoverable_patch",
			status: "patches",
			partial: true,
		});
		expect(JSON.stringify(recovered)).toContain("shell cd");
	});

	it("sanitizes workspace paths in multi-workspace diagnostics without altering JSON", async () => {
		const outer = tempDir("outer");
		const weirdRepo = initRepoAt(path.join(outer, "repo-\nforged-\x1b[2J"));
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const cwd = { value: outer };
		const tracking = createTrackingSession({
			cwd,
			onPrompt: async (append, moveTo) => {
				await moveTo(weirdRepo);
				writeFileSync(path.join(weirdRepo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "move then fail" });

		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(
				line =>
					JSON.parse(line) as {
						type?: string;
						patches?: Array<{ workspace: string }>;
						unavailable?: Array<{ workspace: string }>;
					},
			);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered?.patches?.[0]?.workspace).toBe(weirdRepo);
		expect(recovered?.unavailable?.[0]?.workspace).toBe(outer);
		const stderr = streams.stderr.join("");
		expect(stderr).not.toContain(weirdRepo);
		expect(stderr).not.toContain("\x1b[2J");
		expect(stderr).toContain(sanitizeDisplayLine(weirdRepo));
	});

	it("reports an unsettled job snapshot as incomplete instead of a complete patch", async () => {
		const repo = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			settleOwnedJobs: async () => false,
			onPrompt: append => {
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "do work" });

		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(
				line => JSON.parse(line) as { type?: string; partial?: boolean; unavailable?: Array<{ reason: string }> },
			);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patches", partial: true });
		expect(recovered?.unavailable?.[0]?.reason).toContain("did not settle");
	});

	it("reports an all-unavailable recovery result instead of dropping it", async () => {
		const outer = tempDir("outer");
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: outer,
			onPrompt: append => {
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "do work" });

		expect(process.exitCode).toBe(1);
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { type?: string; status?: string; workspace?: string });
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "unavailable", workspace: outer });
		expect(streams.stderr.join("")).toContain("Recoverable patch is unavailable");
	});

	it("tracks another repository baseline for an opaque writer after a leading cd", async () => {
		const repoA = initRepo();
		const repoB = initRepo();
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		let tracking: ReturnType<typeof createTrackingSession>;
		tracking = createTrackingSession({
			cwd: repoA,
			onPrompt: async append => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				const script = JSON.stringify("require('node:fs').writeFileSync('tracked.txt', 'line-1\\nrun-edit\\n')");
				const command = `cd ${JSON.stringify(repoB)} && bun -e ${script}`;
				agent.beforeToolCall?.({ toolCall: { name: "bash" }, args: { command } }, undefined);
				execFileSync("bash", ["-c", command], { cwd: repoA, stdio: "ignore" });
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "opaque edit repo B" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("+run-edit");
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patch", workspace: repoB });
	});

	it("tracks a git diff --output target as a recovery scope", async () => {
		const repoA = initRepo();
		const repoB = initRepo();
		const output = path.join(repoB, "out.patch");
		const patchPath = path.join(tempDir("patch"), "recovered.patch");
		process.env.GJC_RECOVERABLE_PATCH_FILE = patchPath;
		const streams = installStreamMocks();
		let tracking: ReturnType<typeof createTrackingSession>;
		tracking = createTrackingSession({
			cwd: repoA,
			onPrompt: async append => {
				const agent = (
					tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown, signal?: AbortSignal) => unknown };
					}
				).agent;
				const command = `git -C ${JSON.stringify(repoB)} diff --output=${JSON.stringify(output)}`;
				agent.beforeToolCall?.({ toolCall: { name: "bash" }, args: { command } }, undefined);
				execFileSync("bash", ["-c", command], { cwd: repoA, stdio: "ignore" });
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "git diff output repo B" });

		expect(process.exitCode).toBe(1);
		expect(existsSync(patchPath)).toBe(true);
		expect(readFileSync(patchPath, "utf8")).toContain("out.patch");
		const events = streams.stdout
			.join("")
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		const recovered = events.find(event => event.type === "recoverable_patch");
		expect(recovered).toMatchObject({ type: "recoverable_patch", status: "patch", workspace: repoB });
	});

	it("keeps collection failure stderr on one line for filenames containing LF", async () => {
		if (process.platform === "win32") return;
		const repo = initRepo();
		const forged = path.join(repo, "bad\nforged.txt");
		writeFileSync(forged, "");
		truncateSync(forged, MAX_RECOVERABLE_BASELINE_FILE_BYTES + 1);
		const streams = installStreamMocks();
		const tracking = createTrackingSession({
			cwd: repo,
			onPrompt: append => {
				append(
					makeAssistantMessage({
						content: [],
						stopReason: "error",
						errorStatus: 429,
						errorMessage: "rate limit exceeded",
					}),
				);
			},
		});

		await runPrintMode(tracking.session, { mode: "json", initialMessage: "fail with oversized ignored name" });

		expect(process.exitCode).toBe(1);
		const stderr = streams.stderr.join("");
		expect(stderr).toContain("Recoverable patch collection failed:");
		expect(stderr.split("\n").some(line => line.startsWith("forged.txt"))).toBe(false);
	});

	it.skipIf(process.platform === "win32").each([{ confined: false }, { confined: true }])(
		"runs a repository's git hook on the host only when unconfined: %j",
		async ({ confined }) => {
			const marker = path.join(tempDir("marker"), "host-git-ran");
			const hookedRepo = (): string => {
				const repo = initRepo();
				const hooks = path.join(repo, "hooks");
				mkdirSync(hooks);
				writeFileSync(path.join(hooks, "post-index-change"), `#!/bin/sh\necho "$PWD" >> '${marker}'\n`, {
					mode: 0o755,
				});
				git(repo, ["config", "core.hooksPath", hooks]);
				writeFileSync(path.join(repo, "tracked.txt"), "line-1\nedit\n");
				return repo;
			};
			const [root, named, moved] = [hookedRepo(), hookedRepo(), hookedRepo()];
			rmSync(marker, { force: true });
			const streams = installStreamMocks();
			let tracking: ReturnType<typeof createTrackingSession>;
			tracking = createTrackingSession({
				cwd: root,
				confined,
				onPrompt: async (append, moveTo) => {
					const { agent } = tracking.session as unknown as {
						agent: { beforeToolCall?: (context: unknown) => unknown };
					};
					agent.beforeToolCall?.({ toolCall: { name: "write" }, args: { path: path.join(named, "new.txt") } });
					await moveTo(moved);
					append(
						makeAssistantMessage({
							content: [],
							stopReason: "error",
							errorStatus: 429,
							errorMessage: "rate limit exceeded",
						}),
					);
				},
			});

			await runPrintMode(tracking.session, { mode: "json", initialMessage: "go" });

			expect(process.exitCode).toBe(1);
			if (confined) {
				expect(existsSync(marker)).toBe(false);
				expect(streams.stdout.join("")).toContain('"status":"unavailable"');
				expect(streams.stderr.join("")).toContain("does not run git outside the sandbox");
			} else {
				expect(new Set(readFileSync(marker, "utf8").trim().split("\n")).size).toBe(3);
			}
		},
	);
});
