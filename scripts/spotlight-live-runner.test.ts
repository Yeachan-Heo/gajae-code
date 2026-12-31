import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spotlightArmYaml, spotlightEnabledYaml } from "./spotlight-live-runner";

const RUNNER = path.join(import.meta.dir, "spotlight-live-runner.ts");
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
): { url: string; count: () => number; requests: () => number } {
	let requests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname.endsWith("/chat/completions")) {
				await request.text();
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
	};
}

async function makeAgentDir(serverUrl: string): Promise<{ dir: string; configPath: string; originalConfig: string }> {
	const dir = await tempRoot("spotlight-live-runner-agent-");
	const originalConfig = "# dedicated test config\nspotlight:\n  enabled: false\n";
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

describe("Spotlight live runner fake-server harness", () => {
	test("smoke run compares off/on sequentially, restores config, and emits sanitized results", async () => {
		const server = startFakeModelServer();
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("spotlight-live-runner-results-");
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
		const root = await tempRoot("spotlight-live-runner-ablation-");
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

	test("resume keeps finished runs and retries only the missing slot", async () => {
		const server = startFakeModelServer();
		const agent = await makeAgentDir(server.url);
		const root = await tempRoot("spotlight-live-runner-resume-");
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
		const root = await tempRoot("spotlight-live-runner-auth-");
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
		const root = await tempRoot("spotlight-live-runner-cap-");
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
		const root = await tempRoot("spotlight-live-runner-refuse-");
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
		const missingEnvName = "GJC_SPOTLIGHT_LIVE_RUNNER_TEST_UNSET_ENV";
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

	test("spotlight YAML edit changes only spotlight.enabled and preserves other settings", () => {
		const original = "# keep\nmodel: openai/gpt\nspotlight:\n  url: http://127.0.0.1:9/score\n  enabled: false\ntheme: dark\n";
		const enabled = spotlightEnabledYaml(original, true);
		expect(enabled).toBe(
			"# keep\nmodel: openai/gpt\nspotlight:\n  url: http://127.0.0.1:9/score\n  enabled: true\ntheme: dark\n",
		);
		expect(spotlightEnabledYaml("theme: dark\n", true)).toContain("spotlight:\n  enabled: true");
		const nested =
			"theme: dark\nspotlight:\n  decision:\n    enabled: true\n    model: tiny\n  enabled: false\n";
		const topOnly = spotlightEnabledYaml(nested, true);
		expect(topOnly).toContain("  decision:\n    enabled: true\n    model: tiny\n  enabled: true\n");
		const arm = spotlightArmYaml(nested, "on");
		expect(arm).toContain("theme: dark\n");
		expect(arm).toContain("  enabled: true\n  preview:\n    enabled: true\n");
		expect(arm).toContain("  decision:\n    enabled: false\n    model: tiny\n");
		expect(arm).toContain("  preview:\n    enabled: true\n    lossy: false\n");
	});
});
