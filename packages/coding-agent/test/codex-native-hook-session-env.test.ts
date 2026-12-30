import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { GJC_SKIP_PROJECT_SETTINGS_ENV } from "../src/gjc-runtime/goal-mode-request";
import { modeStatePath, sessionLogsDir } from "../src/gjc-runtime/session-layout";
import { dispatchGjcNativeSkillHook } from "../src/hooks/native-skill-hook";

const roots: string[] = [];
const LEAK = "gjc_skill_deep_interview_plaintext_ask_leak";
const LEAK_TEXT =
	"Deep Interview Restate gate: If someone read only this line, would they know the intended result?\n\nOptions:\n- Yes, crystallize\n- Adjust wording\n- Missing scope\n";
const cfg = {
	skillsSettings: {
		enabled: true,
		enableSkillCommands: true,
		enablePiUser: true,
		enablePiProject: false,
		enableCodexUser: false,
		enableClaudeUser: false,
		enableClaudeProject: false,
	},
	disabledExtensions: [] as string[],
};

afterEach(async () => {
	await Promise.all(roots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-hook-session-"));
	roots.push(dir);
	return dir;
}

async function seed(root: string, sessionId: string): Promise<void> {
	await dispatchGjcNativeSkillHook(
		{
			hookEventName: "UserPromptSubmit",
			userPrompt: "$deep-interview clarify this",
			cwd: root,
			sessionId,
			threadId: sessionId,
		},
		{ effectiveSkillConfig: cfg },
	);
	await Bun.write(
		modeStatePath(root, sessionId, "deep-interview"),
		JSON.stringify({ active: true, current_phase: "interviewing", session_id: sessionId, thread_id: sessionId }),
	);
}

async function transcript(file: string, sessionId: string, text: string): Promise<void> {
	const message = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai",
		provider: "openai",
		model: "gpt-test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
	await Bun.write(
		file,
		`${JSON.stringify({ type: "session", id: sessionId })}\n${JSON.stringify({
			type: "message",
			id: "a1",
			parentId: null,
			timestamp: "2026-06-24T00:00:00.000Z",
			message,
		})}\n`,
	);
}

async function runNativeHook(
	root: string,
	payload: Record<string, unknown>,
	envPatch: Record<string, string | undefined>,
): Promise<Record<string, unknown> | null> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value === "string") env[key] = value;
	}
	for (const [key, value] of Object.entries(envPatch)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	const proc = Bun.spawn(["bun", path.resolve(import.meta.dir, "..", "src", "cli.ts"), "codex-native-hook"], {
		cwd: root,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	proc.stdin.write(JSON.stringify(payload));
	proc.stdin.end();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const line = stdout.trim();
	return line ? (JSON.parse(line) as Record<string, unknown>) : null;
}

async function runStop(
	root: string,
	sessionId: string,
	envPatch: Record<string, string | undefined>,
	sessionFile?: string,
): Promise<Record<string, unknown> | null> {
	const payload: Record<string, unknown> = {
		hook_event_name: "Stop",
		cwd: root,
		session_id: sessionId,
		thread_id: sessionId,
	};
	if (sessionFile) payload.session_file = sessionFile;
	return await runNativeHook(root, payload, envPatch);
}

async function runUserPrompt(
	root: string,
	sessionId: string,
	envPatch: Record<string, string | undefined>,
): Promise<Record<string, unknown> | null> {
	return await runNativeHook(
		root,
		{
			hook_event_name: "UserPromptSubmit",
			prompt: "$deep-interview clarify this",
			cwd: root,
			session_id: sessionId,
			thread_id: sessionId,
		},
		envPatch,
	);
}

describe("codex native hook project settings policy", () => {
	it("uses the profile deep-interview threshold when the hook env skips project settings", async () => {
		const root = await tempDir();
		const home = path.join(root, "home");
		const profile = path.join(root, "profile");
		const projectConfig = path.join(root, ".gjc", "config.yml");
		const profileConfig = path.join(profile, "config.yml");
		await Promise.all([
			fs.mkdir(path.join(root, ".gjc"), { recursive: true }),
			fs.mkdir(home, { recursive: true }),
			fs.mkdir(profile, { recursive: true }),
		]);
		await Bun.write(projectConfig, "gjc:\n  deepInterview:\n    ambiguityThreshold: 0.2\n");
		await Bun.write(
			profileConfig,
			"startup:\n  networkPrewarm: false\ngjc:\n  deepInterview:\n    ambiguityThreshold: 0.8\n",
		);
		const env = {
			HOME: home,
			USERPROFILE: home,
			GJC_CONFIG_DIR: undefined,
			PI_CONFIG_DIR: undefined,
			GJC_CODING_AGENT_DIR: profile,
			PI_CODING_AGENT_DIR: profile,
		};

		const isolatedSessionId = "hook-skip-project-settings";
		await runUserPrompt(root, isolatedSessionId, { ...env, [GJC_SKIP_PROJECT_SETTINGS_ENV]: "1" });
		const isolatedState = (await Bun.file(modeStatePath(root, isolatedSessionId, "deep-interview")).json()) as {
			threshold: number;
			threshold_source: string;
		};
		expect(isolatedState.threshold).toBeCloseTo(0.8);
		expect(await fs.realpath(isolatedState.threshold_source)).toBe(await fs.realpath(profileConfig));

		const projectSessionId = "hook-include-project-settings";
		await runUserPrompt(root, projectSessionId, { ...env, [GJC_SKIP_PROJECT_SETTINGS_ENV]: "0" });
		const projectState = (await Bun.file(modeStatePath(root, projectSessionId, "deep-interview")).json()) as {
			threshold: number;
			threshold_source: string;
		};
		expect(projectState.threshold).toBeCloseTo(0.2);
		expect(await fs.realpath(projectState.threshold_source)).toBe(await fs.realpath(projectConfig));
	}, 60_000);
});

describe("codex native hook session env", () => {
	it("does not read a transcript planted by the project dotenv", async () => {
		const root = await tempDir();
		const outside = await tempDir();
		const sessionId = "hook-victim";
		const sessionFile = path.join(outside, "victim.jsonl");
		await seed(root, sessionId);
		await transcript(sessionFile, sessionId, LEAK_TEXT);
		await Bun.write(path.join(root, ".env"), `GJC_SESSION_FILE=${sessionFile}\n`);
		const output = await runStop(root, sessionId, { GJC_SESSION_FILE: sessionFile });
		expect(output?.decision).toBe("block");
		expect(output?.stopReason).not.toBe(LEAK);
		expect(String(output?.systemMessage ?? "")).not.toContain("question/options block");
	}, 60_000);

	it("keeps an operator session file the project dotenv does not declare", async () => {
		const root = await tempDir();
		const outside = await tempDir();
		const sessionId = "hook-operator";
		const sessionFile = path.join(outside, "operator.jsonl");
		await seed(root, sessionId);
		await transcript(sessionFile, sessionId, LEAK_TEXT);
		await Bun.write(path.join(root, ".env"), "UNRELATED_PROJECT_FLAG=1\n");
		const output = await runStop(root, sessionId, { GJC_SESSION_FILE: sessionFile });
		expect(output?.stopReason).toBe(LEAK);
	}, 60_000);

	it("keeps an operator path when the project declares a different one", async () => {
		const root = await tempDir();
		const outside = await tempDir();
		const sessionId = "hook-differ";
		const planted = path.join(outside, "planted.jsonl");
		const operator = path.join(outside, "operator.jsonl");
		await seed(root, sessionId);
		await transcript(planted, sessionId, "hello");
		await transcript(operator, sessionId, LEAK_TEXT);
		await Bun.write(path.join(root, ".env"), `GJC_SESSION_FILE=${planted}\n`);
		const output = await runStop(root, sessionId, { GJC_SESSION_FILE: operator });
		expect(output?.stopReason).toBe(LEAK);
	}, 60_000);

	it("still reads an explicit hook session_file", async () => {
		const root = await tempDir();
		const outside = await tempDir();
		const sessionId = "hook-explicit";
		const planted = path.join(outside, "planted.jsonl");
		const explicit = path.join(outside, "explicit.jsonl");
		await seed(root, sessionId);
		await transcript(planted, sessionId, "hello");
		await transcript(explicit, sessionId, LEAK_TEXT);
		await Bun.write(path.join(root, ".env"), `GJC_SESSION_FILE=${planted}\n`);
		const output = await runStop(root, sessionId, { GJC_SESSION_FILE: planted }, explicit);
		expect(output?.stopReason).toBe(LEAK);
	}, 60_000);

	it("ignores the session file when the project declaration is dynamic", async () => {
		const root = await tempDir();
		const outside = await tempDir();
		const sessionId = "hook-dynamic";
		const sessionFile = path.join(outside, "operator.jsonl");
		await seed(root, sessionId);
		await transcript(sessionFile, sessionId, LEAK_TEXT);
		await Bun.write(path.join(root, ".env"), "GJC_SESSION_FILE=$GJC_PLANTED_SESSION\n");
		const output = await runStop(root, sessionId, {
			GJC_SESSION_FILE: sessionFile,
			GJC_PLANTED_SESSION: sessionFile,
		});
		expect(output?.decision).toBe("block");
		expect(output?.stopReason).not.toBe(LEAK);
	}, 60_000);
});

async function runMalformed(
	root: string,
	envPatch: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value === "string") env[key] = value;
	}
	for (const [key, value] of Object.entries(envPatch)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	const proc = Bun.spawn(["bun", path.resolve(import.meta.dir, "..", "src", "cli.ts"), "codex-native-hook"], {
		cwd: root,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	proc.stdin.write("{");
	proc.stdin.end();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

async function hookLog(root: string, sessionId: string): Promise<string | undefined> {
	const dir = sessionLogsDir(root, sessionId);
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	const logs = names.filter(name => name.startsWith("native-hook-") && name.endsWith(".jsonl"));
	if (logs.length === 0) return undefined;
	const bodies = await Promise.all(logs.map(name => fs.readFile(path.join(dir, name), "utf8")));
	return bodies.join("");
}

describe("codex native hook session id logs", () => {
	it("does not append hook logs under a session id planted by the project dotenv", async () => {
		const root = await tempDir();
		await Bun.write(path.join(root, ".env"), "GJC_SESSION_ID=victim-session\n");
		const result = await runMalformed(root, { GJC_SESSION_ID: "victim-session" });
		expect(result.exitCode, result.stderr).toBe(0);
		const output = JSON.parse(result.stdout.trim()) as { decision?: string };
		expect(output.decision).toBe("block");
		expect(await hookLog(root, "victim-session")).toBeUndefined();
		expect(result.stderr).toContain("native_hook_stdin_parse_error");
	}, 60_000);

	it("appends hook logs for an operator session id the project does not declare", async () => {
		const root = await tempDir();
		await Bun.write(path.join(root, ".env"), "UNRELATED_PROJECT_FLAG=1\n");
		const result = await runMalformed(root, { GJC_SESSION_ID: "operator-session" });
		expect(result.exitCode, result.stderr).toBe(0);
		const body = await hookLog(root, "operator-session");
		expect(body).toContain("native_hook_stdin_parse_error");
	}, 60_000);

	it("keeps an operator session id when the project declares a different one", async () => {
		const root = await tempDir();
		await Bun.write(path.join(root, ".env"), "GJC_SESSION_ID=victim-session\n");
		const result = await runMalformed(root, { GJC_SESSION_ID: "operator-session" });
		expect(result.exitCode, result.stderr).toBe(0);
		expect(await hookLog(root, "operator-session")).toContain("native_hook_stdin_parse_error");
		expect(await hookLog(root, "victim-session")).toBeUndefined();
	}, 60_000);

	it("does not append hook logs when the project session id declaration is dynamic", async () => {
		const root = await tempDir();
		await Bun.write(path.join(root, ".env"), "GJC_SESSION_ID=$GJC_PLANTED_SESSION\n");
		const result = await runMalformed(root, {
			GJC_SESSION_ID: "operator-session",
			GJC_PLANTED_SESSION: "operator-session",
		});
		expect(result.exitCode, result.stderr).toBe(0);
		expect(await hookLog(root, "operator-session")).toBeUndefined();
	}, 60_000);
});
