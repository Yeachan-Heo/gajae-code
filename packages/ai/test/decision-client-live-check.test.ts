import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "../src/auth-storage";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const scriptPath = path.join(repoRoot, "packages/ai/scripts/decision-client-live-check.ts");

const jsonResponse = (value: unknown): Response =>
	new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

describe("decision-client live check script", () => {
	test("runs both backends only against a local fake server and prints safe summaries", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-decision-live-check-"));
		const seen: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				seen.push(new URL(request.url).pathname);
				const body = (await request.json()) as { questions?: unknown };
				expect(body.questions).toBeDefined();
				if (new URL(request.url).pathname === "/decisions") {
					return jsonResponse({
						model: "gpt-6-luna",
						raw_secret: "RAW_SECRET_BODY",
						answers: [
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
						],
						usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
					});
				}
				return jsonResponse({
					model: "jev-latest",
					raw_secret: "RAW_SECRET_BODY",
					answers: {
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
					},
					usage: { input_tokens: 12, output_tokens: 3 },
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
			expect(lines.map(line => line.backend)).toEqual(["openai", "typesafe"]);
			for (const line of lines) {
				expect(line.ok).toBe(true);
				expect((line.answers as unknown[]).length).toBe(3);
				expect(typeof line.latencyMs).toBe("number");
			}
			expect(lines[0]?.usage).toEqual({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
			expect(lines[1]?.usage).toEqual({ inputTokens: 12, outputTokens: 3 });
			expect(seen.sort()).toEqual(["/decisions", "/v1/systemone"]);
			expect(output).not.toContain("openai-script-test-key");
			expect(output).not.toContain("typesafe-script-test-key");
			expect(output).not.toContain("Authorization");
			expect(output).not.toContain("RAW_SECRET_BODY");
		} finally {
			server.stop(true);
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("reports skipped backends and typed error codes without raw bodies or keys", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-decision-live-check-"));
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
			expect(lines).toHaveLength(2);
			expect(lines[0]).toMatchObject({ backend: "openai", ok: false, errorCode: "http_error" });
			expect(lines[1]).toMatchObject({
				backend: "typesafe",
				skipped: true,
				errorCode: "credential_unavailable",
			});
			expect(output).not.toContain("openai-script-test-key");
			expect(output).not.toContain("RAW_SECRET_BODY");
			expect(output).not.toContain("Authorization");
		} finally {
			server.stop(true);
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
