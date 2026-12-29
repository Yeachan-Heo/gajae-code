import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	INTENT_FIELD as AGENT_INTENT_FIELD,
	LEGACY_INTENT_FIELD as AGENT_LEGACY_INTENT_FIELD,
} from "@gajae-code/agent-core/intent";
import { THINKING_EFFORTS as MODEL_THINKING_EFFORTS } from "@gajae-code/ai/model-thinking";
import { THINKING_EFFORTS as LEAF_THINKING_EFFORTS } from "@gajae-code/ai/thinking-efforts";
import {
	INTENT_FIELD as AI_INTENT_FIELD,
	LEGACY_INTENT_FIELD as AI_LEGACY_INTENT_FIELD,
} from "@gajae-code/ai/utils/intent-field";
import { createProcessStdoutEpipeClassifier } from "@gajae-code/utils/broken-pipe";
import { APP_NAME, VERSION } from "@gajae-code/utils/cli-metadata";
import { BUILTIN_TOOL_NAME_SET, BUILTIN_TOOL_NAMES } from "../src/tools/builtin-tool-names";
import { BUILTIN_TOOLS } from "../src/tools/descriptors";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const CLI_ENTRY = path.join(REPO_ROOT, "packages", "coding-agent", "src", "cli.ts");

interface ColdImportProbeResult {
	loaded: string[];
	forbiddenMatches: Record<string, string[]>;
}

async function probeColdImport(
	moduleRelativePath: string,
	forbiddenGroups: Record<string, string[]>,
): Promise<ColdImportProbeResult> {
	const script = `
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
await import(${JSON.stringify(moduleRelativePath)});
const loaded = Object.keys(require.cache).map(key => key.replaceAll("\\\\", "/"));
const groups = ${JSON.stringify(forbiddenGroups)};
const forbiddenMatches = {};
for (const [label, patterns] of Object.entries(groups)) {
	forbiddenMatches[label] = loaded.filter(key => patterns.some(pattern => key.includes(pattern)));
}
process.stdout.write(JSON.stringify({ loaded, forbiddenMatches }));
`;
	const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
		cwd: REPO_ROOT,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(`cold import probe failed for ${moduleRelativePath} (exit ${exitCode}):\n${stderr}`);
	}
	return JSON.parse(stdout) as ColdImportProbeResult;
}

describe("wave2 startup isolation", () => {
	it("keeps BUILTIN_TOOL_NAMES in exact sync with Object.keys(BUILTIN_TOOLS)", () => {
		const descriptorKeys = Object.keys(BUILTIN_TOOLS);
		expect([...BUILTIN_TOOL_NAMES] as string[]).toEqual(descriptorKeys);
		expect(BUILTIN_TOOL_NAME_SET.size).toBe(descriptorKeys.length);
		for (const name of descriptorKeys) {
			expect(BUILTIN_TOOL_NAME_SET.has(name)).toBe(true);
		}
	});

	it("keeps leaf constants in sync with canonical modules", () => {
		expect(LEAF_THINKING_EFFORTS).toEqual(MODEL_THINKING_EFFORTS);
		expect(AGENT_INTENT_FIELD).toBe(AI_INTENT_FIELD);
		expect(AGENT_LEGACY_INTENT_FIELD).toBe(AI_LEGACY_INTENT_FIELD);
	});

	it("does not load native addons or LLM SDKs on cold import of commands/launch.ts", async () => {
		const result = await probeColdImport("./packages/coding-agent/src/commands/launch.ts", {
			natives: ["pi_natives", ".node", "packages/natives/"],
			sdks: ["@anthropic-ai/sdk", "/node_modules/openai/"],
			tmux: ["/gjc-runtime/launch-tmux.ts"],
			descriptors: ["/tools/descriptors.ts"],
		});
		expect(result.forbiddenMatches.natives).toEqual([]);
		expect(result.forbiddenMatches.sdks).toEqual([]);
		expect(result.forbiddenMatches.tmux).toEqual([]);
		expect(result.forbiddenMatches.descriptors).toEqual([]);
	}, 30_000);

	it("does not load native addons, LLM SDKs, or deferred interactive modules on cold import of main.ts", async () => {
		const result = await probeColdImport("./packages/coding-agent/src/main.ts", {
			natives: ["pi_natives", ".node", "packages/natives/"],
			sdks: ["@anthropic-ai/sdk", "/node_modules/openai/"],
			deferredInteractive: [
				"/cli/session-picker.ts",
				"/setup/frictionless-onboarding.ts",
				"/setup/credential-auto-import.ts",
			],
		});
		expect(result.forbiddenMatches.natives).toEqual([]);
		expect(result.forbiddenMatches.sdks).toEqual([]);
		expect(result.forbiddenMatches.deferredInteractive).toEqual([]);

		// main.ts itself must keep `./utils/changelog` deferred (even while unrelated
		// slash-command modules outside this slice still reference it transitively).
		const mainSource = await Bun.file(path.join(REPO_ROOT, "packages/coding-agent/src/main.ts")).text();
		expect(mainSource).not.toMatch(/^import\s+[\s\S]*?from\s+["']\.\/utils\/changelog["']/m);
	}, 30_000);

	it("does not load bun:sqlite, model-pricing, postmortem, or dirs on cold import of cli-main.ts", async () => {
		const result = await probeColdImport("./packages/coding-agent/src/cli-main.ts", {
			sqlite: ["bun:sqlite", "sqlite-errors.ts"],
			modelThinking: ["model-thinking.ts", "model-pricing.ts", "fetch-retry.ts"],
			eagerRuntime: ["postmortem.ts", "dirs.ts", "logger.ts"],
		});
		expect(result.forbiddenMatches.sqlite).toEqual([]);
		expect(result.forbiddenMatches.modelThinking).toEqual([]);
		expect(result.forbiddenMatches.eagerRuntime).toEqual([]);
	}, 30_000);

	it("keeps cli-ordinary.ts free of eager logger/dirs/broker-helper imports", async () => {
		const result = await probeColdImport("./packages/coding-agent/src/cli-ordinary.ts", {
			eager: ["logger.ts", "dirs.ts", "/sdk/broker/hop.ts", "/sdk/broker/stderr-drainer.ts"],
		});
		expect(result.forbiddenMatches.eager).toEqual([]);
	}, 30_000);

	it("keeps tools/ask-contract.ts isolated from agent-loop and LLM SDKs", async () => {
		const result = await probeColdImport("./packages/coding-agent/src/tools/ask-contract.ts", {
			agentLoop: ["agent-loop.ts", "@anthropic-ai/sdk", "/node_modules/openai/"],
		});
		expect(result.forbiddenMatches.agentLoop).toEqual([]);
	}, 30_000);

	it("does not touch process.stdout.fd when constructing createProcessStdoutEpipeClassifier", () => {
		const originalDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "fd");
		let fdReads = 0;
		Object.defineProperty(process.stdout, "fd", {
			configurable: true,
			get() {
				fdReads++;
				return 1;
			},
		});
		try {
			const classifier = createProcessStdoutEpipeClassifier();
			expect(fdReads).toBe(0);
			// Non-EPIPE errors must also avoid probing stdout.fd.
			expect(classifier.isAttributableProcessStdoutEpipe(new Error("boom"))).toBe(false);
			expect(fdReads).toBe(0);
		} finally {
			if (originalDescriptor) {
				Object.defineProperty(process.stdout, "fd", originalDescriptor);
			} else {
				delete (process.stdout as { fd?: number }).fd;
			}
		}
	});

	it("serves exact --version, -v, and --help output with exit code 0", async () => {
		const cleanEnv = { ...process.env };
		delete cleanEnv.GJC_MANAGED_OWNER_CHILD_TOKEN;
		delete cleanEnv.GJC_TIMING;
		delete cleanEnv.PI_TIMING;
		delete cleanEnv.MallocStackLogging;
		delete cleanEnv.MallocStackLoggingNoCompact;

		for (const flag of ["--version", "-v"] as const) {
			const proc = Bun.spawn([process.execPath, "--no-env-file", CLI_ENTRY, flag], {
				cwd: REPO_ROOT,
				env: cleanEnv,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			expect(stdout).toBe(`${APP_NAME}/${VERSION}\n`);
			expect(stderr).toBe("");
		}

		const helpProc = Bun.spawn([process.execPath, "--no-env-file", CLI_ENTRY, "--help"], {
			cwd: REPO_ROOT,
			env: cleanEnv,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [helpStdout, helpStderr, helpExitCode] = await Promise.all([
			new Response(helpProc.stdout).text(),
			new Response(helpProc.stderr).text(),
			helpProc.exited,
		]);
		expect(helpExitCode, helpStderr).toBe(0);
		expect(helpStdout).toContain("USAGE");
		expect(helpStdout).toContain(`$ ${APP_NAME}`);
		expect(helpStdout).toContain("FLAGS");
		expect(helpStderr).toBe("");
	}, 30_000);
});
