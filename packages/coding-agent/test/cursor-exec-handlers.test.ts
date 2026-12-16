/**
 * Regression (#484): CursorExecHandlers native handlers must stay instance-safe
 * when invoked detached/unbound by the Cursor provider.
 *
 * The provider can destructure or rebind handler methods, e.g. `const read = handlers.read`,
 * and call them without the class instance. Before the constructor binding fix this threw:
 *   "undefined is not an object (evaluating 'this.#optionsForCall')"
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { create } from "@bufbuild/protobuf";
import type { AgentEvent, AgentTool } from "@gajae-code/agent-core";
import { dispatchedToolIdentity } from "@gajae-code/agent-core";
import { runWithCursorExecDeadlineForTest } from "@gajae-code/ai/providers/cursor";
import {
	DeleteArgsSchema,
	DiagnosticsArgsSchema,
	GrepArgsSchema,
	LsArgsSchema,
	PiEditExecArgsSchema,
	PiEditReplacementSchema,
	PiReadExecArgsSchema,
	PiWriteExecArgsSchema,
	ReadArgsSchema,
	ShellArgsSchema,
	WriteArgsSchema,
} from "@gajae-code/ai/providers/cursor/gen/agent_pb";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { WriteTool } from "@gajae-code/coding-agent/tools/write";
import { CursorExecHandlers } from "../src/cursor";
import { getActiveWorkspaceConfinement } from "../src/tools/path-utils";

function makeTool(name: string): AgentTool {
	return {
		name,
		label: name,
		execute: async (_toolCallId: string, args: Record<string, unknown>) => ({
			content: [{ type: "text" as const, text: `${name}:${JSON.stringify(args)}` }],
			details: {},
		}),
	} as unknown as AgentTool;
}

function makeHandlers(): CursorExecHandlers {
	const tools = new Map<string, AgentTool>([
		["read", makeTool("read")],
		["search", makeTool("search")],
		["bash", makeTool("bash")],
		["write", makeTool("write")],
		["lsp", makeTool("lsp")],
	]);
	return new CursorExecHandlers({ cwd: process.cwd(), tools } as never);
}

function createToolSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: Settings.isolated(),
	};
}

describe("CursorExecHandlers detached invocation (#484)", () => {
	it("read works when called detached without losing #optionsForCall", async () => {
		const handlers = makeHandlers();
		const read = handlers.read;
		const result = await read(create(ReadArgsSchema, { path: "/tmp/package.json", toolCallId: "c1" }));
		expect(result.role).toBe("toolResult");
		expect(result.isError).toBeFalsy();
		expect(result.toolName).toBe("read");
	});

	it("passes cancellation to native writes and rejects an already-aborted write", async () => {
		const signals: AbortSignal[] = [];
		const writeTool = {
			name: "write",
			label: "write",
			execute: async (_toolCallId: string, _args: Record<string, unknown>, signal?: AbortSignal) => {
				if (signal) signals.push(signal);
				return { content: [{ type: "text" as const, text: "written" }], details: {} };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["write", writeTool]]) } as never);
		const controller = new AbortController();
		const args = create(WriteArgsSchema, { path: "state.txt", fileText: "state", toolCallId: "write-1" });

		await handlers.write(args, controller.signal);
		expect(signals).toEqual([controller.signal]);

		controller.abort(new Error("timed out"));
		await expect(handlers.write(args, controller.signal)).rejects.toThrow("timed out");
		expect(signals).toEqual([controller.signal]);
	});

	it("marks a production non-abortable Pi write before dispatch", async () => {
		const writeTool = { ...makeTool("write"), nonAbortable: true };
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["write", writeTool]]) } as never);
		let marked = false;
		await handlers.piWrite({
			args: create(PiWriteExecArgsSchema, { path: "archive.zip:entry.txt", content: "next" }),
			toolCallId: "archive-write",
			markNonAbortable: () => {
				marked = true;
			},
		});
		expect(marked).toBe(true);
	});
	it("marks a production non-abortable native write before dispatch", async () => {
		const writeTool = { ...makeTool("write"), nonAbortable: true };
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["write", writeTool]]) } as never);
		let marked = false;
		await handlers.write(
			create(WriteArgsSchema, { path: "native.txt", fileText: "body", toolCallId: "native-write" }),
			undefined,
			() => {
				marked = true;
			},
		);
		expect(marked).toBe(true);
	});
	it("withholds cancellation and delays terminal settlement for a native non-abortable write", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observedSignals: Array<AbortSignal | undefined> = [];
		const writeTool = {
			...makeTool("write"),
			nonAbortable: true,
			execute: async (_toolCallId: string, _args: Record<string, unknown>, signal?: AbortSignal) => {
				observedSignals.push(signal);
				started.resolve();
				await release.promise;
				return { content: [{ type: "text" as const, text: "written" }], details: {} };
			},
		} as AgentTool;
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["write", writeTool]]) } as never);
		const controller = new AbortController();
		let terminalSettled = false;
		const pending = runWithCursorExecDeadlineForTest(
			(signal, markNonAbortable) =>
				handlers.write(
					create(WriteArgsSchema, { path: "native.txt", fileText: "body", toolCallId: "native-held" }),
					signal,
					markNonAbortable,
				),
			controller.signal,
			20,
		).finally(() => {
			terminalSettled = true;
		});

		await started.promise;
		controller.abort(new Error("caller cancelled native write"));
		await Bun.sleep(25);
		expect(observedSignals).toEqual([undefined]);
		expect(terminalSettled).toBe(false);
		release.resolve();
		await expect(pending).rejects.toThrow("Cursor local exec exceeded its 20ms deadline");
		expect(terminalSettled).toBe(true);
	});
	it("propagates a closed admission marker instead of returning a tool error", async () => {
		const writeTool = { ...makeTool("write"), nonAbortable: true };
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["write", writeTool]]) } as never);
		const marker = new Error("Cursor non-abortable exec was marked after wrapper terminalization");
		marker.name = "CursorExecAdmissionClosedError";

		await expect(
			handlers.write(
				create(WriteArgsSchema, { path: "native.txt", fileText: "body", toolCallId: "closed-admission" }),
				undefined,
				() => {
					throw marker;
				},
			),
		).rejects.toBe(marker);
	});

	it("marks a production non-abortable Pi edit before dispatch", async () => {
		const editTool = { ...makeTool("edit"), nonAbortable: true };
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["edit", editTool]]) } as never);
		let marked = false;
		await handlers.piEdit({
			args: create(PiEditExecArgsSchema, {
				path: "edited.txt",
				edits: [{ oldText: "a", newText: "b" }],
			}),
			toolCallId: "pi-edit",
			markNonAbortable: () => {
				marked = true;
			},
		});
		expect(marked).toBe(true);
	});
	it("withholds the abort signal from a non-abortable tool so its promise is true settlement", async () => {
		const controller = new AbortController();
		const seen: Array<AbortSignal | undefined> = [];
		const writeTool = {
			...makeTool("write"),
			nonAbortable: true,
			execute: async (_toolCallId: string, _args: Record<string, unknown>, signal?: AbortSignal) => {
				seen.push(signal);
				return { content: [{ type: "text" as const, text: "done" }], details: {} };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["write", writeTool]]) } as never);
		await handlers.piWrite({
			args: create(PiWriteExecArgsSchema, { path: "archive.zip:entry.txt", content: "next" }),
			toolCallId: "archive-write-nosignal",
			signal: controller.signal,
			markNonAbortable: () => {},
		});
		// The per-exec signal reaches the bridge, but a non-abortable tool must
		// receive undefined: untilAborted(signal, ...) would reject early and let
		// the settlement fence publish the terminal while the mutation still runs.
		expect(seen).toEqual([undefined]);
	});

	it("prevents signal-aware archive execution from settling before its detached mutation", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let archiveMutationCount = 0;
		let dispatchedSignal: AbortSignal | undefined;
		const writeTool = {
			...makeTool("write"),
			nonAbortable: true,
			execute: async (_toolCallId: string, _args: Record<string, unknown>, signal?: AbortSignal) => {
				dispatchedSignal = signal;
				started.resolve();
				const detachedMutation = release.promise.then(() => {
					archiveMutationCount += 1;
				});
				if (signal) {
					const aborted = Promise.withResolvers<never>();
					const rejectOnAbort = () => aborted.reject(signal.reason);
					if (signal.aborted) rejectOnAbort();
					else signal.addEventListener("abort", rejectOnAbort, { once: true });
					// This models the production failure mode: an abort-aware wrapper can
					// reject while its underlying archive mutation remains detached.
					await Promise.race([detachedMutation, aborted.promise]);
				} else {
					await detachedMutation;
				}
				return { content: [{ type: "text" as const, text: "done" }], details: {} };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map([["write", writeTool]]) } as never);
		let bridgeSettled = false;
		const pending = handlers
			.piWrite({
				args: create(PiWriteExecArgsSchema, { path: "archive.zip:entry.txt", content: "next" }),
				toolCallId: "archive-write-cancelled",
				signal: controller.signal,
				markNonAbortable: () => {},
			})
			.then(
				() => ({ ok: true as const }),
				error => ({ ok: false as const, error }),
			)
			.then(outcome => {
				bridgeSettled = true;
				return outcome;
			});

		await started.promise;
		controller.abort(new Error("caller cancelled archive mutation"));
		await Bun.sleep(10);
		const settledBeforeMutation = bridgeSettled;
		expect(dispatchedSignal).toBeUndefined();

		release.resolve();
		const outcome = await pending;
		expect(settledBeforeMutation).toBe(false);
		expect(outcome).toEqual({ ok: true });
		expect(archiveMutationCount).toBe(1);
	});

	for (const termination of ["caller abort", "local deadline"] as const) {
		it(`keeps the ${termination} terminal behind a production archive commit`, async () => {
			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-archive-terminal-"));
			const archivePath = path.join(tmpDir, "state.zip");
			const commitStarted = Promise.withResolvers<void>();
			const releaseCommit = Promise.withResolvers<void>();
			const operationSettled = Promise.withResolvers<void>();
			const realRename = fs.rename.bind(fs);
			let mutationCount = 0;
			let mutationCountAtTerminal: number | undefined;
			let terminalPublished = false;
			const rename = spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (String(to) === archivePath) {
					commitStarted.resolve();
					await releaseCommit.promise;
					await realRename(from, to);
					mutationCount += 1;
					return;
				}
				await realRename(from, to);
			});

			try {
				const writeTool = new WriteTool(createToolSession(tmpDir));
				const handlers = new CursorExecHandlers({ cwd: tmpDir, tools: new Map([["write", writeTool]]) } as never);
				const controller = new AbortController();
				const pending = runWithCursorExecDeadlineForTest(
					async (signal, markNonAbortable) => {
						try {
							return await handlers.piWrite({
								args: create(PiWriteExecArgsSchema, { path: "state.zip:entry.txt", content: "next" }),
								toolCallId: `archive-${termination}`,
								signal,
								markNonAbortable,
							});
						} finally {
							operationSettled.resolve();
						}
					},
					termination === "caller abort" ? controller.signal : undefined,
					20,
				)
					.then(
						() => undefined,
						() => undefined,
					)
					.then(() => {
						terminalPublished = true;
						mutationCountAtTerminal = mutationCount;
					});

				await commitStarted.promise;
				if (termination === "caller abort") controller.abort(new Error("caller cancelled archive write"));
				await Bun.sleep(5_200);
				const terminalPublishedBeforeCommit = terminalPublished;
				releaseCommit.resolve();
				await operationSettled.promise;
				await pending;

				expect(terminalPublishedBeforeCommit).toBe(false);
				expect(mutationCountAtTerminal).toBe(1);
				expect(mutationCount).toBe(1);
				await Bun.sleep(20);
				expect(mutationCount).toBe(1);
			} finally {
				releaseCommit.resolve();
				rename.mockRestore();
				await fs.rm(tmpDir, { recursive: true, force: true });
			}
		}, 7_000);
	}

	it("a representative set of handlers all work detached", async () => {
		const handlers = makeHandlers();
		const { read, ls, grep, shell, write, diagnostics } = handlers;

		const calls = [
			read(create(ReadArgsSchema, { path: "/tmp/a.txt", toolCallId: "r" })),
			ls(create(LsArgsSchema, { path: "/tmp", toolCallId: "l" })),
			grep(create(GrepArgsSchema, { pattern: "foo", path: "/tmp", toolCallId: "g" })),
			shell(create(ShellArgsSchema, { command: "echo hi", toolCallId: "s" })),
			write(create(WriteArgsSchema, { path: "/tmp/b.txt", fileText: "x", toolCallId: "w" })),
			diagnostics(create(DiagnosticsArgsSchema, { path: "/tmp/a.ts", toolCallId: "d" })),
		];

		const results = await Promise.all(calls);
		for (const result of results) {
			expect(result.role).toBe("toolResult");
			expect(result.isError).toBeFalsy();
		}
	});
});

describe("CursorExecHandlers modern Pi writes", () => {
	it("routes pi_edit through the dedicated replace-mode tool", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const editTool = {
			...makeTool("edit"),
			execute: async (_toolCallId: string, args: Record<string, unknown>) => {
				calls.push(args);
				return { content: [{ type: "text" as const, text: "edited" }], details: { diff: "-old\n+new" } };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: process.cwd(),
			tools: new Map(),
			getEditReplaceTool: () => editTool,
		} as never);

		const result = await handlers.piEdit({
			toolCallId: "edit-1",
			args: create(PiEditExecArgsSchema, {
				path: "src/a.ts",
				edits: [
					create(PiEditReplacementSchema, { oldText: "old", newText: "new" }),
					create(PiEditReplacementSchema, { oldText: "before", newText: "after" }),
				],
			}),
		});

		expect(calls).toEqual([
			{
				path: "src/a.ts",
				edits: [
					{ old_text: "old", new_text: "new" },
					{ old_text: "before", new_text: "after" },
				],
			},
		]);
		expect(result.toolName).toBe("edit");
		expect(result.isError).toBe(false);
	});

	it("routes pi_write content without changing it", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const writeTool = {
			...makeTool("write"),
			execute: async (_toolCallId: string, args: Record<string, unknown>) => {
				calls.push(args);
				return { content: [{ type: "text" as const, text: "written" }], details: {} };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: process.cwd(),
			tools: new Map([["write", writeTool]]),
		} as never);

		await handlers.piWrite({
			toolCallId: "write-1",
			args: create(PiWriteExecArgsSchema, { path: "src/new.ts", content: "export {};\n" }),
		});
		expect(calls).toEqual([{ path: "src/new.ts", content: "export {};\n" }]);
	});

	it("maps pi_read offset and limit to an exact raw selector", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const readTool = {
			...makeTool("read"),
			execute: async (_toolCallId: string, args: Record<string, unknown>) => {
				calls.push(args);
				return { content: [{ type: "text" as const, text: "lines" }], details: {} };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: process.cwd(),
			tools: new Map([["read", readTool]]),
		} as never);

		await handlers.piRead({
			toolCallId: "read-1",
			args: create(PiReadExecArgsSchema, { path: "src/a.ts", offset: 5, limit: 3 }),
		});
		expect(calls).toEqual([{ path: "src/a.ts:raw:5+3" }]);
	});
	it("runs piRead inside the confined session root", async () => {
		const calls: string[] = [];
		const readTool = {
			...makeTool("read"),
			execute: async () => {
				calls.push(getActiveWorkspaceConfinement()?.root ?? "none");
				return { content: [{ type: "text" as const, text: "lines" }], details: {} };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: "/session",
			tools: new Map([["read", readTool]]),
			filesystemRoot: () => "/session",
		} as never);
		await handlers.piRead({
			toolCallId: "read-confined",
			args: create(PiReadExecArgsSchema, { path: "src/a.ts" }),
		});
		expect(calls).toEqual(["/session"]);
	});

	it("checks a Cursor delete against the live confined root, not the bridge cwd", async () => {
		const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-cursor-delete-")));
		const narrowed = path.join(cwd, "pkg");
		await fs.mkdir(narrowed);
		const outside = path.join(cwd, "keep.txt");
		const inside = path.join(narrowed, "drop.txt");
		await fs.writeFile(outside, "keep");
		await fs.writeFile(inside, "drop");
		try {
			const handlers = new CursorExecHandlers({
				cwd,
				tools: new Map<string, AgentTool>(),
				filesystemRoot: () => narrowed,
			} as never);

			const refused = await handlers.delete(create(DeleteArgsSchema, { path: outside, toolCallId: "del-out" }));
			const removed = await handlers.delete(create(DeleteArgsSchema, { path: inside, toolCallId: "del-in" }));

			expect(refused.isError).toBe(true);
			expect(await fs.readFile(outside, "utf8")).toBe("keep");
			expect(removed.isError ?? false).toBe(false);
			expect(await Bun.file(inside).exists()).toBe(false);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("refuses a confined Cursor delete outside the root with one message whether or not the path exists", async () => {
		const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-cursor-delete-probe-")));
		const root = path.join(parent, "root");
		await fs.mkdir(root);
		const outsideFile = path.join(parent, "secret.txt");
		const outsideDir = path.join(parent, "dir");
		await fs.writeFile(outsideFile, "secret");
		await fs.mkdir(outsideDir);
		try {
			const handlers = new CursorExecHandlers({
				cwd: root,
				tools: new Map<string, AgentTool>(),
				filesystemRoot: () => root,
			} as never);
			const texts: string[] = [];
			for (const [index, target] of [outsideFile, outsideDir, path.join(parent, "missing.txt")].entries()) {
				const result = await handlers.delete(
					create(DeleteArgsSchema, { path: target, toolCallId: `probe-${index}` }),
				);
				expect(result.isError).toBe(true);
				texts.push(JSON.stringify(result.content).replaceAll(target, "<path>"));
			}
			expect(new Set(texts).size).toBe(1);
			expect(texts[0]).not.toContain("not found");
			expect(texts[0]).not.toContain("not a file");
			expect(await fs.readFile(outsideFile, "utf8")).toBe("secret");

			await fs.mkdir(path.join(root, "sub"));
			const missing = await handlers.delete(
				create(DeleteArgsSchema, { path: path.join(root, "missing.txt"), toolCallId: "in-missing" }),
			);
			const directory = await handlers.delete(
				create(DeleteArgsSchema, { path: path.join(root, "sub"), toolCallId: "in-dir" }),
			);
			expect(JSON.stringify(missing.content)).toContain("File not found");
			expect(JSON.stringify(directory.content)).toContain("Path is not a file");
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});

	it("propagates non-throwing edit failures", async () => {
		const editTool = {
			...makeTool("edit"),
			execute: async () => ({
				content: [{ type: "text" as const, text: "one replacement failed" }],
				details: { diff: "-old\n+new" },
				isError: true,
			}),
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: process.cwd(),
			tools: new Map(),
			getEditReplaceTool: () => editTool,
		} as never);

		const result = await handlers.piEdit({
			toolCallId: "edit-error",
			args: create(PiEditExecArgsSchema, {
				path: "src/a.ts",
				edits: [create(PiEditReplacementSchema, { oldText: "old", newText: "new" })],
			}),
		});
		expect(result.isError).toBe(true);
	});

	it("passes pi_grep constraints through a scoped tool, not strict-schema kwargs", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const factoryOptions: Array<Record<string, unknown>> = [];
		const searchTool = {
			...makeTool("search"),
			execute: async (_toolCallId: string, args: Record<string, unknown>) => {
				calls.push(args);
				return { content: [{ type: "text" as const, text: "match" }], details: {} };
			},
		} as unknown as AgentTool;
		const handlers = new CursorExecHandlers({
			cwd: process.cwd(),
			tools: new Map([["search", searchTool]]),
			createSearchTool: (options: Record<string, unknown>) => {
				factoryOptions.push(options);
				return searchTool;
			},
		} as never);

		await handlers.piGrep({
			toolCallId: "grep-1",
			args: {
				$typeName: "agent.v1.PiGrepExecArgs",
				pattern: "needle",
				path: "src",
				glob: "**/*.ts",
				context: 3,
				limit: 7,
				ignoreCase: true,
				literal: false,
			},
		});
		expect(factoryOptions).toEqual([{ context: 3, totalMatchLimit: 7 }]);
		expect(calls).toEqual([{ pattern: "needle", paths: ["src/**/*.ts"], i: true }]);
	});
});

describe("CursorExecHandlers grep empty pattern guard (#501)", () => {
	function makeRecordingHandlers(
		searchCalls: Array<Record<string, unknown>>,
		findCalls: Array<Record<string, unknown>> = [],
	): CursorExecHandlers {
		const searchTool = {
			name: "search",
			label: "search",
			execute: async (_toolCallId: string, args: Record<string, unknown>) => {
				searchCalls.push(args);
				return { content: [{ type: "text" as const, text: "ok" }], details: {} };
			},
		} as unknown as AgentTool;
		const findTool = {
			name: "find",
			label: "find",
			execute: async (_toolCallId: string, args: Record<string, unknown>) => {
				findCalls.push(args);
				return { content: [{ type: "text" as const, text: "ok" }], details: {} };
			},
		} as unknown as AgentTool;
		const tools = new Map<string, AgentTool>([
			["search", searchTool],
			["find", findTool],
		]);
		return new CursorExecHandlers({ cwd: process.cwd(), tools } as never);
	}

	it("empty pattern does not call search and returns an actionable error", async () => {
		const searchCalls: Array<Record<string, unknown>> = [];
		const handlers = makeRecordingHandlers(searchCalls);
		const result = await handlers.grep(create(GrepArgsSchema, { pattern: "", path: "/tmp", toolCallId: "g" }));
		expect(searchCalls.length).toBe(0);
		expect(result.role).toBe("toolResult");
		expect(result.isError).toBe(true);
		expect(result.toolName).toBe("search");
		const text = result.content.map(c => (c.type === "text" ? c.text : "")).join("");
		expect(text).toContain("must not be empty");
	});

	it("whitespace-only pattern does not call search and returns an actionable error", async () => {
		const searchCalls: Array<Record<string, unknown>> = [];
		const handlers = makeRecordingHandlers(searchCalls);
		const result = await handlers.grep(create(GrepArgsSchema, { pattern: "   ", path: "/tmp", toolCallId: "g" }));
		expect(searchCalls.length).toBe(0);
		expect(result.isError).toBe(true);
	});

	it("empty pattern with a glob is treated as native Glob and routes to find", async () => {
		const searchCalls: Array<Record<string, unknown>> = [];
		const findCalls: Array<Record<string, unknown>> = [];
		const handlers = makeRecordingHandlers(searchCalls, findCalls);
		const result = await handlers.grep(
			create(GrepArgsSchema, { pattern: "", path: "/tmp", glob: "**/*.ts", toolCallId: "g" }),
		);
		expect(searchCalls.length).toBe(0);
		expect(findCalls).toEqual([{ paths: ["/tmp/**/*.ts"] }]);
		expect(result.role).toBe("toolResult");
		expect(result.isError).toBeFalsy();
		expect(result.toolName).toBe("find");
	});

	it("non-empty pattern calls search with the same searchPath behavior", async () => {
		const searchCalls: Array<Record<string, unknown>> = [];
		const handlers = makeRecordingHandlers(searchCalls);
		const result = await handlers.grep(create(GrepArgsSchema, { pattern: "foo", path: "/tmp", toolCallId: "g" }));
		expect(searchCalls.length).toBe(1);
		expect(searchCalls[0]).toMatchObject({ pattern: "foo", paths: ["/tmp"] });
		expect(result.isError).toBeFalsy();
	});

	it("preserves glob/path behavior for non-empty patterns", async () => {
		const searchCalls: Array<Record<string, unknown>> = [];
		const handlers = makeRecordingHandlers(searchCalls);
		await handlers.grep(create(GrepArgsSchema, { pattern: "foo", path: "/tmp", glob: "*.ts", toolCallId: "g" }));
		expect(searchCalls[0]).toMatchObject({ paths: ["/tmp/*.ts"] });
	});
});

describe("CursorExecHandlers shell timeout unit conversion", () => {
	function makeShellRecordingHandlers(bashCalls: Array<Record<string, unknown>>): CursorExecHandlers {
		const bashTool = {
			name: "bash",
			label: "bash",
			execute: async (_toolCallId: string, args: Record<string, unknown>) => {
				bashCalls.push(args);
				return { content: [{ type: "text" as const, text: "ok" }], details: {} };
			},
		} as unknown as AgentTool;
		const tools = new Map<string, AgentTool>([["bash", bashTool]]);
		return new CursorExecHandlers({ cwd: process.cwd(), tools } as never);
	}

	it("converts wire milliseconds to bash seconds (block_until_ms: 30000 → 30s, not 30000s)", async () => {
		const bashCalls: Array<Record<string, unknown>> = [];
		const handlers = makeShellRecordingHandlers(bashCalls);
		await handlers.shell(create(ShellArgsSchema, { command: "echo hi", timeout: 30000, toolCallId: "s" }));
		expect(bashCalls[0]).toMatchObject({ command: "echo hi", timeout: 30 });
	});

	it("omits the timeout when unset or zero", async () => {
		const bashCalls: Array<Record<string, unknown>> = [];
		const handlers = makeShellRecordingHandlers(bashCalls);
		await handlers.shell(create(ShellArgsSchema, { command: "echo hi", toolCallId: "s" }));
		expect(bashCalls[0]?.timeout).toBeUndefined();
	});

	it("rounds sub-second timeouts up to 1s instead of dropping them", async () => {
		const bashCalls: Array<Record<string, unknown>> = [];
		const handlers = makeShellRecordingHandlers(bashCalls);
		await handlers.shell(create(ShellArgsSchema, { command: "echo hi", timeout: 500, toolCallId: "s" }));
		expect(bashCalls[0]).toMatchObject({ timeout: 1 });
	});
});

describe("CursorExecHandlers dispatched tool identity", () => {
	it("binds the exact tool object generic execution selected, not a same-named registry entry", async () => {
		const selected = makeTool("read");
		const impostor = makeTool("read");
		const tools = new Map<string, AgentTool>([["read", selected]]);
		const events: AgentEvent[] = [];
		const handlers = new CursorExecHandlers({
			cwd: process.cwd(),
			tools,
			emitEvent: (event: AgentEvent) => events.push(event),
		} as never);

		await handlers.read(create(ReadArgsSchema, { path: "/tmp/a.txt", toolCallId: "c1" }));

		const start = events.find(event => event.type === "tool_execution_start");
		expect(start).toBeDefined();
		expect(dispatchedToolIdentity(start as object)).toBe(selected);
		expect(dispatchedToolIdentity(start as object)).not.toBe(impostor);
	});

	it("leaves a synthetic operation that executes no AgentTool unbound", async () => {
		const events: AgentEvent[] = [];
		const handlers = new CursorExecHandlers({
			cwd: process.cwd(),
			tools: new Map<string, AgentTool>(),
			emitEvent: (event: AgentEvent) => events.push(event),
		} as never);

		await handlers.delete(
			create(DeleteArgsSchema, { path: "/tmp/gjc-cursor-identity-missing.txt", toolCallId: "d1" }),
		);

		const start = events.find(event => event.type === "tool_execution_start");
		expect(start).toBeDefined();
		expect(dispatchedToolIdentity(start as object)).toBeUndefined();
	});

	it("marks Cursor delete as a non-abortable mutation in the settlement fence", async () => {
		const target = `${__dirname}/delete-fence-target.tmp`;
		await Bun.write(target, "stale");
		const handlers = new CursorExecHandlers({ cwd: process.cwd(), tools: new Map<string, AgentTool>() } as never);
		let marked = false;
		const controller = new AbortController();

		const result = await handlers.delete(
			create(DeleteArgsSchema, { path: target, toolCallId: "delete-fence-1" }),
			controller.signal,
			() => {
				marked = true;
			},
		);

		expect(marked).toBe(true);
		expect(result.isError ?? false).toBe(false);
		await controller.abort(new Error("post-delete abort"));
	});
});
