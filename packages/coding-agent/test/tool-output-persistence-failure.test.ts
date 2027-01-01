import { describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { formatAsyncResultForFollowUp } from "@gajae-code/coding-agent/async/result-formatting";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { wrapUntrustedContent } from "@gajae-code/coding-agent/session/messages";
import { createReadonlySessionManager, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { OutputSink, type TerminalArtifactPublishResult } from "@gajae-code/coding-agent/session/streaming-output";
import { formatTruncationFooter, wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";
import { withTimeout } from "@gajae-code/utils";

const secret = "persistence-test-secret-value";
const full = wrapUntrustedContent(`HEAD\n${"payload 한글\n".repeat(2000)}${secret}-sensitive-suffix-private-end TAIL`);
const maskedFull = full.replace(`${secret}-sensitive-suffix-private-end`, "[REDACTED]");
const image = { type: "image", data: "YWJj", mimeType: "image/png" } as const;

test("failed spill masks dense nested secrets, suffixes and bridged overlaps before cutting", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-excerpt-secrets-"));
	const settings = Settings.isolated({
		"secrets.enabled": true,
		"tools.artifactSpillThreshold": 256,
		"tools.maxInlineResultBytes": 1,
	});
	const project = vi.spyOn(settings, "getCwd").mockReturnValue(cwd);
	const agent = vi.spyOn(settings, "getAgentDir").mockReturnValue(path.join(cwd, "agent"));
	const manager = SessionManager.inMemory();
	const publish = vi.fn(async (_content: string, _toolType: string) => {
		throw new Error("offline");
	});
	const save = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => publish);
	try {
		const secrets = Array.from({ length: 600 }, (_, i) => "a".repeat(i + 1));
		// xy is inherited at the nonterminal zxy; bcdef bridges bc and de.
		secrets.push("xy", "zxyq", "bc", "de", "bcdef", "한글한");
		await Bun.write(
			path.join(cwd, ".gjc", "secrets.yml"),
			secrets.map(value => `- type: plain\n  content: "${value}"`).join("\n"),
		);
		const text = `${"a".repeat(262145)}|zxy|bcdef|bcde|한글한글한`;
		const tool = wrapToolWithMetaNotice({
			name: "probe",
			description: "",
			parameters: {},
			execute: async () => ({ content: [{ type: "text", text }] }),
		} as unknown as AgentTool);
		const result = await tool.execute("call", {}, undefined, undefined, {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as AgentToolContext);
		expect(publish.mock.calls).toEqual([
			["[REDACTED]|z[REDACTED]|[REDACTED]|[REDACTED][REDACTED]|[REDACTED]", "probe"],
		]);
		const block = result.content[0];
		if (block.type !== "text") throw new Error("Missing text excerpt");
		expect(block.text).toStartWith("[REDACTED]|z[REDACTED]|[REDACTED]|[REDACTED][REDACTED]|[REDACTED]");
		expect(block.text).toContain("Artifact storage failed");
		expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(1024);
	} finally {
		save.mockRestore();
		agent.mockRestore();
		project.mockRestore();
		await manager.close();
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"keeps cancellation and a bounded excerpt when the session directory denies publication",
	async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-denied-spill-"));
		const manager = SessionManager.create(process.cwd(), dir);
		const abort = new AbortController();
		const execute = vi.fn(async () => {
			abort.abort();
			return {
				content: [{ type: "text", text: "output".repeat(4000) }],
				isError: true,
				details: { cancelled: true },
			};
		});
		const tool = wrapToolWithMetaNotice({
			name: "probe",
			description: "",
			parameters: {},
			execute,
		} as unknown as AgentTool);
		try {
			await manager.ensureOnDisk();
			const root = manager.getArtifactsDir();
			if (!root) throw new Error("missing artifact root");
			await fs.mkdir(root, { recursive: true, mode: 0o700 });
			// Deny traversal above the artifact directory, which the writer itself can secure.
			await fs.chmod(dir, 0o000);
			try {
				await expect(fs.writeFile(path.join(root, "probe"), "denied")).rejects.toMatchObject({ code: "EACCES" });
				const save = vi.spyOn(manager, "captureArtifactPublication");
				try {
					const result = await tool.execute("call", {}, abort.signal, undefined, {
						settings: Settings.isolated({ "tools.artifactSpillThreshold": 1, "tools.maxInlineResultBytes": 1 }),
						sessionManager: createReadonlySessionManager(manager),
					} as AgentToolContext);
					expect(execute).toHaveBeenCalledTimes(1);
					expect(save).toHaveBeenCalledTimes(1);
					expect(result).toMatchObject({ isError: true, details: { cancelled: true } });
					const block = result.content[0];
					if (block.type !== "text") throw new Error("expected cancellation excerpt");
					expect(block.text).toContain("Artifact storage failed");
					expect(block.text).not.toContain("artifact://");
					expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(1024);
				} finally {
					save.mockRestore();
				}
			} finally {
				await fs.chmod(dir, 0o700);
			}
		} finally {
			await manager.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	},
);

for (const [path, name, cap] of [
	["threshold", "probe", 0],
	["backstop", "read", 1],
	["threshold and backstop", "probe", 1],
] as const) {
	describe(`tool output persistence: ${path}`, () => {
		for (const outcome of [
			"throw",
			"reject",
			"saved",
			"undefined",
			"standalone",
			"pending-resolve",
			"pending-reject",
		] as const) {
			test(outcome, async () => {
				const pending = outcome === "pending-resolve" || outcome === "pending-reject";
				const deferred = Promise.withResolvers<string | undefined>();
				let run: Promise<AgentToolResult> | undefined;
				const original: AgentToolResult = {
					content: [image, { type: "text", text: full }],
					isError: outcome === "reject" || outcome === "pending-reject",
					details: { exitCode: 42, meta: { source: { type: "path", value: "probe.txt" } } },
				};
				const execute = vi.fn(async () => original);
				const tool = wrapToolWithMetaNotice({
					name,
					description: "",
					parameters: {},
					execute,
				} as unknown as AgentTool);
				const manager = SessionManager.inMemory();
				const publish = vi.fn((_content: string, _toolType: string) => {
					if (pending) return deferred.promise;
					const error = new Error("/private/session artifact://bogus");
					if (outcome === "throw") throw error;
					if (outcome === "reject") return Promise.reject(error);
					return Promise.resolve(outcome === "saved" ? "real-id" : undefined);
				});
				const save = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => publish);
				const previous = process.env.GJC_PERSISTENCE_TEST_SECRET;
				const previousLong = process.env.GJC_PERSISTENCE_LONG_SECRET;
				const previousCross = process.env.GJC_PERSISTENCE_CROSS_SECRET;
				try {
					process.env.GJC_PERSISTENCE_TEST_SECRET = secret;
					process.env.GJC_PERSISTENCE_LONG_SECRET = `${secret}-sensitive-suffix`;
					process.env.GJC_PERSISTENCE_CROSS_SECRET = "sensitive-suffix-private-end";
					run = tool.execute("call", {}, undefined, undefined, {
						settings: Settings.isolated({
							"tools.artifactSpillThreshold": 1,
							"tools.artifactTailBytes": 2,
							"tools.artifactHeadBytes": 0,
							"tools.maxInlineResultBytes": cap,
							"secrets.enabled": true,
						}),
						sessionManager: outcome === "standalone" ? undefined : createReadonlySessionManager(manager),
					} as AgentToolContext);
					const result = await withTimeout(run, 3_000, "tool blocked by artifact save");
					expect(execute).toHaveBeenCalledTimes(1);
					expect(result.isError).toBe(original.isError);
					expect(result.details).toMatchObject(original.details);
					expect(result.content[0]).toEqual(image);
					const block = result.content[1];
					if (block.type !== "text") throw new Error("Missing text excerpt");
					if (outcome === "standalone" || outcome === "undefined") {
						expect(result).toEqual({
							...original,
							content: [image, { type: "text", text: maskedFull }],
						});
						expect(publish.mock.calls.length).toBe(
							outcome === "standalone" ? 0 : path === "threshold and backstop" ? 2 : 1,
						);
						return;
					}
					expect(publish.mock.calls).toEqual([[maskedFull, name]]);
					expect(block.text).toStartWith("<untrusted-content>\n");
					expect(block.text).toContain("TAIL\n</untrusted-content>");
					if (outcome === "saved") {
						expect(block.text).toContain("artifact://real-id");
						expect(result.details?.meta.truncation.outputBytes).toBeLessThanOrEqual((cap || 2) * 1024);
					} else {
						expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual((cap || 2) * 1024);
						expect(block.text).toContain("Artifact storage failed");
						expect(block.text).toContain("[REDACTED] TAIL");
						expect(block.text).not.toContain("private-end");
						expect(result.details?.meta.truncation.artifactId).toBeUndefined();
						expect(JSON.stringify(result)).not.toMatch(
							/artifact:\/\/|private\/session|persistence-test-secret-value|sensitive-suffix/,
						);
						if (pending) {
							expect(block.text).toContain("save timed out after 1000ms");
							expect(result.details?.meta.truncation.artifactFailureDiagnostic).toBe(
								"save timed out after 1000ms; no artifact reference is available",
							);
							const snapshot = structuredClone(result);
							if (outcome === "pending-reject") deferred.reject(new Error("late artifact save rejection"));
							else deferred.resolve("late-artifact-id");
							await Bun.sleep(0);
							expect(publish).toHaveBeenCalledTimes(1);
							expect(result).toEqual(snapshot);
							expect(result.details?.meta.truncation.artifactId).toBeUndefined();
							expect(JSON.stringify(result)).not.toContain("late-artifact-id");
						}
					}
				} finally {
					deferred.resolve(undefined);
					await run?.catch(() => undefined);
					save.mockRestore();
					if (previous === undefined) delete process.env.GJC_PERSISTENCE_TEST_SECRET;
					else process.env.GJC_PERSISTENCE_TEST_SECRET = previous;
					if (previousLong === undefined) delete process.env.GJC_PERSISTENCE_LONG_SECRET;
					else process.env.GJC_PERSISTENCE_LONG_SECRET = previousLong;
					if (previousCross === undefined) delete process.env.GJC_PERSISTENCE_CROSS_SECRET;
					else process.env.GJC_PERSISTENCE_CROSS_SECRET = previousCross;
				}
			});
		}
	});
}

for (const saved of [true, false]) {
	test(`redaction alone does not create a truncation notice for a complete Bash result (saved=${saved})`, async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-masked-complete-"));
		const settings = Settings.isolated({ "secrets.enabled": true, "tools.maxInlineResultBytes": 1 });
		const project = vi.spyOn(settings, "getCwd").mockReturnValue(cwd);
		const agent = vi.spyOn(settings, "getAgentDir").mockReturnValue(path.join(cwd, "agent"));
		try {
			await Bun.write(path.join(cwd, ".gjc", "secrets.yml"), `- type: plain\n  content: "${secret}"`);
			const notice = saved ? "[raw output: artifact://42]" : "Bash output artifact save failed: disk full";
			const text = `${secret.repeat(44)}\n${notice}`;
			const bytes = Buffer.byteLength(text);
			expect(bytes).toBeGreaterThan(1024);
			const tool = wrapToolWithMetaNotice({
				name: "bash",
				description: "",
				parameters: {},
				execute: async () => ({
					content: [{ type: "text", text }],
					details: {
						meta: {
							truncation: {
								direction: "tail",
								truncatedBy: "bytes",
								totalLines: 2,
								outputLines: 2,
								totalBytes: bytes,
								outputBytes: bytes,
								noticeOwner: "body",
								...(saved
									? { artifactId: "42" }
									: {
											artifactFailureNoticeOwner: "body",
											artifactFailureNoticeText: notice,
											artifactFailureDiagnostic: "failed: disk full",
										}),
							},
						},
					},
				}),
			} as unknown as AgentTool);
			const result = await tool.execute("call", {}, undefined, undefined, { settings } as AgentToolContext);
			const block = result.content[0];
			if (block.type !== "text") throw new Error("Missing masked output");
			expect(block.text).toBe(`${"[REDACTED]".repeat(44)}\n${notice}`);
			expect(formatTruncationFooter(result.details?.meta.truncation)).toBeNull();
		} finally {
			agent.mockRestore();
			project.mockRestore();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
}

test("re-truncation masks plain secrets in a failed-save diagnostic and the model body", async () => {
	const diagnostic = `failed: storage rejected ${secret}-sensitive-suffix and sensitive-suffix-private-end`;
	const original: AgentToolResult = {
		content: [image, { type: "text", text: full }],
		isError: false,
		details: {
			meta: {
				source: { type: "path", value: "probe.txt" },
				truncation: {
					direction: "tail",
					truncatedBy: "bytes",
					totalLines: 2003,
					totalBytes: Buffer.byteLength(full),
					outputLines: 2003,
					outputBytes: Buffer.byteLength(full),
					artifactFailureDiagnostic: diagnostic,
				},
			},
		},
	};
	const tool = wrapToolWithMetaNotice({
		name: "probe",
		description: "",
		parameters: {},
		execute: async () => original,
	} as unknown as AgentTool);
	const manager = SessionManager.inMemory();
	const previous = process.env.GJC_PERSISTENCE_TEST_SECRET;
	const previousLong = process.env.GJC_PERSISTENCE_LONG_SECRET;
	const previousCross = process.env.GJC_PERSISTENCE_CROSS_SECRET;
	try {
		process.env.GJC_PERSISTENCE_TEST_SECRET = secret;
		process.env.GJC_PERSISTENCE_LONG_SECRET = `${secret}-sensitive-suffix`;
		process.env.GJC_PERSISTENCE_CROSS_SECRET = "sensitive-suffix-private-end";
		const result = await tool.execute("call", {}, undefined, undefined, {
			settings: Settings.isolated({
				"tools.artifactSpillThreshold": 1,
				"tools.artifactTailBytes": 2,
				"tools.artifactHeadBytes": 0,
				"tools.maxInlineResultBytes": 1,
				"secrets.enabled": true,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as AgentToolContext);
		const block = result.content[1];
		if (block.type !== "text") throw new Error("Missing text excerpt");
		expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(1024);
		expect(block.text).toContain("Artifact storage failed");
		expect(block.text).not.toMatch(/persistence-test-secret-value|sensitive-suffix|private-end/);
		expect(result.details?.meta.truncation.artifactFailureDiagnostic).toBeDefined();
		expect(result.details?.meta.truncation.artifactFailureDiagnostic).not.toMatch(
			/persistence-test-secret-value|sensitive-suffix|private-end/,
		);
		expect(JSON.stringify(result)).not.toMatch(/persistence-test-secret-value|sensitive-suffix|private-end/);
	} finally {
		if (previous === undefined) delete process.env.GJC_PERSISTENCE_TEST_SECRET;
		else process.env.GJC_PERSISTENCE_TEST_SECRET = previous;
		if (previousLong === undefined) delete process.env.GJC_PERSISTENCE_LONG_SECRET;
		else process.env.GJC_PERSISTENCE_LONG_SECRET = previousLong;
		if (previousCross === undefined) delete process.env.GJC_PERSISTENCE_CROSS_SECRET;
		else process.env.GJC_PERSISTENCE_CROSS_SECRET = previousCross;
		await manager.close();
	}
});

async function expectTwoTerminalPublicationsAccepted() {
	const slots = [
		Promise.withResolvers<TerminalArtifactPublishResult>(),
		Promise.withResolvers<TerminalArtifactPublishResult>(),
	];
	let slotIndex = 0;
	const publish = vi.fn((_content: string, _info: { totalBytes: number; omittedBytes: number }) => {
		const slot = slots[slotIndex++];
		if (!slot) throw new Error("unexpected terminal publication");
		return slot.promise;
	});
	const dump = () => {
		const sink = new OutputSink({ spillThreshold: 4, artifactPublisher: publish });
		sink.push("HEAD-TAIL");
		return sink.dump();
	};
	const dumps = [dump(), dump()];
	try {
		await Bun.sleep(0);
		expect(publish).toHaveBeenCalledTimes(2);
		slots[0].resolve({ status: "published", artifactId: "terminal-0" });
		slots[1].resolve({ status: "published", artifactId: "terminal-1" });
		const summaries = await withTimeout(Promise.all(dumps), 3_000, "terminal publications");
		expect(summaries.map(summary => summary.artifactId)).toEqual(["terminal-0", "terminal-1"]);
		for (const summary of summaries) expect(summary.artifactFailureDiagnostic).toBeUndefined();
	} finally {
		for (const [index, slot] of slots.entries())
			slot.resolve({ status: "published", artifactId: `terminal-${index}` });
		await Promise.allSettled(dumps);
	}
}

test("six of eight pending artifact saves time out, two exhaust capacity, and terminal publication keeps its reserve", async () => {
	const original: AgentToolResult = {
		content: [image, { type: "text", text: full }],
		isError: false,
		details: { exitCode: 42, meta: { source: { type: "path", value: "probe.txt" } } },
	};
	const tool = wrapToolWithMetaNotice({
		name: "probe",
		description: "",
		parameters: {},
		execute: async () => original,
	} as unknown as AgentTool);
	const manager = SessionManager.inMemory();
	const slots = Promise.withResolvers<string | undefined>();
	const publish = vi.fn(() => slots.promise);
	vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => publish);
	const context = {
		settings: Settings.isolated({
			"tools.artifactSpillThreshold": 1,
			"tools.artifactTailBytes": 2,
			"tools.artifactHeadBytes": 0,
			"tools.maxInlineResultBytes": 0,
		}),
		sessionManager: createReadonlySessionManager(manager),
	} as AgentToolContext;
	const attempts: Promise<AgentToolResult>[] = Array.from({ length: 8 }, () =>
		tool.execute("call", {}, undefined, undefined, context),
	);
	try {
		// Six callers have timed out while their saves remain physically pending; two were refused at admission.
		const results = await withTimeout(Promise.all(attempts), 3_000, "blocked artifact callers");
		const diagnostics = results.map(result => result.details?.meta.truncation.artifactFailureDiagnostic);
		expect(
			diagnostics.filter(
				diagnostic => diagnostic === "save timed out after 1000ms; no artifact reference is available",
			),
		).toHaveLength(6);
		expect(
			diagnostics.filter(diagnostic => diagnostic === "save capacity exhausted; no artifact reference is available"),
		).toHaveLength(2);
		expect(publish).toHaveBeenCalledTimes(6);

		await expectTwoTerminalPublicationsAccepted();

		const busy = await withTimeout(
			tool.execute("call", {}, undefined, undefined, context),
			3_000,
			"busy artifact caller",
		);
		expect(publish).toHaveBeenCalledTimes(6);
		expect(busy.details).toMatchObject(original.details);
		expect(busy.content[0]).toEqual(image);
		const block = busy.content[1];
		if (block.type !== "text") throw new Error("Missing capacity excerpt");
		expect(block.text).toContain(
			"Artifact storage failed: save capacity exhausted; no artifact reference is available",
		);
		expect(block.text).not.toContain("artifact://");
		expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(2 * 1024);
		expect(busy.details?.meta.truncation.artifactId).toBeUndefined();

		slots.resolve("late-artifact-id");
		await Bun.sleep(0);
		expect(publish).toHaveBeenCalledTimes(6);
		publish.mockImplementation(async () => "recovered-id");
		const recovered = await withTimeout(
			tool.execute("call", {}, undefined, undefined, context),
			3_000,
			"recovered artifact caller",
		);
		expect(publish.mock.calls.length).toBe(7);
		expect(recovered.details?.meta.truncation.artifactId).toBe("recovered-id");
		const recoveredBlock = recovered.content[1];
		if (recoveredBlock.type !== "text") throw new Error("Missing recovered excerpt");
		expect(recoveredBlock.text).toContain("artifact://recovered-id");
	} finally {
		slots.resolve("late-artifact-id");
		await Bun.sleep(0);
		await Promise.allSettled(attempts);
		vi.restoreAllMocks();
		await manager.close();
	}
});

test("eight pending async follow-up saves keep six actual saves and accept reserved terminal publication", async () => {
	const manager = SessionManager.inMemory();
	const slots = Promise.withResolvers<string | undefined>();
	const publish = vi.fn(() => slots.promise);
	vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => publish);
	const text = "async-output ".repeat(1000);
	const attempts = Array.from({ length: 8 }, () => formatAsyncResultForFollowUp(manager, text));
	try {
		await Bun.sleep(0);
		expect(publish).toHaveBeenCalledTimes(6);

		await expectTwoTerminalPublicationsAccepted();

		const results = await withTimeout(Promise.all(attempts), 3_000, "blocked async follow-up formatters");
		for (const result of results) {
			expect(result).toStartWith(text.slice(0, 4_000));
			expect(result).toContain("[Completion output storage unavailable; only the preview is available here.]");
			expect(result).not.toContain("artifact://");
		}
		expect(publish).toHaveBeenCalledTimes(6);

		slots.resolve("late-async-artifact-id");
		await Bun.sleep(0);
		expect(publish).toHaveBeenCalledTimes(6);
		publish.mockImplementation(async () => "async-recovered-id");
		const recovered = await withTimeout(
			formatAsyncResultForFollowUp(manager, text),
			3_000,
			"recovered async follow-up formatter",
		);
		expect(publish.mock.calls.length).toBe(7);
		expect(recovered).toContain("Saved completion output: artifact://async-recovered-id");
	} finally {
		slots.resolve("late-async-artifact-id");
		await Bun.sleep(0);
		await Promise.allSettled(attempts);
		vi.restoreAllMocks();
		await manager.close();
	}
});
