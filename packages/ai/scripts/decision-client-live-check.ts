import * as fs from "node:fs";
import { getAgentDbPath } from "@gajae-code/utils";
import { AuthStorage } from "../src/auth-storage";
import { type DecisionBackend, DecisionClient, type DecisionRequest } from "../src/decision-client";

const SAMPLE_REQUEST: DecisionRequest = {
	evidence: "This is a harmless synthetic sample about a blue kettle boiling on a kitchen counter.",
	questions: [
		{ type: "predicate", name: "is_boiling", instructions: "Is the kettle boiling?" },
		{
			type: "choice",
			name: "container",
			instructions: "Which container is mentioned?",
			choices: [{ value: "kettle" }, { value: "cup" }],
		},
		{
			type: "score",
			name: "urgency",
			instructions: "How urgent is this harmless sample?",
			levels: ["low", "medium", "high"],
		},
	],
};

function parseArgs(argv: string[]): { backend: DecisionBackend | "all"; baseUrl?: string; model?: string } {
	let backend: DecisionBackend | "all" = "all";
	let baseUrl: string | undefined;
	let model: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--backend") {
			const value = argv[++index];
			if (value !== "openai" && value !== "typesafe" && value !== "opengateway" && value !== "all")
				throw new Error("invalid backend");
			backend = value;
		} else if (arg === "--base-url") {
			const value = argv[++index];
			if (!value) throw new Error("missing base url");
			baseUrl = value;
		} else if (arg === "--model") {
			const value = argv[++index];
			if (!value) throw new Error("missing model");
			model = value;
		} else {
			throw new Error("unknown argument");
		}
	}
	return { backend, baseUrl, model };
}

async function main(): Promise<void> {
	let options: { backend: DecisionBackend | "all"; baseUrl?: string; model?: string };
	try {
		options = parseArgs(process.argv.slice(2));
	} catch {
		console.error(
			"Usage: bun packages/ai/scripts/decision-client-live-check.ts [--backend openai|typesafe|opengateway|all] [--model MODEL] [--base-url URL]",
		);
		process.exitCode = 2;
		return;
	}
	const dbPath = getAgentDbPath();
	let authStorage: AuthStorage | undefined;
	if (fs.existsSync(dbPath)) {
		try {
			authStorage = await AuthStorage.create(dbPath);
		} catch {
			authStorage = undefined;
		}
	}
	const backends: DecisionBackend[] =
		options.backend === "all" ? ["openai", "typesafe", "opengateway"] : [options.backend];
	let failed = false;
	try {
		for (const backend of backends) {
			const client = new DecisionClient({
				backend,
				...(authStorage ? { authStorage } : {}),
				...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
				...(options.model ? { model: options.model } : {}),
			});
			const started = performance.now();
			const result = await client.decide(SAMPLE_REQUEST);
			const latencyMs = Math.round(performance.now() - started);
			if (!result.ok) {
				if (result.error.code === "credential_unavailable") {
					console.log(
						JSON.stringify({
							backend,
							skipped: true,
							reason: "no credential available",
							errorCode: result.error.code,
							latencyMs,
						}),
					);
				} else {
					failed = true;
					console.log(JSON.stringify({ backend, ok: false, errorCode: result.error.code, latencyMs }));
				}
				continue;
			}
			console.log(
				JSON.stringify({
					backend,
					ok: true,
					model: result.model,
					answers: result.answers,
					usage: result.usage,
					latencyMs,
				}),
			);
		}
	} finally {
		authStorage?.close();
	}
	if (failed) process.exitCode = 1;
}

await main();
