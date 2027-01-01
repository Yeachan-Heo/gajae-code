import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { extractSessionRecords } from "./export-gill-records";
import { analyzeSessionLines } from "./gill-artifact-reopen";
import {
	answerContainsOrderedRecords,
	buildMarkdown,
	proofValidation,
	gillArmYaml,
	gillEnabledYaml,
	plannedSlots,
} from "./gill-live-runner";

const RUNNER = path.join(import.meta.dir, "gill-live-runner.ts");
const REPO_ROOT = path.resolve(import.meta.dir, "..");
const tempRoots: string[] = [];
const servers: Array<{ stop: () => void }> = [];

afterEach(async () => {
	for (const server of servers.splice(0)) server.stop();
	for (const root of tempRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function tempRoot(prefix: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(root);
	return root;
}

function sseAnswer(text: string): Response {
	const chunk = (delta: object, finishReason: string | null) =>
		`data: ${JSON.stringify({
			id: "fake-chunk",
			object: "chat.completion.chunk",
			created: 1,
			model: "test-model",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`;
	const body =
		chunk({ role: "assistant", content: "" }, null) +
		chunk({ content: text }, null) +
		chunk({}, "stop") +
		`data: ${JSON.stringify({
			id: "fake-chunk",
			object: "chat.completion.chunk",
			created: 1,
			model: "test-model",
			choices: [],
			usage: { prompt_tokens: 120, completion_tokens: 6, total_tokens: 126 },
		})}\n\n` +
		"data: [DONE]\n\n";
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function startFakeModelServer(
	options: { failFirstAuth?: boolean } = {},
): { url: string; count: () => number; requests: () => number; tools: () => string[] } {
	let requests = 0;
	let lastTools: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname.endsWith("/chat/completions")) {
				const body = await request.text();
				try {
					const parsed = JSON.parse(body) as { tools?: Array<{ name?: string; function?: { name?: string } }> };
					lastTools = (parsed.tools ?? [])
						.map(tool => tool.function?.name ?? tool.name)
						.filter((name): name is string => typeof name === "string");
				} catch {
					lastTools = [];
				}
				requests++;
				if (options.failFirstAuth && requests === 1) {
					return new Response(
						JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error" } }),
						{ status: 401, headers: { "content-type": "application/json" } },
					);
				}
				return sseAnswer("blue-harbor-17");
			}
			return new Response("not found", { status: 404 });
		},
	});
	servers.push(server);
	return {
		url: `http://127.0.0.1:${server.port}`,
		count: () => requests,
		requests: () => requests,
		tools: () => lastTools,
	};
}

async function makeAgentDir(serverUrl: string): Promise<{ dir: string; configPath: string; originalConfig: string }> {
	const dir = await tempRoot("gill-live-runner-agent-");
	const originalConfig = "# dedicated test config\ngill:\n  enabled: false\n";
	await Bun.write(
		path.join(dir, "models.yml"),
		`providers:
  fake:
    baseUrl: ${serverUrl}/v1
    api: openai-completions
    auth: none
    models:
      - id: test-model
        name: test-model
        reasoning: false
        input: [text]
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}
        contextWindow: 100000
        maxTokens: 4096
`,
	);
	const configPath = path.join(dir, "config.yml");
	await Bun.write(configPath, originalConfig);
	return { dir, configPath, originalConfig };
}

async function runRunner(args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([process.execPath, RUNNER, ...args], {
		cwd: REPO_ROOT,
		env: { ...process.env, NO_COLOR: "1" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, stdout, stderr };
}

describe("Gill live runner fake-server harness", () => {
	test("smoke run compares off/on sequentially, restores config, and emits sanitized results", async () => {
		const server = startFakeModelServer();
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("gill-live-runner-results-");
		const resultsPath = path.join(root, "results.json");
		const result = await runRunner([
			"--model",
			"fake/test-model",
			"--agent-dir",
			agent.dir,
			"--scenario",
			"12",
			"--smoke",
			"--results",
			resultsPath,
			"--allow-dirty",
		]);
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
		const state = JSON.parse(await Bun.file(resultsPath).text()) as {
			runs: Array<{ scenarioId: number; arm: string; passed: boolean; metrics: Record<string, number> }>;
			invalidAttempts: unknown[];
			headSha: string;
			model: string;
		};
		expect(state.runs).toHaveLength(2);
		expect(state.runs.map(run => [run.scenarioId, run.arm, run.passed])).toEqual([
			[12, "off", true],
			[12, "on", true],
		]);
		expect(state.invalidAttempts).toHaveLength(0);
		expect(state.model).toBe("fake/test-model");
		expect(state.headSha).toMatch(/^[0-9a-f]{40}$/);
		for (const run of state.runs) {
			expect(run.metrics.uncachedInputTokens).toBe(120);
			expect(run.metrics.outputTokens).toBe(6);
			expect(run.metrics.totalInputTokens).toBe(120);
			expect(run.metrics.wallMs).toBeGreaterThan(0);
		}
		expect(await Bun.file(agent.configPath).text()).toBe(agent.originalConfig);
		expect((await fs.readdir(agent.dir)).sort()).toEqual(["config.yml", "models.yml"]);
		expect(server.count()).toBe(2);
		const markdown = await Bun.file(resultsPath.replace(/\.json$/, ".md")).text();
		expect(markdown).toContain(state.headSha);
		expect(markdown).toContain("fake/test-model");
		expect(markdown).toContain(process.platform);
		expect(markdown).toContain("#### Gate items from #9115");
		expect(markdown).toContain("#### Per-task summed runs");
		expect(markdown).toContain("| 12 | off | 1 (1) | 120 | 0 | 120 |");
		expect(markdown).toContain("| 12 | on | 1 (1) | 120 | 0 | 120 |");
		expect(markdown).not.toContain("read-search-only");
		expect(markdown).toContain("*[repo owner's gaebal-gajae (clawdbot) 🦞]*");
		expect(result.stdout).toContain("#### Every run");
		expect(markdown).not.toContain(os.homedir());
		expect(markdown).not.toContain(root);
		expect(markdown).not.toContain(agent.dir);
		expect(await Bun.file(resultsPath).text()).not.toContain(root);
		expect(await Bun.file(resultsPath).text()).not.toContain(agent.dir);
		expect(await Bun.file(resultsPath).text()).not.toContain(os.homedir());
	}, 60_000);

	test("ON-only ablation arms record exact settings and local records before cleanup", async () => {
		const server = startFakeModelServer();
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("gill-live-runner-ablation-");
		const resultsPath = path.join(root, "results.json");
		const recordsPath = path.join(root, "records.jsonl");
		const result = await runRunner([
			"--model",
			"fake/test-model",
			"--agent-dir",
			agent.dir,
			"--scenario",
			"12",
			"--smoke",
			"--arms",
			"on,on-no-preview",
			"--records-out",
			recordsPath,
			"--results",
			resultsPath,
		]);
		expect(result.exitCode).toBe(0);
		const state = JSON.parse(await Bun.file(resultsPath).text());
		expect(state.arms).toEqual(["on", "on-no-preview"]);
		expect(state.runs).toHaveLength(2);
		expect(await Bun.file(agent.configPath).text()).toBe(agent.originalConfig);
		const markdown = await Bun.file(resultsPath.replace(/\.json$/, ".md")).text();
		expect(markdown).toContain("#### Arm settings");
		expect(markdown).toContain("on-no-preview");
		expect(markdown).toContain("Valid runs: 2/2");
		const recordLines = (await Bun.file(recordsPath).text()).trim().split("\n");
		expect(recordLines).toHaveLength(2);
		for (const line of recordLines) {
			const exported = JSON.parse(line);
			expect(exported.mainModelRequests).toBeGreaterThan(0);
			expect(exported.modelRequests).toBeGreaterThanOrEqual(exported.mainModelRequests);
			for (const record of exported.records) {
				expect(typeof record.stage).toBe("string");
				expect(typeof record.reason).toBe("string");
				expect(record).toHaveProperty("tokensBefore");
				expect(record).toHaveProperty("tokensAfter");
				expect(record).toHaveProperty("followUpReads");
			}
		}
	}, 60_000);

	test("read/search-only comparison arm is explicit, not default, and restricts advertised tools", async () => {
		const server = startFakeModelServer();
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("gill-live-runner-read-search-");
		const resultsPath = path.join(root, "results.json");
		const result = await runRunner([
			"--model",
			"fake/test-model",
			"--agent-dir",
			agent.dir,
			"--scenario",
			"12",
			"--smoke",
			"--arms",
			"read-search-only",
			"--results",
			resultsPath,
		]);
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
		const state = JSON.parse(await Bun.file(resultsPath).text()) as {
			arms: string[];
			runs: Array<{ arm: string; passed: boolean }>;
		};
		expect(state.arms).toEqual(["read-search-only"]);
		expect(state.runs).toHaveLength(1);
		expect(state.runs[0]).toMatchObject({ arm: "read-search-only", passed: true });
		const advertised = server.tools();
		expect(advertised).toContain("read");
		expect(advertised).toContain("search");
		for (const forbidden of ["bash", "edit", "write", "python", "eval", "ast_edit"]) {
			expect(advertised).not.toContain(forbidden);
		}
		expect(await Bun.file(agent.configPath).text()).toBe(agent.originalConfig);
		const markdown = await Bun.file(resultsPath.replace(/\.json$/, ".md")).text();
		expect(markdown).toContain("| read-search-only | read, search |");
		expect(markdown).toContain("Comparison-only arm(s): `read-search-only` (read, search)");
	}, 60_000);

	test("resume keeps finished runs and retries only the missing slot", async () => {
		const server = startFakeModelServer();
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("gill-live-runner-resume-");
		const resultsPath = path.join(root, "results.json");
		const baseArgs = [
			"--model",
			"fake/test-model",
			"--agent-dir",
			agent.dir,
			"--scenario",
			"12",
			"--smoke",
			"--results",
			resultsPath,
			"--allow-dirty",
		];
		const first = await runRunner(baseArgs);
		expect(first.exitCode).toBe(0);
		expect(server.count()).toBe(2);
		const before = JSON.parse(await Bun.file(resultsPath).text()) as {
			runs: Array<{ arm: string; metrics: { wallMs: number; totalInputTokens: number } }>;
		};
		const preservedOff = before.runs.find(run => run.arm === "off")!;
		const withoutOn = {
			...before,
			runs: before.runs.filter(run => run.arm === "off"),
		};
		await Bun.write(resultsPath, JSON.stringify(withoutOn, null, 2));
		const resumed = await runRunner([...baseArgs, "--resume"]);
		expect(resumed.exitCode).toBe(0);
		expect(server.count()).toBe(3);
		const after = JSON.parse(await Bun.file(resultsPath).text()) as typeof before;
		expect(after.runs.map(run => run.arm).sort()).toEqual(["off", "on"]);
		const afterOff = after.runs.find(run => run.arm === "off")!;
		expect(afterOff.metrics).toEqual(preservedOff.metrics);
		expect(resumed.stdout).toContain("#### Gate items from #9115");
	}, 90_000);

	test("provider/login errors are invalid retryable attempts, never task failures", async () => {
		const server = startFakeModelServer({ failFirstAuth: true });
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("gill-live-runner-auth-");
		const resultsPath = path.join(root, "results.json");
		const result = await runRunner([
			"--model",
			"fake/test-model",
			"--agent-dir",
			agent.dir,
			"--scenario",
			"12",
			"--smoke",
			"--results",
			resultsPath,
			"--allow-dirty",
			"--retry-delay-ms",
			"10",
		]);
		expect(result.exitCode).toBe(0);
		const state = JSON.parse(await Bun.file(resultsPath).text()) as {
			runs: Array<{ passed: boolean }>;
			invalidAttempts: Array<{ scenarioId: number; arm: string; runIndex: number; reason: string; retryable: boolean }>;
		};
		expect(state.runs).toHaveLength(2);
		expect(state.runs.every(run => run.passed)).toBe(true);
		expect(state.invalidAttempts).toEqual([
			{ scenarioId: 12, arm: "off", runIndex: 0, reason: "auth-error", retryable: true },
		]);
	}, 60_000);

	test("token cap stops a run without counting it as a task failure and restores config", async () => {
		const server = startFakeModelServer();
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("gill-live-runner-cap-");
		const resultsPath = path.join(root, "results.json");
		const result = await runRunner([
			"--model",
			"fake/test-model",
			"--agent-dir",
			agent.dir,
			"--scenario",
			"12",
			"--smoke",
			"--results",
			resultsPath,
			"--allow-dirty",
			"--max-tokens-per-run",
			"10",
		]);
		expect(result.exitCode).toBe(1);
		const state = JSON.parse(await Bun.file(resultsPath).text()) as {
			runs: unknown[];
			invalidAttempts: Array<{ scenarioId: number; arm: string; runIndex: number; reason: string; retryable: boolean }>;
			abortedReason: string;
		};
		expect(state.runs).toHaveLength(0);
		expect(state.invalidAttempts).toEqual([
			{ scenarioId: 12, arm: "off", runIndex: 0, reason: "token-cap", retryable: false },
		]);
		expect(state.abortedReason).toBe("token-cap");
		expect(await Bun.file(agent.configPath).text()).toBe(agent.originalConfig);
	}, 60_000);

	test("refuses the default agent directory and unset API-key env names", async () => {
		const defaultDir = path.join(process.env.HOME ?? os.homedir(), ".gjc", "agent");
		const root = await tempRoot("gill-live-runner-refuse-");
		const resultsPath = path.join(root, "results.json");
		const refusedDefault = await runRunner([
			"--model",
			"fake/test-model",
			"--agent-dir",
			defaultDir,
			"--scenario",
			"12",
			"--smoke",
			"--results",
			resultsPath,
		]);
		expect(refusedDefault.exitCode).toBe(2);
		expect(refusedDefault.stderr).toContain("Refusing the default ~/.gjc/agent");
		expect(await Bun.file(resultsPath).exists()).toBe(false);
		const missingEnvName = "GJC_GILL_LIVE_RUNNER_TEST_UNSET_ENV";
		const refusedEnv = await runRunner([
			"--model",
			"fake/test-model",
			"--api-key-env",
			missingEnvName,
			"--scenario",
			"12",
			"--smoke",
			"--results",
			resultsPath,
		]);
		expect(refusedEnv.exitCode).toBe(2);
		expect(refusedEnv.stderr).toContain(`${missingEnvName} is not set`);
	}, 30_000);

	test("artifact reopen analysis recognizes both gill and legacy spotlight shaping markers", () => {
		const shaped = (kind: string, artifactId: string) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "toolResult",
					details: { meta: { shaping: { kind, artifactId } } },
				},
			});
		const reopen = (artifactId: string) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", arguments: { path: `artifact://${artifactId}` } }],
				},
			});
		const lines = [
			shaped("gill", "art-gill"),
			shaped("spotlight", "art-legacy"),
			reopen("art-gill"),
			reopen("art-legacy"),
		];
		expect(analyzeSessionLines(lines)).toMatchObject({ shaped: 2, reopenedResults: 2, reopenCalls: 2 });
	});

	test("records ordinary follow-up reads separately from shaped artifact reopens", () => {
		const shaped = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "search",
				details: {
					resolvedPath: "/work/logs/app.log",
					meta: { gill: { enabled: true, outcome: "shaped", reason: "selected", stage: "shaping" }, shaping: { kind: "gill", artifactId: "art-1" } },
				},
			},
		});
		const readCall = (id: string, filePath: string) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id, name: "read", arguments: { path: filePath } }],
				},
			});
		const exported = extractSessionRecords(
			[shaped, readCall("r1", "/work/logs/app.log"), readCall("r2", "artifact://art-1")],
			{ session: "split" },
		);
		expect(exported.records).toHaveLength(1);
		expect(exported.records[0]?.followUpReads).toBe(1);
		expect(exported.records[0]?.artifactReopens).toBe(1);
	});

	test("reads saved session records with the legacy spotlight metadata marker", () => {
		const legacy = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "search",
				details: {
					meta: {
						spotlight: { enabled: true, outcome: "shaped", reason: "selected", stage: "shaping" },
						shaping: { kind: "spotlight", artifactId: "art-legacy" },
					},
				},
			},
		});
		const reopen = JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "r1",
						name: "read",
						arguments: { path: "artifact:" + "//" + "art-legacy" },
					},
				],
			},
		});
		const exported = extractSessionRecords([legacy, reopen], { session: "legacy" });
		expect(exported.records).toHaveLength(1);
		expect(exported.records[0]).toMatchObject({
			toolName: "search",
			stage: "shaping",
			outcome: "shaped",
			artifactReopens: 1,
		});
	});

	test("exports deterministic literal lane records with stage, reason, and token estimates", () => {
		const deterministic = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId: "r1",
				details: {
					meta: {
						gill: {
							enabled: true,
							outcome: "computed",
							stage: "deterministic",
							reason: "exact-literal",
							tokensBefore: 40,
							tokensAfter: 12,
						},
					},
				},
			},
		});
		const exported = extractSessionRecords([deterministic], { session: "deterministic" });
		expect(exported.records).toHaveLength(1);
		expect(exported.records[0]).toMatchObject({
			toolName: "read",
			stage: "deterministic",
			reason: "exact-literal",
			outcome: "computed",
			tokensBefore: 40,
			tokensAfter: 12,
		});
	});

	test("exports session cost from assistant usage.cost.total and marks partial cost unavailable", () => {
		const assistant = (costTotal: unknown) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					usage: costTotal === undefined ? { input: 10, output: 2 } : { input: 10, output: 2, cost: { total: costTotal } },
					content: [],
				},
			});
		const tool = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "search",
				details: { meta: { gill: { enabled: false, outcome: "skipped", reason: "disabled", stage: "disabled", tokensBefore: 12, tokensAfter: 12 } } },
			},
		});
		const complete = extractSessionRecords([assistant(0.25), assistant(0.5), tool], { session: "s1" });
		expect(complete.costAvailable).toBe(true);
		expect(complete.actualCostUsd).toBe(0.75);
		expect(complete.records[0]).toMatchObject({ stage: "disabled", reason: "disabled", tokensBefore: 12, tokensAfter: 12 });
		expect(complete.records[0]?.actualCostUsd).toBe(0.75);
		const partial = extractSessionRecords([assistant(0.25), assistant(undefined), tool], { session: "s2" });
		expect(partial.costAvailable).toBe(false);
		expect(partial.actualCostUsd).toBeNull();
	});

	test("buildMarkdown reports both per-task summed runs and medians for total, cached, and uncached input", () => {
		const values = [
			[10, 1, 11],
			[20, 2, 22],
			[30, 3, 33],
		];
		const runs = values.map(([uncached, cached, total], runIndex) => ({
			scenarioId: 1,
			scenarioSlug: "scenario-1",
			arm: "off" as const,
			runIndex,
			orderIndex: runIndex,
			passed: true,
			metrics: {
				uncachedInputTokens: uncached,
				cachedInputTokens: cached,
				cacheWriteInputTokens: 0,
				totalInputTokens: total,
				outputTokens: 5,
				toolCalls: 1,
				followUpReads: 0,
				reopenedResults: 0,
				reopenCalls: 0,
				wallMs: 5,
			},
			checks: [],
		}));
		const md = buildMarkdown({
			version: 1,
			headSha: "b".repeat(40),
			sourceDirty: false,
			model: "fake/test-model",
			platform: process.platform,
			arch: process.arch,
			osRelease: os.release(),
			smoke: false,
			scenarioIds: [1],
			runsPerArm: 3,
			arms: ["off"],
			createdAt: "",
			updatedAt: "",
			runs,
			invalidAttempts: [],
		} as unknown as Parameters<typeof buildMarkdown>[0]);
		expect(md).toContain("#### Per-task summed runs");
		expect(md).toContain("| 1 | off | 3 (3) | 60 | 6 | 66 |");
		expect(md).toContain("#### Per-task medians");
		expect(md).toContain("| 1 | off | 3 (3) | 20 | 2 | 0 | 22 |");
	});

	test("ON-only full runs do not report a false live-pass gate and strict on-decision proof requires the switch", () => {
		const runs = [];
		for (let scenarioId = 1; scenarioId <= 12; scenarioId++) {
			for (let runIndex = 0; runIndex < 3; runIndex++) {
				runs.push({
					scenarioId,
					scenarioSlug: `scenario-${scenarioId}`,
					arm: "on" as const,
					runIndex,
					orderIndex: scenarioId * 3 + runIndex,
					passed: true,
					metrics: {
						uncachedInputTokens: 100,
						cachedInputTokens: 0,
						cacheWriteInputTokens: 0,
						totalInputTokens: 100,
						outputTokens: 10,
						toolCalls: 1,
						followUpReads: 1,
						reopenedResults: 0,
						reopenCalls: 0,
						wallMs: 5,
					},
					checks: [],
				});
			}
		}
		const md = buildMarkdown({
			version: 1,
			headSha: "a".repeat(40),
			sourceDirty: false,
			model: "fake/test-model",
			platform: process.platform,
			arch: process.arch,
			osRelease: os.release(),
			smoke: false,
			scenarioIds: Array.from({ length: 12 }, (_, i) => i + 1),
			runsPerArm: 3,
			arms: ["on"],
			createdAt: "",
			updatedAt: "",
			runs,
			invalidAttempts: [],
		} as unknown as Parameters<typeof buildMarkdown>[0]);
		expect(md).toContain(
			"| Live passes with Gill on are at least as many as with it off, and no task goes from passing all 3 runs to failing 2 or more | not measured |",
		);
		const usage = {
			uncachedInputTokens: 0,
			cachedInputTokens: 0,
			cacheWriteInputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
		};
		const baseAnalysis = {
			lines: [],
			usage,
			toolCalls: 0,
			finalAnswer: "",
			providerErrors: [],
			toolGill: [],
			followUpReads: 0,
			reopenedResults: 0,
			reopenCalls: 0,
		};
		const decisionState = {
			enabled: true,
			scorer: "bm25",
			urlConfigured: false,
			previewEnabled: true,
			exactPreviewNoticeEnabled: false,
			firstRequestPreviewEnabled: false,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		};
		expect(
			proofValidation({ ...baseAnalysis, gillStates: [{ ...decisionState, decisionFallbackEnabled: false }] }, "on-decision"),
		).toEqual({ ok: false, reason: "decision-switch-mismatch" });
		expect(
			proofValidation({ ...baseAnalysis, gillStates: [{ ...decisionState, decisionFallbackEnabled: true }] }, "on-decision"),
		).toEqual({ ok: true });
	});

	test("gill YAML edit changes only gill.enabled and preserves other settings", () => {
		const original = "# keep\nmodel: openai/gpt\ngill:\n  url: http://127.0.0.1:9/score\n  enabled: false\ntheme: dark\n";
		const enabled = gillEnabledYaml(original, true);
		expect(enabled).toBe(
			"# keep\nmodel: openai/gpt\ngill:\n  url: http://127.0.0.1:9/score\n  enabled: true\ntheme: dark\n",
		);
		expect(gillEnabledYaml("theme: dark\n", true)).toContain("gill:\n  enabled: true");
		const nested =
			"theme: dark\ngill:\n  decision:\n    enabled: true\n    model: tiny\n  enabled: false\n";
		const topOnly = gillEnabledYaml(nested, true);
		expect(topOnly).toContain("  decision:\n    enabled: true\n    model: tiny\n  enabled: true\n");
		const arm = gillArmYaml(nested, "on");
		expect(arm).toContain("theme: dark\n");
		expect(arm).toContain("  enabled: true\n  preview:\n    enabled: true\n");
		expect(arm).toContain("  decision:\n    enabled: false\n    model: tiny\n");
		expect(arm).toContain("  preview:\n    enabled: true\n    notice: { enabled: false }\n    firstRequest: { enabled: false }\n    lossy: false\n");
		const noticeArm = gillArmYaml(nested, "on-preview-notice");
		expect(noticeArm).toContain("    notice: { enabled: true }\n    firstRequest: { enabled: false }\n");
		const firstRequestArm = gillArmYaml(nested, "on-first-request");
		expect(firstRequestArm).toContain("    notice: { enabled: false }\n    firstRequest: { enabled: true }\n");
	});

	test("new preview arms alternate both start orders and proof validates their switches", () => {
		const scenario = {
			id: 1,
			slug: "one",
			title: "one",
			startingState: { files: {} },
			prompts: ["prompt"],
			checks: [],
			replay: { toolKind: "bash" as const, output: { kind: "rawText" as const, text: "" }, intent: "", searchTerms: "", knownErrorLines: [] },
		};
		const slots = plannedSlots([scenario, scenario, scenario], 2, ["on", "on-preview-notice"]);
		expect(slots.filter(slot => slot.runIndex === 0 && slot.orderIndex === 0).map(slot => slot.arm)).toEqual([
			"on",
			"on-preview-notice",
			"on",
		]);
		expect(slots.filter(slot => slot.runIndex === 1 && slot.orderIndex === 2).map(slot => slot.arm)).toEqual([
			"on-preview-notice",
			"on",
			"on-preview-notice",
		]);
		for (const arm of ["on-preview-notice", "on-first-request"] as const) {
			expect(gillArmYaml("gill:\n  enabled: false\n", arm)).toContain("preview:");
		}
		const usage = {
			uncachedInputTokens: 0,
			cachedInputTokens: 0,
			cacheWriteInputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
		};
		const baseAnalysis = {
			lines: [],
			usage,
			toolCalls: 0,
			finalAnswer: "",
			providerErrors: [],
			toolGill: [],
			followUpReads: 0,
			reopenedResults: 0,
			reopenCalls: 0,
		};
		const state = {
			enabled: true,
			scorer: "bm25",
			urlConfigured: false,
			previewEnabled: true,
			exactPreviewNoticeEnabled: true,
			firstRequestPreviewEnabled: false,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
			decisionFallbackEnabled: false,
		};
		expect(proofValidation({ ...baseAnalysis, gillStates: [state] }, "on-preview-notice")).toEqual({ ok: true });
		expect(
			proofValidation({ ...baseAnalysis, gillStates: [{ ...state, exactPreviewNoticeEnabled: false }] }, "on-preview-notice"),
		).toEqual({ ok: false, reason: "preview-notice-switch-mismatch" });
		expect(
			proofValidation(
				{ ...baseAnalysis, gillStates: [{ ...state, exactPreviewNoticeEnabled: false, firstRequestPreviewEnabled: true }] },
				"on-first-request",
			),
		).toEqual({ ok: true });
	});

	test("ordered-record check rejects missing duplicates, numeric mismatches, and wrong order", () => {
		const records = ["50 EVENT_APPLY ordinal=0 status=ok", "50 EVENT_APPLY ordinal=0 status=ok"];
		expect(answerContainsOrderedRecords("answer\n" + records.join("\n") + "\n", records)).toBe(true);
		expect(answerContainsOrderedRecords("answer\n" + records[0], records)).toBe(false);
		expect(
			answerContainsOrderedRecords("answer\n50 EVENT_APPLY ordinal=1 status=ok\n50 EVENT_APPLY ordinal=0 status=ok", records),
		).toBe(false);
		expect(
			answerContainsOrderedRecords("50 EVENT_APPLY ordinal=0 status=ok\n50 EVENT_APPLY ordinal=1 status=ok", records),
		).toBe(false);
		expect(
			answerContainsOrderedRecords(
				"50 EVENT_APPLY ordinal=0 status=ok\n85 EVENT_APPLY ordinal=1 status=ok",
				["50 EVENT_APPLY ordinal=0 status=ok", "85 EVENT_APPLY ordinal=1 status=ok"],
			),
		).toBe(true);
		// Reverse order must fail even when every record is present.
		expect(
			answerContainsOrderedRecords(
				"85 EVENT_APPLY ordinal=1 status=ok\n50 EVENT_APPLY ordinal=0 status=ok",
				["50 EVENT_APPLY ordinal=0 status=ok", "85 EVENT_APPLY ordinal=1 status=ok"],
			),
		).toBe(false);
	});
});

describe("live runner redaction failure proof", () => {
	test("rejects any run containing withheld output or redaction-failure metadata", () => {
		const analysis = {
			lines: [],
			usage: {
				uncachedInputTokens: 0,
				cachedInputTokens: 0,
				cacheWriteInputTokens: 0,
				outputTokens: 0,
				totalTokens: 0,
			},
			toolCalls: 0,
			finalAnswer: "",
			providerErrors: [],
			gillStates: [
				{
					enabled: true,
					scorer: "bm25",
					urlConfigured: false,
					previewEnabled: true,
					exactPreviewNoticeEnabled: false,
					firstRequestPreviewEnabled: false,
					lossyPreviewEnabled: false,
					guardsEnabled: true,
					exhaustiveEnabled: true,
					decisionFallbackEnabled: false,
				},
			],
			toolGill: [],
			followUpReads: 0,
			reopenedResults: 0,
			reopenCalls: 0,
			redactionFailure: true,
		};
		expect(proofValidation(analysis, "on")).toEqual({ ok: false, reason: "redaction-failure" });
	});
});
