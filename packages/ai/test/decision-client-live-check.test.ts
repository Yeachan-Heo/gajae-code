import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "../src/auth-storage";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const scriptPath = path.join(repoRoot, "packages/ai/scripts/decision-client-live-check.ts");

const jsonResponse = (value: unknown): Response =>
	new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

const openAIAnswers = [
	{ type: "predicate", name: "is_boiling", probability: 0.9 },
	{
		type: "choice",
		name: "container",
		choice: "kettle",
		confidence: 0.9,
		probabilities: [
			{ value: "kettle", probability: 0.9 },
			{ value: "cup", probability: 0.1 },
		],
	},
	{
		type: "score",
		name: "urgency",
		score: 2,
		confidence: 0.8,
		probabilities: [
			{ value: 0, label: "low", probability: 0.1 },
			{ value: 1, label: "medium", probability: 0.1 },
			{ value: 2, label: "high", probability: 0.8 },
		],
	},
];

const systemOneAnswers = {
	is_boiling: { type: "noul", noul: 0.9 },
	container: {
		type: "choice",
		choice: "kettle",
		confidence: 0.9,
		probabilities: { kettle: 0.9, cup: 0.1 },
	},
	urgency: {
		type: "score",
		score: 2,
		confidence: 0.8,
		legend: { "0": "low", "1": "medium", "2": "high" },
		probabilities: { "0": 0.1, "1": 0.1, "2": 0.8 },
	},
};

describe("decision-client live check script", () => {
	test("runs all backends only against a local fake server and prints safe summaries", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-decision-live-check-"));
		const seen: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const pathname = new URL(request.url).pathname;
				seen.push(pathname);
				const body = (await request.json()) as {
					questions?: unknown;
					input?: unknown;
					state?: unknown;
				};
				expect(body.questions).toBeDefined();
				if ("input" in body) {
					expect(pathname).toBe("/decisions");
					return jsonResponse({
						model: "gpt-6-luna",
						raw_secret: "RAW_SECRET_BODY",
						answers: openAIAnswers,
						usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
					});
				}
				if (pathname === "/v1/systemone") {
					return jsonResponse({
						model: "jev-latest",
						raw_secret: "RAW_SECRET_BODY",
						answers: systemOneAnswers,
						usage: { input_tokens: 12, output_tokens: 3 },
					});
				}
				return jsonResponse({
					model: "sionic-ai/decider-4b",
					raw_secret: "RAW_SECRET_BODY",
					answers: systemOneAnswers,
					usage: { input_tokens: 14, output_tokens: 0, total_tokens: 14 },
				});
			},
		});
		try {
			const store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
			store.saveApiKey("typesafe", "typesafe-script-test-key");
			store.close();
			const child = Bun.spawn(["bun", scriptPath, "--base-url", `http://127.0.0.1:${server.port}`], {
				cwd: repoRoot,
				env: {
					PATH: Bun.env.PATH ?? "",
					HOME: tempDir,
					GJC_CODING_AGENT_DIR: tempDir,
					OPENAI_API_KEY: "openai-script-test-key",
					OPENGATEWAY_API_KEY: "opengateway-script-test-key",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, output, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode, stderr).toBe(0);
			const lines = output
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as Record<string, unknown>);
			expect(lines.map(line => line.backend)).toEqual(["openai", "typesafe", "opengateway"]);
			for (const line of lines) {
				expect(line.ok).toBe(true);
				expect((line.answers as unknown[]).length).toBe(3);
				expect(typeof line.latencyMs).toBe("number");
			}
			expect(lines[0]?.usage).toEqual({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
			expect(lines[1]?.usage).toEqual({ inputTokens: 12, outputTokens: 3 });
			expect(lines[2]?.usage).toEqual({ inputTokens: 14, outputTokens: 0, totalTokens: 14 });
			expect(seen.sort()).toEqual(["/decisions", "/decisions", "/v1/systemone"]);
			expect(output).not.toContain("openai-script-test-key");
			expect(output).not.toContain("typesafe-script-test-key");
			expect(output).not.toContain("opengateway-script-test-key");
			expect(output).not.toContain("Authorization");
			expect(output).not.toContain("RAW_SECRET_BODY");
		} finally {
			server.stop(true);
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	test("reports skipped backends and typed error codes without raw bodies or keys", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-decision-live-check-"));
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async () => new Response("RAW_SECRET_BODY", { status: 500 }),
		});
		try {
			const child = Bun.spawn(["bun", scriptPath, "--base-url", `http://127.0.0.1:${server.port}`], {
				cwd: repoRoot,
				env: {
					PATH: Bun.env.PATH ?? "",
					HOME: tempDir,
					GJC_CODING_AGENT_DIR: tempDir,
					OPENAI_API_KEY: "openai-script-test-key",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
			expect(exitCode).toBe(1);
			const lines = output
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as Record<string, unknown>);
			expect(lines).toHaveLength(3);
			expect(lines[0]).toMatchObject({ backend: "openai", ok: false, errorCode: "http_error" });
			expect(lines[1]).toMatchObject({
				backend: "typesafe",
				skipped: true,
				errorCode: "credential_unavailable",
			});
			expect(lines[2]).toMatchObject({
				backend: "opengateway",
				skipped: true,
				errorCode: "credential_unavailable",
			});
			expect(output).not.toContain("openai-script-test-key");
			expect(output).not.toContain("RAW_SECRET_BODY");
			expect(output).not.toContain("Authorization");
		} finally {
			server.stop(true);
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	test("supports --model and --backend opengateway against a local fake server", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-decision-live-check-"));
		const seen: Array<{ path: string; body: Record<string, unknown>; auth: string | null }> = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const pathname = new URL(request.url).pathname;
				const body = (await request.json()) as Record<string, unknown>;
				seen.push({ path: pathname, body, auth: request.headers.get("authorization") });
				const model = body.model as string;
				if ("input" in body) {
					return jsonResponse({
						model,
						raw_secret: "RAW_SECRET_BODY",
						answers: openAIAnswers,
						usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
					});
				}
				return jsonResponse({
					model,
					raw_secret: "RAW_SECRET_BODY",
					answers: systemOneAnswers,
					usage: { input_tokens: 12, output_tokens: 0, total_tokens: 12 },
				});
			},
		});
		try {
			for (const [backend, model, key] of [
				["openai", "gpt-test-model", "openai-script-test-key"],
				["opengateway", "sionic-ai/jev-omni", "opengateway-script-test-key"],
			] as const) {
				seen.length = 0;
				const child = Bun.spawn(
					[
						"bun",
						scriptPath,
						"--backend",
						backend,
						"--model",
						model,
						"--base-url",
						`http://127.0.0.1:${server.port}/v1`,
					],
					{
						cwd: repoRoot,
						env: {
							PATH: Bun.env.PATH ?? "",
							HOME: tempDir,
							GJC_CODING_AGENT_DIR: tempDir,
							OPENAI_API_KEY: "openai-script-test-key",
							OPENGATEWAY_API_KEY: "opengateway-script-test-key",
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [exitCode, output, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect(exitCode, stderr).toBe(0);
				const line = JSON.parse(output.trim()) as Record<string, unknown>;
				expect(line).toMatchObject({ backend, ok: true, model });
				expect((line.answers as unknown[]).length).toBe(3);
				expect(seen).toHaveLength(1);
				expect(seen[0]?.path).toBe("/v1/decisions");
				expect(seen[0]?.body.model).toBe(model);
				expect(seen[0]?.auth).toBe(`Bearer ${key}`);
				if (backend === "opengateway") {
					expect(seen[0]?.body.state).toBeDefined();
					expect(typeof seen[0]?.body.questions).toBe("object");
					expect(Array.isArray(seen[0]?.body.questions)).toBe(false);
					expect((seen[0]?.body.questions as Record<string, { type: string }>).is_boiling?.type).toBe("noul");
				} else {
					expect(seen[0]?.body.input).toBeDefined();
					expect(Array.isArray(seen[0]?.body.questions)).toBe(true);
				}
				expect(output).not.toContain("RAW_SECRET_BODY");
				expect(output).not.toContain("script-test-key");
			}
		} finally {
			server.stop(true);
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
});
