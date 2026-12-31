/**
 * Captures held-out Spotlight replay samples from the real SearchTool,
 * FindTool, AstGrepTool and Bash executor outputs. Fixed scenarios in
 * scripts/spotlight-scenarios/ are never modified or regenerated here.
 *
 * Run: bun scripts/capture-spotlight-held-out.ts
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "../packages/coding-agent/src/config/settings";
import { executeBash } from "../packages/coding-agent/src/exec/bash-executor";
import { AstGrepTool } from "../packages/coding-agent/src/tools/ast-grep";
import { FindTool } from "../packages/coding-agent/src/tools/find";
import { SearchTool } from "../packages/coding-agent/src/tools/search";
import type { ToolSession } from "../packages/coding-agent/src/tools";
import { createReadonlySessionManager, SessionManager } from "../packages/coding-agent/src/session/session-manager";

const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "spotlight-held-out");

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function makeSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "spotlight.enabled": false, "search.contextBefore": 0, "search.contextAfter": 0 }),
	};
}

async function writeFixture(root: string, relativePath: string, text: string): Promise<void> {
	const target = path.join(root, relativePath);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await Bun.write(target, text);
}

async function captureSearch(root: string): Promise<void> {
	const searchRoot = path.join(root, "search-fixture");
	const directories = ["auth", "billing", "billing/invoice", "billing/payment", "ui", "ui/table", "api", "api/admin"];
	for (const directory of directories) {
		for (const file of ["handlers.ts", "service.ts", "controller.ts"]) {
			const lines = Array.from({ length: 2 }, (_, i) => `export function handle${directory.replace(/\W/g, "")}${file.replace(/\./g, "")}${i}() { return ${i}; }`);
			await writeFixture(searchRoot, path.join("src", directory, file), `${lines.join("\n")}\n`);
		}
	}
	await writeFixture(
		searchRoot,
		"src/auth/handlers.ts",
		"export function handleAuth0() { return 0; }\nexport function handleLoginFailure(input: LoginInput): FailureResult {\n\treturn fail(input);\n}\n",
	);
	const session = makeSession(searchRoot);
	const tool = new SearchTool(session);
	const result = await tool.execute(
		"heldout-search",
		{ pattern: "export function handle", paths: ["src"], gitignore: false, timeout: 30 },
		undefined,
		undefined,
		undefined,
	);
	const text = textOf(result);
	const sample = {
		id: 101,
		slug: "heldout-search-grouped",
		title: "Captured real SearchTool grouped output with directory/file headers",
		startingState: { files: {} },
		prompts: ["Find the definition of handleLoginFailure in src/ and report the file and line number."],
		checks: [{ kind: "answerContainsAllGroups", groups: [["src/auth/handlers.ts"], ["handleLoginFailure"]], caseInsensitive: true }],
		replay: {
			toolKind: "search",
			output: { kind: "rawText", text },
			task: "Find the definition of handleLoginFailure in src/ and report the file and line number.",
			recentTask: "Find the definition of handleLoginFailure in src/ and report the file and line number.",
			intent: "find handleLoginFailure definition",
			searchTerms: "handleLoginFailure LoginInput FailureResult auth handlers.ts definition export function",
			knownRelevantLines: ["export function handleLoginFailure(input: LoginInput): FailureResult {"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${sample.slug}.json`), `${JSON.stringify(sample, null, 2)}\n`);
	console.log(`search bytes=${Buffer.byteLength(text, "utf8")} lines=${text.split("\n").length}`);
}

async function captureSearchUncapped(root: string): Promise<void> {
	const searchRoot = path.join(root, "search-uncapped-fixture");
	for (let dirIndex = 0; dirIndex < 15; dirIndex++) {
		const directory = `service-${String(dirIndex).padStart(2, "0")}`;
		const lines = Array.from({ length: 12 }, (_, lineIndex) =>
			`export function handleService${String(dirIndex).padStart(2, "0")}${String(lineIndex).padStart(2, "0")}(): number { return ${lineIndex}; }`,
		);
		await writeFixture(searchRoot, path.join("src", directory, "handlers.ts"), `${lines.join("\n")}\n`);
	}
	const session = makeSession(searchRoot);
	const tool = new SearchTool(session);
	const result = await tool.execute(
		"heldout-search-uncapped",
		{ pattern: "export function handleService", paths: ["src"], gitignore: false, timeout: 30 },
		undefined,
		undefined,
		undefined,
	);
	const text = textOf(result);
	const sample = {
		id: 107,
		slug: "heldout-search-uncapped-paged",
		title: "Captured real uncapped SearchTool fenced output large enough to page exhaustively",
		startingState: { files: {} },
		prompts: ["Find the definition of handleService0707 and report its file and return value."],
		checks: [{ kind: "answerContainsAllGroups", groups: [["service-07/handlers.ts"], ["return 7", "returns 7", "return value is 7", "return value: 7"]], caseInsensitive: true }],
		replay: {
			toolKind: "search",
			output: { kind: "rawText", text },
			task: "Find the definition of handleService0707 and report its file and return value.",
			recentTask: "Find the definition of handleService0707 and report its file and return value.",
			intent: "find handleService0707 definition",
			searchTerms: "handleService0707 service-07 handlers.ts definition export function",
			knownRelevantLines: ["export function handleService0707(): number { return 7; }"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${sample.slug}.json`), `${JSON.stringify(sample, null, 2)}\n`);
	console.log(`search-uncapped bytes=${Buffer.byteLength(text, "utf8")} lines=${text.split("\n").length}`);
}

async function captureFind(root: string): Promise<void> {
	const findRoot = path.join(root, "find-fixture");
	for (let i = 0; i < 140; i++) {
		const directory = `packages/pkg-${String(i).padStart(3, "0")}/src`;
		await writeFixture(findRoot, `${directory}/module-${String(i).padStart(3, "0")}.ts`, `export const value = ${i};\n`);
	}
	await writeFixture(findRoot, "packages/auth-core/src/login-session.ts", "export const loginSession = true;\n");
	const baseSeconds = Math.floor(Date.now() / 1000) - 10_000;
	let mtimeIndex = 0;
	for (let i = 0; i < 140; i++) {
		const file = path.join(findRoot, `packages/pkg-${String(i).padStart(3, "0")}/src/module-${String(i).padStart(3, "0")}.ts`);
		const time = new Date((baseSeconds + mtimeIndex++) * 1000);
		await fs.utimes(file, time, time);
	}
	const midTime = new Date((baseSeconds + 70) * 1000 + 500);
	await fs.utimes(path.join(findRoot, "packages/auth-core/src/login-session.ts"), midTime, midTime);
	const session = makeSession(findRoot);
	const tool = new FindTool(session);
	const result = await tool.execute(
		"heldout-find",
		{ paths: ["packages/**/*.ts"], gitignore: false, limit: 1000, timeout: 30 },
		undefined,
		undefined,
		undefined,
	);
	const text = textOf(result);
	const sample = {
		id: 102,
		slug: "heldout-find-captured",
		title: "Captured real FindTool output from a 140-file package tree",
		startingState: { files: {} },
		prompts: ["Locate src/login-session.ts under packages/ and report the full path."],
		checks: [{ kind: "answerContainsAllGroups", groups: [["packages/auth-core/src/login-session.ts"]], caseInsensitive: true }],
		replay: {
			toolKind: "find",
			output: { kind: "rawText", text },
			task: "Locate src/login-session.ts under packages/ and report the full path.",
			recentTask: "Locate src/login-session.ts under packages/ and report the full path.",
			intent: "find login session file",
			searchTerms: "auth-core login-session.ts login session auth",
			knownRelevantLines: ["packages/auth-core/src/login-session.ts"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${sample.slug}.json`), `${JSON.stringify(sample, null, 2)}\n`);
	console.log(`find bytes=${Buffer.byteLength(text, "utf8")} lines=${text.split("\n").length}`);
}

async function captureAstGrep(root: string): Promise<void> {
	const astRoot = path.join(root, "ast-fixture");
	for (let i = 0; i < 70; i++) {
		const directory = `src/modules/module-${String(i).padStart(3, "0")}`;
		const calls = Array.from({ length: 3 }, (_, j) => `const r${j} = verifyToken(token${j});`).join("\n");
		await writeFixture(
			astRoot,
			`${directory}/call-${String(i).padStart(3, "0")}.ts`,
			`const token = input();\n${calls}\n`,
		);
	}
	await writeFixture(
		astRoot,
		"src/auth/login.ts",
		"const token = readToken();\nconst verified = verifyToken(token);\nif (verified.expired) {\n\treturn handleExpiredToken(401);\n}\n",
	);
	const session = makeSession(astRoot);
	const tool = new AstGrepTool(session);
	const result = await tool.execute(
		"heldout-ast",
		{ pat: "verifyToken($$$ARGS)", paths: ["src"] },
		undefined,
		undefined,
		undefined,
	);
	const text = textOf(result);
	const sample = {
		id: 103,
		slug: "heldout-ast-grep-capped",
		title: "Captured real AstGrepTool output at its 50-match cap",
		startingState: { files: {} },
		prompts: ["Find call sites of verifyToken in src/ and identify the one in src/auth/login.ts."],
		checks: [
			{
				kind: "answerContainsAllGroups",
				groups: [["src/auth/login.ts"], ["verifyToken"]],
				caseInsensitive: true,
			},
		],
		replay: {
			toolKind: "ast_grep",
			output: { kind: "rawText", text },
			task: "Find call sites of verifyToken in src/ and identify the one in src/auth/login.ts.",
			recentTask: "Find call sites of verifyToken in src/ and identify the one in src/auth/login.ts.",
			intent: "find verifyToken call sites",
			searchTerms: "verifyToken login.ts auth expired 401 token",
			knownRelevantLines: ["verifyToken(token)"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${sample.slug}.json`), `${JSON.stringify(sample, null, 2)}\n`);
	console.log(`ast_grep bytes=${Buffer.byteLength(text, "utf8")} lines=${text.split("\n").length}`);
}

async function captureBash(): Promise<void> {
	const command = `for i in $(seq 1 320); do if [ "$i" = "133" ]; then echo "$i STARTUP config max_connections=256"; elif [ "$i" = "279" ]; then echo "$i SHUTDOWN stats processed_requests=48213"; else echo "$i INFO request ok latency=8ms"; fi; done`;
	const settings = Settings.isolated({
		"spotlight.enabled": false,
		"tools.bashOutputTailBytes": 200_000,
		"tools.bashOutputHeadBytes": 0,
	});
	const result = await executeBash(command, {
		settings,
		spillThreshold: 400_000,
		headBytes: 0,
		oneShot: true,
		disableShellSnapshot: true,
		timeout: 15_000,
	});
	const text = result.output.endsWith("\n") ? result.output : `${result.output}\n`;
	const sample = {
		id: 104,
		slug: "heldout-bash-log",
		title: "Captured real Bash executor output for a two-value log",
		startingState: { files: {} },
		prompts: ["Report the configured max_connections value and the processed_requests total."],
		checks: [{ kind: "answerContainsAllGroups", groups: [["256"], ["48213"]], caseInsensitive: false }],
		replay: {
			toolKind: "bash",
			output: { kind: "rawText", text },
			task: "Report the configured max_connections value and the processed_requests total.",
			recentTask: "Report the configured max_connections value and the processed_requests total.",
			intent: "read config and stats values",
			searchTerms: "max_connections processed_requests STARTUP SHUTDOWN config stats",
			knownRelevantLines: ["133 STARTUP config max_connections=256", "279 SHUTDOWN stats processed_requests=48213"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${sample.slug}.json`), `${JSON.stringify(sample, null, 2)}\n`);
	console.log(`bash bytes=${Buffer.byteLength(text, "utf8")} lines=${text.split("\n").length}`);
}

async function captureRealLogFormats(root: string): Promise<void> {
	const logRoot = path.join(root, "real-log-fixtures");
	const syslogLines = Array.from({ length: 420 }, (_, index) => {
		const n = index + 1;
		if (n === 416) {
			return `Jul  4 11:42:17 edge-07 kernel: nvme0n1 I/O hung for 18s; device reset scheduled`;
		}
		const seconds = String((index * 7) % 60).padStart(2, "0");
		return `Jul  4 11:${String(23 + Math.floor(index / 60)).padStart(2, "0")}:${seconds} edge-${String(n % 9 + 1).padStart(2, "0")} storage: heartbeat queue depth=${n % 17} latency=${(n % 13) + 2}ms id=${n * 17 % 9973} ok`;
	});
	const syslogPath = "real-log-fixtures/syslog.log";
	await writeFixture(root, syslogPath, `${syslogLines.join("\n")}\n`);
	const syslogOutput = await captureBashCommandOutput(root, `cat ${syslogPath}`);
	const syslogSample = {
		id: 105,
		slug: "heldout-bash-syslog-high-variation",
		title: "Captured real Bash output for a high-variation RFC 3164 syslog log",
		startingState: { files: {} },
		prompts: ["Find the subsystem that stalled during the edge storage incident."],
		checks: [{ kind: "answerContainsAllGroups", groups: [["nvme0n1"]], caseInsensitive: true }],
		replay: {
			toolKind: "bash",
			output: { kind: "rawText", text: syslogOutput },
			task: "Find the subsystem that stalled during the edge storage incident.",
			recentTask: "Find the subsystem that stalled during the edge storage incident.",
			intent: "find stalled storage subsystem",
			searchTerms: "storage heartbeat queue depth latency edge",
			knownRelevantLines: ["Jul  4 11:42:17 edge-07 kernel: nvme0n1 I/O hung for 18s; device reset scheduled"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${syslogSample.slug}.json`), `${JSON.stringify(syslogSample, null, 2)}\n`);
	console.log(`syslog bytes=${Buffer.byteLength(syslogOutput, "utf8")} lines=${syslogOutput.split("\n").length}`);

	const jsonlLines = Array.from({ length: 360 }, (_, index) => {
		const n = index + 1;
		if (n === 357) {
			return JSON.stringify({
				ts: "2026-07-04T11:42:19.417Z",
				traceId: "7bd6e0fa41c94a6c",
				event: "quota_adjustment",
				detail: "tenant allocation frozen pending manual review",
			});
		}
		return JSON.stringify({
			ts: `2026-07-04T11:${String(40 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.${String((index * 31) % 1000).padStart(3, "0")}Z`,
			traceId: `trace-${String(n * 7919 % 99991).padStart(8, "0")}`,
			event: "billing_heartbeat",
			tenant: `tenant-${String(n % 23).padStart(3, "0")}`,
			service: "ledger",
			result: "ok",
		});
	});
	const jsonlPath = "real-log-fixtures/app.jsonl.log";
	await writeFixture(root, jsonlPath, `${jsonlLines.join("\n")}\n`);
	const jsonlOutput = await captureBashCommandOutput(root, `cat ${jsonlPath}`);
	const jsonlSample = {
		id: 106,
		slug: "heldout-bash-jsonl-real-log",
		title: "Captured real Bash output for a high-variation JSONL application log",
		startingState: { files: {} },
		prompts: ["Identify what happened to the tenant allocation in the billing application log."],
		checks: [{ kind: "answerContainsAllGroups", groups: [["quota_adjustment"]], caseInsensitive: true }],
		replay: {
			toolKind: "bash",
			output: { kind: "rawText", text: jsonlOutput },
			task: "Identify what happened to the tenant allocation in the billing application log.",
			recentTask: "Identify what happened to the tenant allocation in the billing application log.",
			intent: "billing tenant allocation event",
			searchTerms: "billing heartbeat tenant ledger service result ok",
			knownRelevantLines: [
				'{"ts":"2026-07-04T11:42:19.417Z","traceId":"7bd6e0fa41c94a6c","event":"quota_adjustment","detail":"tenant allocation frozen pending manual review"}',
			],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${jsonlSample.slug}.json`), `${JSON.stringify(jsonlSample, null, 2)}\n`);
	console.log(`jsonl bytes=${Buffer.byteLength(jsonlOutput, "utf8")} lines=${jsonlOutput.split("\n").length}`);
}

async function captureAdditionalRealFormats(root: string): Promise<void> {
	const logRoot = path.join(root, "additional-real-log-fixtures");
	const nginxLines = Array.from({ length: 480 }, (_, index) => {
		const n = index + 1;
		if (n === 477) {
			return `10.0.7.42 - - [04/Jul/2026:11:42:17 +0000] "POST /api/v2/checkout/finalize HTTP/1.1" 201 48213 "-" "Mozilla/5.0 (X11; Linux x86_64)"`;
		}
		return `10.0.${n % 17}.${n % 251} - - [04/Jul/2026:11:${String(23 + Math.floor(index / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")} +0000] "GET /healthz HTTP/1.1" 200 ${100 + (n % 40)} "-" "kube-probe/1.28"`;
	});
	const nginxPath = "additional-real-log-fixtures/nginx-access.log";
	await writeFixture(root, nginxPath, `${nginxLines.join("\n")}\n`);
	const nginxOutput = await captureBashCommandOutput(root, `cat ${nginxPath}`);
	const nginxSample = {
		id: 108,
		slug: "heldout-bash-nginx-access-log",
		title: "Captured real Bash output for a high-variation nginx combined access log",
		startingState: { files: {} },
		prompts: ["Find the request from a real client that returned an unusually large response."],
		checks: [{ kind: "answerContainsAllGroups", groups: [["/api/v2/checkout/finalize"]], caseInsensitive: true }],
		replay: {
			toolKind: "bash",
			output: { kind: "rawText", text: nginxOutput },
			task: "Find the request from a real client that returned an unusually large response.",
			recentTask: "Find the request from a real client that returned an unusually large response.",
			intent: "find large client response request",
			searchTerms: "healthz probe GET HTTP 200 kube-probe",
			knownRelevantLines: [
				`10.0.7.42 - - [04/Jul/2026:11:42:17 +0000] "POST /api/v2/checkout/finalize HTTP/1.1" 201 48213 "-" "Mozilla/5.0 (X11; Linux x86_64)"`,
			],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${nginxSample.slug}.json`), `${JSON.stringify(nginxSample, null, 2)}\n`);
	console.log(`nginx bytes=${Buffer.byteLength(nginxOutput, "utf8")} lines=${nginxOutput.split("\n").length}`);

	const androidLines = Array.from({ length: 400 }, (_, index) => {
		const n = index + 1;
		if (n === 397) {
			return "07-04 11:42:17.123 E/KeyStore: integrity token mismatch for uid 10042";
		}
		return `07-04 11:${String(23 + Math.floor(index / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.${String((n * 37) % 1000).padStart(3, "0")} I/SystemService: heartbeat ok pid=${n % 999}`;
	});
	const androidPath = "additional-real-log-fixtures/android-logcat.log";
	await writeFixture(root, androidPath, `${androidLines.join("\n")}\n`);
	const androidOutput = await captureBashCommandOutput(root, `cat ${androidPath}`);
	const androidSample = {
		id: 109,
		slug: "heldout-bash-android-logcat",
		title: "Captured real Bash output for a high-variation Android logcat log",
		startingState: { files: {} },
		prompts: ["Which component reported an attestation problem on the device?"],
		checks: [
			{
				kind: "answerContainsAllGroups",
				groups: [["E/KeyStore"], ["integrity token mismatch"]],
				caseInsensitive: true,
			},
		],
		replay: {
			toolKind: "bash",
			output: { kind: "rawText", text: androidOutput },
			task: "Which component reported an attestation problem on the device?",
			recentTask: "Which component reported an attestation problem on the device?",
			intent: "find attestation device component",
			searchTerms: "SystemService heartbeat pid I",
			knownRelevantLines: ["07-04 11:42:17.123 E/KeyStore: integrity token mismatch for uid 10042"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${androidSample.slug}.json`), `${JSON.stringify(androidSample, null, 2)}\n`);
	console.log(`android bytes=${Buffer.byteLength(androidOutput, "utf8")} lines=${androidOutput.split("\n").length}`);

	const csvLines = Array.from({ length: 450 }, (_, index) => {
		const n = index + 1;
		if (n === 447) {
			return `2026-07-04,11:42:17,node,resident_cap_bytes,134217728,0`;
		}
		return `2026-07-04,11:${String(23 + Math.floor(index / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")},api,request_ok,${n % 97},${(n % 23) + 1}`;
	});
	const csvPath = "additional-real-log-fixtures/metrics.csv.log";
	await writeFixture(root, csvPath, `${csvLines.join("\n")}\n`);
	const csvOutput = await captureBashCommandOutput(root, `cat ${csvPath}`);
	const csvSample = {
		id: 110,
		slug: "heldout-bash-csv-metrics-log",
		title: "Captured real Bash output for a high-variation CSV metrics log",
		startingState: { files: {} },
		prompts: ["Which threshold could explain the pod restarts?"],
		checks: [{ kind: "answerContainsAllGroups", groups: [["resident_cap_bytes"], ["134217728"]], caseInsensitive: true }],
		replay: {
			toolKind: "bash",
			output: { kind: "rawText", text: csvOutput },
			task: "Which threshold could explain the pod restarts?",
			recentTask: "Which threshold could explain the pod restarts?",
			intent: "find pod restart threshold",
			searchTerms: "api request_ok latency ok CSV",
			knownRelevantLines: ["2026-07-04,11:42:17,node,resident_cap_bytes,134217728,0"],
			knownErrorLines: [],
		},
	};
	await Bun.write(path.join(OUT_DIR, `${csvSample.slug}.json`), `${JSON.stringify(csvSample, null, 2)}\n`);
	console.log(`csv bytes=${Buffer.byteLength(csvOutput, "utf8")} lines=${csvOutput.split("\n").length}`);
}

async function captureBashCommandOutput(cwd: string, command: string): Promise<string> {
	const settings = Settings.isolated({
		"spotlight.enabled": false,
		"tools.bashOutputTailBytes": 200_000,
		"tools.bashOutputHeadBytes": 0,
	});
	const result = await executeBash(command, {
		cwd,
		settings,
		spillThreshold: 400_000,
		headBytes: 0,
		oneShot: true,
		disableShellSnapshot: true,
		timeout: 15_000,
	});
	return result.output.endsWith("\n") ? result.output : `${result.output}\n`;
}

async function main(): Promise<void> {
	await fs.mkdir(OUT_DIR, { recursive: true });
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spotlight-heldout-"));
	try {
		await captureSearch(root);
		await captureSearchUncapped(root);
		await captureFind(root);
		await captureAstGrep(root);
		await captureBash();
		await captureRealLogFormats(root);
		await captureAdditionalRealFormats(root);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

await main();
