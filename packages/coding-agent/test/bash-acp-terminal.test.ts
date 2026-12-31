import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import { withTimeout } from "@gajae-code/utils";
import { AsyncJobManager } from "../src/async";
import { prepareAsyncDeliveryText, withoutOutputNotice } from "../src/async/result-formatting";
import { Settings } from "../src/config/settings";
import { ArtifactManager } from "../src/session/artifacts";
import type { ClientBridge, ClientBridgeTerminalHandle } from "../src/session/client-bridge";
import { createReadonlySessionManager, SessionManager } from "../src/session/session-manager";
import { DEFAULT_ARTIFACT_MAX_BYTES, truncateHeadBytes, truncateTailBytes } from "../src/session/streaming-output";
import * as spotlightConfig from "../src/spotlight/config";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { formatTruncationFooter, wrapToolWithMetaNotice } from "../src/tools/output-meta";
import { stubBashExecutorSettings } from "./helpers/tool-session-settings";

interface SessionOptions {
	tailKiB?: number;
	headKiB?: number;
	saveArtifact?: (content: string, type: string) => Promise<string | undefined>;
}

function makeSession(bridge: ClientBridge, options: SessionOptions = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: {
			get(key: string) {
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				if (key === "bashInterceptor.enabled") return false;
				if (key === "astGrep.enabled") return false;
				if (key === "astEdit.enabled") return false;
				if (key === "search.enabled") return false;
				if (key === "find.enabled") return false;
				if (key === "tools.bashOutputTailBytes") return options.tailKiB;
				if (key === "tools.bashOutputHeadBytes") return options.headKiB;
				return undefined;
			},
			getBashInterceptorRules() {
				return [];
			},
			...stubBashExecutorSettings,
		},
		getClientBridge: () => bridge,
		captureArtifactPublication: options.saveArtifact
			? () => (content: string, type: string) => options.saveArtifact!(content, type)
			: undefined,
	} as unknown as ToolSession;
}

afterEach(() => {
	mock.restore();
});

describe("BashTool ACP terminal routing", () => {
	it("lease boundary removes ACP Spotlight job and delivery links after store replacement", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-acp-spotlight-lease-"));
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"spotlight.enabled": true,
			"spotlight.url": "http://127.0.0.1:1",
			"spotlight.timeoutMs": 1_000,
			"spotlight.minBytes": 100,
			"tools.bashOutputHeadBytes": 0,
			"tools.bashOutputTailBytes": 1024,
		});
		const manager = SessionManager.inMemory();
		manager.adoptArtifactManager(new ArtifactManager(path.join(tempDir, "first")));
		const ownerToken = manager.getArtifactOwnerToken();
		const jobs = new AsyncJobManager({
			captureArtifactOwner: () => () => manager.getArtifactOwnerToken() === ownerToken,
			onJobComplete: async () => {},
		});
		const lines = Array.from({ length: 250 }, (_, i) =>
			i === 120
				? "row 0121 needle https://example.invalid/needle artifact://99999 payload padding padding"
				: i === 249
					? "printed artifact://99999 https://example.invalid/tail payload padding padding"
					: `row ${String(i + 1).padStart(4, "0")} payload padding padding padding padding`,
		);
		const stubText = `${lines.join("\n")}\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-spotlight-lease",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => manager.getSessionFile(),
			settings,
			getClientBridge: () => bridge,
			getSessionId: () => "acp-spotlight-lease",
			getAgentId: () => "0-Main",
			getArtifactOwnerToken: () => manager.getArtifactOwnerToken(),
			getSessionIdentityGeneration: () => manager.getSessionIdentityGeneration(),
			getAsyncJobManager: () => jobs,
			getAsyncEndpointId: () => "acp-spotlight-lease",
			captureArtifactPublication: () => manager.captureArtifactPublication(),
		} as unknown as ToolSession;
		try {
			spyOn(spotlightConfig, "createSpotlightScorer").mockResolvedValue({
				score: async (items: readonly string[]) => items.map(item => (item.includes("needle") ? 1 : 0)),
				usesRegexRedaction: () => false,
			} as never);
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await new BashTool(session).execute(
				"acp-spotlight-lease",
				{ command: "wide-output" },
				undefined,
				undefined,
				context,
			);
			const resultText = result.content.find(block => block.type === "text")?.text ?? "";
			const markers = resultText
				.split("\n")
				.filter(line => line.startsWith("… [") && line.includes("full output: artifact://"));
			expect(markers.length).toBeGreaterThan(0);
			const artifactId = markers[0]!.match(/artifact:\/\/(\d+)/u)?.[1] ?? "";
			if (!artifactId) throw new Error(`Missing ACP Spotlight artifact reference: ${resultText}`);
			expect(resultText).toContain("printed artifact://99999 https://example.invalid/tail");
			expect(resultText).toContain("needle https://example.invalid/needle artifact://99999");
			expect(await manager.getArtifactManager()?.readRange(artifactId)).toContain(
				"needle https://example.invalid/needle",
			);
			const [jobEntry] = jobs.getJobsSnapshot().jobs;
			if (!jobEntry) throw new Error("Expected ACP Spotlight job");
			const job = jobs.getJob(jobEntry.id);
			if (!job) throw new Error("Expected ACP Spotlight job record");
			await withTimeout(job.promise, 5_000, "Missing ACP Spotlight job completion");
			const jobResult = job.resultText ?? "";
			expect(jobResult).toContain(`artifact://${artifactId}`);
			expect(jobs.isCurrentEndpointJob(job, manager)).toBe(true);
			manager.adoptArtifactManager(new ArtifactManager(path.join(tempDir, "second")));
			await expect(manager.getArtifactManager()!.readRange(artifactId)).rejects.toThrow();
			expect(jobs.isCurrentEndpointJob(job, manager)).toBe(false);
			const jobView = withoutOutputNotice(job, jobResult);
			expect(jobView).not.toContain(`artifact://${artifactId}`);
			expect(jobView).not.toContain("full output: artifact://");
			expect(jobView).toContain("[Output saved in the previous session.]");
			expect(jobView).toContain("printed artifact://99999 https://example.invalid/tail");
			expect(jobView).toContain("needle https://example.invalid/needle artifact://99999");
			const delivery = (await prepareAsyncDeliveryText(manager, jobs, job, jobResult, true))();
			expect(delivery.preview).toBeUndefined();
			expect(delivery.result).not.toContain(`artifact://${artifactId}`);
			expect(delivery.result).not.toContain("full output: artifact://");
			expect(delivery.result).toContain("[Output saved in the previous session.]");
			expect(delivery.result).toContain("printed artifact://99999 https://example.invalid/tail");
			expect(delivery.result).toContain("needle https://example.invalid/needle artifact://99999");
		} finally {
			await jobs.dispose();
			await settings.close();
			await manager.close();
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	}, 20_000);

	it("routes through bridge, emits terminalId update, and releases the handle", async () => {
		const stubText = "hello from terminal\n";

		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-xyz",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};

		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const createSpy = spyOn(bridge, "createTerminal");
		const releaseSpy = spyOn(handle, "release");

		const updates: Array<{ details?: { terminalId?: string } }> = [];

		const tool = new BashTool(makeSession(bridge));
		const result = await tool.execute("call-1", { command: "echo hi" }, undefined, update => {
			updates.push(update as { details?: { terminalId?: string } });
		});

		// createTerminal must be called with the expanded command
		expect(createSpy).toHaveBeenCalledTimes(1);
		const params = createSpy.mock.calls[0]![0];
		expect(params.command).toBe("echo hi");
		expect(params.outputByteLimit).toBe(1024);

		// The first onUpdate must carry the terminalId so the editor can embed it
		expect(updates.length).toBeGreaterThanOrEqual(1);
		expect(updates[0]!.details?.terminalId).toBe("term-xyz");

		// The final result text must contain the stub output
		const text = result.content.find(c => c.type === "text");
		expect(text?.text).toContain("hello from terminal");

		// The result details must carry terminalId for the ACP event mapper
		expect(result.details?.terminalId).toBe("term-xyz");

		// The handle must always be released
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("bounds client-terminal output to the default 1 KiB tail", async () => {
		const stubText = `HEAD\n${"middle\n".repeat(400)}TAIL\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-tail",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const result = await new BashTool(makeSession(bridge)).execute("call-tail", { command: "wide-output" });
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(text).not.toContain("HEAD");
		expect(text).toContain("TAIL");
		expect(result.details?.meta?.truncation?.direction).toBe("tail");
		expect(result.details?.meta?.truncation?.outputBytes).toBeGreaterThan(1000);
		expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(1024);
	});

	it("honors an explicit ACP tail budget", async () => {
		const stubText = `HEAD\n${"middle\n".repeat(800)}TAIL\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-explicit-tail",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const createSpy = spyOn(bridge, "createTerminal");

		const result = await new BashTool(makeSession(bridge, { tailKiB: 2 })).execute("call-explicit-tail", {
			command: "wide-output",
		});

		expect(createSpy.mock.calls[0]?.[0].outputByteLimit).toBe(2048);
		expect(result.details?.meta?.truncation?.direction).toBe("tail");
		expect(result.details?.meta?.truncation?.outputBytes).toBeGreaterThan(2000);
		expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(2048);
	});

	it("honors explicit ACP head retention and artifacts the full returned output", async () => {
		const stubText = `HEAD\n${"middle\n".repeat(800)}TAIL\n`;
		const saveArtifact = mock(async () => "acp-full-output");
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-head-tail",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const createSpy = spyOn(bridge, "createTerminal");

		const result = await new BashTool(makeSession(bridge, { tailKiB: 1, headKiB: 1, saveArtifact })).execute(
			"call-head-tail",
			{ command: "wide-output" },
		);
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(createSpy.mock.calls[0]?.[0].outputByteLimit).toBeUndefined();
		expect(text).toContain("HEAD");
		expect(text).toContain("TAIL");
		expect(text).toContain("elided");
		expect(result.details?.meta?.truncation?.direction).toBe("middle");
		expect(result.details?.meta?.truncation?.artifactId).toBe("acp-full-output");
		expect(saveArtifact).toHaveBeenCalledWith(stubText, "bash-original");
		expect(text).toContain("[raw output: artifact://acp-full-output]");
		expect(result.details?.meta?.truncation?.artifactTruncatedBytes).toBeUndefined();
	});

	it("filters client-terminal output and requests a bounded client capture for it", async () => {
		const stubText = `error first\n${"middle\n".repeat(800)}error last\n`;
		const saveArtifact = mock(async () => "acp-filtered");
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => ({
				terminalId: "term-filter",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => ({ output: stubText, truncated: false }),
				kill: async () => {},
				release: async () => {},
			}),
		};
		const createSpy = spyOn(bridge, "createTerminal");
		const tool = new BashTool(makeSession(bridge, { saveArtifact }));

		const result = await tool.execute("call-filter", { command: "wide-output", output: { match: "^error" } });
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		expect(createSpy.mock.calls[0]?.[0].outputByteLimit).toBe(DEFAULT_ARTIFACT_MAX_BYTES);
		expect(text).toStartWith("error first\nerror last\n[output filter: 2 matching lines]");
		expect(text).toContain("artifact://acp-filtered");
		expect(saveArtifact).toHaveBeenCalledWith(stubText, "bash-original");

		await tool.execute("call-budget", { command: "wide-output", output: { kib: 4 } });
		expect(createSpy.mock.calls[1]?.[0].outputByteLimit).toBe(DEFAULT_ARTIFACT_MAX_BYTES);
		expect(saveArtifact).toHaveBeenCalledTimes(2);
	});

	it("surfaces client truncation requested by an output view", async () => {
		const stubText = "error first\nerror last\n";
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-filter-truncated",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: true }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const createSpy = spyOn(bridge, "createTerminal");
		const saveArtifact = mock(async () => "must-not-save-partial");

		const result = await new BashTool(makeSession(bridge, { saveArtifact })).execute("call-filter-truncated", {
			command: "wide-output",
			output: { match: "^error" },
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(createSpy.mock.calls[0]?.[0].outputByteLimit).toBe(DEFAULT_ARTIFACT_MAX_BYTES);
		expect(text).toContain("in the last");
		expect(text).toContain("(output truncated)");
		expect(saveArtifact).not.toHaveBeenCalled();
		expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
		expect(result.details?.meta?.truncation?.rangeBase).toBe("rendered");
		expect(result.details?.meta?.truncation?.shownRange).toBeUndefined();
	});

	it("withholds a 10 KiB view of an oversized ACP recovery snapshot that may cut a plain secret", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const secret = `LEAK-HEAD-${"s".repeat(600 * 1024)}-LEAK-TAIL`;
		let reads = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-plain-secret-view",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => {
				reads++;
				if (reads === 1) {
					setTimeout(() => pendingExit.resolve({ exitCode: 0, signal: null }), 0);
					return { output: secret, truncated: false };
				}
				throw new Error("final output read failed");
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const before = process.env.GJC_ACP_OUTPUT_TEST_SECRET;
		try {
			process.env.GJC_ACP_OUTPUT_TEST_SECRET = secret;
			const settings = Settings.isolated({ "secrets.enabled": true });
			const result = await wrapToolWithMetaNotice(new BashTool(makeSession(bridge))).execute(
				"call-plain-secret-view",
				{ command: "wide-output", output: { kib: 10 } },
				undefined,
				undefined,
				{ settings } as unknown as AgentToolContext,
			);
			const text = result.content.find(block => block.type === "text")?.text ?? "";
			expect(text).toContain("output withheld");
			expect(text).not.toContain("LEAK-TAIL");
			expect(text).not.toContain("s".repeat(1024));
			expect(text).toContain("Terminal output recovery failed: final output read failed");
		} finally {
			if (before === undefined) delete process.env.GJC_ACP_OUTPUT_TEST_SECRET;
			else process.env.GJC_ACP_OUTPUT_TEST_SECRET = before;
		}
	});

	it("reports the retained recovery range for an oversized ACP match view", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const output = "error line\n".repeat(50_000);
		let reads = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-match-scope",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => {
				reads++;
				if (reads === 1) {
					setTimeout(() => pendingExit.resolve({ exitCode: 0, signal: null }), 0);
					return { output, truncated: false };
				}
				throw new Error("final output read failed");
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const result = await new BashTool(makeSession(bridge)).execute("call-match-scope", {
			command: "wide-output",
			output: { match: "^error" },
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		expect(text).toContain("in the last 512.0KB of output");
		expect(text).not.toContain("10.0MB");
		expect(text).toContain("Terminal output recovery failed: final output read failed");
	});

	it("does not duplicate an artifact reference on failed truncated output", async () => {
		const stubText = `HEAD\n${"middle\n".repeat(800)}TAIL\n`;
		const saveArtifact = mock(async () => "acp-failed-output");
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-failed-truncated",
			waitForExit: async () => ({ exitCode: 7, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		let caught: unknown;
		try {
			await new BashTool(makeSession(bridge, { tailKiB: 1, saveArtifact })).execute("call-failed-truncated", {
				command: "wide-output && exit 7",
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		const message = caught instanceof Error ? caught.message : "";
		expect(message).toContain("Command exited with code 7");
		expect(message).toContain("[raw output: artifact://acp-failed-output]");
		expect(message.match(/artifact:\/\/acp-failed-output/gu)).toHaveLength(1);
		expect(saveArtifact).toHaveBeenCalledWith(stubText, "bash-original");
	});

	it("uses UTF-8-safe byte windows for explicit ACP head and tail on one line", async () => {
		const stubText = "界".repeat(2_000);
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-multibyte-head-tail",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const result = await new BashTool(makeSession(bridge, { tailKiB: 1, headKiB: 1 })).execute("call-multibyte", {
			command: "wide-output",
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(text).toContain(truncateHeadBytes(stubText, 1024).text);
		expect(text).toContain(truncateTailBytes(stubText, 1024).text);
		expect(text).not.toContain("�");
		expect(result.details?.meta?.truncation?.direction).toBe("middle");
	});

	it("preserves a non-zero ACP exit when artifact save throws a non-string Error.message", async () => {
		const stubText = `HEAD\n${"middle line\n".repeat(300)}TAIL\n`;
		const manager = SessionManager.inMemory();
		const malformed = new Error("unused");
		Object.defineProperty(malformed, "message", { value: 42 });
		const saveArtifact = spyOn(manager, "saveArtifact").mockRejectedValue(malformed);
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-malformed-save-error",
			waitForExit: async () => ({ exitCode: 7, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const session = makeSession(bridge, {
			tailKiB: 1,
			saveArtifact: (content, type) => manager.saveArtifact(content, type),
		});
		const tool = wrapToolWithMetaNotice(new BashTool(session));
		const settings = Settings.isolated({
			"tools.bashOutputTailBytes": 1,
			"tools.bashOutputHeadBytes": 0,
			"tools.maxInlineResultBytes": 12,
		});

		let caught: unknown;
		try {
			await tool.execute("call-malformed-save-error", { command: "wide-output && exit 7" }, undefined, undefined, {
				settings,
				sessionManager: manager,
			} as unknown as AgentToolContext);
		} catch (error) {
			caught = error;
		} finally {
			await manager.close();
		}

		expect(caught).toBeInstanceOf(Error);
		const message = caught instanceof Error ? caught.message : "";
		expect(message).toContain("Command exited with code 7");
		expect(message).not.toContain("is not a function");
		expect(message).not.toContain("artifact://");
		expect(saveArtifact).toHaveBeenCalledTimes(1);
	});

	for (const saved of [true, false]) {
		it(`keeps the initial ACP cut after redaction alone shrinks the excerpt (saved=${saved})`, async () => {
			// A unique final unit prevents overlapping matches across adjacent values.
			const secret = `${"private-".repeat(7)}end-mark`;
			const output = "x".repeat(2048) + secret.repeat(32);
			const manager = SessionManager.inMemory();
			const save = spyOn(manager, "saveArtifact").mockResolvedValue(saved ? "23" : undefined);
			const session = makeSession(
				{
					capabilities: { terminal: true },
					createTerminal: async () => ({
						terminalId: "masked-original",
						waitForExit: async () => ({ exitCode: 0, signal: null }),
						currentOutput: async () => ({ output, truncated: false }),
						kill: async () => {},
						release: async () => {},
					}),
				},
				{ tailKiB: 2, saveArtifact: (content, type) => manager.saveArtifact(content, type) },
			);
			const before = process.env.GJC_ACP_OUTPUT_TEST_SECRET;
			try {
				process.env.GJC_ACP_OUTPUT_TEST_SECRET = secret;
				const settings = Settings.isolated({
					"tools.bashOutputTailBytes": 2,
					"tools.bashOutputHeadBytes": 0,
					"tools.maxInlineResultBytes": 1,
					"secrets.enabled": true,
				});
				const result = await wrapToolWithMetaNotice(new BashTool(session)).execute(
					"masked",
					{ command: "wide-output" },
					undefined,
					undefined,
					{ settings, sessionManager: manager } as unknown as AgentToolContext,
				);
				const text = result.content.find(block => block.type === "text")?.text ?? "";
				const truncation = result.details?.meta?.truncation;
				if (!truncation) throw new Error("missing initial ACP truncation");
				expect(save).toHaveBeenCalledTimes(1);
				expect(save.mock.calls[0]?.[0]).not.toContain(secret);
				expect(save.mock.calls[0]?.[0]).toContain("[REDACTED]".repeat(32));
				expect(text).toContain("[REDACTED]".repeat(32));
				expect(text).not.toContain(secret);
				expect(truncation.shownRange).toBeUndefined();
				expect(text).toContain("of rendered output after truncation");
				expect(formatTruncationFooter(truncation)).toContain("of rendered output after truncation");
				expect(text.match(/artifact:\/\/23|Bash output artifact unavailable/g)).toHaveLength(1);
			} finally {
				if (before === undefined) delete process.env.GJC_ACP_OUTPUT_TEST_SECRET;
				else process.env.GJC_ACP_OUTPUT_TEST_SECRET = before;
				await manager.close();
			}
		});
	}

	it("keeps a partial ACP artifact reference once after the inline backstop", async () => {
		const tailSentinel = "ACP-PARTIAL-TAIL";
		const output = `${"a".repeat(DEFAULT_ARTIFACT_MAX_BYTES + 4096)}\n${tailSentinel}\n`;
		const omittedBytes = Buffer.byteLength(output, "utf-8") - DEFAULT_ARTIFACT_MAX_BYTES;
		const manager = SessionManager.inMemory();
		const saveArtifact = spyOn(manager, "saveArtifact").mockResolvedValue("acp-partial-output");
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-partial-save",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const session = makeSession(bridge, {
			tailKiB: 20,
			saveArtifact: (content, type) => manager.saveArtifact(content, type),
		});
		const tool = wrapToolWithMetaNotice(new BashTool(session));
		const settings = Settings.isolated({
			"tools.bashOutputTailBytes": 20,
			"tools.bashOutputHeadBytes": 0,
			"tools.maxInlineResultBytes": 12,
		});

		const result = await tool
			.execute("call-partial-save", { command: "wide-output" }, undefined, undefined, {
				settings,
				sessionManager: manager,
			} as unknown as AgentToolContext)
			.finally(async () => {
				await manager.close();
			});
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(saveArtifact.mock.calls).toEqual([[output, "bash-original"]]);
		expect(result.details?.meta?.truncation?.artifactId).toBe("acp-partial-output");
		expect(result.details?.meta?.truncation?.artifactTruncatedBytes).toBe(omittedBytes);
		expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(12 * 1024);
		expect(text).toContain(tailSentinel);
		expect(text).toContain("for retained output");
		const truncation = result.details?.meta?.truncation;
		if (!truncation) throw new Error("missing ACP excerpt metadata");
		expect(truncation.shownRange).toBeUndefined();
		expect(text).toContain("of rendered output after truncation");
		expect(text).not.toContain("Showing lines");
		expect(formatTruncationFooter(truncation)).toContain("of rendered output after truncation");
		expect(text).toContain("omitted by the artifact storage cap");
		expect(text.match(/artifact:\/\/acp-partial-output/gu)).toHaveLength(1);
		expect(text.match(/for retained output/gu)).toHaveLength(1);
		expect(text.match(/omitted by the artifact storage cap/gu)).toHaveLength(1);
		expect(text).not.toContain("for full output");
		expect(JSON.stringify(result)).not.toContain("for full output");
	});

	it("surfaces bounded artifact-save diagnostics without inventing a URI", async () => {
		const stubText = `HEAD\n${"middle\n".repeat(800)}TAIL\n`;
		const saveArtifact = mock(async (_content: string, _type: string): Promise<string> => {
			throw new Error("disk full while publishing bash output");
		});
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-save-failure",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const result = await new BashTool(makeSession(bridge, { saveArtifact })).execute("call-save-failure", {
			command: "wide-output",
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(text).toContain("Bash output artifact save failed");
		expect(text).toContain("disk full while publishing bash output");
		expect(text).not.toContain("artifact://");
		expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
	});
	it("discloses unavailable original-output recovery without inventing a URI", async () => {
		const stubText = `HEAD\n${"middle\n".repeat(800)}TAIL\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-save-unavailable",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const result = await new BashTool(makeSession(bridge, { tailKiB: 1 })).execute("call-save-unavailable", {
			command: "wide-output",
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(text).toContain("Bash output artifact unavailable");
		expect(text).toContain("artifact storage is unavailable");
		expect(text).not.toContain("artifact://");
		expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
	});

	for (const unavailable of [false, true]) {
		it(`does not retry an ${unavailable ? "unavailable" : "unsettled"} ACP original save through the result wrapper`, async () => {
			const tailSentinel = "ACP-WRAPPED-TAIL";
			const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
			const lineCount = Math.floor((40 * 1024 - tailSentinel.length - 1) / line.length);
			const remainder = 40 * 1024 - tailSentinel.length - 1 - lineCount * line.length;
			const output = `${line.repeat(lineCount)}${"x".repeat(remainder)}${tailSentinel}\n`;
			expect(Buffer.byteLength(output)).toBe(40 * 1024);

			const manager = SessionManager.inMemory();
			const pendingSave = Promise.withResolvers<string | undefined>();
			if (unavailable) pendingSave.resolve(undefined);
			let saveCalls = 0;
			const saveArtifact = spyOn(manager, "saveArtifact").mockImplementation(async () => {
				saveCalls += 1;
				if (saveCalls > 1) return "false-second-save-artifact";
				return await pendingSave.promise;
			});
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-unsettled-original-save",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => ({ output, truncated: false }),
				kill: async () => {},
				release: async () => {},
			};
			const bridge: ClientBridge = {
				capabilities: { terminal: true },
				createTerminal: async () => handle,
			};
			const session = makeSession(bridge, {
				tailKiB: 20,
				saveArtifact: (content, type) => manager.saveArtifact(content, type),
			});
			const tool = wrapToolWithMetaNotice(new BashTool(session));
			const settings = Settings.isolated({
				"tools.bashOutputTailBytes": 20,
				"tools.bashOutputHeadBytes": 0,
				"tools.maxInlineResultBytes": 12,
			});

			const result = await tool
				.execute("call-unsettled-original-save", { command: "wide-output" }, undefined, undefined, {
					settings,
					sessionManager: manager,
				} as unknown as AgentToolContext)
				.finally(async () => {
					pendingSave.resolve(undefined);
					await manager.close();
				});
			const text = result.content.find(block => block.type === "text")?.text ?? "";

			expect(saveCalls).toBe(1);
			expect(saveArtifact.mock.calls).toEqual([[output, "bash-original"]]);
			expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
			expect(result.details?.meta?.truncation?.artifactFailureDiagnostic).toBe(
				unavailable
					? "unavailable: full original output could not be stored because artifact storage is unavailable."
					: "failed: artifact save timed out after 1000ms",
			);
			expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(12 * 1024);
			expect(text).toContain(tailSentinel);
			expect(text).toContain(
				unavailable
					? "Bash output artifact unavailable:"
					: "Bash output artifact save failed: artifact save timed out after 1000ms",
			);
			expect(text.match(/Bash output artifact (?:save failed|unavailable)/gu)).toHaveLength(1);
			expect(text).not.toContain("artifact://");
			expect(text).not.toContain("false-second-save-artifact");
			expect(JSON.stringify(result)).not.toContain("artifact://");
			expect(JSON.stringify(result)).not.toContain("false-second-save-artifact");
		}, 10_000);
	}

	it("shows the save timeout and final-read recovery failure once with a one-line tail excerpt", async () => {
		const tailSentinel = "ACP-WRAPPED-TAIL";
		const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
		const lineCount = Math.floor((40 * 1024 - tailSentinel.length - 1) / line.length);
		const remainder = 40 * 1024 - tailSentinel.length - 1 - lineCount * line.length;
		const output = `${line.repeat(lineCount)}${"x".repeat(remainder)}${tailSentinel}\n`;
		expect(Buffer.byteLength(output)).toBe(40 * 1024);

		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const manager = SessionManager.inMemory();
		const pendingSave = Promise.withResolvers<string | undefined>();
		let saveCalls = 0;
		const saveArtifact = spyOn(manager, "saveArtifact").mockImplementation(async () => {
			saveCalls += 1;
			if (saveCalls > 1) return "false-second-save-artifact";
			return await pendingSave.promise;
		});
		let reads = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-poll-snapshot-final-read-failure",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => {
				reads += 1;
				if (reads === 1) {
					setTimeout(() => pendingExit.resolve({ exitCode: 0, signal: null }), 0);
					return { output, truncated: false };
				}
				throw new Error("terminal final read failed");
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const session = makeSession(bridge, {
			tailKiB: 20,
			saveArtifact: (content, type) => manager.saveArtifact(content, type),
		});
		const tool = wrapToolWithMetaNotice(new BashTool(session));
		const settings = Settings.isolated({
			"tools.bashOutputTailBytes": 20,
			"tools.bashOutputHeadBytes": 0,
			"tools.artifactTailLines": 1,
			"tools.maxInlineResultBytes": 12,
		});

		const result = await tool
			.execute("call-poll-snapshot-final-read-failure", { command: "wide-output" }, undefined, undefined, {
				settings,
				sessionManager: manager,
			} as unknown as AgentToolContext)
			.finally(async () => {
				pendingSave.resolve(undefined);
				pendingExit.resolve({ exitCode: 0, signal: null });
				await manager.close();
			});
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(reads).toBe(2);
		expect(saveCalls).toBe(1);
		expect(saveArtifact.mock.calls).toEqual([[output, "bash-original"]]);
		expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
		expect(result.details?.meta?.truncation?.artifactFailureDiagnostic).toBe(
			"failed: artifact save timed out after 1000ms",
		);
		expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(12 * 1024);
		expect(text.match(/artifact save timed out after 1000ms/gu) ?? []).toHaveLength(1);
		expect(text.match(/Terminal output recovery failed: terminal final read failed/gu) ?? []).toHaveLength(1);
		expect(text).not.toContain("artifact://");
		expect(text).not.toContain("false-second-save-artifact");
		expect(JSON.stringify(result)).not.toContain("artifact://");
		expect(JSON.stringify(result)).not.toContain("false-second-save-artifact");
	}, 10_000);

	it("does not label already-truncated client output as a full artifact", async () => {
		const stubText = `REMOTE-PARTIAL\n${"middle\n".repeat(400)}TAIL\n`;
		const saveArtifact = mock(async () => "must-not-save");
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-remote-truncated",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: true }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const result = await new BashTool(makeSession(bridge, { saveArtifact })).execute("call-remote-truncated", {
			command: "wide-output",
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";

		expect(saveArtifact).not.toHaveBeenCalled();
		expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
		expect(text).toContain("(output truncated)");
	});

	it("discloses client-reported partial output on ACP poll updates", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		let reads = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-poll-truncated",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => {
				reads++;
				if (reads === 1) queueMicrotask(() => pendingExit.resolve({ exitCode: 0, signal: null }));
				return { output: "REMOTE-PARTIAL\n", truncated: true };
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const updates: Array<{ content?: Array<{ text?: string }> }> = [];

		await new BashTool(makeSession(bridge)).execute(
			"call-poll-truncated",
			{ command: "stream" },
			undefined,
			update => {
				updates.push(update as { content?: Array<{ text?: string }> });
			},
		);

		expect(updates.some(update => update.content?.some(block => block.text?.includes("(output truncated)")))).toBe(
			true,
		);
	});

	it("discloses locally truncated output on ACP poll updates", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const stubText = `HEAD\n${"middle\n".repeat(400)}TAIL\n`;
		let reads = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-poll-local-truncated",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => {
				reads++;
				if (reads === 2) queueMicrotask(() => pendingExit.resolve({ exitCode: 0, signal: null }));
				return { output: stubText, truncated: false };
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const updates: Array<{ content?: Array<{ text?: string }> }> = [];

		await new BashTool(makeSession(bridge)).execute(
			"call-poll-local-truncated",
			{ command: "stream" },
			undefined,
			update => {
				updates.push(update as { content?: Array<{ text?: string }> });
			},
		);

		expect(updates.some(update => update.content?.some(block => block.text?.includes("(output truncated)")))).toBe(
			true,
		);
	});

	it("releases the client terminal when final output retrieval fails", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-output-failure",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => {
				throw new Error("client output unavailable");
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const releaseSpy = spyOn(handle, "release");

		const tool = new BashTool(makeSession(bridge));

		const result = await tool.execute("call-output-failure", { command: "echo hi" });
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		expect(text).toContain("client output unavailable");
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("releases the client terminal when waiting for exit fails", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-exit-failure",
			waitForExit: async () => {
				throw new Error("client wait unavailable");
			},
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const releaseSpy = spyOn(handle, "release");

		const tool = new BashTool(makeSession(bridge));

		await expect(tool.execute("call-exit-failure", { command: "echo hi" })).rejects.toThrow(
			/client wait unavailable/,
		);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("kills and releases the client terminal when the command times out", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-timeout",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const killSpy = spyOn(handle, "kill");
		const releaseSpy = spyOn(handle, "release");

		spyOn(Bun, "sleep").mockImplementation(async () => {});

		const tool = new BashTool(makeSession(bridge));

		await expect(tool.execute("call-timeout", { command: "sleep 60", timeout: 1 })).rejects.toThrow(
			/Command timed out after 1 seconds/,
		);

		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		pendingExit.resolve({ exitCode: null, signal: "TERM" });
	});

	it("discloses client-reported partial output on ACP timeout", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-timeout-truncated",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => ({ output: "REMOTE-PARTIAL\n", truncated: true }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		spyOn(Bun, "sleep").mockImplementation(async () => {});
		const tool = new BashTool(makeSession(bridge));
		await expect(tool.execute("call-timeout-truncated", { command: "sleep 60", timeout: 1 })).rejects.toThrow(
			/output truncated/,
		);
		pendingExit.resolve({ exitCode: null, signal: "TERM" });
	});

	it("artifacts oversized client output before surfacing a timeout", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const stubText = `HEAD\n${"middle\n".repeat(400)}TAIL\n`;
		const saveArtifact = mock(async () => "timeout-full-output");
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-timeout-output",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		spyOn(Bun, "sleep").mockImplementation(async () => {});

		const tool = new BashTool(makeSession(bridge, { saveArtifact }));
		let caught: unknown;
		try {
			await tool.execute("call-timeout-output", { command: "sleep 60", timeout: 1 });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		const message = caught instanceof Error ? caught.message : "";
		expect(message).toContain("Command timed out after 1 seconds");
		expect(message).toContain("artifact://timeout-full-output");

		expect(saveArtifact).toHaveBeenCalledWith(stubText, "bash-original");
		pendingExit.resolve({ exitCode: null, signal: "TERM" });
	});

	it("recovers and artifacts oversized ACP output when aborted", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const killGate = Promise.withResolvers<void>();
		let killSettled = false;
		const stubText = `HEAD\n${"middle\n".repeat(400)}TAIL\n`;
		const saveArtifact = mock(async () => "abort-full-output");
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-abort-output",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => {
				expect(killSettled).toBe(true);
				return { output: stubText, truncated: false };
			},
			kill: async () => {
				await killGate.promise;
				killSettled = true;
			},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const killSpy = spyOn(handle, "kill");
		const releaseSpy = spyOn(handle, "release");
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge, { saveArtifact }));

		let caught: unknown;
		try {
			await tool.execute("call-abort-output", { command: "sleep 60" }, controller.signal, update => {
				if (update.details?.terminalId === handle.terminalId) {
					controller.abort();
					setTimeout(() => killGate.resolve(), 25);
				}
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		const message = caught instanceof Error ? caught.message : "";
		expect(message).toContain("Command aborted");
		expect(message).toContain("TAIL");
		expect(message).toContain("artifact://abort-full-output");
		expect(saveArtifact).toHaveBeenCalledWith(stubText, "bash-original");
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		pendingExit.resolve({ exitCode: null, signal: "TERM" });
	});

	it("injects the session's requested agent directory into child command environments", async () => {
		// The global Settings singleton belongs to an EARLIER session (default
		// profile); the session's REQUESTED directory is the tenant profile and
		// must win in the spawned command environment.
		const session = {
			cwd: process.cwd(),
			settings: {
				get: () => undefined,
				has: () => false,
				getAgentDir: () => "default-profile",
				...stubBashExecutorSettings,
			},
			getSessionId: () => "test-session",
			getSessionAgentDir: () => "tenant-profile",
		} as unknown as ToolSession;

		const result = await new BashTool(session).execute("call", { command: 'echo "$GJC_CODING_AGENT_DIR"' });
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		expect(text).toContain("tenant-profile");
		expect(text).not.toContain("default-profile");
	});

	it("lets an explicit legacy agent-directory override beat the session injection", async () => {
		const session = {
			cwd: process.cwd(),
			settings: {
				get: () => undefined,
				has: () => false,
				getAgentDir: () => "default-profile",
				...stubBashExecutorSettings,
			},
			getSessionId: () => "test-session",
			getSessionAgentDir: () => "tenant-profile",
		} as unknown as ToolSession;

		// The tool call explicitly supplies ONLY the legacy alias: the injected
		// canonical variable must be suppressed, or the child's getAgentDir()
		// would prefer it over the caller's explicit override.
		const result = await new BashTool(session).execute("call", {
			command: 'echo "gjc=$GJC_CODING_AGENT_DIR pi=$PI_CODING_AGENT_DIR"',
			env: { PI_CODING_AGENT_DIR: "legacy-profile" },
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		expect(text).toContain("pi=legacy-profile");
		expect(text).not.toContain("tenant-profile");
	});
});
