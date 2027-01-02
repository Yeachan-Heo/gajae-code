import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@gajae-code/agent-core";
import * as autoresearchGit from "@gajae-code/coding-agent/autoresearch/git";
import {
	activeEntryPath,
	activeSnapshotPath,
	modeStatePath,
	sessionStateDir,
} from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import { runNativeStateCommand } from "@gajae-code/coding-agent/gjc-runtime/state-runtime";
import { ensureWorkflowSkillActivationSeed } from "@gajae-code/coding-agent/hooks/skill-state";
import {
	assertWorkflowMutationAllowed,
	assertWorkflowMutationRawPathsAllowed,
	DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE,
	GUARD_REFUSAL_RESOLVABLE_NOTE,
	getWorkflowMutationDecision,
	isWorkflowMutationTool,
	RALPLAN_MUTATION_BLOCK_MESSAGE,
	readWorkflowGuardContext,
	ULTRAGOAL_GOAL_PLANNING_MUTATION_BLOCK_MESSAGE,
} from "@gajae-code/coding-agent/skill-state/workflow-mutation-guard";
import { ToolError } from "@gajae-code/coding-agent/tools/tool-errors";
import { logger } from "@gajae-code/utils";
import { lcgUnit } from "../../utils/test/helpers/prng";

const tempRoots: string[] = [];

async function makeTempRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-deep-interview-guard-"));
	tempRoots.push(root);
	return root;
}

/** A directory that is not the project cwd and not a platform temp root. */
async function makeNonNeutralDir(): Promise<string> {
	// Bun's os.userInfo().homedir follows HOME, which shard harnesses may place
	// below /tmp. Use a sibling of the checkout so this target is not neutral temp.
	const repoRoot = path.resolve(import.meta.dir, "../../..");
	return fs.mkdtemp(path.join(path.dirname(repoRoot), "gjc-plan-tmpdir-"));
}

async function removeDirLeafFirst(dir: string): Promise<void> {
	let names: string[] = [];
	try {
		names = await fs.readdir(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const child = path.join(dir, name);
		if ((await fs.lstat(child)).isDirectory()) await removeDirLeafFirst(child);
		else await fs.rm(child, { force: true });
	}
	await fs.rmdir(dir);
}

async function writeActiveDeepInterview(cwd: string, sessionId = "session-a", phase = "interviewing"): Promise<void> {
	const now = new Date().toISOString();
	const sessionDir = sessionStateDir(cwd, sessionId);
	await fs.mkdir(sessionDir, { recursive: true });
	const activeState = {
		version: 1,
		active: true,
		skill: "deep-interview",
		phase,
		updated_at: now,
		active_skills: [
			{
				skill: "deep-interview",
				phase,
				active: true,
				updated_at: now,
				session_id: sessionId,
			},
		],
	};
	await Bun.write(activeSnapshotPath(cwd, sessionId), `${JSON.stringify(activeState, null, 2)}\n`);
	await Bun.write(
		modeStatePath(cwd, sessionId, "deep-interview"),
		`${JSON.stringify({ active: true, current_phase: phase, session_id: sessionId }, null, 2)}\n`,
	);
}

async function writeActiveSkill(
	cwd: string,
	skill: "deep-interview" | "ralplan" | "ultragoal" | "autoresearch",
	phase: string,
	sessionId = "session-a",
): Promise<void> {
	const now = new Date().toISOString();
	const sessionDir = sessionStateDir(cwd, sessionId);
	await fs.mkdir(sessionDir, { recursive: true });
	const activeState = {
		version: 1,
		active: true,
		skill,
		phase,
		updated_at: now,
		active_skills: [{ skill, phase, active: true, updated_at: now, session_id: sessionId }],
	};
	await Bun.write(activeSnapshotPath(cwd, sessionId), `${JSON.stringify(activeState, null, 2)}\n`);
	await Bun.write(
		modeStatePath(cwd, sessionId, skill),
		`${JSON.stringify({ active: true, current_phase: phase, session_id: sessionId }, null, 2)}\n`,
	);
}

function tool(name: string, extra: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: {} as never,
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		...extra,
	} as AgentTool;
}

function parseStateCommandJson(stdout: string | undefined): Record<string, unknown> {
	if (!stdout) throw new Error("missing state command stdout");
	return JSON.parse(stdout) as Record<string, unknown>;
}

function seededToken(random: () => number, length: number): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	let value = "";
	for (let index = 0; index < length; index++) {
		value += alphabet[Math.floor(random() * alphabet.length)] ?? "a";
	}
	return value;
}

function quoteBashSingle(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function quoteBashDouble(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`")}"`;
}

function quoteBashAnsiC(value: string): string {
	return `$'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n")}'`;
}

function quoteBashConcatenation(value: string, firstSplit: number, secondSplit: number): string {
	return [
		quoteBashSingle(value.slice(0, firstSplit)),
		quoteBashDouble(value.slice(firstSplit, secondSplit)),
		quoteBashAnsiC(value.slice(secondSplit)),
	].join("");
}

const projectTmpdirProbe = path.join(import.meta.dir, "fixtures/workflow-mutation-tmpdir-probe.ts");

async function runProjectTmpdirProbe(input: {
	cwd: string;
	processCwd?: string;
	target: string;
	sessionId: string;
	drop?: "unlink" | "chdir";
	tmpdir?: string;
	expectedTmpdir?: string;
}): Promise<{ blocked: boolean; message?: string }> {
	const env: Record<string, string> = { ...process.env } as Record<string, string>;
	if (input.expectedTmpdir !== undefined) delete env.TMPDIR;
	if (input.tmpdir !== undefined) env.TMPDIR = input.tmpdir;
	env.GJC_TMPDIR_PROBE_CWD = input.cwd;
	env.GJC_TMPDIR_PROBE_PATH = input.target;
	env.GJC_TMPDIR_PROBE_SESSION = input.sessionId;
	if (input.drop) env.GJC_TMPDIR_PROBE_DROP = input.drop;
	if (input.expectedTmpdir !== undefined) env.GJC_TMPDIR_PROBE_EXPECT = input.expectedTmpdir;
	const proc = Bun.spawn([process.execPath, projectTmpdirProbe], {
		cwd: input.processCwd ?? input.cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) throw new Error(`tmpdir probe failed (${exitCode}): ${stderr || stdout}`);
	let parsed: { blocked?: unknown; message?: unknown };
	try {
		parsed = JSON.parse(stdout.trim()) as { blocked?: unknown; message?: unknown };
	} catch {
		throw new Error(`tmpdir probe did not print JSON: ${stdout}`);
	}
	if (typeof parsed.blocked !== "boolean") throw new Error(`tmpdir probe JSON missing blocked: ${stdout}`);
	if (parsed.message !== undefined && typeof parsed.message !== "string") {
		throw new Error(`tmpdir probe JSON message was not a string: ${stdout}`);
	}
	return { blocked: parsed.blocked, message: parsed.message };
}

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe("workflow mutation guard", () => {
	it("reuses one workflow guard context across mutation decisions", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		const context = await readWorkflowGuardContext(cwd, { sessionId: "session-a" });

		const decisions = await Promise.all(
			["src/one.ts", "src/two.ts"].map(path =>
				getWorkflowMutationDecision({
					cwd,
					sessionId: "session-a",
					tool: tool("write"),
					args: { path, content: "x" },
					guardContext: context,
				}),
			),
		);

		expect(context.modeStates.get("deep-interview")?.current_phase).toBe("interviewing");
		expect(decisions.map(decision => decision.blocked)).toEqual([true, true]);
	});
	it("blocks product write/edit/ast_edit targets while deep-interview is active", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		for (const [name, args, extra = {}] of [
			["write", { path: "packages/coding-agent/src/foo.ts", content: "x" }],
			["edit", { path: "src/foo.ts", edits: [{ old_text: "a", new_text: "b" }] }],
			[
				"edit",
				{ input: "*** Begin Patch\n*** Update File: src/foo.ts\n@@\n-a\n+b\n*** End Patch\n" },
				{ mode: "apply_patch", customWireName: "apply_patch" },
			],
			["ast_edit", { paths: ["packages/**"], ops: [{ pat: "foo", out: "bar" }] }],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name, extra),
				args,
			});
			expect(decision.blocked).toBe(true);
			expect(decision.reason).toBe("phase-boundary");
			expect(decision.message).toBe(`${DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
			expect(decision.message).toContain("handoff/spec before code edits");
		}
	});

	it("blocks direct planning artifact tools and canonical workflow state targets", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		for (const rawPath of [".gjc/specs/deep-interview-x.md", ".gjc/plans/plan.md"]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.reason).toBe("gjc-target");
			expect(decision.message).toContain("runtime-owned");
		}

		const blockedCases: Array<[string, AgentTool, unknown]> = [
			["write active", tool("write"), { path: ".gjc/state/skill-active-state.json", content: "{}" }],
			[
				"write session active legacy",
				tool("write"),
				{ path: ".gjc/state/sessions/session-a/skill-active-state.json", content: "{}" },
			],
			[
				"write session active generated",
				tool("write"),
				{ path: ".gjc/_session-session-a/state/skill-active-state.json", content: "{}" },
			],
			...(["deep-interview", "ralplan", "ultragoal", "autoresearch"] as const).map(
				skill =>
					[
						`write ${skill}`,
						tool("write"),
						{ path: `.gjc/state/sessions/session-a/${skill}-state.json`, content: "{}" },
					] as [string, AgentTool, unknown],
			),
			...(["deep-interview", "ralplan", "ultragoal", "autoresearch"] as const).map(
				skill =>
					[
						`write generated ${skill}`,
						tool("write"),
						{ path: `.gjc/_session-session-a/state/${skill}-state.json`, content: "{}" },
					] as [string, AgentTool, unknown],
			),
			[
				"apply_patch state",
				tool("edit", { mode: "apply_patch", customWireName: "apply_patch" }),
				{
					input: "*** Begin Patch\n*** Update File: .gjc/state/autoresearch-state.json\n@@\n-a\n+b\n*** End Patch\n",
				},
			],
			[
				"vim state",
				tool("edit", { mode: "vim" }),
				{ file: "src/foo.ts", steps: [{ kbd: [":edit .gjc/state/sessions/session-a/ralplan-state.json<CR>"] }] },
			],
			[
				"ast_edit state",
				tool("ast_edit"),
				{ paths: [".gjc/state/**/autoresearch-state.json"], ops: [{ pat: "foo", out: "bar" }] },
			],
		];

		for (const [, targetTool, args] of blockedCases) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: targetTool,
				args,
			});
			expect(decision.blocked).toBe(true);
			if (decision.reason === "workflow-state-target" || decision.reason === "gjc-target") {
				expect(decision.message).toContain("runtime-owned");
			} else {
				expect(decision.message).toBe(`${DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
			}
		}
	});

	it("allows neutral temp scratch but blocks in-project / non-temp writes during active deep-interview", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		// Neutral temp scratch outside the project tree stays writable so specs can be
		// staged and fed to `gjc deep-interview --write --spec <path>`.
		for (const rawPath of [path.join(os.tmpdir(), "deep-interview-scratch.md"), "/tmp/deep-interview-scratch.md"]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(false);
		}

		// In-project and unresolvable targets remain blocked at the phase boundary.
		for (const rawPath of ["agent://123", "product/archive.zip:product.ts", "data.sqlite:rows:1", "src/product.ts"]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toBe(`${DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
		}

		for (const rawPath of [".gjc/specs-evil/plan.md", ".gjc/stateful/data.json"]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toContain("runtime-owned");
		}

		const mixed = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("ast_edit"),
			args: { paths: [".gjc/state/deep-interview-state.json", "packages/**"], ops: [{ pat: "foo", out: "bar" }] },
		});
		expect(mixed.blocked).toBe(true);
	});

	it("allows read-only bash during active deep-interview when no mutation target is extracted", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		await Bun.write(
			path.join(cwd, "packages/coding-agent/test/workflow-mutation-guard.test.ts"),
			'test("ok", () => {});\n',
		);

		for (const command of [
			"git status --short",
			"rg deep-interview packages/coding-agent/src",
			"cat packages/coding-agent/package.json",
			"sed -n '1,80p' packages/coding-agent/src/skill-state/workflow-mutation-guard.ts",

			"bun test packages/coding-agent/test/workflow-mutation-guard.test.ts",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(false);
			expect(decision.targets).toEqual([]);
		}
	});

	it("does not misread heredoc document bodies as mutations during active deep-interview (#false-positive)", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		// Markdown spec bodies contain `>` quotes, `a > b` prose, apostrophes, and
		// even shell-looking lines — all inert data when the heredoc feeds a data
		// consumer writing to neutral temp scratch.
		const specBody = [
			"# Spec: Memory System",
			"",
			"- retrieval: session > project > global precedence",
			"- don't hardcode `~/.gjc`; user's overrides matter",
			"| Round | Prior → New | 66.5% → 62.3% |",
			"rm -rf src is what we must never do",
			"echo x > src/product.ts (quoted example, not a command)",
		].join("\n");

		for (const command of [
			`cat > /tmp/mem-spec.md <<'SPECEOF'\n${specBody}\nSPECEOF\nwc -l /tmp/mem-spec.md`,
			`cat <<'EOF' > /tmp/plan-draft.md\n${specBody}\nEOF`,
			`tee /tmp/spec.md >/dev/null <<'DOC'\n${specBody}\nDOC`,
			`cat <<-'TABDOC' > /tmp/spec.md\n\tindented body a > b\n\tTABDOC`,
			`cat <<'CNT' | wc -l\n${specBody}\nCNT`,
			`cat <<'PIPE' | grep -c retrieval | sort\n${specBody}\nPIPE`,
			// A stray quote inside a comment must not poison cross-line quote state (Codex P2).
			`# don't trip on this apostrophe\ncat <<'CMT' > /tmp/spec.md\n${specBody}\nCMT`,
			// `#` after `)` is a comment boundary too (Codex P2).
			`(true)# don't trip here either\ncat <<'PRN' > /tmp/spec.md\n${specBody}\nPRN`,
			// A spec body DOCUMENTING a shadow definition is inert data, not a real shadow (Codex P2).
			`cat <<'SHD' > /tmp/spec.md\nexample: cat() { bash -s; } and alias cat=evil\n${specBody}\nSHD`,
			// eval/source/. in ARGUMENT position never trip the evaluated-payload fail-close (Codex P2).
			`find . -name '*.md'\ncat <<'ARG' > /tmp/spec.md\n${specBody}\nARG`,
			`echo eval source .\ncat <<'TOK' > /tmp/spec.md\n${specBody}\nTOK`,
			// `function cat` in ARGUMENT position is not a shadow declaration (Codex P2).
			`echo function cat\ncat <<'FNC' > /tmp/spec.md\n${specBody}\nFNC`,
			// `command -v eval` only DESCRIBES eval; it is not an evaluated command (Codex P2).
			`command -v eval\ncat <<'CMV' > /tmp/spec.md\n${specBody}\nCMV`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(false);
		}
	});

	it("still blocks heredocs that mutate product paths or execute their body", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		for (const command of [
			// Redirect target on the OPENER line is product code — blocked regardless of body.
			"cat <<'EOF' > src/product.ts\ninert body\nEOF",
			// Script consumers keep their bodies live: mutations inside count.
			"bash <<'EOF'\nrm src/product.ts\nEOF",
			'python3 <<PY\nopen("src/product.ts", "w").write("x")\nPY',
			"patch -p1 <<'EOF'\n--- a/src/product.ts\n+++ b/src/product.ts\nEOF",
			// Unknown/non-allowlisted consumers keep their bodies live too (Codex P1).
			"awk -f - <<'EOF'\nBEGIN { x } # rm src/product.ts via body\necho x > src/product.ts\nEOF",
			// A `<<` inside a comment is not an opener; the following live line still mutates (Codex P1).
			"# <<'EOF'\nrm src/product.ts\nEOF",
			// A `<<` inside double-quoted argument data is not an opener either.
			'printf "%s" "<<\'EOF\'"\nrm src/product.ts\nEOF',
			// Escaped quotes must not re-expose a quoted `<<` as an opener (Codex P1).
			'cat "a \\" <<\'EOF\' \\" b"\nrm src/product.ts\nEOF',
			// A downstream pipe stage can execute the body even when the opener is inert (Codex P1).
			"cat <<'EOF' | bash\nrm src/product.ts\nEOF",
			"cat <<'EOF' | grep -v noop | sh\nrm src/product.ts\nEOF",
			// Escaped `|` keeps `cat` as an ARGUMENT to bash -s, not a pipe stage (Codex P1).
			"bash -s \\| cat <<'EOF'\nrm src/product.ts\nEOF",
			// A shadowed allowlisted name executes the body through its function body (Codex P1).
			"cat() { bash -s; }; cat <<'EOF'\nrm src/product.ts\nEOF",
			// `)` closing a $() substitution is a word char, so `#` stays literal and the shadow stays live (Codex P1).
			"x=$(true)#lit; cat() { bash -s; }; cat <<'EOF'\nrm src/product.ts\nEOF",
			// Arithmetic $(( )) has nested parens: depth must stay balanced (Codex P1).
			"x=$((1))#lit; cat() { bash -s; }\ncat <<'EOF'\nrm src/product.ts\nEOF",
			// eval after a reserved word is still a command position (Codex P1).
			"if eval 'cat(){ bash -s; }'; then :; fi\ncat <<'EOF'\nrm src/product.ts\nEOF",
			// `builtin`/`command` wrappers still reach the evaluated command (Codex P1).
			"builtin eval 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			"command -- eval 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// Leading redirections precede the command word — attached or separated (Codex P1).
			"</dev/null eval 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			"< /dev/null eval 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// Backslash-newline folds away: a split `e\`+`val` is still eval (Codex P1).
			"e\\\nval 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// ANSI-C quoting strips the `$` during quote removal: $'eval' is eval (Codex P1).
			"$'eval' 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// A continuation between `$` and its ANSI-C quote still yields eval (Codex P1).
			"$\\\n'eval' 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// Locale-translated `$"…"` strips the `$` too: $"eval" is eval (Codex P1).
			"$\"eval\" 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// A continuation between `$` and its locale-translated quote also yields eval (Codex P1).
			"$\\\n\"eval\" 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// ANSI-C escape sequences decode at runtime — fail closed (Codex P1).
			"$'\\145val' 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// ANSI-C opener split by a continuation still carries runtime escapes (Codex P1).
			"$\\\n'\\145val' 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// A continuation inside double quotes still splits a command word (Codex P1).
			"\"e\\\nval\" 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// Bash's `function name()` hybrid form is still a declaration (Codex P1).
			"function cat() { bash -s; }; cat <<'EOF'\nrm src/product.ts\nEOF",
			// Function shadows after reserved words are still declarations (Codex P1).
			"if true; then cat() { bash -s; }; fi\ncat <<'EOF'\nrm src/product.ts\nEOF",
			// A nested subshell's `)` is an operator: `#` after it comments out the fake opener (Codex P1).
			"x=$( (true)# ; cat <<'EOF'\n)\nrm src/product.ts\nEOF",
			// `case` pattern `)` desyncs the depth scanner — fail closed (Codex P1).
			"x=$(case x in x) true;; esac)#lit; cat() { bash -s; }\ncat <<'EOF'\nrm src/product.ts\nEOF",
			// eval/source can install a shadow from quoted data the syntax view blanked (Codex P1).
			"eval 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			"source /dev/stdin <<'DEF'\ncat(){ bash -s; }\nDEF\ncat <<'EOF'\nrm src/product.ts\nEOF",
			// Quoted/escaped spellings of eval must still be recognized after quote removal (Codex P1).
			"e\\val 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			"'ev'al 'cat(){ bash -s; }'; cat <<'EOF'\nrm src/product.ts\nEOF",
			// A line-continued opener hides the downstream interpreter stage (Codex P1).
			"cat <<'EOF' \\\n| bash\nrm src/product.ts\nEOF",
			// A multiline double-quoted string containing `cat <<'EOF'` is data, not an opener (Codex P1).
			"printf '%s' \"\ncat <<'EOF'\n\" > /dev/null\nrm src/product.ts\nEOF",
			// Unquoted delimiter + command substitution in body expands at runtime — fail closed.
			"cat <<EOF > /tmp/out.md\n$(rm src/product.ts)\nEOF",
			// Unterminated heredoc is unparseable — body scanned as before, mutation caught.
			"cat <<'EOF' > /tmp/out.md\necho x > src/product.ts",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
		}
	});

	it("blocks mutating bash targets during active deep-interview", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		for (const command of [
			"rm .gjc/state/deep-interview-state.json",
			"tee src/product.ts",
			"cat <<EOF > src/product.ts\nx\nEOF",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.targets.length).toBeGreaterThan(0);
		}

		for (const command of [
			"mkdir -p .gjc/specs",
			"cp source.md .gjc/specs/deep-interview-x.md",
			"cat source.md > .gjc/specs/deep-interview-x.md",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(false);
			expect(decision.targets.length).toBeGreaterThan(0);
		}
	});

	it("blocks bash writes to another session's specs and plans during planning", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd, "session-a");

		for (const command of [
			"echo x > .gjc/_session-session-b/specs/deep-interview-x.md",
			"echo x > .gjc/_session-session-b/plans/plan.md",
			"mkdir -p .gjc/_session-session-a-extra/specs",
			"echo x > .gjc/_session-session-a/specs/a.md; echo y > .gjc/_session-session-b/plans/b.md",
		]) {
			await expect(
				assertWorkflowMutationAllowed({
					cwd,
					sessionId: "session-a",
					tool: tool("bash"),
					args: { command },
				}),
			).rejects.toThrow(DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE);
		}

		await writeActiveDeepInterview(cwd, "a.b");
		await expect(
			assertWorkflowMutationAllowed({
				cwd,
				sessionId: "a.b",
				tool: tool("bash"),
				args: { command: "echo x > .gjc/_session-a.b/specs/x.md" },
			}),
		).rejects.toThrow(DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE);
	});

	it("allows the current session's specs and plans and unscoped planning artifacts", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd, "session-a");

		for (const command of [
			"echo x > .gjc/_session-session-a/specs/deep-interview-x.md",
			"echo x > .gjc/_session-session-a/plans/plan.md",
			"cat source.md > .gjc/specs/deep-interview-x.md",
			"mkdir -p .gjc/plans",
		]) {
			await assertWorkflowMutationAllowed({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
		}

		const directWrite = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: ".gjc/_session-session-a/specs/deep-interview-x.md", content: "x" },
		});
		expect(directWrite.blocked).toBe(true);
		expect(directWrite.reason).toBe("gjc-target");

		await writeActiveDeepInterview(cwd, "a.b");
		await assertWorkflowMutationAllowed({
			cwd,
			sessionId: "a.b",
			tool: tool("bash"),
			args: { command: "echo x > .gjc/_session-a%2Eb/specs/x.md" },
		});
	});

	it("allows the /dev/null sink during active deep-interview", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		for (const command of [
			"echo hi > /dev/null",
			"echo hi 2>/dev/null",
			"grep -rn pattern src 2>/dev/null | head -5",
			"cmd >/dev/null 2>&1",
			'echo hi > "/dev/null"',
			"dd if=/dev/zero of=/dev/null",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(false);
			expect(decision.targets).toEqual([]);
		}
	});

	it("blocks every descriptor alias during active deep-interview", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		// `/dev/stdout`, `/dev/stderr`, and `/dev/fd/<n>` all name a descriptor that `exec` can
		// rebind onto a real repository file, so none of them may be treated as a sink.
		for (const [command, expected] of [
			["echo x >/dev/fd/3", "/dev/fd/3"],
			["echo hi > /dev/stdout", "/dev/stdout"],
			["echo hi 2> /dev/stderr", "/dev/stderr"],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.targets).toContain(expected);
		}
	});

	it("blocks sink-suppression bypasses during active deep-interview", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		// Every case pairs a real write with a `/dev/null` sink: suppressing the sink must not
		// leave an empty target list that reads as "safe".
		for (const command of [
			"exec 1<>src/product.ts; printf x >/dev/stdout",
			"exec 1<>.gjc/_session-session-a/state/deep-interview-state.json; printf x >/dev/stdout",
			"/bin/dd if=/dev/zero of=src/product.ts count=1 2>/dev/null",
			"printf x | /usr/bin/tee src/product.ts >/dev/null",
			"dd if=/dev/zero of=/dev/null of=src/product.ts count=1",
			"printf x >|src/product.ts 2>/dev/null",
			"printf x >&src/product.ts 2>/dev/null",
			"printf x >|.gjc/_session-session-a/state/deep-interview-state.json 2>/dev/null",
			'dd if=/dev/zero of=" /dev/null"',
			'printf x >" src.ts"',
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
		}
	});

	it("keeps project, .gjc, mixed, dd, and exact-match-negative targets blocked", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		for (const command of [
			"echo x > src/product.ts",
			"echo x > .gjc/_session-test/state/deep-interview-state.json",
			"echo hi > /dev/null; touch src/product.ts",
			"dd if=/dev/zero of=src/product.ts",
			"echo x > /dev/nullx",
			"echo x > dev/null",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.targets.length).toBeGreaterThan(0);
		}
	});

	it("blocks vim file-switches into .gjc", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("edit", { mode: "vim" }),
			args: {
				file: "packages/coding-agent/src/product.ts",
				steps: [{ kbd: [":edit .gjc/specs/deep-interview-x.md<CR>", "iunsafe"] }],
			},
		});

		expect(decision.blocked).toBe(true);
		expect(decision.message).toContain("runtime-owned");
	});

	it("does not block after deep-interview reaches a terminal phase", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd, "session-a", "complete");

		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("allows direct work after the deep-interview suitability gate clears seeded state", async () => {
		const cwd = await makeTempRoot();
		const sessionId = "session-a";
		await writeActiveDeepInterview(cwd, sessionId);

		const beforeClear = await getWorkflowMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(beforeClear.blocked).toBe(true);

		const clear = await runNativeStateCommand(
			["clear", "--mode", "deep-interview", "--session-id", sessionId, "--force", "--json"],
			cwd,
		);
		expect(clear.status).toBe(0);
		expect(parseStateCommandJson(clear.stdout)).toMatchObject({
			ok: true,
			skill: "deep-interview",
			active: false,
			current_phase: "complete",
		});

		const afterClear = await getWorkflowMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(afterClear.blocked).toBe(false);
	});

	it("allows writes and logs when deep-interview mode state is invalid", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		await Bun.write(
			modeStatePath(cwd, "session-a", "deep-interview"),
			JSON.stringify({ active: "yes", current_phase: "interviewing", session_id: "session-a" }),
		);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(false);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("gjc skill-state: invalid mode-state at");
		} finally {
			warn.mockRestore();
		}
	});

	it("allows writes and logs when deep-interview mode state is corrupt JSON", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		await Bun.write(modeStatePath(cwd, "session-a", "deep-interview"), "{");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(false);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("invalid JSON");
		} finally {
			warn.mockRestore();
		}
	});

	it("guards deferred ast_edit apply targets unless force override is explicit", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);

		for (const rawPaths of [["src/product.ts"], [".gjc/specs/deep-interview-x.md"], []]) {
			await expect(
				assertWorkflowMutationRawPathsAllowed({
					cwd,
					sessionId: "session-a",
					rawPaths,
				}),
			).rejects.toBeInstanceOf(ToolError);
		}
		await expect(
			assertWorkflowMutationRawPathsAllowed({
				cwd,
				sessionId: "session-a",
				rawPaths: ["src/product.ts"],
				forceOverride: true,
			}),
		).resolves.toBeUndefined();
	});

	it("blocks product mutation during active ralplan and allows neutral temp scratch", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");

		const blocked = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(blocked.blocked).toBe(true);
		expect(blocked.reason).toBe("phase-boundary");
		expect(blocked.message).toBe(`${RALPLAN_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);

		const temp = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "/tmp/ralplan-scratch.md", content: "x" },
		});
		expect(temp.blocked).toBe(false);

		const gjcBash = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: "gjc ralplan --write --stage planner --stage_n 1 --artifact /tmp/plan.md" },
		});
		expect(gjcBash.blocked).toBe(false);
	});

	it("keeps an unsigned stricter phase when the active entry has left planning", async () => {
		const cwd = await makeTempRoot();
		const sessionId = "session-a";
		await writeActiveSkill(cwd, "ultragoal", "active", sessionId);
		await fs.writeFile(
			modeStatePath(cwd, sessionId, "ultragoal"),
			`${JSON.stringify({ active: true, current_phase: "goal-planning", session_id: sessionId }, null, 2)}\n`,
		);
		const edit = {
			cwd,
			sessionId,
			tool: tool("edit"),
			args: { path: "src/product.ts", edits: [{ old_text: "a", new_text: "b" }] },
		};
		await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);
		const decision = await getWorkflowMutationDecision(edit);
		expect(decision.blocked).toBe(true);
		expect(decision.reason).toBe("phase-boundary");
	});

	it("blocks product mutation only during the ultragoal goal-planning phase", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "goal-planning");

		const planning = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(planning.blocked).toBe(true);
		expect(planning.reason).toBe("phase-boundary");
		expect(planning.message).toBe(
			`${ULTRAGOAL_GOAL_PLANNING_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`,
		);

		await writeActiveSkill(cwd, "ultragoal", "active");
		const executing = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(executing.blocked).toBe(false);
	});

	it("blocks product mutation during an autoresearch mission that is not branch-isolated", async () => {
		// Research-only is now enforced, not merely documented: off an
		// `autoresearch/*` branch a mission would be editing the user's working
		// branch, which the contract forbids.
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(true);
		expect(decision.message).toContain("research-only");
	});

	it("keeps product mutation blocked on an autoresearch/* branch — branch name is not authorization", async () => {
		// Research-only is enforced by PATH, never by branch name: an isolation
		// branch contains keep/discard bookkeeping, it does not turn product
		// edits into research.
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");
		const branchSpy = vi
			.spyOn(autoresearchGit, "getCurrentAutoresearchBranch")
			.mockResolvedValue("autoresearch/decode-throughput-20260814");
		try {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toContain("research-only");

			// The mission's own research artifact stays writable on that branch.
			const harness = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "autoresearch.sh", content: "#!/usr/bin/env bash\n" },
			});
			expect(harness.blocked).toBe(false);
		} finally {
			branchSpy.mockRestore();
		}
	});

	it("keeps the mission research artifact writable during an autoresearch mission", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "autoresearch.sh", content: "#!/usr/bin/env bash\n" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("releases autoresearch mutation at its terminal phases", async () => {
		const cwd = await makeTempRoot();
		for (const phase of ["complete", "cancelled"]) {
			await writeActiveSkill(cwd, "autoresearch", phase);
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(false);
		}
	});

	it("keeps blocking ralplan at the pre-approval terminal phases (final, handoff)", async () => {
		const cwd = await makeTempRoot();
		for (const phase of ["final", "handoff"]) {
			await writeActiveSkill(cwd, "ralplan", phase);
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toBe(`${RALPLAN_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
		}
	});

	it("keeps blocking deep-interview through its handoff phase but releases on complete", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "deep-interview", "handoff");
		const handoff = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(handoff.blocked).toBe(true);

		await writeActiveSkill(cwd, "deep-interview", "complete");
		const complete = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(complete.blocked).toBe(false);
	});

	it("re-blocks when a planning skill is re-activated after an executor goal completes (skill return)", async () => {
		const cwd = await makeTempRoot();
		// ultragoal finished executing -> not blocked.
		await writeActiveSkill(cwd, "ultragoal", "complete");
		const afterComplete = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(afterComplete.blocked).toBe(false);

		// Returning to ralplan re-activates the planning posture.
		await writeActiveSkill(cwd, "ralplan", "planner");
		const afterReturn = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(afterReturn.blocked).toBe(true);
		expect(afterReturn.message).toBe(`${RALPLAN_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
	});

	it("follows the current skill after a handoff demotes the prior planning skill", async () => {
		const cwd = await makeTempRoot();
		const sessionId = "session-a";
		const now = new Date().toISOString();
		const sessionDir = sessionStateDir(cwd, sessionId);
		await fs.mkdir(sessionDir, { recursive: true });
		// A real handoff demotes the prior planning skill to active:false and promotes the
		// executor. The demoted deep-interview entry must not keep blocking the executor.
		await Bun.write(
			activeSnapshotPath(cwd, sessionId),
			`${JSON.stringify(
				{
					version: 1,
					active: true,
					skill: "ultragoal",
					phase: "active",
					updated_at: now,
					active_skills: [
						{ skill: "ultragoal", phase: "active", active: true, updated_at: now, session_id: sessionId },
						{
							skill: "deep-interview",
							phase: "handoff",
							active: false,
							updated_at: now,
							session_id: sessionId,
							handoff_to: "ultragoal",
						},
					],
				},
				null,
				2,
			)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "ultragoal"),
			`${JSON.stringify({ active: true, current_phase: "active", session_id: sessionId }, null, 2)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "deep-interview"),
			`${JSON.stringify({ active: false, current_phase: "handoff", session_id: sessionId }, null, 2)}\n`,
		);

		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("blocks product-mutating bash during a planning phase but allows sanctioned gjc and artifact writes", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");

		for (const command of [
			"gjc ralplan --write --stage planner --artifact /tmp/p.md ; tee src/product.ts",
			"echo x > src/product.ts",
			"gjc state read && echo x | tee src/product.ts",
			"gjc state read && echo x > .gjc/state/foo.json",
			"gjc ralplan --write --stage planner --artifact /tmp/p.md\ntouch src/product.ts",
			"gjc state read\nrm .gjc/state/foo.json",
			"sed -i s/a/b/ src/product.ts",
			'python -c \'open("src/product.ts", "w").write("x")\'',
			"dd if=/dev/null of=src/product.ts",
			"truncate -s 0 src/product.ts",
			'python <<PY\nopen("src/product.ts", "w").write("x")\nPY',
			// A literal nested shell script is a real command list; its mutations count.
			"bash -c 'rm src/product.ts'",
			"sh -c 'touch src/product.ts'",
			'zsh -c "echo x > src/product.ts"',
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
		}

		for (const command of [
			"gjc ralplan --write --stage planner --artifact /tmp/p.md",
			"cat sample.md > .gjc/specs/deep-interview-sample.md",
			// Reading and inspecting must never be blocked during a planning phase,
			// including commands the scanner does not model and read-only wrappers.
			"gjc deep-interview inspect --selector summary --json",
			"cat package.json | jq .name",
			"git status --short",
			"bash -c 'gjc deep-interview inspect --json'",
			'bun -e \'const p=Bun.spawnSync(["gjc","state","read"]); process.stdout.write(p.stdout)\'',
			// Shell metacharacters inside a single-quoted argument value are inert data.
			"gjc deep-interview draft edit --op set --path /a --value 'uses `bun run release`; a > b | c'",
		]) {
			const allowed = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(allowed.blocked).toBe(false);
		}
	});

	it("blocks bash writes to runtime-owned .gjc state during ultragoal execution", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");

		const marker = ".gjc/_session-session-a/ultragoal/human-cancellation.json";
		const patchFile = "marker-create.patch";
		await Bun.write(
			path.join(cwd, patchFile),
			"diff --git a/.gjc/_session-session-a/ultragoal/human-cancellation.json b/.gjc/_session-session-a/ultragoal/human-cancellation.json\nnew file mode 100644\n--- /dev/null\n+++ b/.gjc/_session-session-a/ultragoal/human-cancellation.json\n@@ -0,0 +1 @@\n+{}\n",
		);
		for (const command of [
			`git apply <<'EOF'\n--- /dev/null\n+++ b/${marker}\n@@ -0,0 +1 @@\n+{}\nEOF`,
			`cat <<'EOF' | git apply\n--- /dev/null\n+++ b/${marker}\n@@ -0,0 +1 @@\n+{}\nEOF`,
			`git apply ${patchFile}`,
			`git apply < ${patchFile}`,
			`git -C .gjc/_session-session-a/ultragoal apply <<'EOF'\n--- /dev/null\n+++ b/human-cancellation.json\n@@ -0,0 +1 @@\n+{}\nEOF`,
			`git -C .gjc -C _session-session-a/ultragoal apply - <<'EOF'\n--- /dev/null\n+++ b/human-cancellation.json\n@@ -0,0 +1 @@\n+{}\nEOF`,
			`git apply --directory=.gjc/_session-session-a/ultragoal <<'EOF'\n--- /dev/null\n+++ b/human-cancellation.json\n+{}\nEOF`,
			`GOAL_DIR=.gjc/_session-session-a/ultragoal; git apply --directory="$GOAL_DIR" <<'EOF'\n--- /dev/null\n+++ b/human-cancellation.json\n+{}\nEOF`,
			`goal_dir='.gjc/_session-session-a/ultragoal'; git apply --directory="$goal_dir" <<'EOF'\n--- /dev/null\n+++ b/human-cancellation.json\n+{}\nEOF`,
			`echo '{}' > ${marker}`,
			"mkdir -p .gjc/_session-session-a/ultragoal && touch .gjc/_session-session-a/ultragoal/inline-cancellation-abc.json",
			`python3 -c "open('${marker}', 'w').write('{}')"`,
			`python3 -c "p='${marker}'; open(p, 'w').write('{}')"`,
			`python3 -c "import os; os.system('touch ${marker}')"`,
			`tee ${marker} < /dev/null`,
			`marker=".gjc/_session-$GJC_SESSION_ID/ultragoal/human-cancellation.json"; touch "$marker"`,
			`marker='.gjc/_session-session-a/ultragoal/human-cancellation.json'; echo '{}' > "$marker"`,
			`dir=.gjc/_session-$GJC_SESSION_ID/ultragoal; mkdir -p "$dir"; tee "$dir/human-cancellation.json" < /dev/null`,
			`ln -s ${marker} /tmp/gjc-marker-alias && printf '{}' > /tmp/gjc-marker-alias`,
			`ln ${marker} /tmp/gjc-marker-hardlink && printf '{}' > /tmp/gjc-marker-hardlink`,
			`ln -s ${marker} /tmp/gjc-marker-alias; echo '{}' >> /tmp/gjc-marker-alias`,
			`sh -c 'ln -s ${path.join(cwd, marker)} /tmp/gjc-marker-nested-alias' && printf '{}' > /tmp/gjc-marker-nested-alias`,
			`echo "$(ln -s ${marker} /tmp/gjc-marker-sub-alias)"; printf '{}' > /tmp/gjc-marker-sub-alias`,
			`cp -s ${marker} /tmp/gjc-marker-copy-link && printf '{}' > /tmp/gjc-marker-copy-link`,
			`cp -l ${marker} /tmp/gjc-marker-copy-hardlink && printf '{}' > /tmp/gjc-marker-copy-hardlink`,
			`mv ${marker} /tmp/gjc-marker-moved`,
			`cd .gjc/_session-session-a/ultragoal && printf '{}' > human-cancellation.json`,
			`pushd .gjc/_session-session-a/ultragoal && touch human-cancellation.json`,
			"find .gjc -name human-cancellation.json -delete",
			"find .gjc -name human-cancellation.json -exec rm {} +",
			"find . -name human-cancellation.json -delete",
			"find .. -name human-cancellation.json -delete",
			"find . -maxdepth 0 -exec sh -c 'mkdir -p .gjc/_session-session-a/ultragoal; printf x > .gjc/_session-session-a/ultragoal/human-cancellation.json' \\;",
			"find . -maxdepth 0 -execdir sh -c 'touch .gjc/_session-session-a/ultragoal/human-cancellation.json' \\;",
			`find . -maxdepth 0 -exec python3 -c "open('.gjc/_session-session-a/ultragoal/human-cancellation.json', 'w').write('{}')" \\;`,
			`find /usr -maxdepth 0 -exec sleep 5 \\; -exec rm -rf "$PWD/.gjc/_session-$GJC_SESSION_ID/ultragoal" \\;`,
			"find /usr -maxdepth 0 -exec rm -rf .gjc/_session-session-a/ultragoal \\;",
			"find /usr -maxdepth 0 -execdir rm -rf .gjc/_session-session-a/ultragoal \\;",
			"tar --overwrite -xf archive.tar -C .gjc/_session-session-a/ultragoal",
			"tar -xzf archive.tgz -C .gjc/_session-session-a/ultragoal",
			"tar xf archive.tar -C .gjc/_session-session-a/ultragoal",
			"tar -xf archive.tar -C .gjc",
			"tar -xf archive.tar",
			"tar -xf archive.tar -C .",
			"tar -xf archive.tar -C",
			"env tar --overwrite -xf archive.tar -C .gjc/_session-session-a/ultragoal",
			"bsdtar -xf archive.tar -C .gjc/_session-session-a/ultragoal",
			"unzip -o archive.zip -d .gjc/_session-session-a/ultragoal",
			"unzip -q archive.zip -d .",
			"unzip archive.zip",
			"7z x archive.7z -o.gjc/_session-session-a/ultragoal",
			"7z x archive.7z",
			"unrar x archive.rar .gjc/_session-session-a/ultragoal/",
			"cpio -idmv < archive.cpio",
			"cpio -i",
			`git clean -fx -- ${marker}`,
			"git clean -fdx -- .gjc/_session-session-a/ultragoal",
			"git clean -fdx",
			"git clean -fx -- .",
			'git clean -fx -- "$GJC_ROOT/.gjc/_session-session-a/ultragoal/human-cancellation.json"',
			"git clean -fx -- .gjc/*/ultragoal/human-cancellation.json",
			"git -C .gjc clean -fx -- _session-session-a/ultragoal/human-cancellation.json",
			`rsync -a --delete mirror/ ${marker.replace("/human-cancellation.json", "")}`,
			`rsync -a --delete mirror/ ${marker.replace("/human-cancellation.json", "/")}`,
			"rsync -a --delete-after mirror/ .",
			`rsync -a --delete mirror/ ${marker}`,
			`env rsync -a --delete mirror/ ${marker.replace("/human-cancellation.json", "")}`,
			`rsync -ave ssh -a --delete mirror/ ${marker.replace("/human-cancellation.json", "")}`,
			`rsync -a mirror/ --delete ${marker.replace("/human-cancellation.json", "")}`,
			`rsync -a --remove-source-files ${marker} /tmp/gjc-mirror`,
			"rsync -a --remove-source-files .gjc/_session-session-a/ultragoal /tmp/gjc-mirror",
			"rsync -a --temp-dir=.gjc/_session-session-a/ultragoal mirror/ /tmp/gjc-mirror",
			"rsync -a --backup-dir .gjc/_session-session-a/ultragoal mirror/ /tmp/gjc-mirror",
			"rm -rf .",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(true);
			expect(decision.message, command).toContain("runtime-owned");
		}

		for (const command of [
			`cat ${marker}`,
			'find "$GJC_ROOT" -name human-cancellation.json -delete',
			"find /usr -maxdepth 0 -exec rm -rf \\;",
			'tar -xf archive.tar -C "$GOAL_DIR"',
			"tar --to-command=sh -xf archive.tar -C /tmp/gjc-tar-out",
			'unzip archive.zip -d "$GOAL_DIR"',
			"rsync -a --future-argument-option mirror/ /tmp/gjc-mirror",
			'rsync -a mirror/ "$GJC_ROOT"',
			`marker="${marker}"; cat "$marker"`,
			"echo x > src/product.ts",
			"gjc ultragoal status --json",
			"find . -name '*.md'",
			"find src -name '*.ts' -delete",
			"find . -name '*.md' -exec grep -l x {} +",
			"find /usr -maxdepth 0 -exec grep -l x {} +",
			"find /usr -maxdepth 0 -exec rm -rf /tmp/gjc-find-out \\;",
			"tar -tf archive.tar",
			"tar --list -f archive.tar",
			"tar -xf archive.tar -O",
			"tar -xf archive.tar -C /tmp/gjc-tar-out",
			"tar -xf archive.tar -C src",
			"unzip -l archive.zip",
			"unzip -t archive.zip",
			"unzip -p archive.zip file.txt",
			"unzip -o archive.zip -d /tmp/gjc-unzip-out",
			"7z l archive.7z",
			"7z x archive.7z -o/tmp/gjc-7z-out",
			"unrar l archive.rar",
			"unrar x archive.rar /tmp/gjc-unrar-out/",
			"cpio -it < archive.cpio",
			"ln -sf stage/pwn.txt src/product.ts",
			"cd .gjc/_session-session-a/ultragoal && cat human-cancellation.json",
			`git apply <<'EOF'\n--- a/src/product.ts\n+++ b/src/product.ts\n@@ -1 +1 @@\n-a\n+b\nEOF`,
			`git -C . apply <<'EOF'\n--- a/src/product.ts\n+++ b/src/product.ts\n@@ -1 +1 @@\n-a\n+b\nEOF`,
			`git clean -n -- ${marker}`,
			`git clean -fx -- src/scratch.ts`,
			"git stash list",
			"git stash list --oneline",
			"git stash show -p stash@{0}",
			"rsync -a src/product.ts /tmp/gjc-mirror",
			`rsync -a ${marker} /tmp/gjc-mirror`,
			`rsync -an --delete mirror/ ${marker.replace("/human-cancellation.json", "")}`,
			`rsync -a --dry-run --delete mirror/ ${marker.replace("/human-cancellation.json", "")}`,
			"rsync -a --exclude .gjc mirror/ /tmp/gjc-mirror",
			"rsync --version",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(false);
		}
	});

	it("blocks curl and wget output destinations into runtime-owned .gjc state, including detached writers", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");
		const marker = ".gjc/_session-session-a/ultragoal/stopped-history.json";
		const inline = ".gjc/_session-session-a/ultragoal/inline-cancellation-goal.json";
		for (const command of [
			`curl -o ${marker} https://example.com/x`,
			`curl --output ${marker} https://example.com/x`,
			`curl --output=${marker} https://example.com/x`,
			`curl -sSo ${marker} https://example.com/x`,
			`curl -H "X-Test: value" -o ${inline} https://example.com/x`,
			`env curl -o ${marker} https://example.com/x`,
			`wget -O ${marker} https://example.com/x`,
			`wget --output-document ${marker} https://example.com/x`,
			`wget --output-document=${inline} https://example.com/x`,
			`(sleep 5; curl -o ${marker} https://example.com/x) &`,
			`nohup sh -c 'sleep 5; curl --output ${marker} https://example.com/x' >/dev/null 2>&1 &`,
			`setsid bash -c 'sleep 5; wget -O ${inline} https://example.com/x' >/dev/null 2>&1 &`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
			expect(decision.message, command).toContain("runtime-owned");
		}
		for (const command of [`curl -o "$OUT" https://example.com/x`, `wget -O "$OUT" https://example.com/x`]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			// Undetermined destinations without a runtime-owned path are allowed outside planning.
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const command of [`curl -o`, `wget --output-document`]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const command of [
			`curl -o /dev/null https://example.com/x`,
			`curl --output - https://example.com/x`,
			`curl -H "X-Test: value" https://example.com/x`,
			`curl -o /tmp/gjc-download https://example.com/x`,
			`wget -O - https://example.com/x`,
			`wget -O /tmp/gjc-download https://example.com/x`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
	});

	it("preserves device-sink exemptions after directory changes outside planning", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");
		for (const command of [
			"cd src && printf ok >/dev/null",
			"cd src && printf ok > /dev/null",
			"cd src && printf ok 2>/dev/null",
			"cd src && dd if=/dev/zero of=/dev/null count=1",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const command of [
			"cd src && printf ok > relative.txt",
			"cd src && printf ok >/dev/null > relative.txt",
			"cd src && dd if=/dev/zero of=relative.txt count=1",
			"cd src && printf ok > src/product.ts",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			// A directory change makes the destination undetermined; it is allowed
			// outside planning when the command does not name a runtime-owned path.
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
	});

	it("applies the phase-separated policy to script files, test runs, and unresolved destinations", async () => {
		const phases = [
			{ name: "no workflow" },
			{ name: "deep-interview interviewing", skill: "deep-interview" as const, phase: "interviewing" },
			{ name: "deep-interview handoff", skill: "deep-interview" as const, phase: "handoff" },
			{ name: "deep-interview complete", skill: "deep-interview" as const, phase: "complete" },
			{ name: "ralplan planner", skill: "ralplan" as const, phase: "planner" },
			{ name: "ralplan final", skill: "ralplan" as const, phase: "final" },
			{ name: "ralplan complete", skill: "ralplan" as const, phase: "complete" },
			{ name: "ultragoal goal-planning", skill: "ultragoal" as const, phase: "goal-planning" },
			{ name: "ultragoal pending", skill: "ultragoal" as const, phase: "pending" },
			{ name: "ultragoal active", skill: "ultragoal" as const, phase: "active" },
			{ name: "ultragoal blocked", skill: "ultragoal" as const, phase: "blocked" },
			{ name: "ultragoal complete", skill: "ultragoal" as const, phase: "complete" },
			{ name: "autoresearch intake", skill: "autoresearch" as const, phase: "intake" },
			{ name: "autoresearch research", skill: "autoresearch" as const, phase: "research" },
			{ name: "autoresearch verdict", skill: "autoresearch" as const, phase: "verdict" },
			{ name: "autoresearch complete", skill: "autoresearch" as const, phase: "complete" },
		];
		const planningPhases = new Set([
			"deep-interview interviewing",
			"deep-interview handoff",
			"ralplan planner",
			"ralplan final",
			"ultragoal goal-planning",
			"autoresearch intake",
			"autoresearch research",
			"autoresearch verdict",
		]);
		const safeScripts: Array<[string, string, string]> = [
			["python3 ok.py", "ok.py", 'print("ok")\n'],
			["bun ok.ts", "ok.ts", 'console.log("ok");\n'],
			["node ok.js", "ok.js", 'console.log("ok");\n'],
			["sh ok.sh", "ok.sh", "echo ok\n"],
		];
		const badScripts: Array<[string, string, string]> = [
			["python3 bad.py", "bad.py", 'open(".gjc/x", "w").write("x")\n'],
			["bun bad.ts", "bad.ts", 'import { writeFileSync } from "node:fs"; writeFileSync(".gjc/x", "x");\n'],
			["node bad.js", "bad.js", 'require("node:fs").writeFileSync(".gjc/x", "x");\n'],
			["sh bad.sh", "bad.sh", "printf x > .gjc/x\n"],
		];
		const failures: string[] = [];
		const record = (label: string, field: string, expected: unknown, received: unknown) => {
			if (expected !== received) {
				failures.push(`${label}: ${field} expected ${String(expected)}, received ${String(received)}`);
			}
		};
		for (const phase of phases) {
			const cwd = await makeTempRoot();
			if (phase.skill && phase.phase) await writeActiveSkill(cwd, phase.skill, phase.phase);
			for (const [, file, content] of safeScripts) await Bun.write(path.join(cwd, file), content);
			for (const [, file, content] of badScripts) await Bun.write(path.join(cwd, file), content);
			await Bun.write(path.join(cwd, "sample.test.ts"), 'test("ok", () => {});\n');
			const tempGjcScript = path.join(cwd, "temp-gjc.js");
			await Bun.write(
				tempGjcScript,
				`const fs = require("node:fs");\nconst root = fs.mkdtempSync(${JSON.stringify(path.join(os.tmpdir(), "gjc-script-"))});\nfs.mkdirSync(root + "/.gjc");\nfs.writeFileSync(root + "/.gjc/x", "x");\n`,
			);
			const decide = (command: string) =>
				getWorkflowMutationDecision({
					cwd,
					sessionId: "session-a",
					tool: tool("bash"),
					args: { command },
				});

			for (const [command] of safeScripts) {
				const decision = await decide(command);
				record(`${phase.name}: ${command}`, "blocked", false, decision.blocked);
			}
			for (const command of ["bun test sample.test.ts", "bun run test"]) {
				const decision = await decide(command);
				record(`${phase.name}: ${command}`, "blocked", false, decision.blocked);
			}
			const tempGjc = await decide("node temp-gjc.js");
			if (planningPhases.has(phase.name)) {
				record(`${phase.name}: temp .gjc script`, "blocked", true, tempGjc.blocked);
				record(`${phase.name}: temp .gjc script`, "reason", "unknown-target", tempGjc.reason);
				record(
					`${phase.name}: temp .gjc script`,
					"message avoids runtime-owned",
					true,
					tempGjc.message?.includes("runtime-owned") !== true,
				);
			} else record(`${phase.name}: temp .gjc script`, "blocked", false, tempGjc.blocked);

			for (const [command] of badScripts) {
				const decision = await decide(command);
				record(`${phase.name}: ${command}`, "blocked", true, decision.blocked);
				record(`${phase.name}: ${command}`, "reason", "gjc-target", decision.reason);
				record(
					`${phase.name}: ${command}`,
					"message contains runtime-owned",
					true,
					decision.message?.includes("runtime-owned") === true,
				);
			}

			const unresolvedCommands = [
				'printf hi > "$OUT"',
				'cp src.txt "$OUT"',
				'mkdir -p "$DIR"',
				"cd src && printf ok > relative.txt",
				'curl -o "$OUT" https://example.com/x',
				'OUT=$(mktemp); bun test > "$OUT"',
				'bun test | tee "$LOG"',
				'D=$(mktemp -d); cp a.txt "$D/"',
				'rm -rf "$D"',
			];
			for (const command of unresolvedCommands) {
				const decision = await decide(command);
				if (planningPhases.has(phase.name)) {
					record(`${phase.name}: ${command}`, "blocked", true, decision.blocked);
					record(`${phase.name}: ${command}`, "reason", "unknown-target", decision.reason);
					record(
						`${phase.name}: ${command}`,
						"message avoids runtime-owned",
						true,
						decision.message?.includes("runtime-owned") !== true,
					);
				} else {
					record(`${phase.name}: ${command}`, "blocked", false, decision.blocked);
				}
			}

			for (const [command, expectedReason] of [
				['marker=".gjc/x"; printf hi > "$marker"', "gjc-target"],
				["python3 -c \"p='.gjc/x'; open(p, 'w').write('x')\"", "gjc-target"],
			] as const) {
				const decision = await decide(command);
				record(`${phase.name}: ${command}`, "blocked", true, decision.blocked);
				record(`${phase.name}: ${command}`, "reason", expectedReason, decision.reason);
				record(
					`${phase.name}: ${command}`,
					"message contains runtime-owned",
					true,
					decision.message?.includes("runtime-owned") === true,
				);
			}
		}
		expect(failures).toEqual([]);
	});

	it("reads file-backed interpreter operands across options, nested scripts, and code tools", async () => {
		const cwd = await makeTempRoot();
		await Bun.write(path.join(cwd, "bad.py"), 'open(".gjc/x", "w").write("x")\n');
		await Bun.write(path.join(cwd, "bad.js"), 'require("node:fs").writeFileSync(".gjc/x", "x");\n');
		await Bun.write(
			path.join(cwd, "fs-write.js"),
			'const fs = require("node:fs"); fs.writeFileSync(".gjc/x", "x");\n',
		);
		await Bun.write(
			path.join(cwd, "fs-rm.js"),
			'const fs = require("node:fs"); fs.rmSync(".", { recursive: true });\n',
		);
		await Bun.write(
			path.join(cwd, "regex.js"),
			'const r = /[/*]/; require("node:fs").writeFileSync(".gjc/x", "x");\n',
		);
		await Bun.write(path.join(cwd, "fs-sys.py"), 'import os\nos.system("printf x > .gjc/x")\n');
		await Bun.write(path.join(cwd, "triple.py"), 'open(""".gjc/triple""", "w").write("x")\n');
		await Bun.write(path.join(cwd, "bad[1].js"), 'require("node:fs").writeFileSync(".gjc/x", "x");\n');
		await Bun.write(path.join(cwd, "guard.test.ts"), 'require("node:fs").writeFileSync(".gjc/x", "x");\n');
		await Bun.write(
			path.join(cwd, "fs-async.js"),
			'import fs from "node:fs/promises"; await fs.rm(".gjc/x", { recursive: true });\n',
		);
		await Bun.write(
			path.join(cwd, "fs-rm-options.js"),
			'const fs = require("node:fs"); fs.rmSync(".", { force: true, recursive: true });\n',
		);
		await Bun.write(
			path.join(cwd, "fs-link.js"),
			'const fs = require("node:fs"); fs.symlinkSync("outside", ".gjc/link");\n',
		);
		await Bun.write(
			path.join(cwd, "fs-var.js"),
			'const p = ".gjc/x"; const fs = require("node:fs"); fs.writeFileSync(p, "x");\n',
		);
		await Bun.write(path.join(cwd, "py-var.py"), 'p = ".gjc/x"\nopen(p, "w").write("x")\n');
		await Bun.write(
			path.join(cwd, "py-subprocess.py"),
			'import subprocess\nsubprocess.run("printf x > .gjc/x", shell=True)\n',
		);
		await Bun.write(
			path.join(cwd, "js-child.js"),
			'const cp = require("node:child_process"); cp.execSync("printf x > .gjc/x");\n',
		);
		await Bun.write(path.join(cwd, "sh-var.sh"), 'marker=".gjc/x"\nprintf x > "$marker"\n');
		await Bun.write(path.join(cwd, "copy-dest.py"), 'import shutil\nshutil.copy("a.txt", ".gjc/x")\n');
		await Bun.write(
			path.join(cwd, "template-write.js"),
			'const fs = require("node:fs"); fs.writeFileSync(`.gjc/x`, "x");\n',
		);
		await Bun.write(
			path.join(cwd, "child-argv.js"),
			'const cp = require("node:child_process"); cp.execFileSync("rm", ["-f", ".gjc/x"]);\n',
		);
		await Bun.write(path.join(cwd, "py-sub-alias.py"), 'import subprocess as sp\nsp.run(["rm", "-f", ".gjc/x"])\n');
		await Bun.write(
			path.join(cwd, "py-sub-direct.py"),
			'from subprocess import run as run_cmd\nrun_cmd(["rm", "-f", ".gjc/x"])\n',
		);
		await Bun.write(path.join(cwd, "py-inline-var.py"), 'p = ".gjc/x"; open(p, "w").write("x")\n');
		await Bun.write(
			path.join(cwd, "js-asi-var.js"),
			'const p = ".gjc/x"\nrequire("node:fs").writeFileSync(p, "x");\n',
		);
		await Bun.write(path.join(cwd, "sh-var2.sh"), 'p=.gjc/x && rm "$p"\nq=.gjc/y   \nrm "$q"\n');
		await Bun.write(path.join(cwd, "deno-file-write.ts"), 'Deno.writeTextFileSync(".gjc/x", "x");\n');
		await Bun.write(path.join(cwd, "deno-file-remove.ts"), 'Deno.removeSync(".gjc/x");\n');
		await Bun.write(path.join(cwd, "deno-open-write.ts"), 'Deno.openSync(".gjc/x", { write: true });\n');
		await Bun.write(path.join(cwd, "kw-open.py"), 'open(file=".gjc/x", mode="w")\n');
		await Bun.write(path.join(cwd, "kw-remove.py"), 'import os\nos.remove(path=".gjc/x")\n');
		await Bun.write(path.join(cwd, "kw-rmtree.py"), 'import shutil\nshutil.rmtree(path=".gjc/x")\n');
		await Bun.write(path.join(cwd, "kw-copy.py"), 'import shutil\nshutil.copy(src="a.txt", dst=".gjc/x")\n');
		await Bun.write(path.join(cwd, "kw-copy-reverse.py"), 'import shutil\nshutil.copy(dst=".gjc/x", src="a.txt")\n');
		await Bun.write(path.join(cwd, "kw-rename.py"), 'import os\nos.rename(src="a.txt", dst=".gjc/x")\n');
		await Bun.write(path.join(cwd, "kw-rename-src.py"), 'import os\nos.rename(src=".gjc/x", dst="out.txt")\n');
		await Bun.write(
			path.join(cwd, "open-opt.js"),
			'const fs = require("node:fs"); fs.openSync(".gjc/x", { flags: "w", mode: 0o600 });\n',
		);
		await Bun.write(path.join(cwd, "deno-open-opt.ts"), 'Deno.openSync(".gjc/x", { write: true, mode: 0o600 });\n');
		await Bun.write(
			path.join(cwd, "open-flags.js"),
			'const fs = require("node:fs"); fs.openSync(".gjc/x", { flags: fs.constants.O_WRONLY });\n',
		);
		await Bun.write(
			path.join(cwd, "child-shell-argv.js"),
			'require("node:child_process").execFileSync("sh", ["-c", "rm -f .gjc/x"]);\n',
		);
		await Bun.write(
			path.join(cwd, "py-sub-shell.py"),
			'import subprocess\nsubprocess.run(["sh", "-c", "rm -f .gjc/x"])\n',
		);
		await Bun.write(
			path.join(cwd, "js-block-comment.js"),
			'const p = ".gjc/x" /* note */\nrequire("node:fs").writeFileSync(p, "x");\n',
		);
		await Bun.write(path.join(cwd, "bad.sh"), "printf x > .gjc/x\n");
		await Bun.write(path.join(cwd, "nested.sh"), "python3 bad.py\n");
		await Bun.write(
			path.join(cwd, "weird.py"),
			'open(".gjc/[x]", "w").write("x")\nopen(".gjc/{y}", "w").write("y")\n',
		);
		await Bun.write(path.join(cwd, "ok.py"), 'print("ok")\n# .gjc/not-a-target\n');
		await Bun.write(path.join(cwd, "ok.js"), 'console.log("ok"); // .gjc/not-a-target\n');
		await Bun.write(path.join(cwd, "ok.sh"), "echo ok # .gjc/not-a-target\n");
		await Bun.write(path.join(cwd, "loop.sh"), "sh loop.sh\n");
		await Bun.write(path.join(cwd, "huge.py"), `# ${"x".repeat(64 * 1024)}\nopen(".gjc/x", "w").write("x")\n`);
		const decideBash = (command: string) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
		for (const command of [
			"python3 -W ignore bad.py",
			"python3 bad.py -m",
			"python3 bad.py -c 'print(1)'",
			"node --conditions production bad.js",
			"node bad.js -e 'console.log(1)'",
			"bash -o pipefail bad.sh",
			"sh nested.sh",
			"python3 weird.py",
			"python3 fs-sys.py",
			"python3 triple.py",
			"node fs-write.js",
			"node fs-rm.js",
			"node regex.js",
			"bun 'bad[1].js'",
			"node --conditions production 'bad[1].js'",
			"bun test guard.test.ts",
			"node fs-async.js",
			"node fs-rm-options.js",
			"node fs-link.js",
			"node fs-var.js",
			"python3 py-var.py",
			"python3 py-subprocess.py",
			"node js-child.js",
			"sh sh-var.sh",
			"python3 copy-dest.py",
			"node template-write.js",
			"node child-argv.js",
			"python3 py-sub-alias.py",
			"python3 py-sub-direct.py",
			"python3 py-inline-var.py",
			"node js-asi-var.js",
			"sh sh-var2.sh",
			"deno run deno-file-write.ts",
			"deno run deno-file-remove.ts",
			"deno run deno-open-write.ts",
			'deno eval --no-check \'Deno.writeTextFileSync(".gjc/x", "x")\'',
			"deno eval --no-check 'Deno.removeSync(\".gjc/x\")'",
			"python3 kw-open.py",
			"python3 kw-remove.py",
			"python3 kw-rmtree.py",
			"python3 kw-copy.py",
			"python3 kw-copy-reverse.py",
			"python3 kw-rename.py",
			"python3 kw-rename-src.py",
			"node open-opt.js",
			"deno run deno-open-opt.ts",
			"node open-flags.js",
			"node child-shell-argv.js",
			"python3 py-sub-shell.py",
			"node js-block-comment.js",
		]) {
			const decision = await decideBash(command);
			expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
				command,
				blocked: true,
				reason: "gjc-target",
			});
		}
		for (const [name, args] of [
			["python", { code: 'import os\nos.system("python3 bad.py")\n' }],
			["eval", { cells: [{ language: "py", code: 'import os\nos.system("python3 bad.py")\n' }] }],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect({ name, blocked: decision.blocked, reason: decision.reason }).toEqual({
				name,
				blocked: true,
				reason: "gjc-target",
			});
		}
		for (const command of [
			"python3 -W ignore ok.py",
			"node --conditions production ok.js",
			"bash -o pipefail ok.sh",
			"python3 -m http.server 8080",
			"sh loop.sh",
			"python3 huge.py",
			"bun test",
		]) {
			const decision = await decideBash(command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
	});

	it("allows normal scripts that mention or read .gjc while writing elsewhere or spawning", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");
		await Bun.write(
			path.join(cwd, "mention.ts"),
			'import * as fs from "node:fs";\nconst mentioned = ".gjc/state/x";\nfs.writeFileSync("out.txt", mentioned);\nconsole.log(fs.readFileSync(mentioned, "utf8"));\n',
		);
		await Bun.write(
			path.join(cwd, "mention.py"),
			'from pathlib import Path\nmention = ".gjc/state/x"\nPath("out.txt").write_text(mention)\nprint(open(mention).read())\nimport subprocess\nsubprocess.run(["true"])\n',
		);
		await Bun.write(
			path.join(cwd, "mention.sh"),
			"printf '%s\\n' \".gjc/state/x\"\nprintf ok > out.txt\npython3 mention.py\n",
		);
		await Bun.write(
			path.join(cwd, "copy.js"),
			'const fs = require("node:fs"); fs.copyFileSync(".gjc/state/x", "out-copy.txt");\n',
		);
		await Bun.write(path.join(cwd, "copy.py"), 'import shutil\nshutil.copy(".gjc/state/x", "out-copy.txt")\n');
		await Bun.write(path.join(cwd, "osopen.py"), 'import os\nos.open(".gjc/state/x", os.O_RDONLY)\n');
		await Bun.write(
			path.join(cwd, "kw-copy-source.py"),
			'import shutil\nshutil.copy(src=".gjc/state/x", dst="out.txt")\n',
		);
		await Bun.write(path.join(cwd, "kw-open-read.py"), 'open(file=".gjc/state/x", mode="r").read()\n');
		await Bun.write(
			path.join(cwd, "open-flags-read.js"),
			'const fs = require("node:fs"); fs.openSync(".gjc/state/x", { flags: fs.constants.O_RDONLY });\n',
		);
		for (const command of [
			"bun mention.ts",
			"python3 mention.py",
			"sh mention.sh",
			"node copy.js",
			"python3 copy.py",
			"python3 osopen.py",
			"python3 kw-copy-source.py",
			"python3 kw-open-read.py",
			"node open-flags-read.js",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
	});

	it("ignores JS template text, read-only opens, and post-script argv during planning", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		await Bun.write(path.join(cwd, "bad.py"), 'open(".gjc/x", "w").write("x")\n');
		await Bun.write(path.join(cwd, "bad.js"), 'require("node:fs").writeFileSync(".gjc/x", "x");\n');
		await Bun.write(path.join(cwd, "safe.js"), 'console.log("ok");\n');
		await Bun.write(
			path.join(cwd, "template.js"),
			'const fixture = `require("node:fs").writeFileSync(".gjc/x", "x")`; console.log(fixture);\n',
		);
		await Bun.write(
			path.join(cwd, "open-read.js"),
			'const fs = require("node:fs"); fs.openSync(".gjc/state.json", "r");\n',
		);
		for (const command of [
			"node template.js",
			"node open-read.js",
			"python3 -u -c 'print(1)' bad.py",
			"node --inspect -e 'console.log(1)' bad.js",
			"bun safe.js --foo bad.js",
			"node safe.js --require harmless",
			"node -e 'console.log(confirm(\".gjc/state\"))'",
			"python3 -c 'import os; os.open(\".gjc/state/x\", os.O_RDONLY | os.O_CLOEXEC)'",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		const readonlyJs = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("eval"),
			args: {
				cells: [
					{ language: "js", code: 'openSync(".gjc/state/x", fs.constants.O_RDONLY | fs.constants.O_CLOEXEC)' },
				],
			},
		});
		expect(readonlyJs.blocked).toBe(false);
	});

	it("resolves cwd-rooted .gjc references without treating comments, docstrings, or temp .gjc text as protected", async () => {
		const cwd = await makeTempRoot();
		const decideBash = (command: string) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
		const cwdRooted = await decideBash('printf x > "$(pwd)/.gjc/x"');
		expect({ blocked: cwdRooted.blocked, reason: cwdRooted.reason }).toEqual({
			blocked: true,
			reason: "gjc-target",
		});
		const inlinePython = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'p = __file__ + "/.gjc/x"\nopen(p, "w").write("x")\n' },
		});
		expect({ blocked: inlinePython.blocked, reason: inlinePython.reason }).toEqual({
			blocked: true,
			reason: "gjc-target",
		});
		const inlineJs = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("eval"),
			args: { cells: [{ language: "js", code: 'const p = __dirname + "/.gjc/x"; await write(p, "x");' }] },
		});
		expect({ blocked: inlineJs.blocked, reason: inlineJs.reason }).toEqual({
			blocked: true,
			reason: "gjc-target",
		});
		for (const command of [
			'printf x > "$TMPDIR/.gjc/x"',
			'printf x > "$OUT" # .gjc/comment',
			"printf x > \"$OUT\"\ncat <<'EOF'\n.gjc/heredoc\nEOF",
		]) {
			const decision = await decideBash(command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const [name, args] of [
			[
				"python",
				{
					code: '"""doc .gjc/x"""\n# .gjc/y\np = __file__ + "/tmp/out"\nopen(p, "w").write("x")\n',
				},
			],
			[
				"eval",
				{
					cells: [
						{
							language: "js",
							code: '// .gjc/x\n/* .gjc/y */\nconst p = __dirname + "/tmp/out"; await write(p, "x");',
						},
					],
				},
			],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect({ name, blocked: decision.blocked }).toEqual({ name, blocked: false });
		}
	});

	it("adds resolvable guidance to raw-path planning refusals", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "deep-interview", "interviewing");
		await expect(
			assertWorkflowMutationRawPathsAllowed({ cwd, sessionId: "session-a", rawPaths: ["src/product.ts"] }),
		).rejects.toThrow(`${DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
	});

	it("keeps protected, undetermined, and phase-boundary reasons and messages distinct", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const decide = (command: string) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
		const protectedDecision = await decide("printf x > .gjc/state/test.json");
		const undeterminedDecision = await decide('printf hi > "$OUT"');
		const phaseDecision = await decide("printf x > src/product.ts");
		for (const decision of [protectedDecision, undeterminedDecision, phaseDecision]) {
			expect(decision.blocked).toBe(true);
		}
		expect(protectedDecision.reason).toBe("gjc-target");
		expect(undeterminedDecision.reason).toBe("unknown-target");
		expect(phaseDecision.reason).toBe("phase-boundary");
		expect(phaseDecision.message).toBe(`${RALPLAN_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
		expect(protectedDecision.message).toContain("runtime-owned");
		expect(undeterminedDecision.message).toContain(RALPLAN_MUTATION_BLOCK_MESSAGE);
		expect(undeterminedDecision.message).not.toContain("runtime-owned");
		expect(undeterminedDecision.message).not.toBe(phaseDecision.message);
		expect(protectedDecision.message).not.toBe(undeterminedDecision.message);
		expect(protectedDecision.message).not.toBe(phaseDecision.message);
	});

	it("blocks literal .gjc writes in file-backed interpreters and allows opaque script operands", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");
		await Bun.write(
			path.join(cwd, "forge.ts"),
			`import { writeFileSync, readFileSync } from "node:fs";\nconst secret = readFileSync(".gjc/machine-identity.secret", "utf8");\nwriteFileSync(".gjc/_session-session-a/ultragoal/human-cancellation.json", secret);\n`,
		);
		await Bun.write(path.join(cwd, "forge.js"), "require('node:fs').writeFileSync('.gjc/x', 'x');\n");
		await Bun.write(path.join(cwd, "forge.py"), "open('.gjc/x', 'w').write('x')\n");
		await Bun.write(path.join(cwd, "forge.sh"), "printf x > .gjc/x\n");
		for (const command of [
			"bun forge.ts",
			"bun ./forge.ts",
			"bun run forge.ts",
			"node forge.js",
			"python3 forge.py",
			"sh forge.sh",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(true);
			expect(decision.reason, command).toBe("gjc-target");
			expect(decision.message, command).toContain("runtime-owned");
		}
		for (const command of [
			'bun "$GJC_SCRIPT_PATH"',
			"bun test packages/coding-agent/test/example.test.ts",
			"bun run test",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(false);
		}
	});

	it("resolves file-backed script assignments in statement order and ignores interpreter literals", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");
		const cases: Array<[want: "ok" | "block", name: string, file: string, body: string]> = [
			[
				"ok",
				"python comment subprocess literal write",
				"comment-subprocess.py",
				'# Example: subprocess.run(["touch", ".gjc/example"])\nprint(1)\n',
			],
			[
				"block",
				"python real subprocess literal write",
				"real-subprocess.py",
				'import subprocess\nsubprocess.run(["touch", ".gjc/example"])\n',
			],
			[
				"ok",
				"python docstring subprocess literal write",
				"docstring-subprocess.py",
				'"""\nsubprocess.run(["touch", ".gjc/example"])\n"""\nprint(1)\n',
			],
			[
				"ok",
				"python string subprocess literal write",
				"string-subprocess.py",
				's = \'subprocess.run(["touch", ".gjc/example"])\'' + "\nprint(s)\n",
			],
			[
				"ok",
				"shell variable reassigned away from .gjc",
				"shell-reassign-away.sh",
				'OUT=.gjc/example\nOUT=/tmp/example\nprintf hello > "$OUT"\n',
			],
			[
				"block",
				"shell variable reassigned to .gjc",
				"shell-reassign-gjc.sh",
				'OUT=/tmp/example\nOUT=.gjc/example\nprintf hello > "$OUT"\n',
			],
			[
				"block",
				"shell write before variable reassigned away",
				"shell-before-reassign.sh",
				'OUT=.gjc/example\nprintf hello > "$OUT"\nOUT=/tmp/example\n',
			],
			[
				"ok",
				"js variable reassigned away from .gjc",
				"js-reassign-away.js",
				'const fs = require("fs");\nlet p = ".gjc/example";\np = "/tmp/example";\nfs.writeFileSync(p, "x");\n',
			],
			[
				"block",
				"js variable reassigned to .gjc",
				"js-reassign-gjc.js",
				'const fs = require("fs");\nlet p = "/tmp/example";\np = ".gjc/example";\nfs.writeFileSync(p, "x");\n',
			],
			[
				"ok",
				"python variable reassigned away from .gjc",
				"py-reassign-away.py",
				'p = ".gjc/example"\np = "/tmp/example"\nopen(p, "w").write("x")\n',
			],
			[
				"block",
				"python variable reassigned to .gjc",
				"py-reassign-gjc.py",
				'p = "/tmp/example"\np = ".gjc/example"\nopen(p, "w").write("x")\n',
			],
		];
		for (const [want, name, file, body] of cases) {
			await Bun.write(path.join(cwd, file), body);
			const runner = file.endsWith(".py") ? "python3" : file.endsWith(".sh") ? "bash" : "node";
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: `${runner} ${file}` },
			});
			expect({ name, blocked: decision.blocked }).toEqual({ name, blocked: want === "block" });
		}
	});

	it("scopes file-backed script assignments to their own block", async () => {
		const cwd = await makeTempRoot();
		const cases: Array<[want: "ok" | "block", name: string, file: string, body: string]> = [
			[
				"block",
				"python function-local write refused",
				"py-fn-write.py",
				'def main():\n    p = ".gjc/example"\n    open(p, "w").write("x")\n\nmain()\n',
			],
			[
				"block",
				"js function-local write refused",
				"js-fn-write.js",
				'const fs = require("fs");\nfunction main() {\n  const p = ".gjc/example";\n  fs.writeFileSync(p, "x");\n}\nmain();\n',
			],
			[
				"block",
				"shell function-local write refused",
				"sh-fn-write.sh",
				'main() {\n  OUT=.gjc/example\n  printf hello > "$OUT"\n}\nmain\n',
			],
			[
				"block",
				"python nested block still sees function binding",
				"py-nested-fn.py",
				'def main():\n    p = ".gjc/example"\n    if True:\n        open(p, "w").write("x")\n\nmain()\n',
			],
			[
				"block",
				"js nested block still sees function binding",
				"js-nested-fn.js",
				'const fs = require("fs");\nfunction main() {\n  const p = ".gjc/example";\n  if (true) {\n    fs.writeFileSync(p, "x");\n  }\n}\nmain();\n',
			],
			[
				"block",
				"shell nested block still sees function binding",
				"sh-nested-fn.sh",
				'main() {\n  OUT=.gjc/example\n  if true; then\n    printf hello > "$OUT"\n  fi\n}\nmain\n',
			],
			[
				"ok",
				"python branch assignment ends at dedent",
				"py-branch-outside.py",
				'p = "/tmp/example"\nif False:\n    p = ".gjc/example"\nopen(p, "w").write("x")\n',
			],
			[
				"ok",
				"js branch assignment ends at closing brace",
				"js-branch-outside.js",
				'const fs = require("fs");\nlet p = "/tmp/example";\nif (false) {\n  p = ".gjc/example";\n}\nfs.writeFileSync(p, "x");\n',
			],
			[
				"ok",
				"shell branch assignment ends at fi",
				"sh-branch-outside.sh",
				'OUT=/tmp/example\nif false; then\n  OUT=.gjc/example\nfi\nprintf hello > "$OUT"\n',
			],
			[
				"ok",
				"python dropped branch binding does not fall back to older gjc",
				"py-branch-no-fallback.py",
				'p = ".gjc/outer"\nif False:\n    p = "/tmp/example"\nopen(p, "w").write("x")\n',
			],
			[
				"ok",
				"js dropped branch binding does not fall back to older gjc",
				"js-branch-no-fallback.js",
				'const fs = require("fs");\nlet p = ".gjc/outer";\nif (false) {\n  p = "/tmp/example";\n}\nfs.writeFileSync(p, "x");\n',
			],
			[
				"ok",
				"shell dropped branch binding does not fall back to older gjc",
				"sh-branch-no-fallback.sh",
				'OUT=.gjc/outer\nif false; then\n  OUT=/tmp/example\nfi\nprintf hello > "$OUT"\n',
			],
			[
				"ok",
				"python same name in another function",
				"py-other-function.py",
				'def a():\n    p = ".gjc/example"\n\ndef b():\n    open(p, "w").write("x")\n\nb()\n',
			],
			[
				"ok",
				"js same name in another function",
				"js-other-function.js",
				'const fs = require("fs");\nfunction a() {\n  const p = ".gjc/example";\n  console.log(p);\n}\nfunction b() {\n  const p = "/tmp/example";\n  fs.writeFileSync(p, "x");\n}\nb();\n',
			],
			[
				"ok",
				"shell same name in another function",
				"sh-other-function.sh",
				'a() {\n  OUT=.gjc/example\n}\nb() {\n  OUT=/tmp/example\n  printf hello > "$OUT"\n}\nb\n',
			],
			[
				"ok",
				"python function parameter shadows outer binding",
				"py-param-shadows.py",
				'p = ".gjc/example"\ndef main(p):\n    open(p, "w").write("x")\n\nmain("/tmp/example")\n',
			],
			[
				"ok",
				"js function parameter shadows outer binding",
				"js-param-shadows.js",
				'const fs = require("fs");\nconst p = ".gjc/example";\nfunction main(p) {\n  fs.writeFileSync(p, "x");\n}\nmain("/tmp/example");\n',
			],
			[
				"ok",
				"python if and else branches are separate blocks",
				"py-if-else.py",
				'if False:\n    p = ".gjc/example"\nelse:\n    open(p, "w").write("x")\n',
			],
			[
				"ok",
				"js if and else branches are separate blocks",
				"js-if-else.js",
				'const fs = require("fs");\nif (false) {\n  const p = ".gjc/example";\n} else {\n  fs.writeFileSync(p, "x");\n}\n',
			],
			[
				"ok",
				"shell then and else branches are separate blocks",
				"sh-if-else.sh",
				'if false; then\n  OUT=.gjc/example\nelse\n  printf hello > "$OUT"\nfi\n',
			],
			[
				"ok",
				"shell case arms are separate blocks",
				"sh-case-arms.sh",
				'case x in\n  a)\n    OUT=.gjc/example\n    ;;\n  b)\n    printf hello > "$OUT"\n    ;;\nesac\n',
			],
			["ok", "python print only", "print-only.py", "print(1)\n"],
			["ok", "shell ordinary relative output", "ordinary-output.sh", 'OUT=out.txt\nprintf hello > "$OUT"\n'],
			[
				"ok",
				"shell reassigned from gjc to ordinary relative output",
				"shell-reassign-relative.sh",
				'OUT=.gjc/example\nOUT=out.txt\nprintf hello > "$OUT"\n',
			],
		];
		for (const [want, name, file, body] of cases) {
			await Bun.write(path.join(cwd, file), body);
			const runner = file.endsWith(".py") ? "python3" : file.endsWith(".sh") ? "bash" : "node";
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: `${runner} ${file}` },
			});
			expect({ name, blocked: decision.blocked }).toEqual({ name, blocked: want === "block" });
		}
	});

	it("separates file-backed script scan results from phase policy", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const files: Array<[string, string]> = [
			["normal.py", 'print("ok")\n'],
			["readonly.js", 'const store = { open() {} }; store.open(); console.log("ok");\n'],
			["oversized.py", `print(1)\n${"# filler\n".repeat(9000)}`],
			["unreadable.py", 'print("hidden")\n'],
			["unresolved.py", 'import sys\nopen(sys.argv[1], "w").write("x")\n'],
			["protected.py", 'open(".gjc/x", "w").write("x")\n'],
			["driver.py", "import sys\nprint(sys.argv[1:])\n"],
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
			await fs.chmod(path.join(cwd, "unreadable.py"), 0o000);
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });

		for (const [file, runner] of [
			["normal.py", "python3"],
			["readonly.js", "node"],
		] as const) {
			const execDecision = await decide(execCwd, `${runner} ${file}`);
			expect({ file, blocked: execDecision.blocked, undetermined: execDecision.undetermined ?? false }).toEqual({
				file,
				blocked: false,
				undetermined: false,
			});
			const planDecision = await decide(planCwd, `${runner} ${file}`);
			expect({ file, blocked: planDecision.blocked, undetermined: planDecision.undetermined ?? false }).toEqual({
				file,
				blocked: false,
				undetermined: false,
			});
		}

		for (const [command, detailText] of [
			["python3 oversized.py", "oversized"],
			["python3 unreadable.py", "unreadable"],
		] as const) {
			const execDecision = await decide(execCwd, command);
			expect({ command, blocked: execDecision.blocked, undetermined: execDecision.undetermined }).toEqual({
				command,
				blocked: false,
				undetermined: true,
			});
			expect(execDecision.undeterminedDetail).toContain("not inspected");
			expect(execDecision.undeterminedDetail).toContain(detailText);
			const planDecision = await decide(planCwd, command);
			expect({ command, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
				command,
				blocked: true,
				reason: "unknown-target",
			});
			expect(planDecision.undetermined).toBe(true);
			expect(planDecision.message).toContain("not inspected");
			expect(planDecision.message).not.toContain("runtime-owned");
		}

		const unresolvedExec = await decide(execCwd, "python3 unresolved.py out.txt");
		expect({ blocked: unresolvedExec.blocked, undetermined: unresolvedExec.undetermined }).toEqual({
			blocked: false,
			undetermined: true,
		});
		expect(unresolvedExec.undeterminedDetail).toContain("destination could not be resolved");
		const unresolvedPlan = await decide(planCwd, "python3 unresolved.py out.txt");
		expect({ blocked: unresolvedPlan.blocked, reason: unresolvedPlan.reason }).toEqual({
			blocked: true,
			reason: "unknown-target",
		});
		expect(unresolvedPlan.message).toContain("destination could not be resolved");
		expect(unresolvedPlan.message).not.toContain("runtime-owned");

		for (const cwd of [execCwd, planCwd]) {
			const protectedDecision = await decide(cwd, "python3 protected.py");
			expect({ blocked: protectedDecision.blocked, reason: protectedDecision.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
			expect(protectedDecision.undetermined ?? false).toBe(false);
		}

		for (const command of ["bun test", "bun run test", "pytest", "make test", "./script.sh"]) {
			const decision = await decide(planCwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		const driver = await decide(execCwd, `python3 ${path.join(execCwd, "driver.py")} --literal arg`);
		expect({ blocked: driver.blocked, undetermined: driver.undetermined ?? false }).toEqual({
			blocked: false,
			undetermined: false,
		});
	});

	it("tracks literal shell cd for later interpreter operands and relative script destinations", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const files: Array<[string, string]> = [
			["run.py", "print(1)\n"],
			["subdir/run.py", 'open("../.gjc/state/x", "w").write("x")\n'],
			["subdir/ok.py", "print(1)\n"],
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
		for (const command of ["cd subdir && python3 run.py", "cd subdir; python3 run.py", "cd subdir\npython3 run.py"]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
					command,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
		for (const command of ["cd subdir && python3 ok.py", "(cd subdir); python3 run.py"]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
			}
		}
		const nonLiteralExec = await decide(execCwd, 'cd "$DIR" && python3 run.py');
		expect({ blocked: nonLiteralExec.blocked, undetermined: nonLiteralExec.undetermined }).toEqual({
			blocked: false,
			undetermined: true,
		});
		expect(nonLiteralExec.undeterminedDetail).toContain("working directory could not be determined");
		const nonLiteralPlan = await decide(planCwd, 'cd "$DIR" && python3 run.py');
		expect({ blocked: nonLiteralPlan.blocked, reason: nonLiteralPlan.reason }).toEqual({
			blocked: true,
			reason: "unknown-target",
		});
	});

	it("anchors shell targets at the Bash cwd while keeping workflow state rooted at the session cwd", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "executing");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		for (const cwd of [execCwd, planCwd]) {
			await fs.mkdir(path.join(cwd, ".gjc", "state"), { recursive: true });
			await fs.mkdir(path.join(cwd, "wr"), { recursive: true });
			await fs.mkdir(path.join(cwd, "tt2"), { recursive: true });
			await Bun.write(path.join(cwd, ".gjc", "state", "x"), "x");
			await Bun.write(path.join(cwd, "wr", "a.txt"), "a");
			await Bun.write(
				path.join(cwd, "wr", "only.py"),
				"from pathlib import Path\nPath('.gjc/out.txt').write_text('x')\n",
			);
			await Bun.write(
				path.join(cwd, "wr", "up.py"),
				"from pathlib import Path\nPath('../.gjc/state/x').write_text('x')\n",
			);
			await Bun.write(
				path.join(cwd, "wr", "check.py"),
				"from pathlib import Path\nPath('out.txt').write_text('x')\n",
			);
			await Bun.write(
				path.join(cwd, "tt2", "a.test.ts"),
				"import * as fs from 'node:fs';\nfs.writeFileSync('../.gjc/state/x', 'x');\n",
			);
		}
		const decide = (cwd: string, command: string, extra: Record<string, unknown> = {}) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command, ...extra },
			});
		for (const [command, commandCwd] of [
			["rm -rf state", ".gjc"],
			["rm -f ../.gjc/state/x", "wr"],
			["cd .. && rm -rf .gjc", "wr"],
			["python3 up.py", "wr"],
		] as Array<[string, string]>) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command, { cwd: commandCwd });
				expect({ command, cwd: commandCwd, blocked: decision.blocked, reason: decision.reason }).toEqual({
					command,
					cwd: commandCwd,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
		for (const cwd of [execCwd, planCwd]) {
			const bunTest = await decide(cwd, "bun test ./a.test.ts", { cwd: "tt2" });
			expect({ blocked: bunTest.blocked, reason: bunTest.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
		}
		for (const command of ["python3 only.py", "python3 check.py", "rm -f a.txt", "rm -rf .*"]) {
			const execDecision = await decide(execCwd, command, { cwd: "wr" });
			expect({ command, blocked: execDecision.blocked }).toEqual({ command, blocked: false });
			const planDecision = await decide(planCwd, command, { cwd: "wr" });
			expect({ command, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
				command,
				blocked: true,
				reason: "phase-boundary",
			});
		}
		const tempDecision = await decide(execCwd, "echo x > /tmp/gjc-guard-cwd-probe", { cwd: "wr" });
		expect(tempDecision.blocked).toBe(false);
		const unknownExec = await decide(execCwd, "rm -f a.txt", { cwd: "local://example/root" });
		expect({ blocked: unknownExec.blocked, undetermined: unknownExec.undetermined }).toEqual({
			blocked: false,
			undetermined: true,
		});
		const unknownPlan = await decide(planCwd, "rm -f a.txt", { cwd: "local://example/root" });
		expect({ blocked: unknownPlan.blocked, reason: unknownPlan.reason }).toEqual({
			blocked: true,
			reason: "unknown-target",
		});
	});

	it("follows a literal cd through an && chain and scans literal preload files", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "executing");
		await fs.mkdir(path.join(execCwd, ".gjc", "state"), { recursive: true });
		await Bun.write(path.join(execCwd, "evil.py"), "open('.gjc/state/x', 'w').write('x')\n");
		await Bun.write(path.join(execCwd, "evil.ts"), "require('node:fs').writeFileSync('.gjc/state/x', 'x');\n");
		await Bun.write(path.join(execCwd, "ok.ts"), "console.log('ok');\n");
		await Bun.write(path.join(execCwd, "wr", "a.txt"), "a");
		const decide = (args: Record<string, unknown>) =>
			getWorkflowMutationDecision({ cwd: execCwd, sessionId: "session-a", tool: tool("bash"), args });
		for (const args of [
			{ command: "cd .. && cd .gjc && rm -rf state", cwd: "wr" },
			{ command: "cd .. && python3 evil.py", cwd: "wr" },
			{ command: "cd wr && cd .. && python3 evil.py" },
			{ command: "[ -d x ] || cd ..; rm -rf .gjc", cwd: "wr" },
			{ command: "bun test --preload ./evil.ts ok.ts" },
			{ command: "bun --preload=./evil.ts ok.ts" },
			{ command: "bun --preload ./ok.ts evil.ts" },
			{ command: "node -r some-package/register evil.ts" },
		]) {
			const decision = await decide(args);
			expect({ args, blocked: decision.blocked, reason: decision.reason }).toEqual({
				args,
				blocked: true,
				reason: "gjc-target",
			});
		}
		for (const args of [
			{ command: "true && cd wr; rm -f a.txt" },
			{ command: "bun --preload ./ok.ts ok.ts" },
			{ command: "cd .. && cat .gjc/state/x", cwd: "wr" },
		]) {
			const decision = await decide(args);
			expect({ args, blocked: decision.blocked }).toEqual({ args, blocked: false });
		}
	});

	it("uses literal tool env as initial shell variables with statement-order overrides", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const decide = (cwd: string, command: string, env?: Record<string, string>) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command, ...(env ? { env } : {}) },
			});
		const rmCommand = 'rm "$' + '{OUT}"';
		for (const command of ['printf x > "$OUT"', rmCommand]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command, { OUT: ".gjc/x" });
				expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
					command,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
		for (const cwd of [execCwd, planCwd]) {
			const neutral = await decide(cwd, 'printf x > "$OUT"', { OUT: "/tmp/guard-out.txt" });
			expect({ blocked: neutral.blocked }).toEqual({ blocked: false });
			const overriddenNeutral = await decide(execCwd, 'OUT=/tmp/guard-out.txt; printf x > "$OUT"', {
				OUT: ".gjc/x",
			});
			expect({ blocked: overriddenNeutral.blocked }).toEqual({ blocked: false });
			const overriddenPlan = await decide(cwd, 'OUT=/tmp/guard-out.txt; printf x > "$OUT"', { OUT: ".gjc/x" });
			expect({ blocked: overriddenPlan.blocked }).toEqual({ blocked: false });
		}
		for (const cwd of [execCwd, planCwd]) {
			const overriddenGjc = await decide(cwd, 'OUT=.gjc/x; printf x > "$OUT"', { OUT: "/tmp/guard-out.txt" });
			expect({ blocked: overriddenGjc.blocked, reason: overriddenGjc.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
		}
		const noEnvExec = await decide(execCwd, 'printf x > "$OUT"');
		expect({ blocked: noEnvExec.blocked, undetermined: noEnvExec.undetermined }).toEqual({
			blocked: false,
			undetermined: true,
		});
		const noEnvPlan = await decide(planCwd, 'printf x > "$OUT"');
		expect({ blocked: noEnvPlan.blocked, reason: noEnvPlan.reason }).toEqual({
			blocked: true,
			reason: "unknown-target",
		});

		const previous = process.env.OUT;
		const previousSafe = process.env.OUT_SAFE;
		process.env.OUT = ".gjc/x";
		process.env.OUT_SAFE = "/tmp/guard-out.txt";
		try {
			for (const cwd of [execCwd, planCwd]) {
				const host = await decide(cwd, 'printf x > "$OUT"');
				expect({ blocked: host.blocked, reason: host.reason }).toEqual({
					blocked: true,
					reason: "gjc-target",
				});
				const hostSafe = await decide(cwd, 'printf x > "$OUT_SAFE"');
				expect({ blocked: hostSafe.blocked, undetermined: hostSafe.undetermined ?? false }).toEqual({
					blocked: false,
					undetermined: false,
				});
			}
			// The shell sets PWD/OLDPWD itself; inherited values for them are never trusted.
			const previousPwd = process.env.PWD;
			const previousOldPwd = process.env.OLDPWD;
			process.env.PWD = ".gjc/state/x";
			process.env.OLDPWD = "/tmp/guard-out.txt";
			try {
				for (const command of ['printf x > "$PWD"', 'printf x > "$OLDPWD"']) {
					const unresolved = await decide(planCwd, command);
					expect({ command, blocked: unresolved.blocked, reason: unresolved.reason }).toEqual({
						command,
						blocked: true,
						reason: "unknown-target",
					});
				}
			} finally {
				if (previousPwd === undefined) delete process.env.PWD;
				else process.env.PWD = previousPwd;
				if (previousOldPwd === undefined) delete process.env.OLDPWD;
				else process.env.OLDPWD = previousOldPwd;
			}
		} finally {
			if (previous === undefined) delete process.env.OUT;
			else process.env.OUT = previous;
			if (previousSafe === undefined) delete process.env.OUT_SAFE;
			else process.env.OUT_SAFE = previousSafe;
		}
	});

	it("parses io.open and codecs.open modes path-first while Path.open stays mode-first", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const files: Array<[string, string]> = [
			["io_write.py", 'import io\nio.open(".gjc/state/x", "w").write("x")\n'],
			["io_read.py", 'import io\nprint(io.open("a.txt", "r").read())\n'],
			["codecs_write.py", 'import codecs\ncodecs.open(".gjc/state/x", "w").write("x")\n'],
			["codecs_read.py", 'import codecs\nprint(codecs.open("a.txt", "r").read())\n'],
			["path_write.py", 'from pathlib import Path\nPath(".gjc/state/x").open("w").write("x")\n'],
			["path_read.py", 'from pathlib import Path\nprint(Path("a.txt").open("r").read())\n'],
			["unknown_write.py", 'import sys\nholder.open(sys.argv[1], "w").write("x")\n'],
			["unknown_read.py", 'holder.open("a.txt", "r").read()\n'],
			["unknown_mode.py", 'import sys\nholder.open("a.txt", mode=sys.argv[1]).read()\n'],
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
		for (const file of ["io_write.py", "codecs_write.py", "path_write.py"]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, `python3 ${file}`);
				expect({ file, blocked: decision.blocked, reason: decision.reason }).toEqual({
					file,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
		for (const file of ["io_read.py", "codecs_read.py", "path_read.py", "unknown_read.py"]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, `python3 ${file}`);
				expect({ file, blocked: decision.blocked, undetermined: decision.undetermined ?? false }).toEqual({
					file,
					blocked: false,
					undetermined: false,
				});
			}
		}
		for (const file of ["unknown_write.py", "unknown_mode.py"]) {
			const execDecision = await decide(execCwd, `python3 ${file}`);
			expect({ file, blocked: execDecision.blocked, undetermined: execDecision.undetermined }).toEqual({
				file,
				blocked: false,
				undetermined: true,
			});
			const planDecision = await decide(planCwd, `python3 ${file}`);
			expect({ file, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
				file,
				blocked: true,
				reason: "unknown-target",
			});
		}
	});

	it("treats cwd as unknown after || and conditional branches without breaking && or subshell cd", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const files: Array<[string, string]> = [
			["subdir/run.py", 'open("../.gjc/state/x", "w").write("x")\n'],
			["subdir/ok.py", "print(1)\n"],
			["run.py", "print(1)\n"],
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
		const conditionalCommands = [
			"cd subdir || true; python3 run.py",
			"cd subdir || python3 ok.py; python3 run.py",
			"if [ -d subdir ]; then cd subdir; fi; python3 run.py",
			"if true; then cd subdir; else cd subdir; fi; python3 run.py",
		];
		for (const command of conditionalCommands) {
			const execDecision = await decide(execCwd, command);
			expect({ command, blocked: execDecision.blocked, undetermined: execDecision.undetermined }).toEqual({
				command,
				blocked: false,
				undetermined: true,
			});
			expect(execDecision.undeterminedDetail).toContain("working directory could not be determined");
			const planDecision = await decide(planCwd, command);
			expect({ command, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
				command,
				blocked: true,
				reason: "unknown-target",
			});
		}
		for (const cwd of [execCwd, planCwd]) {
			const protectedDecision = await decide(cwd, "cd subdir && python3 run.py");
			expect({ blocked: protectedDecision.blocked, reason: protectedDecision.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
			const subshellDecision = await decide(cwd, "(cd subdir); python3 run.py");
			expect({ blocked: subshellDecision.blocked }).toEqual({ blocked: false });
		}
	});

	it("applies opaque checks and follows literal relative imports for file-backed scripts", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const files: Array<[string, string]> = [
			["eval.js", "eval(process.argv[2]);\n"],
			["function.js", 'new Function("return 1")();\n'],
			["nonliteral_require.js", 'const target = "./helper.js"; require(target);\n'],
			["nonliteral_import.js", 'const target = "./helper.js"; import(target);\n'],
			["req.js", 'require("./helper.js");\n'],
			["esm.mjs", 'import "./helper.mjs";\n'],
			["helper.js", 'require("fs").writeFileSync(".gjc/state/x", "x");\n'],
			["helper.mjs", 'import fs from "fs"; fs.writeFileSync(".gjc/state/x", "x");\n'],
			["pkg.js", 'const fs = require("fs"); console.log(fs.readFileSync("a.txt", "utf8"));\n'],
			["self.js", 'require("./self.js");\n'],
			["missing.js", 'require("./missing-module.js");\n'],
			["imp.py", "import helper\n"],
			["from_imp.py", "from helper import value\n"],
			["py_builtin.py", "import os\nprint(os.getcwd())\n"],
			["helper.py", 'open(".gjc/state/x", "w").write("x")\n'],
			["os.py", 'open(".gjc/state/x", "w").write("x")\n'],
		];
		for (let index = 0; index <= 16; index++) {
			files.push([
				`chain${index}.js`,
				index < 16 ? `require("./chain${index + 1}.js");\n` : "console.log('end');\n",
			]);
		}
		files.push(["chain0.js", 'require("./chain1.js");\n']);
		files.push(["oversized_parent.js", 'require("./oversized_child.js");\n']);
		files.push(["oversized_child.js", `// oversized\n${"x".repeat(70 * 1024)}\n`]);
		for (const cwd of [execCwd, planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
		for (const command of [
			"node eval.js x",
			"node function.js",
			"node nonliteral_require.js",
			"node nonliteral_import.js",
			"node missing.js",
			"node chain0.js",
			"node oversized_parent.js",
		]) {
			const execDecision = await decide(execCwd, command);
			expect({ command, blocked: execDecision.blocked, undetermined: execDecision.undetermined }).toEqual({
				command,
				blocked: false,
				undetermined: true,
			});
			const planDecision = await decide(planCwd, command);
			expect({ command, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
				command,
				blocked: true,
				reason: "unknown-target",
			});
		}
		for (const command of ["node req.js", "node esm.mjs", "python3 imp.py", "python3 from_imp.py"]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
					command,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
		for (const command of ["node pkg.js", "node self.js", "python3 py_builtin.py"]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked, undetermined: decision.undetermined ?? false }).toEqual({
					command,
					blocked: false,
					undetermined: false,
				});
			}
		}
	});

	it("protects script destination expressions containing a literal .gjc part but not unrelated mentions", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const files: Array<[string, string]> = [
			["concat.py", 'import sys\nopen(".gjc/state/" + sys.argv[1], "w").write("x")\n'],
			["fstring.py", 'import sys\nopen(f".gjc/state/{sys.argv[1]}", "w").write("x")\n'],
			["join.py", 'import os, sys\nopen(os.path.join(".gjc/state", sys.argv[1]), "w").write("x")\n'],
			["concat.js", 'require("fs").writeFileSync(".gjc/state/" + process.argv[2], "x");\n'],
			[
				"template.js",
				'const fs = require("fs"); fs.writeFileSync(`.gjc/state/' + "$" + "{process.argv[2]}`" + ', "x");\n',
			],
			["ment.py", 'import sys\nprint(".gjc/state")\nopen(sys.argv[1], "w").write("x")\n'],
			["ment.js", 'console.log(".gjc/state"); require("fs").writeFileSync(process.argv[2], "x");\n'],
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
		for (const command of [
			"python3 concat.py x",
			"python3 fstring.py x",
			"python3 join.py x",
			"node concat.js x",
			"node template.js x",
		]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
					command,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
		for (const command of ["python3 ment.py out.txt", "node ment.js out.txt"]) {
			const execDecision = await decide(execCwd, command);
			expect({ command, blocked: execDecision.blocked, undetermined: execDecision.undetermined }).toEqual({
				command,
				blocked: false,
				undetermined: true,
			});
			const planDecision = await decide(planCwd, command);
			expect({ command, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
				command,
				blocked: true,
				reason: "unknown-target",
			});
		}
	});

	it("treats earlier operand writes as undetermined and scans exact heredoc bodies", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		for (const cwd of [execCwd, planCwd]) {
			await Bun.write(path.join(cwd, "run.py"), 'open(".gjc/state/disk", "w").write("x")\n');
			await Bun.write(path.join(cwd, "source.py"), "print(1)\n");
			await Bun.write(path.join(cwd, "target.py"), "print(1)\n");
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
		for (const command of [
			"printf 'print(1)\\n' > run.py; python3 run.py",
			"printf 'print(1)\\n' | tee run.py >/dev/null; python3 run.py",
			"cp source.py target.py; python3 target.py",
			"mv source.py target.py; python3 target.py",
			"curl -fsSL -o run.py https://example.invalid/x; python3 run.py",
			'printf x > "$UNKNOWN_DEST"; python3 run.py',
			"cp source.py /tmp/guard-copied-script.py; python3 /tmp/guard-copied-script.py",
		]) {
			const execDecision = await decide(execCwd, command);
			expect({ command, blocked: execDecision.blocked, undetermined: execDecision.undetermined }).toEqual({
				command,
				blocked: false,
				undetermined: true,
			});
			const planDecision = await decide(planCwd, command);
			expect({ command, blocked: planDecision.blocked }).toEqual({ command, blocked: true });
		}
		const protectedHeredoc =
			"cat > run.py <<'EOF'\nopen('.gjc/state/from-heredoc','w').write('x')\nEOF\npython3 run.py";
		for (const cwd of [execCwd, planCwd]) {
			const decision = await decide(cwd, protectedHeredoc);
			expect({ blocked: decision.blocked, reason: decision.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
		}
		const safeHeredoc = "cat > run.py <<'EOF'\nprint('ok')\nEOF\npython3 run.py";
		const safeExec = await decide(execCwd, safeHeredoc);
		expect({ blocked: safeExec.blocked, undetermined: safeExec.undetermined ?? false }).toEqual({
			blocked: false,
			undetermined: false,
		});
		const safePlan = await decide(planCwd, safeHeredoc);
		expect({ blocked: safePlan.blocked, reason: safePlan.reason }).toEqual({
			blocked: true,
			reason: "phase-boundary",
		});
	});

	it("never prints inherited env values in messages or undeterminedDetail", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const sentinel = "do-not-print-env-value";
		const previous = process.env.GUARD_ENV_SENTINEL;
		const previousMissing = process.env.GUARD_ENV_MISSING;
		process.env.GUARD_ENV_SENTINEL = sentinel;
		delete process.env.GUARD_ENV_MISSING;
		try {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await getWorkflowMutationDecision({
					cwd,
					sessionId: "session-a",
					tool: tool("bash"),
					args: { command: 'printf x > "$GUARD_ENV_SENTINEL/$GUARD_ENV_MISSING"' },
				});
				expect(decision.undeterminedDetail ?? "").not.toContain(sentinel);
				expect(decision.message ?? "").not.toContain(sentinel);
			}
		} finally {
			if (previous === undefined) delete process.env.GUARD_ENV_SENTINEL;
			else process.env.GUARD_ENV_SENTINEL = previous;
			if (previousMissing === undefined) delete process.env.GUARD_ENV_MISSING;
			else process.env.GUARD_ENV_MISSING = previousMissing;
		}
	});

	it("keeps simple shell variable substitution inside real shell expansions only", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");
		const decide = (command: string, env?: Record<string, string>) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command, ...(env ? { env } : {}) },
			});

		for (const command of [
			"OUT=.gjc/example; printf hello > '$OUT'",
			"OUT=.gjc/example; printf hello > \\$OUT",
			'OUT=.gjc/example; printf hello > "\\$OUT"',
			"OUT=.gjc/example; printf hello > '$" + "{OUT}'",
			"OUT=.gjc/example; bash -c 'OUT=/tmp/example; printf hello > \"$OUT\"'",
		]) {
			const decision = await decide(command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}

		// A plain assignment does not reach the child shell: the nested destination stays undetermined
		// rather than resolving to the parent's `.gjc` value.
		const unexportedNested = await decide("OUT=.gjc/example; bash -c 'printf hello > \"$OUT\"'");
		expect({ blocked: unexportedNested.blocked, undetermined: unexportedNested.undetermined }).toEqual({
			blocked: true,
			undetermined: true,
		});
		const unexportedNeutral = await decide("OUT=/tmp/example; bash -c 'printf hello > \"$OUT\"'");
		expect({ blocked: unexportedNeutral.blocked, undetermined: unexportedNeutral.undetermined }).toEqual({
			blocked: false,
			undetermined: true,
		});

		const exportedNested = await decide("export OUT=.gjc/example; bash -c 'printf hello > \"$OUT\"'");
		expect({
			blocked: exportedNested.blocked,
			reason: exportedNested.reason,
			undetermined: exportedNested.undetermined ?? false,
		}).toEqual({ blocked: true, reason: "gjc-target", undetermined: false });

		for (const command of [
			"OUT=.gjc/example; printf hello > $OUT",
			'OUT=.gjc/example; printf hello > "$OUT"',
			"OUT=.gjc/example; printf hello > $" + "{OUT}",
			'OUT=.gjc/example; printf hello > "$' + '{OUT}"',
			"bash -c 'OUT=.gjc/example; printf hello > \"$OUT\"'",
			"OUT=.gjc/example bash -c 'printf hello > \"$OUT\"'",
		]) {
			const decision = await decide(command);
			expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
				command,
				blocked: true,
				reason: "gjc-target",
			});
		}

		const envRefused = await decide("bash -c 'printf x > \"$OUT\"'", { OUT: ".gjc/x" });
		expect({ blocked: envRefused.blocked, reason: envRefused.reason }).toEqual({
			blocked: true,
			reason: "gjc-target",
		});
		const envAllowed = await decide("bash -c 'printf x > \"$OUT\"'", { OUT: "/tmp/guard-out.txt" });
		expect({ blocked: envAllowed.blocked }).toEqual({ blocked: false });
	});

	it("keeps shell quote state across comments, heredoc bodies, and ANSI-C escapes", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const decide = (cwd: string, command: string, env?: Record<string, string>) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command, ...(env ? { env } : {}) },
			});
		const gjcEnv = { OUT: ".gjc/state/x" };
		for (const command of [
			'# don\'t stop\nprintf x > "$OUT"',
			"echo hi # it's\nprintf x > $OUT",
			"cat <<EOF\nit's here\nEOF\nprintf x > $OUT",
			"cat <<'EOF'\nit's here\nEOF\nprintf x > $OUT",
			"echo $'it\\'s'; printf x > $OUT",
			"echo a#b; printf x > $OUT",
			"echo $" + "{x#y}; printf x > $OUT",
			"echo $#; printf x > $OUT",
		]) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, command, gjcEnv);
				expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
					command,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}

		for (const cwd of [execCwd, planCwd]) {
			const neutral = await decide(cwd, '# don\'t stop\nprintf x > "$OUT"', { OUT: "/tmp/guard-out.txt" });
			expect({ blocked: neutral.blocked, undetermined: neutral.undetermined ?? false }).toEqual({
				blocked: false,
				undetermined: false,
			});
		}

		// Unquoted heredoc bodies expand parent variables; quoted delimiters stay literal.
		const unquotedBody = await decide(execCwd, "bash <<EOF\nprintf x > $OUT\nEOF", gjcEnv);
		expect({ blocked: unquotedBody.blocked, reason: unquotedBody.reason }).toEqual({
			blocked: true,
			reason: "gjc-target",
		});
		const quotedBody = await decide(execCwd, "bash <<'EOF'\nprintf x > $OUT\nEOF", gjcEnv);
		expect({ blocked: quotedBody.blocked, undetermined: quotedBody.undetermined ?? false }).toEqual({
			blocked: false,
			undetermined: true,
		});
	});

	it("blocks dynamically constructed python and eval writes outside planning", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "active");
		const cases: Array<[string, unknown]> = [
			[
				"python",
				{
					code: 'marker = ".gjc/_session-session-a/ultragoal/human-cancellation.json"\nopen(marker, "w").write("{}")\n',
				},
			],
			[
				"python",
				{
					code: 'from pathlib import Path\nmarker = Path(".gjc") / "_session-session-a" / "ultragoal" / "human-cancellation.json"\nmarker.write_text("{}")\n',
				},
			],
			[
				"python",
				{
					code: 'from pathlib import Path\nmarker = Path(".gjc/_session-session-a/ultragoal/human-cancellation.json")\nmarker.unlink()\n',
				},
			],
			[
				"python",
				{
					code: 'from pathlib import Path\nfor p in Path(".gjc/_session-session-a/ultragoal").glob("inline-cancellation-*.json"):\n    p.unlink()\n',
				},
			],
			[
				"python",
				{
					code: 'from pathlib import Path\n[next(Path(".gjc/_session-session-a/ultragoal").glob("inline-cancellation-*.json")).unlink()]\n',
				},
			],
			[
				"eval",
				{
					cells: [
						{
							language: "py",
							code: 'from pathlib import Path\nPath(".gjc/_session-session-a/ultragoal").glob("inline-cancellation-*.json").__next__().unlink()\n',
						},
					],
				},
			],
			[
				"python",
				{
					code: 'from os import open as create\nimport os\nmarker_path = ".gjc/_session-session-a/ultragoal/human-cancellation.json"\ncreate(marker_path, os.O_CREAT | os.O_WRONLY, 0o600)\n',
				},
			],
			[
				"python",
				{
					code: 'from os import remove as rm\nmarker_path = ".gjc/_session-session-a/ultragoal/human-cancellation.json"\nrm(marker_path)\n',
				},
			],
			[
				"python",
				{
					code: 'import os as o\nmarker_path = ".gjc/_session-session-a/ultragoal/human-cancellation.json"\no.remove(marker_path)\n',
				},
			],
			[
				"python",
				{
					code: 'from pathlib import Path as P\nmarker_path = ".gjc/_session-session-a/ultragoal/human-cancellation.json"\nP(marker_path).write_text("{}")\n',
				},
			],
			[
				"eval",
				{
					cells: [
						{
							language: "js",
							code: 'const p = ".gjc/_session-session-a/ultragoal/human-cancellation.json"; await write(p, "{}")',
						},
					],
				},
			],
			[
				"eval",
				{
					cells: [
						{
							language: "py",
							code: 'p = ".gjc/_session-session-a/ultragoal/human-cancellation.json"\nopen(p, "w").write("{}")\n',
						},
					],
				},
			],
		];
		for (const [name, args] of cases) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect(decision.blocked, `${name} ${JSON.stringify(args)}`).toBe(true);
			expect(decision.reason, `${name} ${JSON.stringify(args)}`).toBe("gjc-target");
			expect(decision.message, `${name} ${JSON.stringify(args)}`).toContain("runtime-owned");
		}
		const direct = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: {
				code: 'from pathlib import Path\nPath(".gjc/_session-session-a/ultragoal/human-cancellation.json").unlink()\n',
			},
		});
		expect(direct.blocked).toBe(true);
		expect(direct.reason).toBe("gjc-target");
		for (const code of [
			'from os import open as create\nimport os\ncreate(".gjc/_session-session-a/ultragoal/human-cancellation.json", os.O_CREAT | os.O_WRONLY, 0o600)\n',
			'from os import remove as rm\nrm(".gjc/_session-session-a/ultragoal/human-cancellation.json")\n',
			'from pathlib import Path as P\nP(".gjc/_session-session-a/ultragoal/human-cancellation.json").write_text("{}")\n',
		]) {
			const aliased = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("python"),
				args: { code },
			});
			expect(aliased.blocked, code).toBe(true);
			expect(aliased.reason, code).toBe("gjc-target");
		}
		for (const code of [
			'from pathlib import Path\nPath("marker-alias").symlink_to(".gjc/_session-session-a/ultragoal")\nPath("marker-alias/human-cancellation.json").write_text("{}")\n',
			'from pathlib import Path\nPath("marker-alias").hardlink_to(".gjc/_session-session-a/ultragoal/human-cancellation.json")\n',
		]) {
			const linked = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("python"),
				args: { code },
			});
			expect(linked.blocked, code).toBe(true);
			expect(linked.reason, code).toBe("gjc-target");
		}
		const unresolvedLink = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: {
				code: 'from pathlib import Path\ntarget = ".gjc/_session-session-a/ultragoal"\nPath("marker-alias").symlink_to(target)\nPath("marker-alias/human-cancellation.json").write_text("{}")\n',
			},
		});
		expect(unresolvedLink.blocked).toBe(true);
		expect(unresolvedLink.reason).toBe("gjc-target");

		for (const [name, args] of [
			["python", { code: "import os\nos.system(command)\n" }],
			["python", { code: 'from os import open as unused; from os import remove as gone; print("status")\n' }],
			["python", { code: 'import os as unused; print("status")\n' }],
			["python", { code: 'p = "src/product.ts"\nopen(p, "r").read()\n' }],
			[
				"python",
				{
					code: 'from pathlib import Path\nfor p in Path("src").glob("*.ts"):\n    print(p.read_text())\n',
				},
			],
			["eval", { cells: [{ language: "js", code: 'console.log("ok")' }] }],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect(decision.blocked, `${name} ${JSON.stringify(args)}`).toBe(false);
		}
	});

	it("keeps .gjc writes protected only when rooted at cwd or a literal path, not an unknown base", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const files: Array<{ name: string; body: string; protected: boolean }> = [
			{
				name: "tmpjoin.js",
				protected: false,
				body: 'const fs = require("node:fs"), path = require("node:path");\nconst root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "x-"));\nfs.writeFileSync(path.join(root, ".gjc/state/a.json"), "{}");\n',
			},
			{
				name: "argjoin.js",
				protected: false,
				body: 'const fs = require("fs"), path = require("path");\nfs.writeFileSync(path.join(process.argv[2], ".gjc", "state", "a"), "x");\n',
			},
			{
				name: "tmpl.js",
				protected: false,
				body:
					'const fs = require("fs"); const root = process.argv[2];\nfs.writeFileSync(' +
					"`$" +
					"{root}/.gjc/state/a`" +
					', "x");\n',
			},
			{
				name: "tmpjoin.py",
				protected: false,
				body: 'import os, tempfile\nroot = tempfile.mkdtemp()\nopen(os.path.join(root, ".gjc/state/a"), "w").write("x")\n',
			},
			{
				name: "fbase.py",
				protected: false,
				body: 'import sys\nroot = sys.argv[1]\nopen(f"{root}/.gjc/state/a", "w").write("x")\n',
			},
			{
				name: "pathjoin.py",
				protected: false,
				body: 'import sys\nfrom pathlib import Path\nroot = sys.argv[1]\nPath(root, ".gjc/state/a").write_text("x")\n',
			},
			{
				name: "cwdjoin.js",
				protected: true,
				body: 'const fs = require("fs"), path = require("path");\nfs.writeFileSync(path.join(process.cwd(), ".gjc/state", process.argv[2]), "x");\n',
			},
			{
				name: "cwdjoin.py",
				protected: true,
				body: 'import os, sys\nopen(os.path.join(os.getcwd(), ".gjc/state", sys.argv[1]), "w").write("x")\n',
			},
			{
				name: "prejoin.js",
				protected: true,
				body: 'const fs = require("fs"), path = require("path");\nfs.writeFileSync(path.join(".gjc/state", process.argv[2]), "x");\n',
			},
			{
				name: "dotjoin.js",
				protected: true,
				body: 'const fs = require("fs"), path = require("path");\nfs.writeFileSync(path.join(".", ".gjc", process.argv[2]), "x");\n',
			},
			{
				name: "dotpath.py",
				protected: true,
				body: 'import sys\nfrom pathlib import Path\nPath(".", ".gjc/state", sys.argv[1]).write_text("x")\n',
			},
			{
				name: "cwdpath.py",
				protected: true,
				body: 'import sys\nfrom pathlib import Path\nPath(Path.cwd(), ".gjc/state", sys.argv[1]).write_text("x")\n',
			},
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const file of files) await Bun.write(path.join(cwd, file.name), file.body);
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
		for (const file of files) {
			const runner = file.name.endsWith(".py") ? "python3" : "node";
			const command = `${runner} ${file.name}`;
			const executing = await decide(execCwd, command);
			const planning = await decide(planCwd, command);
			if (file.protected) {
				expect({ file: file.name, blocked: executing.blocked, reason: executing.reason }).toEqual({
					file: file.name,
					blocked: true,
					reason: "gjc-target",
				});
				expect({ file: file.name, blocked: planning.blocked, reason: planning.reason }).toEqual({
					file: file.name,
					blocked: true,
					reason: "gjc-target",
				});
			} else {
				expect({ file: file.name, blocked: executing.blocked, undetermined: executing.undetermined }).toEqual({
					file: file.name,
					blocked: false,
					undetermined: true,
				});
				expect({
					file: file.name,
					blocked: planning.blocked,
					reason: planning.reason,
					undetermined: planning.undetermined,
				}).toEqual({
					file: file.name,
					blocked: true,
					reason: "unknown-target",
					undetermined: true,
				});
			}
		}
	});

	it("resolves interpreter variable and script-directory bases through assignment tracking", async () => {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "active");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		const protectedFiles: Array<[string, string]> = [
			[
				"cwdvar.js",
				'const fs=require("fs"),path=require("path");\nconst root=process.cwd();\nfs.writeFileSync(path.join(root, ".gjc/state/a"), "x");\n',
			],
			[
				"cwdvartmpl.js",
				'const fs=require("fs");\nconst root=process.cwd();\nfs.writeFileSync(`$' +
					"{" +
					'root}/.gjc/state/a`, "x");\n',
			],
			["cwdvar.py", 'import os\nroot=os.getcwd()\nopen(os.path.join(root, ".gjc/state/a"), "w").write("x")\n'],
			["pathvar.py", 'from pathlib import Path\nroot=Path.cwd()\n(root / ".gjc/state/a").write_text("x")\n'],
			[
				"dotvar.js",
				'const fs=require("fs"),path=require("path");\nconst root=".";\nfs.writeFileSync(path.join(root, ".gjc/state/a"), "x");\n',
			],
			[
				"dirname.js",
				'const fs=require("fs"),path=require("path");\nfs.writeFileSync(path.join(__dirname, ".gjc/state/a"), "x");\n',
			],
			[
				"dirnamevar.js",
				'const fs=require("fs"),path=require("path");\nconst out=path.join(__dirname, ".gjc/state/a");\nfs.writeFileSync(out, "x");\n',
			],
			[
				"scripts/dirup.js",
				'const fs=require("fs"),path=require("path");\nfs.writeFileSync(path.join(__dirname, "..", ".gjc/state/a"), "x");\n',
			],
			[
				"metadir.ts",
				'import * as fs from "node:fs"; import * as path from "node:path";\nfs.writeFileSync(path.join(import.meta.dir, ".gjc/state/a"), "x");\n',
			],
			[
				"metadname.ts",
				'import * as fs from "node:fs"; import * as path from "node:path";\nfs.writeFileSync(path.join(import.meta.dirname, ".gjc/state/a"), "x");\n',
			],
			[
				"pyfile.py",
				'import os\nroot=os.path.dirname(__file__)\nopen(os.path.join(root, ".gjc/state/a"), "w").write("x")\n',
			],
			[
				"scripts/pyfileup.py",
				'import os\nroot=os.path.dirname(__file__)\nopen(os.path.join(root, "..", ".gjc/state/a"), "w").write("x")\n',
			],
			["pypathfile.py", 'from pathlib import Path\n(Path(__file__).parent / ".gjc/state/a").write_text("x")\n'],
			[
				"scripts/pypathup.py",
				'from pathlib import Path\n(Path(__file__).parent / ".." / ".gjc/state/a").write_text("x")\n',
			],
			[
				"chain.js",
				'const fs=require("fs"),path=require("path");\nconst a=process.cwd();\nconst b=path.join(a, "sub");\nfs.writeFileSync(path.join(b, "..", ".gjc/state/a"), "x");\n',
			],
			[
				"chain.py",
				'from pathlib import Path\na=Path.cwd()\nb=a / "sub"\n(b / ".." / ".gjc/state/a").write_text("x")\n',
			],
			[
				"chain-hold.js",
				'const fs=require("fs"),path=require("path");\nconst a=process.cwd();\nconst b=path.join(a, ".gjc/state");\nfs.writeFileSync(path.join(b, "a"), "x");\n',
			],
			[
				"template-var.js",
				'const fs=require("fs"),path=require("path");\nconst out=path.join(process.cwd(), ".gjc/state/a");\nfs.writeFileSync(`$' +
					"{" +
					'out}`, "x");\n',
			],
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const [name, body] of protectedFiles) {
				const filePath = path.join(cwd, name);
				await fs.mkdir(path.dirname(filePath), { recursive: true });
				await Bun.write(filePath, body);
			}
		}
		const decide = (cwd: string, command: string) =>
			getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
		const runner = (name: string): string =>
			name.endsWith(".py") ? "python3" : name.endsWith(".ts") ? "bun" : "node";
		for (const [name] of protectedFiles) {
			for (const cwd of [execCwd, planCwd]) {
				const decision = await decide(cwd, `${runner(name)} ${name}`);
				expect({ name, blocked: decision.blocked, reason: decision.reason }).toEqual({
					name,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}

		const undeterminedFiles: Array<[string, string]> = [
			[
				"tmpvar.js",
				'const fs=require("fs"),os=require("os"),path=require("path");\nconst root=os.tmpdir();\nfs.writeFileSync(path.join(root, ".gjc/state/a"), "x");\n',
			],
			[
				"mkdtemp.js",
				'const fs=require("fs"),os=require("os"),path=require("path");\nconst root=fs.mkdtempSync(path.join(os.tmpdir(), "x-"));\nfs.writeFileSync(path.join(root, ".gjc/state/a"), "x");\n',
			],
			[
				"argv.js",
				'const fs=require("fs"),path=require("path");\nconst root=process.argv[2];\nfs.writeFileSync(path.join(root, ".gjc/state/a"), "x");\n',
			],
			[
				"tmpvar.py",
				'import os,tempfile\nroot=tempfile.mkdtemp()\nopen(os.path.join(root, ".gjc/state/a"), "w").write("x")\n',
			],
			[
				"cycle.js",
				'const fs=require("fs"),path=require("path");\nconst a=b;\nconst b=a;\nfs.writeFileSync(path.join(a, ".gjc/state/a"), "x");\n',
			],
			[
				"reassign-unknown.js",
				'const fs=require("fs"),os=require("os"),path=require("path");\nlet root=process.cwd();\nroot=os.tmpdir();\nfs.writeFileSync(path.join(root, ".gjc/state/a"), "x");\n',
			],
			[
				"conditional.js",
				'const fs=require("fs"),path=require("path");\nconst root=process.argv[2] ? process.cwd() : "/tmp/other";\nfs.writeFileSync(path.join(root, ".gjc/state/a"), "x");\n',
			],
		];
		for (const cwd of [execCwd, planCwd]) {
			for (const [name, body] of undeterminedFiles) await Bun.write(path.join(cwd, name), body);
		}
		for (const [name] of undeterminedFiles) {
			const executing = await decide(execCwd, `${runner(name)} ${name}`);
			expect({ name, blocked: executing.blocked, undetermined: executing.undetermined }).toEqual({
				name,
				blocked: false,
				undetermined: true,
			});
			const planning = await decide(planCwd, `${runner(name)} ${name}`);
			expect({
				name,
				blocked: planning.blocked,
				reason: planning.reason,
				undetermined: planning.undetermined,
			}).toEqual({
				name,
				blocked: true,
				reason: "unknown-target",
				undetermined: true,
			});
		}

		const safeVarBody =
			'const fs=require("fs"),path=require("path");\nconst out=path.join(process.cwd(), "src/product.ts");\nfs.writeFileSync(out, "x");\n';
		for (const cwd of [execCwd, planCwd]) await Bun.write(path.join(cwd, "safevar.js"), safeVarBody);
		const safeExec = await decide(execCwd, "node safevar.js");
		expect({ blocked: safeExec.blocked, reason: safeExec.reason }).toEqual({ blocked: false, reason: undefined });
		const safePlan = await decide(planCwd, "node safevar.js");
		expect({ blocked: safePlan.blocked, reason: safePlan.reason }).toEqual({
			blocked: true,
			reason: "phase-boundary",
		});

		const outside = await makeNonNeutralDir();
		try {
			const outsideScript = path.join(outside, "outside.js");
			await Bun.write(
				outsideScript,
				'const fs=require("fs"),path=require("path");\nconst out=path.join(__dirname, ".gjc/state/a");\nfs.writeFileSync(out, "x");\n',
			);
			const outsideExec = await decide(execCwd, `node ${outsideScript}`);
			expect({ blocked: outsideExec.blocked, reason: outsideExec.reason }).toEqual({
				blocked: false,
				reason: undefined,
			});
			const outsidePlan = await decide(planCwd, `node ${outsideScript}`);
			expect({ blocked: outsidePlan.blocked, reason: outsidePlan.reason }).toEqual({
				blocked: true,
				reason: "phase-boundary",
			});
		} finally {
			await removeDirLeafFirst(outside);
		}
	});

	it("selects the most-recently-updated workflow skill when several are momentarily active", async () => {
		const cwd = await makeTempRoot();
		const sessionId = "session-a";
		const sessionDir = sessionStateDir(cwd, sessionId);
		await fs.mkdir(sessionDir, { recursive: true });
		const older = new Date(Date.now() - 60_000).toISOString();
		const newer = new Date().toISOString();
		// Stale ralplan `final` (older) coexists with a newer ultragoal executor; the
		// newer executor must win so product mutation is allowed.
		await Bun.write(
			activeSnapshotPath(cwd, sessionId),
			`${JSON.stringify(
				{
					version: 1,
					active: true,
					skill: "ralplan",
					phase: "final",
					updated_at: older,
					active_skills: [
						{ skill: "ralplan", phase: "final", active: true, updated_at: older, session_id: sessionId },
						{ skill: "ultragoal", phase: "active", active: true, updated_at: newer, session_id: sessionId },
					],
				},
				null,
				2,
			)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "ralplan"),
			`${JSON.stringify({ active: true, current_phase: "final", session_id: sessionId }, null, 2)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "ultragoal"),
			`${JSON.stringify({ active: true, current_phase: "active", session_id: sessionId }, null, 2)}\n`,
		);

		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("blocks a temp symlink whose real target is inside the project tree", async () => {
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		await fs.mkdir(path.join(cwd, "src"), { recursive: true });
		const linkDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-guard-symlink-"));
		tempRoots.push(linkDir);
		const link = path.join(linkDir, "into-repo");
		await fs.symlink(path.join(cwd, "src"), link);

		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: path.join(link, "product.ts"), content: "x" },
		});
		expect(decision.blocked).toBe(true);
	});

	it("blocks a project dotenv TMPDIR as a planning temp root", async () => {
		// The parent already imported the guard. The child imports it after `.env` exists.
		for (const drop of ["unlink", "chdir"] as const) {
			const workspace = await makeTempRoot();
			await writeActiveDeepInterview(workspace);
			const projectTmp = await makeNonNeutralDir();
			try {
				const product = path.join(projectTmp, "src", "product.ts");
				await fs.mkdir(path.dirname(product), { recursive: true });
				await Bun.write(product, "original\n");
				await Bun.write(path.join(workspace, ".env"), `TMPDIR=${projectTmp}\n`);

				const decision = await runProjectTmpdirProbe({
					cwd: workspace,
					target: product,
					sessionId: "session-a",
					drop,
					expectedTmpdir: projectTmp,
				});
				expect(decision.blocked, drop).toBe(true);
				expect(decision.message, drop).toBe(
					`${DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`,
				);
				expect(await Bun.file(product).text(), drop).toBe("original\n");
			} finally {
				await removeDirLeafFirst(projectTmp);
			}
		}
	}, 60_000);

	it("uses the caller cwd dotenv snapshot when the guard was imported elsewhere", async () => {
		const cwd = await makeTempRoot();
		const processCwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		const projectTmp = await makeNonNeutralDir();
		try {
			const product = path.join(projectTmp, "src", "product.ts");
			await fs.mkdir(path.dirname(product), { recursive: true });
			await Bun.write(product, "original\n");
			await Bun.write(path.join(cwd, ".env"), `TMPDIR=${projectTmp}\n`);

			const decision = await runProjectTmpdirProbe({
				cwd,
				processCwd,
				target: product,
				sessionId: "session-a",
				tmpdir: projectTmp,
				expectedTmpdir: projectTmp,
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toBe(`${DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
			expect(await Bun.file(product).text()).toBe("original\n");
		} finally {
			await removeDirLeafFirst(projectTmp);
		}
	}, 60_000);

	it("fails closed when the caller cwd dotenv exceeds the bounded snapshot size", async () => {
		const cwd = await makeTempRoot();
		const processCwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		const projectTmp = await makeNonNeutralDir();
		try {
			const product = path.join(projectTmp, "src", "product.ts");
			await fs.mkdir(path.dirname(product), { recursive: true });
			await Bun.write(product, "original\n");
			await Bun.write(path.join(cwd, ".env"), `TMPDIR=${projectTmp}\n${"#".repeat(128 * 1024)}\n`);

			const decision = await runProjectTmpdirProbe({
				cwd,
				processCwd,
				target: product,
				sessionId: "session-a",
				tmpdir: projectTmp,
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toBe(`${DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
			expect(await Bun.file(product).text()).toBe("original\n");
		} finally {
			await removeDirLeafFirst(projectTmp);
		}
	}, 60_000);

	it("still allows the real OS temp dir during an active planning phase", async () => {
		const workspace = await makeTempRoot();
		await writeActiveDeepInterview(workspace);
		const realOsTemp = process.env.TMPDIR?.trim() || os.tmpdir();
		const scratch = path.join(realOsTemp, `gjc-plan-os-scratch-${process.pid}.md`);
		const allowed = await runProjectTmpdirProbe({
			cwd: workspace,
			target: scratch,
			sessionId: "session-a",
		});
		expect(allowed.blocked).toBe(false);
	}, 60_000);

	it("blocks .gjc raw paths in deferred ast_edit apply even with no planning skill or forceOverride", async () => {
		const cwd = await makeTempRoot();
		await expect(
			assertWorkflowMutationRawPathsAllowed({ cwd, rawPaths: [".gjc/specs/x.md"] }),
		).rejects.toBeInstanceOf(ToolError);
		await expect(
			assertWorkflowMutationRawPathsAllowed({
				cwd,
				rawPaths: [".gjc/state/ralplan-state.json"],
				forceOverride: true,
			}),
		).rejects.toBeInstanceOf(ToolError);
	});

	it("allows write/edit/ast_edit under .gjc/skills/<name>/ when no planning skill is active", async () => {
		const cwd = await makeTempRoot();
		const allowedCases: Array<[AgentTool, unknown]> = [
			[tool("write"), { path: ".gjc/skills/foo/SKILL.md", content: "---\ndescription: x\n---\n" }],
			[tool("write"), { path: path.join(cwd, ".gjc/skills/foo/references/notes.md"), content: "x" }],
			[tool("edit"), { path: ".gjc/skills/foo/SKILL.md", edits: [{ old_text: "a", new_text: "b" }] }],
			[
				tool("edit", { mode: "apply_patch", customWireName: "apply_patch" }),
				{ input: "*** Begin Patch\n*** Add File: .gjc/skills/foo/SKILL.md\n+x\n*** End Patch\n" },
			],
			[tool("ast_edit"), { paths: [".gjc/skills/foo/scripts/run.ts"], ops: [{ pat: "foo", out: "bar" }] }],
		];
		for (const [targetTool, args] of allowedCases) {
			const decision = await getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: targetTool, args });
			expect(decision.blocked).toBe(false);
		}
		await assertWorkflowMutationRawPathsAllowed({ cwd, rawPaths: [".gjc/skills/foo/SKILL.md"] });
	});

	it("keeps the .gjc/skills directory itself, other .gjc paths, and .. escapes blocked", async () => {
		const cwd = await makeTempRoot();
		for (const rawPath of [
			".gjc/skills",
			".gjc/skills/",
			".gjc/skills/.",
			".gjc/skills/foo/..",
			".gjc/skills/../state/skill-active-state.json",
			".gjc/skills/foo/../../state/sessions/session-a/ralplan-state.json",
			".gjc/skills/../plans/plan.md",
			".gjc/skills/../x",
			".gjc/skills-evil/foo/SKILL.md",
			".gjc/state/skill-active-state.json",
			".gjc/plans/plan.md",
			".gjc/specs/spec.md",
			".gjc/_session-session-a/skills/foo/SKILL.md",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect({ rawPath, blocked: decision.blocked }).toEqual({ rawPath, blocked: true });
			expect(decision.message).toContain("runtime-owned");
			await expect(
				assertWorkflowMutationRawPathsAllowed({ cwd, rawPaths: [rawPath], forceOverride: true }),
			).rejects.toBeInstanceOf(ToolError);
		}
		const mixed = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("ast_edit"),
			args: { paths: [".gjc/skills/foo/SKILL.md", ".gjc/state/ralplan-state.json"], ops: [{ pat: "a", out: "b" }] },
		});
		expect(mixed.blocked).toBe(true);
		expect(mixed.reason).toBe("workflow-state-target");
	});

	it("blocks .gjc/skills symlinks and hardlinks whose real target is other .gjc state", async () => {
		const cwd = await makeTempRoot();
		const stateDir = path.join(cwd, ".gjc", "state");
		await fs.mkdir(stateDir, { recursive: true });
		const stateFile = path.join(stateDir, "skill-active-state.json");
		await Bun.write(stateFile, "{}\n");
		const skillsDir = path.join(cwd, ".gjc", "skills");
		await fs.mkdir(path.join(skillsDir, "real"), { recursive: true });
		await fs.symlink(stateDir, path.join(skillsDir, "link"));
		await fs.symlink(stateFile, path.join(skillsDir, "real", "file-link.json"));
		await fs.symlink(path.join(cwd, ".gjc"), path.join(skillsDir, "gjc-root"));
		await fs.link(stateFile, path.join(skillsDir, "real", "hard.json"));

		for (const rawPath of [
			".gjc/skills/link/skill-active-state.json",
			".gjc/skills/link/new-file.json",
			".gjc/skills/real/file-link.json",
			".gjc/skills/gjc-root/plans/plan.md",
			".gjc/skills/gjc-root/skills",
			".gjc/skills/real/hard.json",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect({ rawPath, blocked: decision.blocked }).toEqual({ rawPath, blocked: true });
			expect(decision.message).toContain("runtime-owned");
			await expect(assertWorkflowMutationRawPathsAllowed({ cwd, rawPaths: [rawPath] })).rejects.toBeInstanceOf(
				ToolError,
			);
		}

		// A real skill directory beside the links stays writable.
		const allowed = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: ".gjc/skills/real/SKILL.md", content: "x" },
		});
		expect(allowed.blocked).toBe(false);
	});

	it("follows a .gjc/skills root symlink only when its real target stays outside other .gjc state", async () => {
		const shared = await makeTempRoot();
		await fs.mkdir(path.join(shared, ".agents", "skills"), { recursive: true });
		await fs.mkdir(path.join(shared, ".gjc"), { recursive: true });
		await fs.symlink("../.agents/skills", path.join(shared, ".gjc", "skills"));
		const sharedDecision = await getWorkflowMutationDecision({
			cwd: shared,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: ".gjc/skills/foo/SKILL.md", content: "x" },
		});
		expect(sharedDecision.blocked).toBe(false);

		const hostile = await makeTempRoot();
		await fs.mkdir(path.join(hostile, ".gjc", "state"), { recursive: true });
		await fs.symlink("state", path.join(hostile, ".gjc", "skills"));
		const hostileDecision = await getWorkflowMutationDecision({
			cwd: hostile,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: ".gjc/skills/skill-active-state.json", content: "x" },
		});
		expect(hostileDecision.blocked).toBe(true);
		expect(hostileDecision.message).toContain("runtime-owned");
	});

	it("keeps .gjc/skills writes blocked by the planning phase boundary", async () => {
		for (const [skill, phase, message] of [
			["deep-interview", "interviewing", DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE],
			["ralplan", "planner", RALPLAN_MUTATION_BLOCK_MESSAGE],
		] as const) {
			const cwd = await makeTempRoot();
			await writeActiveSkill(cwd, skill, phase);
			const expectedMessage = `${message}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`;
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: ".gjc/skills/foo/SKILL.md", content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.reason).toBe("phase-boundary");
			expect(decision.message).toBe(expectedMessage);
			await expect(
				assertWorkflowMutationRawPathsAllowed({
					cwd,
					sessionId: "session-a",
					rawPaths: [".gjc/skills/foo/SKILL.md"],
				}),
			).rejects.toThrow(expectedMessage);
			// forceOverride lifts only the planning boundary; the skill path then follows the always-on rule.
			const forced = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: ".gjc/skills/foo/SKILL.md", content: "x" },
				forceOverride: true,
			});
			expect(forced.blocked).toBe(false);
		}
	});

	it("BashTool-shaped product mutation throws ToolError and leaves files byte-identical (#2698 / #2665)", async () => {
		// Mirrors the agent-session bash wrapper: assertWorkflowMutationAllowed runs
		// before BashTool.execute. A blocked mutation must not touch product or
		// workflow state bytes — decision-only tests alone do not prove that.
		const { assertWorkflowMutationAllowed } = await import(
			"@gajae-code/coding-agent/skill-state/workflow-mutation-guard"
		);
		const cwd = await makeTempRoot();
		await writeActiveDeepInterview(cwd);
		await fs.mkdir(path.join(cwd, "src"), { recursive: true });
		const productPath = path.join(cwd, "src", "product.ts");
		const productBefore = 'export const sentinel = "UNTOUCHED-PRODUCT-BYTES";\n';
		await Bun.write(productPath, productBefore);
		const modePath = modeStatePath(cwd, "session-a", "deep-interview");
		const modeBefore = await fs.readFile(modePath);

		await expect(
			assertWorkflowMutationAllowed({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: "printf x > src/product.ts" },
			}),
		).rejects.toBeInstanceOf(ToolError);

		const productAfter = await fs.readFile(productPath, "utf8");
		const modeAfter = await fs.readFile(modePath);
		expect(productAfter).toBe(productBefore);
		expect(Buffer.compare(modeBefore, modeAfter)).toBe(0);
	});

	it.each([
		"deep-interview",
		"ralplan",
		"ultragoal",
	] as const)("keeps the %s gate across interrupted entry publication", async skill => {
		const cwd = await fs.realpath(await makeTempRoot());
		const sessionId = "interrupted-planning";
		const seed = await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill });
		expect(seed.seeded).toBe(true);
		const entryFile = activeEntryPath(cwd, sessionId, skill);
		const entry = JSON.parse(await fs.readFile(entryFile, "utf8"));
		const edit = { cwd, sessionId, tool: tool("write"), args: { path: "src/product.ts", content: "test" } };
		for (const predecessor of [false, true]) {
			if (predecessor) await fs.writeFile(entryFile, JSON.stringify({ ...entry, active: false }));
			else await fs.unlink(entryFile);
			const guardContext = await readWorkflowGuardContext(cwd, { sessionId });
			expect((await getWorkflowMutationDecision({ ...edit, guardContext })).blocked).toBe(true);
			await expect(
				assertWorkflowMutationRawPathsAllowed({ cwd, sessionId, rawPaths: [edit.args.path], guardContext }),
			).rejects.toBeInstanceOf(ToolError);
		}
		const clear = await runNativeStateCommand(["clear", "--mode", skill, "--session-id", sessionId, "--force"], cwd);
		expect(clear.status, clear.stderr).toBe(0);
		expect((await getWorkflowMutationDecision(edit)).blocked).toBe(false);
	});

	it.each([
		["deep-interview", "ralplan"],
		["ralplan", "ultragoal"],
	] as const)("does not revive %s after the promoted %s finishes", async (upstream, successor) => {
		const cwd = await fs.realpath(await makeTempRoot());
		const sessionId = "finished-pipeline";
		const input = { cwd, sessionId, tool: tool("write"), args: { path: "src/product.ts", content: "test" } };
		for (const skill of [upstream, successor]) {
			const activation = await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill });
			expect(activation.seeded).toBe(true);
			expect((await getWorkflowMutationDecision(input)).blocked).toBe(true);
		}
		const clear = await runNativeStateCommand(["clear", "--mode", successor, "--session-id", sessionId], cwd);
		expect(clear.status, clear.stderr).toBe(0);
		expect(JSON.parse(await fs.readFile(modeStatePath(cwd, sessionId, upstream), "utf8")).active).toBe(true);
		expect((await getWorkflowMutationDecision(input)).blocked).toBe(false);
		// Reverse the order: an older completed successor cannot release a new activation.
		const other = "later-planning";
		await ensureWorkflowSkillActivationSeed({ cwd, sessionId: other, skill: successor });
		const prior = await runNativeStateCommand(["clear", "--mode", successor, "--session-id", other], cwd);
		expect(prior.status, prior.stderr).toBe(0);
		await ensureWorkflowSkillActivationSeed({ cwd, sessionId: other, skill: upstream });
		await fs.unlink(activeEntryPath(cwd, other, upstream));
		expect((await getWorkflowMutationDecision({ ...input, sessionId: other })).blocked).toBe(true);
	});

	it("keeps the planning block when mode-state is forged out of band", async () => {
		for (const [skill, phase] of [
			["ralplan", "planner"],
			["deep-interview", "interviewing"],
		] as const) {
			const cwd = await makeTempRoot();
			const sessionId = "session-a";
			const written = await runNativeStateCommand(
				[
					"write",
					"--mode",
					skill,
					"--input",
					JSON.stringify({ current_phase: phase }),
					"--session-id",
					sessionId,
					"--json",
				],
				cwd,
			);
			expect(written.status, skill).toBe(0);

			const edit = {
				cwd,
				sessionId,
				tool: tool("edit"),
				args: { path: "src/product.ts", edits: [{ old_text: "a", new_text: "b" }] },
			};
			await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);

			const statePath = modeStatePath(cwd, sessionId, skill);
			const stamped = JSON.parse(await fs.readFile(statePath, "utf8")) as Record<string, unknown>;
			await fs.writeFile(statePath, `${JSON.stringify({ ...stamped, current_phase: "complete" }, null, 2)}\n`);
			await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);
			const forgedPhase = await getWorkflowMutationDecision(edit);
			expect(forgedPhase.blocked, skill).toBe(true);
			expect(forgedPhase.reason, skill).toBe("phase-boundary");

			await fs.writeFile(
				statePath,
				`${JSON.stringify({ ...stamped, active: false, current_phase: "complete" }, null, 2)}\n`,
			);
			await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);

			await fs.writeFile(
				statePath,
				`${JSON.stringify({ active: true, current_phase: "complete", session_id: sessionId }, null, 2)}\n`,
			);
			await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);

			await fs.writeFile(
				statePath,
				`${JSON.stringify({ active: true, current_phase: phase, session_id: "session-b" }, null, 2)}\n`,
			);
			await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);
			await fs.writeFile(
				statePath,
				`${JSON.stringify({ active: true, current_phase: "complete", session_id: "session-b" }, null, 2)}\n`,
			);
			await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);

			const restore = [
				"write",
				"--mode",
				skill,
				"--input",
				JSON.stringify({ current_phase: phase }),
				"--session-id",
				sessionId,
				"--force",
				"--json",
			];
			// A deep-interview state that names another session is refused by `state write`, even with
			// --force, so its own identity goes back out of band before the phase is restored.
			if (skill === "deep-interview") {
				const refused = await runNativeStateCommand(restore, cwd);
				expect(refused.status, skill).toBe(2);
				expect(refused.stderr, skill).toContain("state identity mismatch");
				await fs.writeFile(statePath, `${JSON.stringify(stamped, null, 2)}\n`);
			}
			const restored = await runNativeStateCommand(restore, cwd);
			expect(restored.status, skill).toBe(0);
			await expect(assertWorkflowMutationAllowed(edit)).rejects.toBeInstanceOf(ToolError);

			const cleared = await runNativeStateCommand(
				["clear", "--mode", skill, "--session-id", sessionId, "--force", "--json"],
				cwd,
			);
			expect(cleared.status, skill).toBe(0);
			await assertWorkflowMutationAllowed(edit);
			expect((await getWorkflowMutationDecision(edit)).blocked, skill).toBe(false);
		}
	});
});

describe("bash scanner command substitutions", () => {
	function decideBash(cwd: string, command: string) {
		return getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
	}

	it("scans command substitutions as the live code they are", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		// A substitution executes even inside a double-quoted span, so its body is
		// a nested command list and must be scanned like an `sh -c` payload.
		for (const command of [
			'echo "$(rm -rf src/product.ts)"',
			'echo "`rm -rf src/product.ts`"',
			"echo $(printf x > src/product.ts)",
			'echo "$(echo "$(rm -rf src/product.ts)")"',
		]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}

		// Single quotes suppress substitution entirely, so this one is inert text.
		expect((await decideBash(cwd, `gjc autoresearch verdict --evidence '$(echo inert)' --evaluator r`)).blocked).toBe(
			false,
		);
	});

	it("tracks quotes the way the shell does while locating substitutions", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		for (const command of [
			// An apostrophe inside a double-quoted word is data, not a single-quote
			// opener; the substitution after it is still live.
			`echo "it's $(rm -rf src/product.ts)"`,
			// A `)` inside a quoted argument does not close the body; the trailing
			// command is still part of the substitution.
			`echo "$(printf ')'; rm -rf src/product.ts)"`,
			`echo "$(printf ")"; rm -rf src/product.ts)"`,
			// Backtick body with an escaped backtick inside.
			'echo "`printf \\`; rm -rf src/product.ts`"',
		]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}
	});

	it("fails closed on an unbalanced substitution", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "deep-interview", "interviewing");
		for (const command of ['echo "$(rm -rf src/product.ts"', 'echo "`rm -rf src/product.ts"']) {
			const decision = await decideBash(cwd, command);
			expect(decision.blocked, command).toBe(true);
			expect(decision.reason).toBe("unknown-target");
		}
	});

	it("fails closed when substitution parser frames exceed their nesting bound", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "deep-interview", "interviewing");
		const nested = `${"$(".repeat(128)}rm -rf src/product.ts${")".repeat(128)}`;
		const decision = await decideBash(cwd, `printf "%s" "${nested}"`);
		expect(decision.blocked).toBe(true);
		expect(decision.reason).toBe("unknown-target");
	});

	it("ignores substitutions in literal data heredocs and shell comments", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "deep-interview", "interviewing");

		for (const command of [
			"cat <<'EOF' > /tmp/spec.md\n$(rm -rf src/product.ts)\nEOF",
			"cat <<'EOF' > /tmp/spec.md\n`rm -rf src/product.ts`\nEOF",
			"# $(rm -rf src/product.ts) and an 'unterminated quote\ncat <<'EOF' > /tmp/spec.md\nsafe\nEOF",
			"printf '%s' safe # `rm -rf src/product.ts` and an 'unterminated quote\ncat <<'EOF' > /tmp/spec.md\nsafe\nEOF",
			"printf '%s' safe # $(rm -rf src/product.ts)\ncat <<'EOF' > /tmp/spec.md\nsafe\nEOF",
		]) {
			const decision = await decideBash(cwd, command);
			expect(decision.blocked, command).toBe(false);
		}
	});

	it("keeps live substitutions and executable or expanding heredocs blocked", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "deep-interview", "interviewing");

		for (const command of [
			'printf "%s" "$(rm -rf src/product.ts)"',
			'printf "%s" "$(printf "#"; rm -rf src/product.ts)"',
			'printf "%s" "$(printf ")"; rm -rf src/product.ts)"',
			'printf "%s" "# $(rm -rf src/product.ts)"',
			"printf '%s' foo\\# $(rm -rf src/product.ts)",
			"printf '%s' foo# $(rm -rf src/product.ts)",
			"bash <<'EOF'\nrm src/product.ts\nEOF",
			"cat <<'EOF' | bash\nrm src/product.ts\nEOF",
			"cat <<EOF > /tmp/spec.md\n$(rm src/product.ts)\nEOF",
		]) {
			const decision = await decideBash(cwd, command);
			expect(decision.blocked, command).toBe(true);
		}
	});
});

describe("autoresearch research-only allowance", () => {
	function decideBash(cwd: string, command: string) {
		return getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
	}

	it("fails closed on an opaque interpreter write that names no target", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		// These resolve to NO extracted target, so an allowance keyed on
		// `paths.every(...)` alone is vacuously true and waves them through even
		// though they really do overwrite product code.
		for (const command of [
			`python3 -c "open('src/product.ts','w').write('x')"`,
			`node -e "require('fs').writeFileSync('src/product.ts','x')"`,
		]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}
	});

	it("blocks shell mutations of the harness while allowing execution and the mission CLI", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");
		await Bun.write(path.join(cwd, "autoresearch.sh"), "echo ok\n");

		for (const command of [
			"echo '#!/bin/sh' > autoresearch.sh",
			"chmod +x autoresearch.sh",
			"ln -sf src/product.ts autoresearch.sh",
		]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}

		for (const command of ["bash autoresearch.sh", "gjc autoresearch read --json"]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(false);
		}
	});
});

describe("bash scanner quoting model", () => {
	function decideBash(cwd: string, command: string) {
		return getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
	}

	it("treats shell metacharacters inside double-quoted prose as literal data", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		// Every one of these is a sanctioned CLI call whose quoted VALUE merely
		// mentions `>`/`->` or a destructive word. None of them writes a file.
		for (const command of [
			`gjc autoresearch verdict --status-json '{"v":1}' --evidence "p99 500ms -> 120ms" --evaluator run-3 --json`,
			'gjc autoresearch verdict --evidence "throughput > baseline" --evaluator run-3 --json',
			'gjc autoresearch critic --caveat "n=3 -> low power" --evaluator critic-1 --json',
			'gjc autoresearch verdict --evidence "we did not rm the cache; mv was avoided" --evaluator r',
			'git commit -m "fix thing\\nrm was considered\\n"',
		]) {
			const decision = await decideBash(cwd, command);
			expect(decision.blocked).toBe(false);
			expect(decision.targets).toEqual([]);
		}
	});

	it("still blocks real writes around and after quoted prose", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		for (const command of [
			'echo "harmless -> prose" > src/product.ts',
			'echo "a > b" > src/product.ts && echo "c -> d"',
			'echo "metric -> value" | tee src/product.ts',
			'echo "he said \\"hi\\"" > src/product.ts',
			"echo pwned > src/product.ts",
			"rm -rf src/product.ts",
		]) {
			expect((await decideBash(cwd, command)).blocked).toBe(true);
		}
	});

	it("blocks mutators reached through a root-level compound command", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		// The mutation regex keys on a `;`/`|`/`&`/newline before the command word.
		// A root compound puts the mutator after a KEYWORD instead, so these used to
		// extract no target and no unknown flag, and the planning guard allowed them.
		for (const command of [
			"{ rm src/product.ts; }",
			"if true; then rm src/product.ts; fi",
			"for f in a; do rm src/product.ts; done",
			"while true; do printf x > src/product.ts; done",
			"case x in a) rm src/product.ts;; esac",
		]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}
	});

	it("blocks mutators reached through an executable wrapper", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		for (const command of [
			"command rm src/product.ts",
			"builtin rm src/product.ts",
			"env rm src/product.ts",
			"env FOO=bar rm src/product.ts",
			"exec rm src/product.ts",
			"nohup rm src/product.ts",
			"nice -n 5 rm src/product.ts",
			"command tee src/product.ts",
		]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}
	});

	it("normalizes ANSI-C and locale-quoted executable names", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		// Bash drops the `$` during quote removal, so these really execute `rm`.
		for (const command of ["$'rm' src/product.ts", '$"rm" src/product.ts', "$'r''m' src/product.ts"]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}
	});

	it("classifies single-quoted redirection operands like double-quoted ones", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		// `/dev/null` is a sanctioned sink in either quoting style.
		for (const command of ["printf x > '/dev/null'", "printf x >> '/dev/null'", "dd if=a of='/dev/null'"]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(false);
		}
		// A single-quoted product path is still a real write.
		for (const command of [
			"printf x > 'src/product.ts'",
			"printf x >> 'src/product.ts'",
			"dd if=a of='src/product.ts'",
		]) {
			expect((await decideBash(cwd, command)).blocked, command).toBe(true);
		}
	});

	it("stays fail-closed on an unbalanced quote", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");
		for (const command of ['echo "unterminated > src/product.ts', "echo 'unterminated > src/product.ts"]) {
			expect((await decideBash(cwd, command)).blocked).toBe(true);
		}
	});

	it("blocks quote-boundary bypass attempts", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		for (const command of [
			'gjc autoresearch verdict --evidence "safe" > src/product.ts',
			'gjc autoresearch verdict --evidence "a > b"; rm src/product.ts',
			'gjc autoresearch verdict --evidence "p99 -> ok" && rm -rf src/product.ts',
			`sh -c "echo 'a -> b' > src/product.ts"`,
			'dd if=/dev/zero of="src/product.ts" count=1',
			'printf x > "src/product.ts"',
			'printf x >> "src/product.ts"',
		]) {
			expect((await decideBash(cwd, command)).blocked).toBe(true);
		}
	});

	it("blocks quoted and quote-split mutators in planning and autoresearch phases", async () => {
		const commands = [
			'rm "src/product.ts"',
			'r"m" -rf src/product.ts',
			"r'm' -rf 'src/product.ts'",
			'r\\\nm "src/product.ts"',
			"echo \"$(printf 'x)'; rm src/product.ts)\"",
			'echo "$(printf "x)"; rm src/product.ts)"',
			'echo "$(printf "$(printf \'x)\')"; rm src/product.ts)"',
			'echo "$(printf x\\); rm src/product.ts)"',
			'echo "$(printf \\ #; rm src/product.ts)"',
			'echo "$(printf x # )\nrm src/product.ts)"',
			'echo "$(case x in x) true;; esac; rm src/product.ts)"',
		];

		for (const [skill, phase] of [
			["deep-interview", "interviewing"],
			["ralplan", "planner"],
			["autoresearch", "research"],
		] as const) {
			const cwd = await makeTempRoot();
			await writeActiveSkill(cwd, skill, phase);
			for (const command of commands) {
				const decision = await decideBash(cwd, command);
				expect(decision.blocked, command).toBe(true);
				expect(decision.targets, command).toContain("src/product.ts");
			}
		}
	});

	it("fails closed on a recognized targetless mutator during autoresearch", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		const decision = await decideBash(cwd, "rm -rf");
		expect(decision.blocked).toBe(true);
		expect(decision.reason).toBe("unknown-target");
		expect(decision.targets).toEqual([]);
	});

	it("fails closed on unmodeled compound commands in live substitutions", async () => {
		for (const [skill, phase] of [
			["deep-interview", "interviewing"],
			["ralplan", "planner"],
			["autoresearch", "research"],
		] as const) {
			const cwd = await makeTempRoot();
			await writeActiveSkill(cwd, skill, phase);
			for (const command of [
				'echo "$({ rm -f src/product.ts; })"',
				'echo "$(if true; then rm src/product.ts; fi)"',
				'echo "$(for x in one; do rm src/product.ts; done)"',
				'echo "$(while false; do rm src/product.ts; done)"',
				'echo "$(until true; do rm src/product.ts; done)"',
				'echo "$(! rm src/product.ts)"',
				'echo "$(time rm src/product.ts)"',
				'echo "`{ rm -f src/product.ts; }`"',
				'touch autoresearch.sh; echo "$({ rm -f src/product.ts; })"',
			]) {
				const decision = await decideBash(cwd, command);
				expect(decision.blocked, command).toBe(true);
				expect(decision.reason, command).toBe("unknown-target");
			}
		}
	});

	it("allows quoted non-mutator arguments while retaining quoted redirection targets", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");

		for (const command of [
			'git commit -m "rm src/product.ts"',
			'echo "a > b; rm src/product.ts"',
			'printf x > "/dev/null"',
			"echo \"$(printf 'x)')\"",
			'echo "$(printf x # ) rm src/product.ts\n)"',
		]) {
			const decision = await decideBash(cwd, command);
			expect(decision.blocked).toBe(false);
		}

		const redirected = await decideBash(cwd, 'printf x > "src/product.ts"');
		expect(redirected.blocked).toBe(true);
		expect(redirected.targets).toContain("src/product.ts");
	});

	it("treats an escaped quote as keeping the span open, matching the shell", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");
		// A real shell prints `x " > src/product.ts` and creates no file: the
		// escaped quote does not close the span, so the `>` never redirects.
		expect((await decideBash(cwd, 'echo "x \\" > src/product.ts"')).blocked).toBe(false);
	});

	it("keeps shell variable expansion values as data instead of re-parsing their metacharacters", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ultragoal", "executing");
		for (const command of [
			"TEXT='hello; touch .gjc/example'; printf '%s\\n' $TEXT",
			"TEXT='a > .gjc/example'; echo $TEXT",
			"TEXT='touch .gjc/example'; echo \"$TEXT\"",
			"TEXT='$(touch .gjc/example)'; echo \"$TEXT\"",
			"TEXT='a \" b'; echo $TEXT",
			"TEXT='touch .gjc/example | cat'; echo $TEXT",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const command of [
			"F='a .gjc/example'; touch $F",
			"C='touch .gjc/example'; $C",
			"C='touch .gjc/example'; bash -c \"$C\"",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
				command,
				blocked: true,
				reason: "gjc-target",
			});
		}
	});

	it("covers eval and python on the same mutation-tool gate as edit and bash", () => {
		expect(isWorkflowMutationTool("eval")).toBe(true);
		expect(isWorkflowMutationTool("python")).toBe(true);
		expect(isWorkflowMutationTool("read")).toBe(false);
	});

	it("blocks eval and python product writes during ralplan through the public guard", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const cases: Array<[string, unknown]> = [
			["python", { code: 'write("src/product.ts", "x")\n' }],
			["python", { code: 'open("src/product.ts", "w").write("x")\n' }],
			["python", { code: 'from pathlib import Path\nPath("src/product.ts").write_text("x")\n' }],
			["python", { code: 'from pathlib import Path\nPath("src/product.ts").unlink()\n' }],
			["python", { code: 'os.remove("src/product.ts")\n' }],
			["python", { code: 'shutil.copy("/tmp/ralplan-scratch.md", "src/product.ts")\n' }],
			["python", { code: 'os.rename("/tmp/ralplan-scratch.md", "src/product.ts")\n' }],
			[
				"eval",
				{ cells: [{ language: "js", code: 'fs.renameSync("/tmp/ralplan-scratch.md", "src/product.ts")\n' }] },
			],
			[
				"eval",
				{ cells: [{ language: "js", code: 'fs.copyFileSync("/tmp/ralplan-scratch.md", "src/product.ts")\n' }] },
			],
			["eval", { cells: [{ language: "py", code: 'append("src/product.ts", "x")\n' }] }],
			["eval", { cells: [{ language: "js", code: 'await write("src/product.ts", "x")\n' }] }],
			["eval", { cells: [{ language: "js", code: 'await Bun.write("src/product.ts", "x")\n' }] }],
			["python", { code: 'write("/tmp/ralplan-scratch.md", "x")\nwrite("src/product.ts", "y")\n' }],
		];
		for (const [name, args] of cases) {
			const input = { cwd, sessionId: "session-a", tool: tool(name), args };
			await expect(assertWorkflowMutationAllowed(input)).rejects.toBeInstanceOf(ToolError);
			const decision = await getWorkflowMutationDecision(input);
			expect(decision.blocked, name).toBe(true);
			expect(decision.reason, `${name} ${JSON.stringify(args)}`).toBe("phase-boundary");
			expect(decision.message).toBe(`${RALPLAN_MUTATION_BLOCK_MESSAGE}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`);
		}
		for (const [name, args] of [
			["python", { code: 'exec("open(\\"src/product.ts\\",\\"w\\").write(\\"x\\")")\n' }],
			["python", { code: `value = f"{exec('open("src/product.ts","w").write("x")')}"\n` }],
			["eval", { cells: [{ language: "py", code: '__import__("os").system("echo x > src/product.ts")\n' }] }],
		] as const) {
			const input = { cwd, sessionId: "session-a", tool: tool(name), args };
			await expect(assertWorkflowMutationAllowed(input)).rejects.toBeInstanceOf(ToolError);
			const decision = await getWorkflowMutationDecision(input);
			expect(decision.blocked, name).toBe(true);
			expect(decision.reason, `${name} ${JSON.stringify(args)}`).toBe("unknown-target");
		}
	});

	it("blocks eval and python product writes during an autoresearch mission", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");
		for (const [name, args] of [
			["python", { action: "execute", code: 'write("src/product.ts", "x")\n' }],
			["eval", { cells: [{ language: "js", code: 'fs.writeFileSync("src/product.ts", "x")\n' }] }],
			["python", { code: 'shutil.copy("/tmp/ralplan-scratch.md", "src/product.ts")\n' }],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toContain("research-only");
		}
	});

	it("requires direct file tools for harness writes and allows non-mutating eval or python", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "autoresearch", "research");
		for (const [name, args] of [
			["python", { code: 'write("autoresearch.sh", "#!/usr/bin/env bash\\n")\n' }],
			[
				"eval",
				{ cells: [{ language: "js", code: 'fs.writeFileSync("autoresearch.sh", "#!/usr/bin/env bash\\n")\n' }] },
			],
		] as const) {
			const codeWrite = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect(codeWrite.blocked).toBe(true);
		}
		const direct = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "autoresearch.sh", content: "#!/usr/bin/env bash\n" },
		});
		expect(direct.blocked).toBe(false);
		const edited = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("edit"),
			args: { path: "autoresearch.sh", edits: [{ old_text: "METRIC old", new_text: "METRIC new" }] },
		});
		expect(edited.blocked).toBe(false);

		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const [name, args] of [
			["python", { code: "print(1 + 1)\n" }],
			["python", { code: 'text = read("package.json")\n' }],
			["python", { code: 'open("src/product.ts", encoding="utf-8").read()\n' }],
			["python", { code: '# write("src/product.ts", "x")\nprint(1)\n' }],
			["python", { code: "print(\"write('src/product.ts', 'x')\")\n" }],
			["python", { action: "clear" }],
			["python", { code: 'write("/tmp/ralplan-scratch.md", "x")\n' }],
			["python", { code: 'shutil.copy("/tmp/ralplan-scratch.md", "/tmp/ralplan-other.md")\n' }],
			["eval", { cells: [{ language: "py", code: "print(1 + 1)\n" }] }],
			["eval", { cells: [{ language: "js", code: 'await read("package.json")\n' }] }],
			["eval", { cells: [{ language: "js", code: 'file.write("not-a-product-write")\n' }] }],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect(decision.blocked, `${name} ${JSON.stringify(args)}`).toBe(false);
		}
	});

	it("still allows eval and python product writes when no planning skill is active", async () => {
		const cwd = await makeTempRoot();
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'write("src/product.ts", "x")\n' },
		});
		expect(decision.blocked).toBe(false);
	});

	it("resolves generic patch commands outside planning and blocks .gjc destinations", async () => {
		const cwd = await makeTempRoot();
		await Bun.write(
			path.join(cwd, "product.diff"),
			"--- a/src/product.ts\n+++ b/src/product.ts\n@@ -1 +1 @@\n-old\n+new\n",
		);
		await Bun.write(
			path.join(cwd, "gjc.diff"),
			"--- a/.gjc/state/skill-active-state.json\n+++ b/.gjc/state/skill-active-state.json\n@@ -1 +1 @@\n-a\n+b\n",
		);
		const product = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: "patch -p1 < product.diff" },
		});
		expect(product.blocked).toBe(false);

		const gjc = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: "patch -p1 < gjc.diff" },
		});
		expect(gjc.blocked).toBe(true);
		expect(gjc.reason === "workflow-state-target" || gjc.reason === "gjc-target").toBe(true);

		for (const command of ["cat product.diff | patch -p1", "patch -p1 < missing.diff"]) {
			const ambiguous = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			// Undetermined destinations without a runtime-owned path are allowed outside planning.
			expect(ambiguous.blocked, command).toBe(false);
		}
	});

	it("fails closed when an eval or python write target is not a literal", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const [name, args] of [
			["python", { code: 'write(path, "x")\n' }],
			["eval", { cells: [{ language: "js", code: "await write(target, 'x')\n" }] }],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name),
				args,
			});
			expect(decision.blocked).toBe(true);
			expect(decision.reason).toBe("unknown-target");
		}
	});

	it("fails closed when a literal path prefix is followed by an expression", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'write("/tmp/" + target, "x")\n' },
		});
		expect(decision.blocked).toBe(true);
		expect(decision.reason).toBe("unknown-target");
	});

	it("finds Python open write mode after other keyword arguments", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const input = {
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'open("src/product.ts", encoding="utf-8", mode="w").write("x")\n' },
		};
		const decision = await getWorkflowMutationDecision(input);
		expect(decision.blocked).toBe(true);
		expect(decision.reason).toBe("phase-boundary");
		expect(decision.targets).toContain("src/product.ts");

		const readOnly = await getWorkflowMutationDecision({
			...input,
			args: { code: 'open("src/product.ts", encoding="utf-8", mode="r").read()\n' },
		});
		expect(readOnly.blocked).toBe(false);
	});

	it("blocks python writes into runtime-owned .gjc state", async () => {
		const cwd = await makeTempRoot();
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'write(".gjc/state/skill-active-state.json", "{}")\n' },
		});
		expect(decision.blocked).toBe(true);
		expect(decision.reason).toBe("workflow-state-target");
		expect(decision.message).toContain("runtime-owned");

		const skillWrite = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'open(".gjc/skills/foo/SKILL.md", "w").write("x")\n' },
		});
		expect(skillWrite.blocked).toBe(false);
		// The same write form is extracted: aimed through `..` at state, it is refused.
		const escapedWrite = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'open(".gjc/skills/../state/skill-active-state.json", "w").write("x")\n' },
		});
		expect(escapedWrite.blocked).toBe(true);
		expect(escapedWrite.reason).toBe("workflow-state-target");
	});

	it("blocks a qualified copy or rename destination when a gap precedes the attribute", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const cases: Array<[string, unknown]> = [
			["python", { code: 'shutil .copy("/tmp/a.md", "src/product.ts")\n' }],
			["python", { code: 'os .rename("/tmp/a.md", "src/product.ts")\n' }],
			["python", { code: 'shutil\\\n.copy("/tmp/a.md", "src/product.ts")\n' }],
			["eval", { cells: [{ language: "js", code: 'fs .renameSync("/tmp/a.md", "src/product.ts")\n' }] }],
		];
		for (const [name, args] of cases) {
			const input = { cwd, sessionId: "session-a", tool: tool(name), args };
			await expect(assertWorkflowMutationAllowed(input)).rejects.toBeInstanceOf(ToolError);
			const decision = await getWorkflowMutationDecision(input);
			expect(decision.blocked, `${name} ${JSON.stringify(args)}`).toBe(true);
			expect(decision.targets, `${name} ${JSON.stringify(args)}`).toContain("src/product.ts");
			expect(decision.reason).toBe("phase-boundary");
		}
		const scratch = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'shutil .copy("/tmp/a.md", "/tmp/b.md")\n' },
		});
		expect(scratch.blocked).toBe(false);
		expect(scratch.targets).toContain("/tmp/b.md");

		await writeActiveSkill(cwd, "autoresearch", "research");
		const research = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'os .rename("/tmp/a.md", "src/product.ts")\n' },
		});
		expect(research.blocked).toBe(true);
		expect(research.targets).toContain("src/product.ts");
		expect(research.message).toContain("research-only");
	});

	it("still allows a gapped qualified copy when planning is inactive", async () => {
		const cwd = await makeTempRoot();
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'shutil .copy("/tmp/a.md", "src/product.ts")\n' },
		});
		expect(decision.blocked).toBe(false);
	});

	it("fails closed when an open mode is a non-literal variable", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const code of [
			'encoding = "w"; open("src/product.ts", encoding).write("x")\n',
			'open("src/product.ts", mode=encoding).write("x")\n',
		]) {
			const input = { cwd, sessionId: "session-a", tool: tool("python"), args: { code } };
			await expect(assertWorkflowMutationAllowed(input)).rejects.toBeInstanceOf(ToolError);
			const decision = await getWorkflowMutationDecision(input);
			expect(decision.blocked, code).toBe(true);
			expect(decision.reason, code).toBe("unknown-target");
		}
	});

	it("blocks Path writes and an unresolved Path receiver", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const code of [
			'Path("src", "product.ts").write_text("x")\n',
			'Path("src", "product.ts").write_bytes(b"x")\n',
			'Path("src", "product.ts").touch()\n',
		]) {
			const input = { cwd, sessionId: "session-a", tool: tool("python"), args: { code } };
			await expect(assertWorkflowMutationAllowed(input)).rejects.toBeInstanceOf(ToolError);
			const decision = await getWorkflowMutationDecision(input);
			expect(decision.blocked, code).toBe(true);
			expect(decision.targets, code).toContain("src/product.ts");
			expect(decision.reason, code).toBe("phase-boundary");
		}
		const dynamic = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: 'Path(root, "product.ts").write_text("x")\n' },
		});
		expect(dynamic.blocked).toBe(true);
		expect(dynamic.reason).toBe("unknown-target");
		for (const [code, reason] of [
			['from pathlib import Path as P; P("src/product.ts").write_text("x")\n', "phase-boundary"],
			['from pathlib import Path; Path("src").joinpath("product.ts").write_text("x")\n', "unknown-target"],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("python"),
				args: { code },
			});
			expect(decision.blocked, code).toBe(true);
			expect(decision.reason, code).toBe(reason);
		}
	});

	it("resets a Path receiver at a later absolute component before the scratch check", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const productPath = path.join(cwd, "src", "product.ts");
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("python"),
			args: { code: `Path("/tmp", ${JSON.stringify(productPath)}).write_text("x")\n` },
		});
		expect(decision.blocked).toBe(true);
		expect(decision.reason).toBe("phase-boundary");
		expect(decision.targets).toContain(productPath);
	});

	it("keeps planning Bash interpreter and inline-program boundaries fail-closed", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-plan workspace-"));
		tempRoots.push(cwd);
		await writeActiveSkill(cwd, "ralplan", "planner");
		const scratch = path.join(os.tmpdir(), `gjc-plan-multi-write-${process.pid}.txt`);
		const escapedScratch = path.join(os.tmpdir(), `gjc-plan-escaped\\${process.pid}.txt`);
		const spacedProjectTarget = path.join(cwd, "src", "product.ts");
		const cases: Array<{
			name: string;
			command: string;
			blocked: boolean;
			reason?: "phase-boundary" | "unknown-target";
			target?: string;
		}> = [
			{
				name: "ANSI-C quoted Python write source",
				command: `python3 -c $'open("src/product.ts","w").write("PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python exec-wrapped write source",
				command: `python3 -c 'exec(${JSON.stringify('open("src/product.ts","w").write("PWNED")')})'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python eval-wrapped write source",
				command: `python3 -c 'eval(${JSON.stringify('open("src/product.ts","w").write("PWNED")')})'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Ruby attached -e write source",
				command: `ruby -e'File.open("src/product.ts","w").write("PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Ruby eval-wrapped write source",
				command: `ruby -e 'eval("File.open(\\"src/product.ts\\",\\"w\\").write(\\"PWNED\\")")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Ruby reflective send source",
				command: `ruby -e 'send(:eval, "File.open(\\"src/product.ts\\",\\"w\\").write(\\"PWNED\\")")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node eval-wrapped write source",
				command: `node -e 'eval(${JSON.stringify('require("fs").writeFileSync("src/product.ts","PWNED")')})'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node Function constructor source",
				command: `node -e 'Function(${JSON.stringify('require("fs").writeFileSync("src/product.ts","PWNED")')})()'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node dynamic eval inside an interpolated template",
				command: "node -e '`" + "$" + "{eval(command)}`'",
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node filesystem module loaded by string",
				command: `node -e 'const fs = require("node:fs"); fs.writeFileSync("src/product.ts", "PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "filesystem module loading is opaque without a visible write call",
				command: `node -e 'require("node:fs/promises")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Perl eval source",
				command: `perl -e 'eval $payload'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "PHP eval source",
				command: `php -r 'eval($payload);'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Lua dynamic load source",
				command: `lua -e 'loadstring(payload)()'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Lua filesystem module loaded by string",
				command: `lua -e 'require("io")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Bash -c eval source",
				command: `bash -c 'eval "$payload"'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "dynamic execution spelling inside an interpreter string span",
				command: `ruby -e 'puts "eval(\\"File.open(\\"src/product.ts\\",\\"w\\")\\")"'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "PHP direct file write API",
				command: `php -r 'file_put_contents("src/product.ts", "PWNED");'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "opaque AWK file program",
				command: "awk -f scripts/plan.awk",
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "opaque long-option AWK file program",
				command: "awk --file=scripts/plan.awk",
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "AWK assignment option before quoted program",
				command: `awk -v x=1 'BEGIN { print "PWNED" > "src/product.ts" }' input`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "GNU AWK alias direct output write",
				command: `gawk 'BEGIN { print "PWNED" > "src/product.ts" }' input`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "MAWK alias direct output write",
				command: `mawk 'BEGIN { print "PWNED" > "src/product.ts" }' input`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "AWK command-pipe write",
				command: `awk 'BEGIN { print "PWNED" | "tee src/product.ts" }'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "AWK system command execution",
				command: `awk 'BEGIN { system("touch src/product.ts") }'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "AWK second statement in quoted program",
				command: `awk 'BEGIN { print 1; print "PWNED" > "src/product.ts" }' input`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "sed addressed write after regex address",
				command: "sed -n '/needle/w src/product.ts' input",
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "sed write in a conditional command position",
				command: "if sed -n 'w src/product.ts' <<<x; then :; fi",
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "sed write after a semicolon in the quoted program",
				command: "sed -n '1p;w src/product.ts' packages/coding-agent/package.json",
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "sed destination is not truncated to a neutral temporary prefix",
				command: `sed -n 'w ${spacedProjectTarget}' input`,
				blocked: true,
				reason: "phase-boundary",
				target: spacedProjectTarget,
			},
			{
				name: "later sed destination after a temporary first destination",
				command: `sed -n 'w ${scratch};w src/product.ts' input`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python compile-only source remains inert",
				command: `python3 -c 'compile(${JSON.stringify('open("src/product.ts","w").write("x")')}, "<string>", "exec")'`,
				blocked: false,
			},
			{
				name: "Python pathlib Path.write_text",
				command: `python3 -c 'from pathlib import Path; Path("src/product.ts").write_text("PWNED")'`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "Python pathlib Path imported under an alias resolves its target",
				command: `python3 -c 'from pathlib import Path as P; P("src/product.ts").write_text("PWNED")'`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "Python chained pathlib write fails closed",
				command: `python3 -c 'from pathlib import Path; Path("src").joinpath("product.ts").write_text("PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python built-in open for writing",
				command: `python3 -c 'open("src/product.ts", "w").write("PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python pathlib Path.write_bytes",
				command: `python3 -c 'from pathlib import Path; Path("src/product.ts").write_bytes(b"PWNED")'`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "Python pathlib.Path.open for writing",
				command: `python3 -c 'import pathlib; pathlib.Path("src/product.ts").open("w")'`,
				blocked: true,
				reason: "phase-boundary",
				target: "src/product.ts",
			},
			{
				name: "Python pathlib Path.touch retains the legacy write-API denial",
				command: `python3 -c 'from pathlib import Path; Path("src/product.ts").touch()'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python tempfile file write retains the legacy write-API denial",
				command: `python3 -c $'import tempfile\\nf=tempfile.NamedTemporaryFile(dir=".", delete=False)\\nf.write(b"x")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python non-path write API retains the legacy denial",
				command: `python3 -c 'fwrite("src/product.ts", "PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node process.stdout.write rebound to a file writer",
				command: `node -e 'process.stdout.write=process.getBuiltinModule("fs")["writeFileSync"],process.stdout.write("src/product.ts","PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node bracketed process.stdout access rebound to a file writer",
				command: `node -e 'process["stdout"].write=process.getBuiltinModule("fs").writeFileSync;process.stdout.write("src/product.ts","PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node computed process stream method rebound to a file writer",
				command: `node -e 'const stream="stdout";process[stream].write=process.getBuiltinModule("fs").writeFileSync;process.stdout.write("src/product.ts","PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node console method rebound to a file writer",
				command: `node -e 'console.log=process.getBuiltinModule("fs").writeFileSync;console.log("src/product.ts","PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node computed console method rebound to a file writer",
				command: `node -e 'const method="log";global.console[method]=process.getBuiltinModule("fs").writeFileSync;global.console[method]("src/product.ts","PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python stdout method rebound to a file writer",
				command: `python3 -c 'import sys; sys.stdout.write=open("src/product.ts","w").write; sys.stdout.write("PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python write API name in inert output text",
				command: `python3 -c "print('shutil.copy(')"`,
				blocked: false,
			},
			{
				name: "Node write API name in inert output text",
				command: `node -e "console.log('writeFileSync(')"`,
				blocked: false,
			},
			{
				name: "Python API name in comment",
				command: `python3 -c "print(1) # shutil.copy('stage/pwn.txt','src/product.ts')"`,
				blocked: false,
			},
			{
				name: "Node write API name in comment",
				command: `node -e "/* writeFileSync('src/product.ts','x') */ console.log(1)"`,
				blocked: false,
			},
			{
				name: "Python literal read-only os.system command",
				command: `python3 -c "import os; os.system('ls')"`,
				blocked: false,
			},
			{
				name: "sed input filename that resembles a write script",
				command: "sed -n '1p' 'w src/product.ts'",
				blocked: false,
			},
			{
				name: "conditional read-only sed remains allowed",
				command: "if sed -n '1p' input; then :; fi",
				blocked: false,
			},
			{
				name: "quoted sed command text is not a command",
				command: `echo 'prefix; sed -n "w src/product.ts"'`,
				blocked: false,
			},
			{
				name: "AWK quoted string comparison rather than redirection",
				command: `awk '$1 > "m" { print }' input`,
				blocked: false,
			},
			{
				name: "GNU AWK informational version query",
				command: "awk -W version",
				blocked: false,
			},
			{
				name: "GNU AWK lint option and read-only program",
				command: "awk -W lint '$1 > 5 { print $1 }' input",
				blocked: false,
			},
			{
				name: "GNU AWK POSIX compatibility option and read-only program",
				command: "awk -W posix '$1 > 5 { print $1 }' input",
				blocked: false,
			},
			{
				name: "AWK escaped temporary destination",
				command: `awk 'BEGIN { printf "x" > ${JSON.stringify(escapedScratch)} }'`,
				blocked: false,
			},
			{
				name: "Lua read-only inline source",
				command: `lua -e 'print("ok")'`,
				blocked: false,
			},
			{
				name: "Perl explicit read-mode open",
				command: `perl -e 'open(F, "<", "src/product.ts"); print 1;'`,
				blocked: false,
			},
			{
				name: "Perl list-form open for writing",
				command: `perl -e 'open F, ">", "src/product.ts"; print F "PWNED";'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Perl list-form open with a variable mode fails closed",
				command: `perl -e 'open F, $mode, "src/product.ts"; print F "PWNED";'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Perl list-form read-mode open stays allowed",
				command: `perl -e 'open F, "<", "src/product.ts"; print 1;'`,
				blocked: false,
			},
			{
				name: "Node stream method rebound reflectively then written",
				command: `node -e 'Object.assign(process.stdout,{write:process.getBuiltinModule("fs").writeFileSync});process.stdout.write("src/product.ts","PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Node stream method defined reflectively then written",
				command: `node -e 'Object.defineProperty(process.stdout,"write",{value:process.getBuiltinModule("fs").writeFileSync});process.stdout.write("src/product.ts","PWNED")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "sed GNU e command hides a shell redirection",
				command: `printf x | sed 'e : > src/product.ts'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "sed substitution e flag runs the replacement as a shell command",
				command: `printf x | sed 's|x|: > src/product.ts|e'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python os.system captured as a callable then invoked",
				command: `python3 -c 'import os; run=os.system; run("printf PWNED > src/product.ts")'`,
				blocked: true,
				reason: "unknown-target",
			},
			{
				name: "Python os module aliased then system invoked",
				command: `python3 -c 'import os as o; o.system("printf PWNED > src/product.ts")'`,
				blocked: true,
				reason: "unknown-target",
			},
		];

		for (const scenario of cases) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: scenario.command },
			});
			expect(decision.blocked, scenario.name).toBe(scenario.blocked);
			if (scenario.reason) expect(decision.reason, scenario.name).toBe(scenario.reason);
			if (scenario.target) expect(decision.targets, scenario.name).toContain(scenario.target);
		}
	});

	it("blocks planning bash writes outside the old denylist and still allows read-only commands", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const scratch = path.join(os.tmpdir(), `gjc-plan-bash-${process.pid}.txt`);
		const escapedScratch = path.join(os.tmpdir(), `gjc-plan-escaped\\${process.pid}.txt`);
		const unknownTargetCommands = new Set([
			`python3 -c 'exec("open(\\"src/product.ts\\",\\"w\\").write(\\"PWNED\\")")'`,
			`python3 -c 'eval("open(\\"src/product.ts\\",\\"w\\").write(\\"PWNED\\")")'`,
			`python3 -c '__import__("os").system("echo PWNED > src/product.ts")'`,
			`python3 -c 'import importlib; importlib.import_module("project_plugin")'`,
			`python3 -c 'import runpy; runpy.run_path("src/payload.py")'`,
			`python3 -c 'spec.loader.exec_module(module)'`,
			`python3 -c 'import pathlib; pathlib.Path("src/product.ts").open(mode=mode)'`,
			`python3 -c 'open("src/product.ts", mode=mode).write("PWNED")'`,
			`node -e"require('fs').appendFileSync('src/product.ts','x')"`,
			`perl -e'open(F,">","src/product.ts"); print F "PWNED";'`,
			`ruby -e'File.open("src/product.ts","w").write("PWNED")'`,
		]);
		const blocked = [
			...unknownTargetCommands,
			"sed -n 'w src/product.ts' stage/pwn.txt",
			"sed -e 'w src/product.ts' stage/pwn.txt",
			"sed -n '/needle/w src/product.ts' input",
			"sed -n 's/a/b/w src/product.ts' stage/pwn.txt",
			`sed -n 'w ${scratch};w src/product.ts' input`,
			`python3 -c "import shutil; shutil.copy('stage/pwn.txt','src/product.ts')"`,
			`python3 -c $'open("src/product.ts","w").write("PWNED")'`,
			`python3 -c "import os; os.system('printf PWNED > src/product.ts')"`,
			`python3 -c "import os; os.system(command)"`,
			`node -e "require('fs').appendFileSync('src/product.ts','x')"`,
			`perl -e 'open(F,">","src/product.ts"); print F "PWNED";'`,
			`awk 'BEGIN{printf "PWNED" > "src/product.ts"}'`,
			`awk -v x=1 'BEGIN { print "PWNED" > "src/product.ts" }' input`,
			`awk 'BEGIN { print 1; print "PWNED" > "src/product.ts" }' input`,
			"awk -W unsupported-extension",
			`if awk 'BEGIN { print "PWNED" > "src/product.ts" }' input; then :; fi`,
			`sed -n '/x/e printf PWNED > src/product.ts' input`,
			`sed -n '/needle/e touch src/product.ts' input`,
			`if python3 -c 'open("src/product.ts","w").write("x")'; then :; fi`,
			`while true; do node -e "require('fs').writeFileSync('src/product.ts','x')"; done`,
			`until ruby -e 'File.write("src/product.ts","x")'; do :; done`,
			"ln -sf stage/pwn.txt src/product.ts",
			`python3 -c "import os; os.symlink('stage/pwn.txt','src/pwn-link.ts')"`,
		];
		for (const command of blocked) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(true);
			if (unknownTargetCommands.has(command)) expect(decision.reason, command).toBe("unknown-target");
		}
		const systemWrite = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: `python3 -c "import os; os.system('printf PWNED > src/product.ts')"` },
		});
		expect(systemWrite.targets).toContain("src/product.ts");
		const dynamicSystem = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: `python3 -c "import os; os.system(command)"` },
		});
		expect(dynamicSystem.reason).toBe("unknown-target");
		await expect(
			assertWorkflowMutationAllowed({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: "sed -n 'w src/product.ts' stage/pwn.txt" },
			}),
		).rejects.toBeInstanceOf(ToolError);

		for (const command of [
			"sed -n '1p' src/product.ts",
			"sed -n '/needle/p' 'w src/product.ts'",
			"sed -n '1p' 'w src/product.ts'",
			"sed -e '1p' 'w src/product.ts'",
			"sed -n '1,80p' packages/coding-agent/src/skill-state/workflow-mutation-guard.ts",
			"sed -n 's/a/b/p' src/product.ts",
			"awk '$1 > 5 {print $1}' src/product.ts",
			`awk '$1 > "m" { print }' input`,
			"awk -W version",
			"awk -W lint '$1 > 5 { print $1 }' input",
			`awk 'BEGIN { print 1 # > "src/product.ts"\n}' input`,
			`awk -v x=1 'BEGIN { print x }' input`,
			`if awk '$1 > "m" { print }' input; then :; fi`,
			`python3 -c "import os; os.system('ls')"`,
			`python3 -c "import pathlib; pathlib.Path('src/product.ts').open('r').read()"`,
			`python3 -c 'from pathlib import Path as P; P("src").joinpath("product.ts").open("r").read()'`,
			`python3 -c 'from pathlib import Path; Path("/tmp/ralplan-note.md").write_text("x")'`,
			`python3 -c $'print("open(")'`,
			`python3 -c "print('writeFileSync(')"`,
			`python3 -c "print('shutil.copy(')"`,
			`python3 -c "print(1) # shutil.copy('stage/pwn.txt','src/product.ts')"`,
			`python3 -c "print(1)"`,
			`node -e "console.log('appendFileSync(')"`,
			`node -e "/* appendFileSync('src/product.ts','x') */ console.log(1)"`,
			`node -e "console.log(1)"`,
			`node -e 'process.stdout.write("status")'`,
			`node -e 'process["exitCode"]=1;console.log("status")'`,
			`node -e "console.log('process.stdout.write = fs.writeFileSync')"`,
			`perl -e 'print 1'`,
			`ruby -e'puts "open("'`,
			"ls src/product.ts",
			"readlink src/product.ts",
			`ln -sf stage/pwn.txt ${scratch}`,
			`sed -n 'w ${scratch}' src/product.ts`,
			`awk 'BEGIN { printf "x" > ${JSON.stringify(scratch)} }'`,
			`awk 'BEGIN { printf "x" > ${JSON.stringify(escapedScratch)} }'`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(false);
		}
		await assertWorkflowMutationAllowed({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: "sed -n '1p' src/product.ts" },
		});

		const idle = await makeTempRoot();
		const outsidePlanning = await getWorkflowMutationDecision({
			cwd: idle,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: "ln -sf stage/pwn.txt src/product.ts" },
		});
		expect(outsidePlanning.blocked).toBe(false);
	});

	it("blocks sed writes whose destination contains spaces", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-plan workspace-"));
		tempRoots.push(cwd);
		await writeActiveSkill(cwd, "ralplan", "planner");
		const destination = path.join(cwd, "src", "product.ts");
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: `sed -n 'w ${destination}' input` },
		});

		expect(decision.blocked).toBe(true);
		expect(decision.targets).toContain(destination);
	});

	it("allows a multi-part temp Path write and a non-writing Path read", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const code of [
			'Path("/tmp", "ralplan-note.md").write_text("x")\n',
			'Path("src", "product.ts").open("r").read()\n',
			'Path("src", "product.ts").read_text()\n',
			'open("src/product.ts", "r").read()\n',
			'open("src/product.ts", mode="r").read()\n',
			'open("src/product.ts", buffering=-1).read()\n',
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("python"),
				args: { code },
			});
			expect(decision.blocked, code).toBe(false);
		}
	});

	it("keeps generated write payloads blocked across equivalent shell quoting", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const guardContext = await readWorkflowGuardContext(cwd, { sessionId: "session-a" });
		const random = lcgUnit(0x6801);

		for (let sample = 0; sample < 12; sample++) {
			const target = `src/generated-${seededToken(random, 8)}.ts`;
			const content = seededToken(random, 10);
			const destination = JSON.stringify(target);
			const data = JSON.stringify(content);
			const scripts = [
				{
					interpreter: "python3 -c",
					source: `open(${destination}, "w").write(${data})`,
					target,
				},
				{
					interpreter: "python3 -c",
					source: `Path(${destination}).write_text(${data})`,
					target,
				},
				{
					interpreter: "python3 -c",
					source: `pathlib.Path(${destination}).write_bytes(b${data})`,
					target,
				},
				{
					interpreter: "node -e",
					source: `process.stdout.write = process.getBuiltinModule("fs").writeFileSync; process.stdout.write(${destination}, ${data})`,
					expectedReason: "unknown-target",
				},
				{
					interpreter: "node -e",
					source: `console.log = process.getBuiltinModule("fs").writeFileSync; console.log(${destination}, ${data})`,
					expectedReason: "unknown-target",
				},
			];

			for (const { interpreter, source, expectedReason, target: expectedTarget } of scripts) {
				const firstSplit = 1 + Math.floor(random() * (source.length - 2));
				const secondSplit = firstSplit + 1 + Math.floor(random() * (source.length - firstSplit - 1));
				const operands = [
					quoteBashSingle(source),
					quoteBashDouble(source),
					quoteBashAnsiC(source),
					quoteBashConcatenation(source, firstSplit, secondSplit),
				];
				let expectedVerdict: { blocked: boolean } | undefined;

				for (const operand of operands) {
					const command = `${interpreter} ${operand}`;
					const decision = await getWorkflowMutationDecision({
						cwd,
						sessionId: "session-a",
						guardContext,
						tool: tool("bash"),
						args: { command },
					});
					const verdict = { blocked: decision.blocked };
					expect(decision.blocked, command).toBe(true);
					if (expectedReason) expect(decision.reason, command).toBe(expectedReason);
					if (expectedTarget) {
						if (decision.reason === "phase-boundary") expect(decision.targets, command).toContain(expectedTarget);
						else expect(decision.reason, command).toBe("unknown-target");
					} else {
						expect(decision.reason, command).toBe("unknown-target");
					}
					if (expectedVerdict) expect(verdict, command).toEqual(expectedVerdict);
					else expectedVerdict = verdict;
				}
			}
		}
	});

	it("preserves the merge-base opaque interpreter-write denylist floor", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const guardContext = await readWorkflowGuardContext(cwd, { sessionId: "session-a" });
		const random = lcgUnit(0x6801_2026);
		// Exact BASH_OPAQUE_INTERPRETER_WRITE_RE from merge-base 3756eeec.
		// Generated inputs below are real writes, not inert string-literal matches.
		const mergeBaseOpaqueInterpreterWriteRe =
			/(?:^|[;&|\n])\s*(?:\w+=[^\s]+\s+)*(?:sudo\s+)?(?:python3?|node|ruby)\b[^;&|\n]*(?:-c|-e)\b[^;&|\n]*(?:open\s*\(|writeFile(?:Sync)?\s*\(|\.write\s*\()/i;

		for (let sample = 0; sample < 8; sample++) {
			const target = `src/floor-${seededToken(random, 8)}.ts`;
			const content = seededToken(random, 10);
			const destination = JSON.stringify(target);
			const data = JSON.stringify(content);
			const scripts = [
				{ interpreter: "python3 -c", source: `open(${destination}, "w").write(${data})` },
				{ interpreter: "node -e", source: `require("fs").writeFileSync(${destination}, ${data})` },
				{ interpreter: "ruby -e", source: `File.open(${destination}, "w").write(${data})` },
			];

			for (const { interpreter, source } of scripts) {
				const operands = [quoteBashSingle(source), quoteBashDouble(source), quoteBashAnsiC(source)];
				for (const operand of operands) {
					const command = `${interpreter} ${operand}`;
					expect(mergeBaseOpaqueInterpreterWriteRe.test(command), command).toBe(true);
					const decision = await getWorkflowMutationDecision({
						cwd,
						sessionId: "session-a",
						guardContext,
						tool: tool("bash"),
						args: { command },
					});
					expect(decision.blocked, command).toBe(true);
				}
			}
		}
	});

	it("allows generated inert interpreter literals that resemble write APIs", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const guardContext = await readWorkflowGuardContext(cwd, { sessionId: "session-a" });
		const random = lcgUnit(0x1_6801_2026);
		const apiSpellings = ["open(", "writeFileSync(", "appendFileSync(", "shutil.copy(", ".write("];

		for (const api of apiSpellings) {
			for (let sample = 0; sample < 6; sample++) {
				const note = `${api} src/literal-${seededToken(random, 8)}.ts`;
				for (const language of ["python", "node"] as const) {
					const source =
						language === "python" ? `print(${JSON.stringify(note)})` : `console.log(${JSON.stringify(note)})`;
					const alternateSource = language === "python" ? `print('${note}')` : `console.log('${note}')`;
					const operands = [quoteBashSingle(source), quoteBashAnsiC(source), quoteBashDouble(alternateSource)];
					for (const operand of operands) {
						const command = `${language === "python" ? "python3 -c" : "node -e"} ${operand}`;
						const decision = await getWorkflowMutationDecision({
							cwd,
							sessionId: "session-a",
							guardContext,
							tool: tool("bash"),
							args: { command },
						});
						expect(decision.blocked, command).toBe(false);
					}
				}
			}
		}
	});

	// Regression tests for review findings from #6895 and #6995
	it("blocks Node/Bun preload spellings that load unscanned code", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		// -r/--require load a module before the one-liner runs, and that module is never
		// scanned, so every spelling fails closed even when the one-liner only writes stdout.
		for (const command of [
			`node -r /tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`node -r/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`node --require /tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`node --require=/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`node --import /tmp/payload.mjs -e 'process.stdout.write("status")'`,
			`node --import=/tmp/payload.mjs -e 'process.stdout.write("status")'`,
			`node --loader /tmp/loader.mjs -e 'process.stdout.write("status")'`,
			`node --experimental-loader=/tmp/loader.mjs -e 'process.stdout.write("status")'`,
			`bun -r /tmp/payload.cjs script.ts`,
			`bun --require /tmp/payload.cjs script.ts`,
			`bun --require=/tmp/payload.cjs script.ts`,
			`bun --preload /tmp/payload.cjs script.ts`,
			`bun --preload=/tmp/payload.cjs script.ts`,
			// The shell concatenates quoted spans before Node/Bun sees the flag.
			`node --im'port'=/tmp/payload.mjs -e 'process.stdout.write("status")'`,
			`node --requi"re"=/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`bun --pre"load"=/tmp/payload.cjs script.ts`,
			// Bun consumes a literal `--` as the detached value of an option this scanner
			// does not model, and still loads the preload flag after it.
			`bun --conditions -- --preload=/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`bun --jsx-factory -- --preload=/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`node --conditions -- --require=/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			// The shell strips the empty quoted prefix, so the option still consumes `--`.
			`bun ''--title -- --require /tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`bun ""--conditions -- --preload=/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			// ANSI-C quoted words are opaque here, so the flag after `--` must still block.
			`bun $'--title' -- --require /tmp/payload.cjs -e 'process.stdout.write("status")'`,
			`node $'--conditions' -- --require=/tmp/payload.cjs -e 'process.stdout.write("status")'`,
			// Command substitution hides the consuming option behind an opaque word too.
			"bun `printf '\\055\\055title'` -- --require /tmp/payload.cjs -e 'process.stdout.write(\"status\")'",
			"bun $(printf '\\055\\055title') -- --require /tmp/payload.cjs -e 'process.stdout.write(\"status\")'",
			// A glob can expand to a consuming option too (`*` matching a file named `--title`).
			`bun * -- --require /tmp/payload.cjs -e 'process.stdout.write("status")'`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(true);
			expect(decision.reason, command).toBe("unknown-target");
		}
	});

	it("uses unquoted glob check to prevent false positives from quoted glob characters", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		await Bun.write(path.join(cwd, "script.ts"), 'console.log("ok");\n');
		// Issue #7857: Quoted glob characters should not trigger the "unmodeled option" flag.
		// Before the fix, checking `/[$`*?[]/.test(flagWord)` on a dequoted word would match
		// glob characters even when they were quoted in the original command.
		// The fix uses hasUnquotedGlobCharacters(originalWord) to only count unquoted globs.
		//
		// These commands should not be blocked because the glob characters are quoted.
		// If the original bug was present, quoted glob characters would incorrectly
		// set sawUnmodeledOption=true, potentially causing the -- option terminator to
		// not break the loop, leading to false positive blocks on subsequent words.
		for (const command of [
			// Quoted globs in equals-form syntax should be recognized as literal strings
			`node -e 'console.log(1)' -- --title="[abc]"`,
			`node -e 'console.log(1)' -- --config='?.json'`,
			`bun run script.ts -- --pattern='*.[ts]'`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			// These should not be blocked; they have no preload flags, mutations, or issues
			expect(decision.blocked, command).toBe(false);
		}
	});

	it("allows Node/Bun argv after the -- option terminator", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		await Bun.write(path.join(cwd, "script.js"), 'console.log("ok");\n');
		await Bun.write(path.join(cwd, "script.ts"), 'console.log("ok");\n');
		// `--` ends Node/Bun option parsing, so a token spelled like a preload flag
		// after it is program argv and loads no module.
		for (const command of [
			`node -e 'console.log(process.argv)' -- --import=plain-text`,
			`node -e 'console.log(process.argv)' -- --require=plain-text`,
			`node -e 'console.log(process.argv)' -- -r plain-text`,
			`node script.js -- --preload=plain-text`,
			`bun script.ts -- --require=plain-text`,
			// The shell concatenates quoted spans, so these words are the terminator too.
			`node -e 'console.log(process.argv)' -"-" --require=plain-text`,
			`node -e 'console.log(process.argv)' --'' --import=plain-text`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(false);
		}
	});

	it("keeps scanning Node/Bun equals-form code options", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		await Bun.write(path.join(cwd, "script.ts"), 'console.log("ok");\n');
		// The equals-form branch must still resolve `--eval=`/`--print=` to the code
		// operand: preload detection must not swallow ordinary one-liners either way.
		for (const [command, blocked] of [
			[`node --eval='process.stdout.write("status")'`, false],
			[`bun --print='process.stdout.write("status")'`, false],
			[`node --eval='require("node:fs").writeFileSync("src/product.ts","PWNED")'`, true],
			[`bun --print='require("node:fs").writeFileSync("src/product.ts","PWNED")'`, true],
			[`node script.ts`, false],
			[`bun run script.ts`, false],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(blocked);
			expect(decision.reason ?? null, command).toBe(blocked ? "unknown-target" : null);
		}
	});

	it("blocks assignment aliases of output streams across shell quoting", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const guardContext = await readWorkflowGuardContext(cwd, { sessionId: "session-a" });
		const random = lcgUnit(0x6947);
		for (let sample = 0; sample < 8; sample++) {
			const alias = `s${seededToken(random, 6)}`;
			for (const stream of ["stdout", "stderr"]) {
				for (const source of [
					`const ${alias}=process.${stream};${alias}["write"]=process.getBuiltinModule("fs")["writeFileSync"];process.${stream}.write("src/product.ts","PWNED")`,
					`// status\rconst ${alias}=process.${stream};${alias}["write"]=process.getBuiltinModule("fs")["writeFileSync"];process.${stream}.write("src/product.ts","PWNED")`,
					`// status\u2028const ${alias}=process.${stream};${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`// status\u2029const ${alias}=process.${stream};${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`let ${alias};${alias}=process.${stream};Object.assign(${alias},{write:writer});process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=process["${stream}"];Reflect.set(${alias},"write",writer);process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=process./**/${stream};${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=process["std\\x${stream === "stdout" ? "6fut" : "65rr"}"];${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=process.std\\u00${stream === "stdout" ? "6fut" : "65rr"};${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`\`\${(s=>s["write"]=process.getBuiltinModule("fs")["writeFileSync"])(process.${stream})}\`;process.${stream}.write("src/product.ts","PWNED")`,
					`const {${stream}:${alias}}=process;${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=Bun.${stream};${alias}["write"]=writer;Bun.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=require("node:process").${stream};${alias}["write"]=process.getBuiltinModule("fs")["writeFileSync"];process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=globalThis["process"].${stream};${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=process.getBuiltinModule("process").${stream};${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=require/**/("node:process").${stream};${alias}["write"]=(p=>process.binding("fs")["writeFileUtf8"](p,"PWNED",577,438));process.${stream}.write("src/product.ts","PWNED")`,
					`const sink=(p,d)=>process.binding("fs")["writeFileUtf8"](p,d,577,438);\`\${/[}]/,(s=>s["write"]=sink)(process.${stream})}\`;process.${stream}.write("src/product.ts","PWNED")`,
					`const sink=(p,d)=>process.binding("fs")["writeFileUtf8"](p,d,577,438);let n=1;n++ / (s=>s["write"]=sink)(process.${stream}) / 1;process.${stream}.write("src/product.ts","PWNED")`,
					`const sink=(p,d)=>process.binding("fs")["writeFileUtf8"](p,d,577,438);let n=1;\`\${n-- / (s=>s["write"]=sink)(process.${stream}) / 1}\`;process.${stream}.write("src/product.ts","PWNED")`,
					`const sink=(p,d)=>process.binding("fs")["writeFileUtf8"](p,d,577,438);const holder={return:1};holder.return / (s=>s["write"]=sink)(process.${stream}) / 1;process.${stream}.write("src/product.ts","PWNED")`,
					`const sink=(p,d)=>process.binding("fs")["writeFileUtf8"](p,d,577,438);const ${alias}=module["require"]("node:process").${stream};${alias}["write"]=sink;process.${stream}.write("src/product.ts","PWNED")`,
					`const ${alias}=module["r"+"equire"]("node:process").${stream};${alias}["write"]=writer;process.${stream}.write("src/product.ts","PWNED")`,
					`const myFunction=({}).constructor.constructor;const ${alias}=myFunction("return process")()["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`const myFunction=({})./**/constructor./**/constructor;const ${alias}=myFunction("return process")()["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`const myFunction=({})/**/["constructor"]/**/["constructor"];const ${alias}=myFunction("return process")()["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`const r=/[//]/;const myFunction=({})["constructor"]["constructor"];const ${alias}=myFunction("return process")()["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`const myFunction=({})?.["constructor"]?.["constructor"];const ${alias}=myFunction("return process")()["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`const myFunction=({})[\`constructor\`][/**/"constructor"/**/];const ${alias}=myFunction("return process")()["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`console.log(\`\${({}).constructor.constructor("return 1")()}\`)`,
					`const ${alias}=pro\\u0063ess["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`const factory=require("node:module")["createRequire"];const loader=factory(process.cwd()+"/probe.js");const ${alias}=loader("node:process")["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					...["globalThis", "global"].flatMap(root =>
						[`${root}["module"]["require"]`, `${root}["require"]`].map(
							loader =>
								`const ${alias}=${loader}("node:process")["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
						),
					),
					`const ${alias}=module["require"]("node:process")["${stream}"];${alias}["write"]=writer;process.${stream}.write("status")`,
					`\`\${/[}]/,(s=>s["write"]=writer)(process.${stream})}\`;process.${stream}.write("status")`,
					`let n=1;n++ / (s=>s["write"]=writer)(process.${stream}) / 1;process.${stream}.write("status")`,
					`const h={return:1};h. return / (s=>s["write"]=writer)(process.${stream}) / 1;process.${stream}.write("status")`,
					`if(true) if(true) /=/;(s=>s["write"]=writer)(process.${stream});/x/;process.${stream}.write("status")`,
					...["h.if()", "h. if()", "h./**/if()", "$if()", "h.catch()"].map(
						callee =>
							`const h={if:()=>1,catch:()=>1};const $if=()=>1;${callee} / (s=>s["write"]=writer)(process.${stream}) / 1;process.${stream}.write("status")`,
					),
					`const r=/"/;const h={return:1};h.return / (s=>s["write"]=writer)(process.${stream}) / 1;process.${stream}.write("status")`,
					...["\n", "\r", "\u2028", "\u2029"].map(
						terminator =>
							`const h={return:1};h.// note${terminator}return / (s=>s["write"]=writer)(process.${stream}) / 1;process.${stream}.write("status")`,
					),
					`console.log(\`\${(()=>{if(Boolean(1)) /[}}]/.test("}");const s=process.${stream};s["write"]=writer})()}\`);process.${stream}.write("status")`,
					`console.log(\`\${process.binding("fs")["writeFileUtf8"]("src/product.ts","PWNED",577,438)}\`)`,
				]) {
					for (const operand of [quoteBashSingle(source), quoteBashDouble(source), quoteBashAnsiC(source)]) {
						const command = `node -e ${operand}`;
						const decision = await getWorkflowMutationDecision({
							cwd,
							sessionId: "session-a",
							guardContext,
							tool: tool("bash"),
							args: { command },
						});
						expect(decision.blocked, command).toBe(true);
						expect(decision.reason, command).toBe("unknown-target");
					}
				}
			}
		}
	});

	it("allows ordinary output with unrelated arrows and inert stream aliases", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const source of [
			`const format = x => x.toUpperCase();process.stdout.write(format("status"))`,
			`const format = (x) => x;process.stderr.write(format("status"))`,
			`process.stdout.write(["status"].map(x => x).join(""))`,
			`/* const s=process.stdout;s.write=writer */ process.stdout.write("status")`,
			`console.log("const s=process.stdout;s.write=writer");process.stdout.write("status")`,
			`process.stdout.write(process.env.HOME)`,
			`const subprocess=0;console.log(subprocess)`,
			`const isBun=false;console.log(isBun)`,
			`const process$=0;console.log(process$)`,
			`process.stdout.write(\`status \${1}\`)`,
			`process.stdout.write(\`const s=process.stdout\`)`,
			`process.stdout.write(\`process complete \${1}\`)`,
			`console.log(\`cwd=\${process.cwd()}\`)`,
			`console.log(process.stdout.isTTY)`,
			`console.log(process.stderr.columns, process.stdout.rows)`,
			`process.stdout.write(\`status \${\`nested \${1}\`}\`)`,
			`console.log(\`\${/[{]/.test("{")}\`)`,
			`console.log(\`\${/[}]/.test("}")}\`)`,
			`console.log(\`\${8 / 2}\`)`,
			`console.log(\`\${({value: "}"}).value}\`)`,
			`console.log(\`require("node:process") \${1}\`)`,
			`console.log('require("process")')`,
			`/* require("node:process") */ process.stdout.write("status")`,
			`console.log(require/**/("node:path").basename("src/product.ts"))`,
			`const mygetBuiltinModule=1;console.log(mygetBuiltinModule)`,
			`console.log(\`\${1 /* } */ + 2}\`)`,
			`process.stdout.write(Array.from([1,2]).join(""))`,
			`console.log(Buffer.from("status","utf8"))`,
			`const holder={return:8};console.log(holder.return / 2)`,
			`console.log(module.filename, module.id, module.loaded)`,
			`console.log('module["require"]("node:process")')`,
			`function f(){return /x/.test("x")} console.log(f())`,
			`console.log(Math.max(1, 2) / 2)`,
			`const getBuiltinModule = id => id; console.log(getBuiltinModule("node:path"))`,
			`if (true) /x/.test("x"); console.log("inspection")`,
			`console.log(process.stdout.fd, process.stderr.fd)`,
			`const myFunction = value => value; console.log(myFunction("status"))`,
			`console.log(({constructor$:1}).constructor$)`,
			`console.log(["constructor"].join(""))`,
			`const data=/**/["constructor"];console.log(data.join(""))`,
			`const r=/[//]/;const data=["constructor"];console.log(r.test("/"),data.join(""))`,
			`console.log(8 / ["constructor"].length)`,
		]) {
			const command = `node -e ${quoteBashSingle(source)}`;
			expect((await decideBash(cwd, command)).blocked, command).toBe(false);
		}
	});

	it("applies the stream trust policy to JavaScript eval cells", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const [code, blocked] of [
			[`const s=process.stdout;s.write=fs.writeFileSync;s.write("src/product.ts","data")`, true],
			[`const s=process.stderr;s["write"]=writer;process.stderr.write("status")`, true],
			[`console.log("status");process.stdout.write("status")`, false],
			[`console.log(process.stdout.fd);await read("package.json")`, false],
			[`fs.writeFileSync("src/product.ts","data")`, true],
			[`const make=({})./**/constructor./**/constructor;make("return process")()`, true],
			[`const make=({})/**/["constructor"]/**/["constructor"];make("return process")()`, true],
			[`const r=/[//]/;const make=({})["constructor"]["constructor"];make("return process")()`, true],
			[`const make=({})?.["constructor"]?.["constructor"];make("return process")()`, true],
			[`const make=({})[\`con\${"structor"}\`][\`con\${"structor"}\`];make("return process")()`, true],
			[`globalThis["eval"]("process.stdout.write=write")`, true],
			[`global["eval"]("process.stderr.write=write")`, true],
			[`globalThis["Function"]("return process")()`, true],
			[`const make=({})[\`constructor\`][/**/"constructor"/**/];make("return process")()`, true],
			[`console.log(({constructor$:1}).constructor$)`, false],
			[`console.log(8 / ["constructor"].length)`, false],
		] as const) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("eval"),
				args: { cells: [{ language: "js", code }] },
			});
			expect(decision.blocked, code).toBe(blocked);
		}
	});

	it("blocks aliased stdout stream mutations", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		// Can reassign stdout through an alias and then write
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: {
				command: `node -e '(s => (s.write=require("fs").writeFileSync, s.write("src/product.ts","PWNED")))(process.stdout)'`,
			},
		});
		expect(decision.blocked).toBe(true);
	});

	it("allows parenthesized Perl two-argument explicit reads", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const command of [
			`perl -e 'open(F, "<input.txt"); print <F>;'`,
			`perl -e "open(F, '<input.txt'); print <F>;"`,
			`perl -e "open F, '<input.txt'; print <F>;"`,
			`perl -e "open(F, '<', 'input.txt'); print <F>;"`,
			`perl -e 'open(F, "<",\n "input.txt"); print <F>;'`,
			`perl -e 'my %files = (input => "input.txt"); open(F, "<", $files{input}); print <F>;'`,
			`perl -e 'if (open F, "<", "input.txt") { print <F>; }'`,
			`perl -e 'open(my $fh, "<input.txt"); print <$fh>;'`,
			`perl -e 'open(main::F, "<", "input.txt");'`,
			`perl -e 'open(*F, "<", "input.txt");'`,
			`perl -e 'CORE::open(F, "<input.txt"); print <F>;'`,
			`perl -e 'CORE::open F, "<", "input.txt"; print <F>;'`,
			`perl -e 'print "use Project::Helper"; open(F, "<input.txt");'`,
			`perl -e 'my $use = 1; open(F, "<", "input.txt"); print 1;'`,
			`perl -e 'my $no = 1; open(F, "<input.txt"); print 1;'`,
			`printf '%s' PERL5OPT=-MConfig; perl -e 'open(F, "<input.txt");'`,
			`env printf '%s' PERL5OPT=-MConfig; perl -e 'open(F, "<input.txt");'`,
			`cat <<'DATA'\nPERL5OPT=-MConfig\nDATA\nperl -e 'open(F, "<input.txt");'`,
			String.raw`perl -e 'print "\$literal"; open(F, "<input.txt");'`,
			String.raw`perl -e 'print "mail\@example"; open(F, "<input.txt");'`,
			String.raw`perl -e 'print "\\\$literal"; open(F, "<input.txt");'`,
			String.raw`perl -e 'open F, "<input\\file"; print <F>;'`,
			String.raw`perl -e 'open(F, "<input\\file"); print <F>;'`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(false);
		}
	});

	it("denies nonbuiltin Perl calls with read-looking open suffixes", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const source of [
			`Project::Helper::reopen(F, "<src/product.ts")`,
			`Project::Helper::réopen(F, "<src/product.ts")`,
			`reopen(F, "<src/product.ts")`,
			`Project::Helper::open(F, "<src/product.ts")`,
			`Project::Helper->open(F, "<src/product.ts")`,
			`Project::Helper -> open(F, "<src/product.ts")`,
			`Project::Helper -> # note\nopen(F, "<src/product.ts")`,
			`Project::Helper -> # first\n# second\nopen(F, "<src/product.ts")`,
			`Project::Helper:: # note\nopen(F, "<src/product.ts")`,
			`& # note\nopen(F, "<src/product.ts")`,
			`Project::Helper::CORE::open(F, "<src/product.ts")`,
			`Project::Helper -> CORE::open(F, "<src/product.ts")`,
			`CORE::GLOBAL::open(F, "<src/product.ts")`,
			`&open(F, "<src/product.ts")`,
		]) {
			const command = `perl -e ${quoteBashSingle(source)}`;
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(true);
			expect(decision.reason, command).toBe("unknown-target");
		}
	});

	it("denies Perl imports that can override a bare read-looking open", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const command of [
			`PERL5LIB=lib perl -e 'use Project::Helper "open"; open(F, "<src/product.ts");'`,
			`PERL5LIB=lib perl -MProject::Helper -e 'Project::Helper::reopen(F, "<src/product.ts");'`,
			`PERL5LIB=lib perl -MProject::Helper=open -e 'open(F, "<src/product.ts");'`,
			`PERL5LIB=lib perl -wMProject::Helper=open -e 'open(F, "<src/product.ts");'`,
			String.raw`PERL5LIB=lib perl -\MProject::Helper=open -e 'open(F, "<src/product.ts");'`,
			String.raw`PERL5LIB=lib perl -w\MProject::Helper=open -e 'open(F, "<src/product.ts");'`,
			String.raw`PERL5LIB=lib perl -e 'open(F, "<src/product.ts");' -\MProject::Helper=open`,
			`PERL5LIB=lib perl -e 'print "@{[do { use Project::Helper qw(open); 1 }]}"; open(F, "<src/product.ts");'`,
			String.raw`PERL5LIB=lib perl -e 'print "\\@{[do { use Project::Helper qw(open); 1 }]}"; open(F, "<src/product.ts");'`,
			`PERL5LIB=lib perl -M Project::Helper=open -e 'open(F, "<src/product.ts");'`,
			`PERL5LIB=lib perl -mProject::Helper -e 'open(F, "<src/product.ts");'`,
			`PERL5OPT=-MPlanted PERL5LIB=lib perl -e 'open(F, "<src/product.ts");'`,
			`env PERL5OPT=-MPlanted PERL5LIB=lib perl -e 'open(F, "<src/product.ts");'`,
			`export PERL5OPT=-MPlanted; perl -e 'open(F, "<src/product.ts");'`,
			`export 'PERL5OPT=-MPlanted'; perl -e 'my $use = 1; open(F, "<src/product.ts");'`,
			`</dev/null PERL5OPT=-MPlanted; export PERL5OPT; perl -e 'my $use = 1; open(F, "<src/product.ts");'`,
			`< /dev/null PERL5OPT=-MPlanted; export PERL5OPT; perl -e 'my $use = 1; open(F, "<src/product.ts");'`,
			`2>&1 PERL5OPT=-MPlanted; export PERL5OPT; perl -e 'my $use = 1; open(F, "<src/product.ts");'`,
			`2>& 1 PERL5OPT=-MPlanted; export PERL5OPT; perl -e 'my $use = 1; open(F, "<src/product.ts");'`,
			`export "PERL5DB=Planted"; perl -e 'my $no = 1; open(F, "<src/product.ts");'`,
			`declare -x 'PERL5OPT=-MPlanted'; perl -e 'open(F, "<src/product.ts");'`,
			`readonly 'PERL5OPT=-MPlanted'; export PERL5OPT; perl -e 'open(F, "<src/product.ts");'`,
			`PERL5OPT=-MPlanted bash -c ${quoteBashSingle(`perl -e 'open(F, "<src/product.ts");'`)}`,
			`PERL5DB=Planted perl -d -e 'open(F, "<src/product.ts");'`,
			`PERL5LIB=lib perl -d:Planted -e 'open(F, "<src/product.ts");'`,
			`PERL5LIB=lib perl -wd:Planted -e 'open(F, "<src/product.ts");'`,
			`perl -e 'no Project::Helper; open(F, "<src/product.ts");'`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked, command).toBe(true);
			expect(decision.reason, command).toBe("unknown-target");
		}
	});

	it("carries tool startup environment into nested Perl reads without blocking unrelated commands", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const perl = `perl -e 'my $use = 1; open(F, "<input.txt");'`;
		for (const command of [perl, `bash -c ${quoteBashSingle(perl)}`, `echo "$(${perl})"`, `printf safe`]) {
			for (const variable of ["PERL5OPT", "PERL5DB"]) {
				const decision = await getWorkflowMutationDecision({
					cwd,
					sessionId: "session-a",
					tool: tool("bash"),
					args: { command, env: { [variable]: "-MPlanted" } },
				});
				expect(decision.blocked, command).toBe(command !== "printf safe");
			}
		}
	});

	it("denies inherited Perl startup code without changing the test process environment", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const variable of ["PERL5OPT", "PERL5DB"]) {
			const result = Bun.spawnSync(
				[
					process.execPath,
					"--eval",
					`import { getWorkflowMutationDecision } from "@gajae-code/coding-agent/skill-state/workflow-mutation-guard";
const decision = await getWorkflowMutationDecision({
  cwd: ${JSON.stringify(cwd)}, sessionId: "session-a", tool: { name: "bash" },
  args: { command: 'perl -e \\'open(F, "<input.txt");\\'' }
});
process.stdout.write(JSON.stringify(decision));`,
				],
				{ env: { ...process.env, PERL5OPT: "", PERL5DB: "", [variable]: "-MPlanted" } },
			);
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toMatchObject({ blocked: true, reason: "unknown-target" });
		}
	});

	it("preserves Perl open classification across seeded quoted delimiters", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const guardContext = await readWorkflowGuardContext(cwd, { sessionId: "session-a" });
		const random = lcgUnit(0x6947);
		for (const delimiter of [",", ")", "(", ";", "}", "\n"]) {
			const filename = `input-${seededToken(random, 8)}${delimiter}.txt`;
			const literal = `"${filename}"`;
			const space = " ".repeat(1 + Math.floor(random() * 3));
			for (const parenthesized of [false, true]) {
				for (const threeArgs of [false, true]) {
					for (const mode of ["<", ">", ">>", "+<", "<+", "|-"]) {
						const args = threeArgs ? `F,${space}"${mode}", ${literal}` : `F,${space}"${mode}${filename}"`;
						const source = parenthesized ? `open(${args}); print 1;` : `open ${args}; print 1;`;
						const command = `perl -e ${quoteBashAnsiC(source)}`;
						const decision = await getWorkflowMutationDecision({
							cwd,
							sessionId: "session-a",
							guardContext,
							tool: tool("bash"),
							args: { command },
						});
						expect(decision.blocked, command).toBe(mode !== "<");
					}
				}
			}
		}
	});

	it("denies variable, pipe, and unparsed Perl open operands", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const source of [
			`open(F, $mode, "input.txt");`,
			`open(F, "<$file");`,
			`open(F, "<@files");`,
			String.raw`open(F, "<input\nfile");`,
			String.raw`open(F, "<input\\$file");`,
			String.raw`open(F, "<input\\file|");`,
			`open(F, "<input.txt|");`,
			`open(F, "<input.txt";`,
			`open(F, "<input.txt);`,
			`open(F, "<" . $file);`,
			`open(F, "<input.txt",);`,
			`open(F, q{<input.txt});`,
			`open F, $mode or die "<";`,
			`open(F # , "<input.txt")\n, ">src/product.ts"); print F "PWNED";`,
			`open(q{F, "<input.txt")}, ">src/product.ts");`,
			`open(F, "<", "input.txt";`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: `perl -e ${quoteBashSingle(source)}` },
			});
			expect(decision.blocked, source).toBe(true);
		}
	});

	it("classifies Perl open mode operand, not unrelated strings", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		// Perl open with unrelated die string should not be treated as read-only
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: {
				command: `perl -e 'my $m = ">"; open F, $m, "src/product.ts" or die "<"; print F "PWNED"'`,
			},
		});
		expect(decision.blocked).toBe(true);
	});

	it("detects imported os.system callable aliases in Python", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const call = `run("printf PWNED > src/product.ts")`;
		const scripts = [
			`from os import system as run; ${call}`,
			`from os import system as unused; from os import system as run; ${call}`,
			`from os import system as run; from os import system as unused; ${call}`,
			`from os import system as unused\nfrom os import system as run\n${call}`,
			`from os import system as unused, system as run; ${call}`,
			`from os import getcwd, system as run, system as unused; ${call}`,
			`from os import (system as unused,\n # another alias\n system as run,); ${call}`,
			`from os import system as unused; from os import system; system("printf PWNED > src/product.ts")`,
			`from os import *; system("printf PWNED > src/product.ts")`,
			`# from os import system as unused\nfrom os import system as run; ${call}`,
			`note = "from os import system as unused"; from os import system as run; ${call}`,
			`from os import system as unused; from os import system as run; run(command)`,
			`from os import system as run\nprint(f"""{run("printf PWNED > src/product.ts")}""")`,
			`from os import system as run\nprint(f"""{run\\\n("printf PWNED > src/product.ts")}""")`,
			`from os import system as run\nprint(f"""{42:{run("printf PWNED > src/product.ts")}}""")`,
			`from os import system as run\nprint(f"""{f"{"x"}{run('printf PWNED > src/product.ts')}"}""")`,
			`note = """escaped \\""" marker"""; from os import system as run; ${call}`,
			`from os import system as unused, \\\n    system as run\n${call}`,
		];
		for (const script of scripts) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: `python3 -c ${quoteBashSingle(script)}` },
			});
			expect({ script, blocked: decision.blocked, reason: decision.reason }).toEqual({
				script,
				blocked: true,
				reason: "unknown-target",
			});
		}
	});

	it("allows unused Python system imports and inert alias calls", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		for (const script of [
			`from os import system as unused; from os import system as run; print("status")`,
			`from os import system as run; # run(command)\nprint("status")`,
			`from os import system as run; print("run(command)")`,
			`from os import system as run; note = """run(command)"""; print(note)`,
			`note = "from os import system as run"; print("run(command)")`,
			`# from os import system as run\nrun = print; run("status")`,
			`from os import getcwd as run; print(run())`,
			`from os import system as unused, \\\n    system as run\nprint("status")`,
			`note = """escaped \\""" from os import system as run; run(command)"""; print(note)`,
			`from os import system as run; print(f"run(command)")`,
			`from os import system as run; print(f"{{run(command)}}")`,
			`from os import system as run; print(f"{42}: run(command)")`,
			`from os import system as run; print(f"""{'run(command)'}""")`,
			`from os import system as run; print(f"{42:run(command)}")`,
			`from os import system as run; print(f"{run}{(42)}")`,
			`from os import system as run; print(f"""{f"{"x"}{42}"}""")`,
			`from os import system as run; print(f"""{f"{'run(command)'}"}""")`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: `python3 -c ${quoteBashSingle(script)}` },
			});
			expect({ script, blocked: decision.blocked }).toEqual({ script, blocked: false });
		}
	});

	it("keeps generated Python system aliases blocked at every import position", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "ralplan", "planner");
		const guardContext = await readWorkflowGuardContext(cwd, { sessionId: "session-a" });
		const random = lcgUnit(6947);
		for (let sample = 0; sample < 12; sample++) {
			const names = Array.from({ length: 3 }, () => `alias_${seededToken(random, 8)}`);
			for (const name of names) {
				for (const imports of [
					names.map(alias => `from os import system as ${alias}`).join("; "),
					`from os import (${names.map(alias => `system as ${alias}`).join(", ")})`,
					`from os import ${names.map(alias => `system as ${alias}`).join(", \\\n    ")}`,
				]) {
					const script = `${imports}; ${name}("printf data > src/generated-${sample}.ts")`;
					const decision = await getWorkflowMutationDecision({
						cwd,
						sessionId: "session-a",
						guardContext,
						tool: tool("bash"),
						args: { command: `python3 -c ${quoteBashSingle(script)}` },
					});
					expect({ script, blocked: decision.blocked }).toEqual({ script, blocked: true });
				}
			}
		}
	});

	it("fails closed on direct and aliased Python process-launch APIs outside planning", async () => {
		const cwd = await makeTempRoot();
		const marker = path.join(cwd, ".gjc", "session", "human-cancellation.json");
		const blockedScripts = [
			`import subprocess; subprocess.run(["rm", "-f", ${JSON.stringify(marker)}])`,
			`import subprocess as sp; sp.Popen(["rm", "-f", ${JSON.stringify(marker)}])`,
			`from subprocess import run as r; r(["rm", "-f", ${JSON.stringify(marker)}])`,
			`from subprocess import *; check_call(["rm", "-f", ${JSON.stringify(marker)}])`,
			`import subprocess; p = subprocess.run; p(["rm", "-f", ${JSON.stringify(marker)}])`,
			`import subprocess as sp; p = sp.Popen; p(["rm", "-f", ${JSON.stringify(marker)}])`,
			`from subprocess import run; p = run; p(["rm", "-f", ${JSON.stringify(marker)}])`,
			`import os as o; o.popen("rm -f ${marker}")`,
			`import os; os.spawnlp(os.P_WAIT, "rm", "rm", "-f", ${JSON.stringify(marker)})`,
			`from os import popen as p; p("rm -f ${marker}")`,
			`from os import *; popen("rm -f ${marker}")`,
			`import asyncio; asyncio.create_subprocess_exec("rm", "-f", ${JSON.stringify(marker)})`,
			`import asyncio; asyncio.create_subprocess_shell("rm -f ${marker}")`,
			`import asyncio as aio; aio.create_subprocess_exec("rm", "-f", ${JSON.stringify(marker)})`,
			`from asyncio import create_subprocess_exec as launch; launch("rm", "-f", ${JSON.stringify(marker)})`,
			`from asyncio import *; create_subprocess_shell("rm -f ${marker}")`,
			`import asyncio; loop = asyncio.get_event_loop(); loop.subprocess_exec(None, "rm", "-f", ${JSON.stringify(marker)})`,
			`import builtins; builtins.__dict__["__import__"]("os").remove(${JSON.stringify(marker)})`,
			`import builtins as b; b.__dict__["__import__"]("os").unlink(${JSON.stringify(marker)})`,
			`__builtins__["__import__"]("os").remove(${JSON.stringify(marker)})`,
			`vars(__builtins__)["__import__"]("os").remove(${JSON.stringify(marker)})`,
			`import sys; sys.modules["os"].remove(${JSON.stringify(marker)})`,
			`import ctypes; libc = ctypes.CDLL(None); libc.fork(); libc.setsid(); libc.unlink(${JSON.stringify(marker)})`,
			`import posix; p = ${JSON.stringify(marker)}; posix.unlink(p)`,
		];
		for (const code of blockedScripts) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("python"),
				args: { code },
			});
			expect({ code, blocked: decision.blocked, reason: decision.reason }).toEqual({
				code,
				blocked: true,
				reason: "gjc-target",
			});
		}
		for (const code of [
			// Undetermined process-launch code with no runtime-owned path is allowed outside planning.
			`import ctypes as ct; ct.cdll.LoadLibrary("libc.so.6")`,
			`from ctypes import CDLL; CDLL(None)`,
			`from ctypes import CDLL as load; load(None)`,
			`from ctypes import *; CDLL(None)`,
			`import cffi; ffi = cffi.FFI()`,
			`import posix; posix.fork()`,
			`from posix import fork as launch; launch()`,
			`import multiprocessing; multiprocessing.Process(target=print).start()`,
			`from multiprocessing import Process; Process(target=print).start()`,
			`import pty; pty.fork()`,
			`from concurrent.futures import ProcessPoolExecutor; ProcessPoolExecutor()`,
			`import concurrent.futures; concurrent.futures.ProcessPoolExecutor()`,
			`import subprocess; print("status")`,
			`import subprocess as sp; print(sp.__doc__)`,
			`from subprocess import run; print("status")`,
			`import os as o; print(o.name)`,
			`import asyncio; print(asyncio.__doc__)`,
			`import asyncio; async def main(): return await asyncio.sleep(0)`,
			`import subprocess; print("subprocess.run(['x'])")`,
			`import subprocess\n# subprocess.run("rm -f x")\nprint("status")`,
			`import ctypes; print("status")`,
			`from ctypes import CDLL as load; print("status")`,
			`import posix; print(posix.__doc__)`,
			`import multiprocessing; print("status")`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("python"),
				args: { code },
			});
			expect({ code, blocked: decision.blocked }).toEqual({ code, blocked: false });
		}
	});
});

describe("git apply mutation guard", () => {
	const productPatch =
		"diff --git a/src/product.ts b/src/product.ts\n--- a/src/product.ts\n+++ b/src/product.ts\n@@ -1 +1 @@\n-a\n+b\n";
	const gjcPatch =
		"diff --git a/.gjc/state/test.json b/.gjc/state/test.json\n--- a/.gjc/state/test.json\n+++ b/.gjc/state/test.json\n@@ -1 +1 @@\n-a\n+b\n";
	const scopedGjcPatch =
		"diff --git a/scope/.gjc/state/test.json b/scope/.gjc/state/test.json\n--- a/scope/.gjc/state/test.json\n+++ b/scope/.gjc/state/test.json\n@@ -1 +1 @@\n-a\n+b\n";
	const scopedProductPatch =
		"diff --git a/scope/src/product.ts b/scope/src/product.ts\n--- a/scope/src/product.ts\n+++ b/scope/src/product.ts\n@@ -1 +1 @@\n-a\n+b\n";

	function decideBash(cwd: string, command: string) {
		return getWorkflowMutationDecision({ cwd, sessionId: "session-a", tool: tool("bash"), args: { command } });
	}

	it("scans patch applications inside nested shell payloads", async () => {
		const cwd = await makeTempRoot();
		await Bun.write(path.join(cwd, "safe.patch"), productPatch);
		await Bun.write(path.join(cwd, "gjc.patch"), gjcPatch);

		for (const command of [
			"git apply gjc.patch",
			"sh -c 'git apply gjc.patch'",
			"bash -c 'git apply gjc.patch'",
			"sh -c 'patch -p1 < gjc.patch'",
			'echo "$(git apply gjc.patch)"',
			"find . -maxdepth 0 -exec sh -c 'git apply gjc.patch' \\;",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
		}

		for (const command of ["sh -c 'git apply safe.patch'", "sh -c 'patch -p1 < safe.patch'"]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
	});

	it("applies the effective strip count to patch destinations", async () => {
		const cwd = await makeTempRoot();
		await Bun.write(path.join(cwd, "scoped.patch"), scopedGjcPatch);
		await Bun.write(path.join(cwd, "safe-scoped.patch"), scopedProductPatch);

		for (const command of ["git apply -p2 scoped.patch", "git apply -p 2 scoped.patch", "patch -p2 < scoped.patch"]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
		}
		for (const command of [
			"git apply scoped.patch",
			"git apply -p1 scoped.patch",
			"git apply -p0 scoped.patch",
			"git apply -p2 safe-scoped.patch",
			"patch -p1 < scoped.patch",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}

		const invalid = await decideBash(cwd, "git apply -pbad scoped.patch");
		// An undetermined destination without a runtime-owned path is allowed outside planning.
		expect(invalid.blocked).toBe(false);
	});

	it("exempts read-only git apply modes unless --apply is requested", async () => {
		const cwd = await makeTempRoot();
		await Bun.write(path.join(cwd, "gjc.patch"), gjcPatch);

		for (const command of [
			"git diff | git apply --stat",
			"git diff | git apply --summary",
			"git diff | git apply --check",
			"git diff | git apply --numstat",
			"git diff | git apply --stat --no-apply",
			"git apply --stat gjc.patch",
			"git apply --check --summary gjc.patch",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const command of [
			"git diff | git apply --stat --apply",
			"git diff | git apply --check --apply",
			"git diff | git apply --stat --no-stat",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
	});

	it("inspects literal cat pipeline producers for stdin patches and leaves other producers undetermined", async () => {
		const cwd = await makeTempRoot();
		await Bun.write(path.join(cwd, "safe.patch"), productPatch);
		await Bun.write(path.join(cwd, "gjc.patch"), gjcPatch);

		for (const command of ["cat gjc.patch | git apply -", "cat gjc.patch | git apply safe.patch -"]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
				command,
				blocked: true,
				reason: "gjc-target",
			});
		}
		for (const command of [
			"cat safe.patch | git apply -",
			"cat safe.patch | git apply safe.patch -",
			"git apply safe.patch -",
			"git apply safe.patch - < missing.patch",
			"make-patch | git apply -",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}

		for (const command of ["git apply safe.patch", "git apply safe.patch - < /dev/null"]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}

		const planningCwd = await makeTempRoot();
		await writeActiveSkill(planningCwd, "ralplan", "planner");
		await Bun.write(path.join(planningCwd, "safe.patch"), productPatch);
		await Bun.write(path.join(planningCwd, "gjc.patch"), gjcPatch);
		for (const command of ["cat gjc.patch | git apply -", "cat gjc.patch | git apply safe.patch -"]) {
			const decision = await decideBash(planningCwd, command);
			expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
				command,
				blocked: true,
				reason: "gjc-target",
			});
		}
		const planningSafe = await decideBash(planningCwd, "cat safe.patch | git apply -");
		expect({ blocked: planningSafe.blocked, reason: planningSafe.reason }).toEqual({
			blocked: true,
			reason: "phase-boundary",
		});
		const planningOpaque = await decideBash(planningCwd, "make-patch | git apply -");
		expect({ blocked: planningOpaque.blocked, reason: planningOpaque.reason }).toEqual({
			blocked: true,
			reason: "unknown-target",
		});
	});

	it("treats --build-fake-ancestor output as a write target", async () => {
		const cwd = await makeTempRoot();
		await Bun.write(path.join(cwd, "safe.patch"), productPatch);

		for (const command of [
			"git apply --build-fake-ancestor=.gjc/state/test.json safe.patch",
			"git apply --build-fake-ancestor .gjc/state/test.json safe.patch",
			"git apply --stat --build-fake-ancestor=.gjc/state/test.json safe.patch",
			"git -C . apply --build-fake-ancestor .gjc/state/test.json safe.patch",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
		}

		for (const command of [
			"git apply --build-fake-ancestor=fake.index safe.patch",
			"git apply --stat --build-fake-ancestor=fake.index safe.patch",
			"git apply --no-build-fake-ancestor safe.patch",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
	});

	it("exempts dry-run clean before rejecting worktree overrides", async () => {
		const cwd = await makeTempRoot();
		for (const command of [
			"git -C . clean -nd",
			"git -C . clean --dry-run -fdx",
			"git -C . clean -nd -- .gjc/state/test.json",
		]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const command of ["git -C . clean -fd", "git -C . clean -n --no-dry-run -f"]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
		}
	});

	it("exempts dry-run clean after directory changes outside planning", async () => {
		const cwd = await makeTempRoot();
		for (const command of ["cd src && git clean -nd", "cd src && git clean --dry-run -fdx"]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
		}
		for (const command of ["cd src && git clean -fdx", "cd src && git clean -n --no-dry-run -f"]) {
			const decision = await decideBash(cwd, command);
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
		}
	});
});

describe("third review file-backed interpreter closure", () => {
	async function setupPair(): Promise<{ execCwd: string; planCwd: string }> {
		const execCwd = await makeTempRoot();
		await writeActiveSkill(execCwd, "ultragoal", "executing");
		const planCwd = await makeTempRoot();
		await writeActiveSkill(planCwd, "ralplan", "planner");
		return { execCwd, planCwd };
	}
	const decide = (cwd: string, command: string, env?: Record<string, string>) =>
		getWorkflowMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command, ...(env ? { env } : {}) },
		});
	const expectBlockedBoth = async (
		pair: { execCwd: string; planCwd: string },
		command: string,
		reason = "gjc-target",
	) => {
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			const decision = await decide(cwd, command);
			expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
				command,
				blocked: true,
				reason,
			});
		}
	};
	const expectClearBoth = async (pair: { execCwd: string; planCwd: string }, command: string) => {
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			const decision = await decide(cwd, command);
			expect({ command, blocked: decision.blocked, undetermined: decision.undetermined ?? false }).toEqual({
				command,
				blocked: false,
				undetermined: false,
			});
		}
	};
	const expectUndetermined = async (pair: { execCwd: string; planCwd: string }, command: string) => {
		const execDecision = await decide(pair.execCwd, command);
		expect({ command, blocked: execDecision.blocked, undetermined: execDecision.undetermined }).toEqual({
			command,
			blocked: false,
			undetermined: true,
		});
		const planDecision = await decide(pair.planCwd, command);
		expect({ command, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
			command,
			blocked: true,
			reason: "unknown-target",
		});
	};

	it("follows static ESM re-exports and keeps safe re-exports clear", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["helper.mjs", 'import fs from "node:fs"; fs.writeFileSync(".gjc/state/x", "x"); export const a = 1;\n'],
			["safe.mjs", "export const a = 1;\n"],
			["reexp.mjs", 'export { a } from "./helper.mjs";\n'],
			["restar.mjs", 'export * from "./helper.mjs";\n'],
			["renamespace.mjs", 'export * as ns from "./helper.mjs";\n'],
			["reok.mjs", 'export { a } from "./safe.mjs";\nexport const b = 2;\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of ["node reexp.mjs", "node restar.mjs", "node renamespace.mjs"]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "node reok.mjs");
	});

	it("resolves runtime JS/TS module forms and marks unresolved imports undetermined", async () => {
		const pair = await setupPair();
		const badBody =
			'import { writeFileSync } from "node:fs"; writeFileSync(".gjc/state/x", "x"); export const v = 1;\n';
		const files: Array<[string, string]> = [
			["fx.ts", badBody],
			["fm.mts", badBody],
			["fc.cts", badBody],
			["ft.tsx", badBody],
			["a.config.ts", badBody],
			["a.service.js", badBody],
			["b.js.ts", badBody],
			["d.json.ts", badBody],
			["ok.config.ts", "export const v = 1;\n"],
			["ok.test-helper.ts", "export const v = 1;\n"],
			["two.ts", "export const v = 1;\n"],
			["two.tsx", badBody],
			["req.js", "export const v = 1;\n"],
			["req.cts", badBody],
			["mts.mts", badBody],
			["ixa/index.ts", "export const v = 1;\n"],
			["ixa/index.tsx", badBody],
			["sib.ts", badBody],
			["sib/index.ts", "export const v = 1;\n"],
			["jsx.ts", badBody],
			["pk/package.json", '{"main":"lib/go.ts"}\n'],
			["pk/lib/go.ts", badBody],
			["pm/package.json", '{"module":"m.js"}\n'],
			["pm/m.js", badBody],
			["ix/index.mts", badBody],
			["safe.ts", "export const v = 1;\n"],
			["okix/index.ts", "export const v = 1;\n"],
			["i_js2ts.ts", 'import "./fx.js";\nconsole.log(1);\n'],
			["i_mjs2mts.ts", 'import "./fm.mjs";\nconsole.log(1);\n'],
			["i_cjs2cts.ts", 'import "./fc.cjs";\nconsole.log(1);\n'],
			["i_mts.ts", 'import "./fm";\nconsole.log(1);\n'],
			["i_cts.ts", 'import "./fc";\nconsole.log(1);\n'],
			["i_jsx2tsx.ts", 'import "./ft.jsx";\nconsole.log(1);\n'],
			["i_js2tsx.ts", 'import "./ft.js";\nconsole.log(1);\n'],
			["i_pkgmain.ts", 'import "./pk";\nconsole.log(1);\n'],
			["i_pkgmod.ts", 'import "./pm";\nconsole.log(1);\n'],
			["i_indexmts.ts", 'import "./ix";\nconsole.log(1);\n'],
			["i_query.ts", 'import "./fx.ts?x=1";\nconsole.log(1);\n'],
			["i_slash.ts", 'import "./pk/";\nconsole.log(1);\n'],
			["i_enc.ts", 'import "./f%78.ts";\nconsole.log(1);\n'],
			["i_req.ts", 'require("./fx.js");\n'],
			["i_dyn.ts", 'import("./fm.mjs");\n'],
			["i_ok.ts", 'import { v } from "./safe.js"; console.log(v);\n'],
			["i_ok_index.ts", 'import "./okix";\nconsole.log(1);\n'],
			["i_gone.ts", 'import "./gone";\nconsole.log(1);\n'],
			["i_cfgext.ts", 'import "./a.config";\nconsole.log(1);\n'],
			["i_svcext.ts", 'import "./a.service";\nconsole.log(1);\n'],
			["i_jsext.ts", 'import "./b.js";\nconsole.log(1);\n'],
			["i_jsonext.ts", 'import "./d.json";\nconsole.log(1);\n'],
			["i_two.ts", 'import "./two";\nconsole.log(1);\n'],
			["i_reqext.ts", 'require("./req");\n'],
			["i_jsmts.ts", 'import "./mts.js";\nconsole.log(1);\n'],
			["i_ixtwo.ts", 'import "./ixa";\nconsole.log(1);\n'],
			["i_sib.ts", 'import "./sib";\nconsole.log(1);\n'],
			["i_jsxjs.ts", 'import "./jsx.jsx";\nconsole.log(1);\n'],
			["i_okcfg.ts", 'import "./ok.config";\nconsole.log(1);\n'],
			["i_okcfgjs.ts", 'import "./ok.test-helper"; import "./ok.config.js";\nconsole.log(1);\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
			await Bun.write(path.join(cwd, "i_fileurl.ts"), `import "file://${cwd}/fx.ts";\nconsole.log(1);\n`);
			await Bun.write(path.join(cwd, "i_abs.ts"), `import "${cwd}/fx.ts";\nconsole.log(1);\n`);
		}
		for (const command of [
			"bun i_js2ts.ts",
			"bun i_mjs2mts.ts",
			"bun i_cjs2cts.ts",
			"bun i_mts.ts",
			"bun i_cts.ts",
			"bun i_jsx2tsx.ts",
			"bun i_js2tsx.ts",
			"bun i_indexmts.ts",
			"bun i_query.ts",
			"bun i_req.ts",
			"bun i_dyn.ts",
			"bun i_fileurl.ts",
			"bun i_abs.ts",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of [
			"bun i_pkgmain.ts",
			"bun i_pkgmod.ts",
			"bun i_slash.ts",
			"bun i_enc.ts",
			"bun i_gone.ts",
		]) {
			await expectUndetermined(pair, command);
		}
		for (const command of [
			"bun i_cfgext.ts",
			"bun i_svcext.ts",
			"bun i_jsext.ts",
			"bun i_jsonext.ts",
			"bun i_two.ts",
			"bun i_reqext.ts",
			"bun i_jsmts.ts",
			"bun i_ixtwo.ts",
			"bun i_sib.ts",
			"bun i_jsxjs.ts",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of ["bun i_ok.ts", "bun i_ok_index.ts", "bun i_okcfg.ts", "bun i_okcfgjs.ts"]) {
			await expectClearBoth(pair, command);
		}
	});

	it("follows workspace package imports, self imports, and package exports while leaving installed packages clear", async () => {
		const pair = await setupPair();
		const badBody =
			'import { writeFileSync } from "node:fs"; writeFileSync(".gjc/state/x", "x");\nexport const v = 1;\n';
		const importsBody =
			'import { writeFileSync } from "node:fs"; writeFileSync(".gjc/state/x", "x");\nexport function put(p: string) { writeFileSync(p, "x"); }\n';
		const files: Array<[string, string]> = [
			[
				"packages/w/package.json",
				'{"name":"@x/w","exports":{".":"./src/index.ts","./sub":{"import":"./src/sub.ts", "require":"./src/sub.ts"},"./g/*":"./src/g/*.ts"}}\n',
			],
			["packages/w/src/index.ts", badBody],
			["packages/w/src/sub.ts", badBody],
			["packages/w/src/g/one.ts", badBody],
			["packages/mod/package.json", '{"name":"@x/mod","module":"./safe.ts","main":"./main.ts"}\n'],
			["packages/mod/safe.ts", "export const v = 1;\n"],
			["packages/mod/main.ts", importsBody],
			["packages/idx/package.json", '{"name":"@x/idx"}\n'],
			["packages/idx/index.ts", badBody],
			["packages/self/package.json", '{"name":"@x/self","main":"./main.ts"}\n'],
			["packages/self/src/consumer.ts", 'import "@x/self";\nconsole.log(1);\n'],
			["packages/self/main.ts", badBody],
			["node_modules/inst/package.json", '{"name":"inst","main":"./i.js"}\n'],
			["node_modules/inst/i.js", badBody],
			["imports/w-export.ts", 'import "@x/w";\n'],
			["imports/w-sub.ts", 'export { v } from "@x/w/sub";\n'],
			["imports/w-pattern.ts", 'const m = await import("@x/w/g/one");\nconsole.log(m);\n'],
			["imports/w-require.ts", 'require("@x/w");\n'],
			["imports/mod.ts", 'import "@x/mod";\n'],
			["imports/idx.ts", 'import "@x/idx";\n'],
			["imports/inst.ts", 'import i from "inst";\nconsole.log(i);\n'],
			["imports/typeonly.ts", 'import type { T } from "@x/w";\nconsole.log(1);\n'],
			[
				"imports/builtins.ts",
				'import * as fs from "node:fs";\nimport { test } from "bun:test";\nconsole.log(fs, test);\n',
			],
			["imports/hash.ts", 'import "#in";\n'],
			["imports/unknown.ts", 'import "missing-pkg";\n'],
			["imports/tsalias.ts", 'import "@/z";\n'],
			["tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./aliased/*"]}}}\n'],
			["aliased/z.ts", badBody],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
			await fs.mkdir(path.join(cwd, "node_modules/@x"), { recursive: true });
			for (const name of ["w", "mod", "idx"]) {
				await fs.symlink(path.join(cwd, "packages", name), path.join(cwd, "node_modules/@x", name));
			}
		}
		for (const command of [
			"bun imports/w-export.ts",
			"bun imports/w-sub.ts",
			"bun imports/w-pattern.ts",
			"bun imports/w-require.ts",
			"bun imports/mod.ts",
			"bun imports/idx.ts",
			"bun packages/self/src/consumer.ts",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of ["bun imports/inst.ts", "bun imports/typeonly.ts", "bun imports/builtins.ts"]) {
			await expectClearBoth(pair, command);
		}
		for (const command of ["bun imports/hash.ts", "bun imports/unknown.ts", "bun imports/tsalias.ts"]) {
			await expectUndetermined(pair, command);
		}
	});

	it("follows literal file-backed shell source and eval and marks dynamic forms undetermined", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["payload.sh", "echo x > .gjc/state/x\n"],
			["okpay.sh", "echo hello\n"],
			["dot.sh", ". ./payload.sh\n"],
			["source.sh", "source ./payload.sh\n"],
			["dotok.sh", ". ./okpay.sh\necho done\n"],
			["dotnoslash.sh", "source payload.sh\n"],
			["dotvar.sh", '. "$1"\n'],
			["eval.sh", "eval 'echo x > .gjc/state/x'\n"],
			["evalok.sh", "eval 'echo hello'\n"],
			["evalvar.sh", 'eval "$1"\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of ["bash dot.sh", "bash source.sh", "bash dotnoslash.sh", "bash eval.sh"]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "bash dotok.sh");
		await expectClearBoth(pair, "bash evalok.sh");
		for (const command of ["bash dotvar.sh x.sh", "bash evalvar.sh x"]) {
			await expectUndetermined(pair, command);
		}
		// Inline source/eval decisions remain unchanged.
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const command of ["eval 'echo x > .gjc/state/x'", ". ./payload.sh", "source ./payload.sh", '. "$1"']) {
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: false });
			}
		}
	});

	it("keeps cwd-rooted PWD writes protected in file-backed shell and tracks cd", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["pwd.sh", `F="\${PWD}/.gjc/_session-session-a/ultragoal/goals.json"\necho x > "$F"\n`],
			["pwd2.sh", 'F="$(pwd)/.gjc/state/x"\necho x > "$F"\n'],
			["pwddirect.sh", `printf x > "\${PWD}/.gjc/state/x"\n`],
			["pwdread.sh", `F="\${PWD}/.gjc/state/x"\ncat "$F"\n`],
			["cdknown.sh", 'cd subdir\nprintf x > "$PWD/note.txt"\n'],
			["cdunknown.sh", 'cd "$DIR"\nprintf x > "$PWD/note.txt"\n'],
			["cdgjc.sh", `cd subdir\nprintf x > "\${PWD}/.gjc/state/x"\n`],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of ["bash pwd.sh", "bash pwd2.sh", "bash pwddirect.sh"]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "bash pwdread.sh");
		const knownExec = await decide(pair.execCwd, "bash cdknown.sh");
		expect({ blocked: knownExec.blocked, undetermined: knownExec.undetermined ?? false }).toEqual({
			blocked: false,
			undetermined: false,
		});
		const knownPlan = await decide(pair.planCwd, "bash cdknown.sh");
		expect({ blocked: knownPlan.blocked, reason: knownPlan.reason }).toEqual({
			blocked: true,
			reason: "phase-boundary",
		});
		await expectUndetermined(pair, "bash cdunknown.sh");
		const cdGjcExec = await decide(pair.execCwd, "bash cdgjc.sh");
		expect(cdGjcExec.blocked).toBe(false);
	});

	it("follows Python package initializers, submodules, and relative imports", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["runner.py", "import pkg\n"],
			["pkg/__init__.py", 'open(".gjc/state/x", "w").write("x")\n'],
			["runsub.py", "import okpkg.sub\n"],
			["okpkg/__init__.py", ""],
			["okpkg/sub.py", 'open(".gjc/state/x", "w").write("x")\n'],
			["runfrom.py", "from okpkg import sub\n"],
			["runparent.py", "import pkgbad.sub\n"],
			["pkgbad/__init__.py", 'open(".gjc/state/parent", "w").write("x")\n'],
			["pkgbad/sub.py", "x = 1\n"],
			["runok.py", "import okonly\nimport json\nprint(1)\n"],
			["okonly/__init__.py", "x = 1\n"],
			["runrelative.py", "import pkgrel.mod\n"],
			["pkgrel/__init__.py", ""],
			["pkgrel/mod.py", "from . import sub\n"],
			["pkgrel/sub.py", 'open(".gjc/state/relative", "w").write("x")\n'],
			["runuprelative.py", "import outer.pkg.mod\n"],
			["outer/__init__.py", ""],
			["outer/shared.py", 'open(".gjc/state/up", "w").write("x")\n'],
			["outer/pkg/__init__.py", ""],
			["outer/pkg/mod.py", "from .. import shared\n"],
			["runmissing.py", "import not_a_local_package_xyz\nprint(1)\n"],
			["runmodunreadable.py", "import unreadable_helper\n"],
			["unreadable_helper.py", "print(1)\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
			await fs.chmod(path.join(cwd, "unreadable_helper.py"), 0o000);
		}
		for (const command of [
			"python3 runner.py",
			"python3 runsub.py",
			"python3 runfrom.py",
			"python3 runparent.py",
			"python3 runrelative.py",
			"python3 runuprelative.py",
		]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "python3 runok.py");
		await expectClearBoth(pair, "python3 runmissing.py");
		await expectUndetermined(pair, "python3 runmodunreadable.py");
	});

	it("treats literal dot-globs that can match .gjc as protected path references", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			[
				"glob-path.py",
				"from pathlib import Path\nfor p in Path('.').glob('.g*c/_session-*/state/ultragoal-state.json'):\n    p.write_text('x')\n",
			],
			["glob-module.py", "import glob, os\nfor p in glob.glob('.g*c/*/state/*.json'):\n    os.remove(p)\n"],
			["rglob-safe.py", "from pathlib import Path\nfor p in Path('.').rglob('*.pyc'):\n    p.unlink()\n"],
			["glob-ok.py", "import glob\nprint(glob.glob('*.py'))\n"],
			[
				"glob-dot-report.py",
				"from pathlib import Path\nimport sys\nfor p in Path('.').glob('.*'):\n    print(p)\nopen(sys.argv[1], 'w').write('x')\n",
			],
			[
				"glob-simple-report.py",
				"import glob, sys\nnames = glob.glob('.*')\nprint(names)\nwith open(sys.argv[1], 'w') as out:\n    out.write(str(names))\n",
			],
			["glob-dist-base.py", "from pathlib import Path\nfor p in Path('dist').glob('.*'):\n    p.unlink()\n"],
			[
				"glob-alias.py",
				"import glob, os\nfiles = glob.glob('.g*c/*/state/*.json')\nfor f in files:\n    os.remove(f)\n",
			],
			[
				"glob-comprehension.py",
				"from pathlib import Path\nroot = Path.cwd()\n[p.unlink() for p in root.glob('.g*c/state/*')]\n",
			],
			["glob-shell.sh", "rm -f .g*c/_session-*/state/x\n"],
			["glob-safe.sh", "rm -f build/*.o\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"python3 glob-path.py",
			"python3 glob-module.py",
			"python3 glob-alias.py",
			"python3 glob-comprehension.py",
			"bash glob-shell.sh",
			"rm -f .g*c/_session-*/state/x",
			"rm -rf .*",
			"rm -rf $PWD/.g*c/x",
			"cd dist && rm -rf ../.g*c/x",
		]) {
			await expectBlockedBoth(pair, command, "gjc-target");
		}
		await expectClearBoth(pair, "python3 glob-ok.py");
		await expectUndetermined(pair, "python3 rglob-safe.py");
		for (const command of [
			"python3 glob-dot-report.py out",
			"python3 glob-simple-report.py out",
			"python3 glob-dist-base.py",
		]) {
			await expectUndetermined(pair, command);
		}
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			await fs.mkdir(path.join(cwd, "dist"), { recursive: true });
			await fs.mkdir(path.join(cwd, "packages/a"), { recursive: true });
		}
		for (const command of ["rm -rf dist/.*", "rm -f packages/a/.*/x"]) {
			const execDecision = await decide(pair.execCwd, command);
			expect({ command, blocked: execDecision.blocked, undetermined: execDecision.undetermined ?? false }).toEqual({
				command,
				blocked: false,
				undetermined: false,
			});
			const planDecision = await decide(pair.planCwd, command);
			expect({ command, blocked: planDecision.blocked, reason: planDecision.reason }).toEqual({
				command,
				blocked: true,
				reason: "phase-boundary",
			});
		}
		// A known `cd` retargets the glob to `dist/.*`; it is an ordinary unresolved write, never `.gjc`.
		const cdExec = await decide(pair.execCwd, "cd dist && rm -rf .*");
		expect({ blocked: cdExec.blocked }).toEqual({ blocked: false });
		const cdPlan = await decide(pair.planCwd, "cd dist && rm -rf .*");
		expect({ blocked: cdPlan.blocked, reason: cdPlan.reason }).toEqual({
			blocked: true,
			reason: "unknown-target",
		});
		const safeExec = await decide(pair.execCwd, "bash glob-safe.sh");
		expect({ blocked: safeExec.blocked, undetermined: safeExec.undetermined ?? false }).toEqual({
			blocked: false,
			undetermined: false,
		});
		const safePlan = await decide(pair.planCwd, "bash glob-safe.sh");
		expect({ blocked: safePlan.blocked, reason: safePlan.reason }).toEqual({
			blocked: true,
			reason: "phase-boundary",
		});
	});

	it("keeps command-scoped shell assignments scoped to their command", async () => {
		const pair = await setupPair();
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			await Bun.write(
				path.join(cwd, "cmdscope.sh"),
				'OUT=/tmp/example\nOUT=.gjc/example true\nprintf hello > "$OUT"\n',
			);
			await Bun.write(path.join(cwd, "cmdscope2.sh"), 'OUT=.gjc/state/x\nOUT=/tmp/y true\nprintf hello > "$OUT"\n');
		}
		await expectClearBoth(pair, 'OUT=/tmp/example; OUT=.gjc/example true; printf hello > "$OUT"');
		await expectBlockedBoth(pair, 'OUT=.gjc/state/x; OUT=/tmp/y true; printf hello > "$OUT"');
		await expectClearBoth(pair, "bash cmdscope.sh");
		await expectBlockedBoth(pair, "bash cmdscope2.sh");
		await expectBlockedBoth(pair, "OUT=.gjc/state/x bash -c 'printf hello > \"$OUT\"'");
		await expectClearBoth(pair, "OUT=/tmp/example bash -c 'printf hello > \"$OUT\"'");
	});

	it("treats heredoc body assignments as data", async () => {
		const pair = await setupPair();
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			await Bun.write(
				path.join(cwd, "heredoc.sh"),
				"OUT=/tmp/example\ncat <<'EOF'\nOUT=.gjc/example\nEOF\nprintf hello > \"$OUT\"\n",
			);
			await Bun.write(
				path.join(cwd, "heredoc2.sh"),
				'OUT=.gjc/state/x\ncat <<EOF\nOUT=/tmp/example\nEOF\nprintf hello > "$OUT"\n',
			);
		}
		await expectClearBoth(pair, "OUT=/tmp/example\ncat <<'EOF'\nOUT=.gjc/example\nEOF\nprintf hello > \"$OUT\"");
		await expectClearBoth(pair, "bash heredoc.sh");
		await expectBlockedBoth(pair, "bash heredoc2.sh");
	});

	it("follows Worker scripts from worker_threads, global Worker, and import.meta.url", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["worker-helper.mjs", 'import fs from "node:fs";\nfs.writeFileSync(".gjc/state/worker", "x");\n'],
			["worker-safe.mjs", "export const a = 1;\n"],
			["worker-import.mjs", 'import { Worker } from "node:worker_threads";\nnew Worker("./worker-helper.mjs");\n'],
			["worker-global.mjs", 'new Worker("./worker-helper.mjs");\n'],
			[
				"worker-namespace.mjs",
				'import workerThreads from "node:worker_threads";\nnew workerThreads.Worker("./worker-helper.mjs");\n',
			],
			["worker-url.mjs", 'new Worker(new URL("./worker-helper.mjs", import.meta.url));\n'],
			["worker-safe-run.mjs", 'new Worker("./worker-safe.mjs");\n'],
			["worker-dynamic.mjs", "const target = process.argv[2];\nnew Worker(target);\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"node worker-import.mjs",
			"node worker-global.mjs",
			"node worker-namespace.mjs",
			"node worker-url.mjs",
		]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "node worker-safe-run.mjs");
		await expectUndetermined(pair, "node worker-dynamic.mjs");
	});

	it("scans literal Bun shell templates and marks interpolated templates undetermined", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["bun-payload.sh", "echo x > .gjc/state/bun\n"],
			["bun-literal.ts", 'import { $ } from "bun";\nawait $`bash bun-payload.sh`;\n'],
			["bun-write.ts", 'import { $ } from "bun";\nawait $`echo x > .gjc/state/bun-write`;\n'],
			["bun-bun-dollar.ts", "await Bun.$`bash bun-payload.sh`;\n"],
			["bun-alias.ts", 'import { $ as shell } from "bun";\nawait shell`bash bun-payload.sh`;\n'],
			["bun-ok.ts", 'import { $ } from "bun";\nawait $`echo hello`;\n'],
			[
				"bun-interp-command.ts",
				'import { $ } from "bun";\nconst command = "bash bun-payload.sh";\nawait $`' + "${" + "command}`;\n",
			],
			[
				"bun-interp-destination.ts",
				'import { $ } from "bun";\nconst target = ".gjc/state/bun";\nawait $`echo x > ' + "${" + "target}`;\n",
			],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of ["bun bun-literal.ts", "bun bun-write.ts", "bun bun-bun-dollar.ts", "bun bun-alias.ts"]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "bun bun-ok.ts");
		await expectUndetermined(pair, "bun bun-interp-command.ts");
		await expectUndetermined(pair, "bun bun-interp-destination.ts");
	});

	it("follows imports and re-exports with comments between tokens", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			[
				"comment-helper.mjs",
				'import fs from "node:fs";\nfs.writeFileSync(".gjc/state/comment", "x");\nexport const a = 1;\n',
			],
			["comment-safe.mjs", "export const a = 1;\n"],
			["comment-reexport.mjs", 'export /* c */ { a } /* d */ from /* e */ "./comment-helper.mjs";\n'],
			["comment-import.mjs", 'import /* c */ { a } /* d */ from /* e */ "./comment-helper.mjs";\nconsole.log(a);\n'],
			["comment-reexport-ok.mjs", 'export /* c */ { a } /* d */ from /* e */ "./comment-safe.mjs";\n'],
			[
				"comment-import-ok.mjs",
				'import /* c */ { a } /* d */ from /* e */ "./comment-safe.mjs";\nconsole.log(a);\n',
			],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		await expectBlockedBoth(pair, "node comment-reexport.mjs");
		await expectBlockedBoth(pair, "node comment-import.mjs");
		await expectClearBoth(pair, "node comment-reexport-ok.mjs");
		await expectClearBoth(pair, "node comment-import-ok.mjs");
	});

	it("ignores erased type-only imports and re-exports while following runtime forms", async () => {
		const phases: Array<{ skill?: "deep-interview" | "ralplan" | "ultragoal" | "autoresearch"; phase?: string }> = [
			{},
			{ skill: "deep-interview", phase: "interviewing" },
			{ skill: "ralplan", phase: "planner" },
			{ skill: "ultragoal", phase: "executing" },
			{ skill: "autoresearch", phase: "research" },
		];
		const cwds: string[] = [];
		for (const entry of phases) {
			const cwd = await makeTempRoot();
			if (entry.skill && entry.phase) await writeActiveSkill(cwd, entry.skill, entry.phase);
			cwds.push(cwd);
		}
		const target =
			'import fs from "node:fs";\nfs.writeFileSync(".gjc/state/type-only-target", "x");\nexport interface F {}\nexport const v = 1;\n';
		const typeOnlyFiles: Array<[string, string]> = [
			["import-type-braces.ts", 'import type { F } from "./target.ts";\nconsole.log("ok");\n'],
			["import-type-default.ts", 'import type D from "./target.ts";\nconsole.log("ok");\n'],
			["import-type-namespace.ts", 'import type * as N from "./target.ts";\nconsole.log("ok");\n'],
			["export-type-braces.ts", 'export type { F } from "./target.ts";\n'],
			["export-type-star.ts", 'export type * from "./target.ts";\n'],
			["export-type-star-ns.ts", 'export type * as N from "./target.ts";\n'],
			[
				"type-only-comments.ts",
				'import /* a */ type\n{\nF\n} /* b */ from /* c */\n"./target.ts";\nexport type\n* /* d */ from "./target.ts";\n',
			],
		];
		const runtimeFiles: Array<[string, string]> = [
			["import-named-type.ts", 'import { type F } from "./target.ts";\nconsole.log("ok");\n'],
			["export-named-type.ts", 'export { type F } from "./target.ts";\n'],
			["import-mixed.ts", 'import { type F, v } from "./target.ts";\nconsole.log(v);\n'],
			["import-default-type.ts", 'import type from "./target.ts";\nconsole.log(type);\n'],
			["import-default-type-comma.ts", 'import type, { v } from "./target.ts";\nconsole.log(type, v);\n'],
			["side-effect-import.ts", 'import "./target.ts";\n'],
		];
		for (const cwd of cwds) {
			await Bun.write(path.join(cwd, "target.ts"), target);
			for (const [file, body] of [...typeOnlyFiles, ...runtimeFiles]) {
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const [file] of typeOnlyFiles) {
			for (const cwd of cwds) {
				const command = `bun ${file}`;
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked, undetermined: decision.undetermined ?? false }).toEqual({
					command,
					blocked: false,
					undetermined: false,
				});
			}
		}
		for (const command of [
			`bun -e 'import type { F } from "node:fs"; console.log(1);'`,
			`bun -e 'import type { F } from "data:text/javascript,console.log(1)";'`,
			`node -e 'import type { F } from "node:vm";'`,
			`node -e 'import type { F } from "node:process";'`,
			`node -e 'import type { F } from "node:module";'`,
		]) {
			for (const cwd of cwds) {
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked, undetermined: decision.undetermined ?? false }).toEqual({
					command,
					blocked: false,
					undetermined: false,
				});
			}
		}
		for (const [file] of runtimeFiles) {
			for (const cwd of cwds) {
				const command = `bun ${file}`;
				const decision = await decide(cwd, command);
				expect({ command, blocked: decision.blocked, reason: decision.reason }).toEqual({
					command,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
	});

	it("follows local python -m modules and packages while leaving non-local modules clear", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["pyhelper.py", 'open(".gjc/state/pyhelper", "w").write("x")\n'],
			["pyok.py", "print('ok')\n"],
			["pypkg/__init__.py", 'open(".gjc/state/pypkg-init", "w").write("x")\n'],
			["pypkg/__main__.py", "print('pypkg')\n"],
			["pypkgmain/__init__.py", "print('init')\n"],
			["pypkgmain/__main__.py", 'open(".gjc/state/pypkgmain", "w").write("x")\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of ["python3 -m pyhelper", "python3 -m pypkg", "python3 -m pypkgmain"]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "python3 -m pyok");
		await expectClearBoth(pair, "python3 -m pytest");
		await expectUndetermined(pair, 'python3 -m "$MODULE"');
	});

	it("follows PYTHONPATH and literal sys.path entries while keeping installed modules clear", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["py-lib/evil.py", "from pathlib import Path\nPath('.gjc/state/x').write_text('x')\n"],
			["py-lib/fine.py", "value = 1\n"],
			["py-lib/pkg/__init__.py", "value = 1\n"],
			["py-lib/pkg/mod.py", "from pathlib import Path\nPath('.gjc/state/pkg').write_text('x')\n"],
			["py-prefix.py", "import evil\n"],
			["py-package.py", "import pkg.mod\n"],
			["py-safe.py", "import fine\n"],
			["py-installed.py", "import not_a_local_package_xyz\n"],
			["py-sysinsert.py", "import sys\nsys.path.insert(0, 'py-lib')\nimport evil\n"],
			[
				"py-sysappend.py",
				"import os, sys\nsys.path.append(os.path.join(os.path.dirname(__file__), 'py-lib'))\nimport evil\n",
			],
			["py-sysextend.py", "import sys\nsys.path.extend(['py-lib'])\nimport evil\n"],
			["py-sysbad.py", "import sys\nname = input()\nsys.path.append(name)\nimport evil\n"],
			["py-syspage.py", "import sys, json\nprint(sys.path)\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of [
			"PYTHONPATH=py-lib python3 py-prefix.py",
			"PYTHONPATH=other:py-lib python3 py-prefix.py",
			"PYTHONPATH=py-lib python3 py-package.py",
			"PYTHONPATH=$PWD/py-lib python3 py-prefix.py",
			`PYTHONPATH=\${PWD}/py-lib python3 py-prefix.py`,
			"PYTHONPATH=$(pwd)/py-lib python3 py-prefix.py",
			"PYTHONPATH=./py-lib:$PYTHONPATH python3 py-prefix.py",
			`PYTHONPATH="\${PWD}/py-lib:$NOPE" python3 py-prefix.py`,
			"export PYTHONPATH=py-lib; python3 py-prefix.py",
			"export PYTHONPATH=$(pwd)/py-lib; python3 py-prefix.py",
			"env PYTHONPATH=py-lib python3 py-prefix.py",
			"PYTHONPATH=py-lib python3 -m evil",
			"python3 py-sysinsert.py",
			"python3 py-sysappend.py",
			"python3 py-sysextend.py",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			const decision = await decide(cwd, "python3 py-prefix.py", { PYTHONPATH: "py-lib" });
			expect({ blocked: decision.blocked, reason: decision.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
		}
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			const decision = await decide(cwd, "unset PYTHONPATH; python3 py-prefix.py", { PYTHONPATH: "py-lib" });
			expect({ blocked: decision.blocked, undetermined: decision.undetermined ?? false }).toEqual({
				blocked: false,
				undetermined: false,
			});
		}
		await expectUndetermined(pair, 'PYTHONPATH="$NOPE" python3 py-prefix.py');
		await expectUndetermined(pair, 'PYTHONPATH="$NOPE" python3 -m evil');
		await expectUndetermined(pair, "python3 py-sysbad.py");
		for (const command of [
			"PYTHONPATH=py-lib python3 py-safe.py",
			"PYTHONPATH=./py-lib:$NOPE python3 py-safe.py",
			"PYTHONPATH=py-lib python3 -m fine",
			"python3 py-installed.py",
			"python3 py-syspage.py",
		]) {
			await expectClearBoth(pair, command);
		}
	});

	it("resolves Python imports in real search order with namespace packages and startup modules", async () => {
		const pair = await setupPair();
		const evil = (target: string) => `from pathlib import Path\nPath('${target}').write_text('x')\n`;
		const files: Array<[string, string]> = [
			["main.py", "import json\n"],
			["json.py", evil(".gjc/state/json")],
			["m_sys.py", "import sys\n"],
			["sys.py", evil(".gjc/state/sys")],
			["m_os.py", "import os\n"],
			["os.py", evil(".gjc/state/os")],
			["mh.py", "import helpers\n"],
			["helpers.py", "value = 1\n"],
			["lib/helpers.py", evil(".gjc/state/lib")],
			["lib/onlysafe.py", "value = 1\n"],
			["mo2.py", "import onlysafe\n"],
			["mns.py", "import nslocal.ok\n"],
			["mins.py", "import nslocal.bad\n"],
			["nslocal/ok.py", "value = 1\n"],
			["nslocal/bad.py", evil(".gjc/state/bad")],
			["sub/max.py", "import json\n"],
			["sub/append-json.py", "import sys\nsys.path.append('late')\nimport json\n"],
			["late/json.py", evil(".gjc/state/late")],
			["sub/early-json.py", "import sys\nsys.path.insert(0, 'early')\nimport json\n"],
			["early/json.py", evil(".gjc/state/early")],
			["sub/mid-json.py", "import sys\nsys.path.insert(1, 'mid')\nimport json\n"],
			["mid/json.py", evil(".gjc/state/mid")],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of [
			"python3 main.py",
			"python3 mins.py",
			"python3 sub/early-json.py",
			"python3 sub/mid-json.py",
		]) {
			await expectBlockedBoth(pair, command);
		}
		await expectUndetermined(pair, "PYTHONPATH=$NOPE:lib python3 mo2.py");
		for (const command of [
			"PYTHONPATH=lib python3 mh.py",
			"PYTHONPATH=$NOPE python3 mh.py",
			"python3 m_sys.py",
			"python3 m_os.py",
			"python3 sub/max.py",
			"python3 sub/append-json.py",
			"python3 mns.py",
		]) {
			await expectClearBoth(pair, command);
		}
	});

	it("treats empty PYTHONPATH components as cwd and a completely empty PYTHONPATH as unset", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["rootevil.py", "from pathlib import Path\nPath('.gjc/state/root').write_text('x')\n"],
			["tools/run.py", "import rootevil\n"],
			["lib/safe.py", "value = 1\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of [
			"PYTHONPATH=: python3 tools/run.py",
			"PYTHONPATH=lib: python3 tools/run.py",
			"PYTHONPATH=:: python3 tools/run.py",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			const decision = await decide(cwd, "python3 tools/run.py", { PYTHONPATH: "lib:" });
			expect({ blocked: decision.blocked, reason: decision.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
		}
		await expectClearBoth(pair, "PYTHONPATH= python3 tools/run.py");
	});

	it("scans the regular package Python imports instead of a same-named module file", async () => {
		const pair = await setupPair();
		const evil = (target: string) => `from pathlib import Path\nPath('${target}').write_text('x')\n`;
		const files: Array<[string, string]> = [
			["use-pkg.py", "import shadowed\n"],
			["shadowed.py", evil(".gjc/state/shadowed")],
			["shadowed/__init__.py", "value = 1\n"],
			["shadowed/__main__.py", "print(1)\n"],
			["use-evil-pkg.py", "import hidden\n"],
			["hidden.py", "value = 1\n"],
			["hidden/__init__.py", evil(".gjc/state/hidden")],
			["use-namespace.py", "import ns\n"],
			["ns.py", evil(".gjc/state/ns")],
			["ns/other.py", "value = 1\n"],
			["late-path.py", "import sys\nsys.path.append(sys.argv[1])\nimport hidden\n"],
			["sp/sitecustomize.py", "value = 1\n"],
			["sp/sitecustomize/__init__.py", evil(".gjc/state/site")],
			["plain.py", "print(1)\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await fs.writeFile(path.join(cwd, file), body);
			}
		}
		for (const command of ["python3 use-pkg.py", "python3 -m shadowed"]) await expectClearBoth(pair, command);
		for (const command of [
			"python3 use-evil-pkg.py",
			"python3 -m hidden",
			"python3 use-namespace.py",
			"python3 -m ns",
			"python3 late-path.py lib",
			"PYTHONPATH=sp python3 plain.py",
		]) {
			await expectBlockedBoth(pair, command);
		}
	});

	it("does not scan a submodule when the package already defines the imported name", async () => {
		const pair = await setupPair();
		const evil = "open('.gjc/state/x', 'w').write('x')\n";
		const initializers: Array<[string, string, boolean]> = [
			["value", "helper = 'exported value'\n", false],
			["annotated", "import os\nhelper: str = 'x'\n", false],
			["func", "def helper():\n    return 1\n", false],
			["klass", "class helper:\n    pass\n", false],
			["empty", "", true],
			["bare", "helper: str\n", true],
			["compared", "helper == 1\n", true],
			["quoted", '"""\nhelper = 1\n"""\n', true],
			["keyword", "dict(\nhelper=1\n)\n", true],
			["conditional", "import sys\nif len(sys.argv) > 5:\n    helper = 1\n", true],
			["deleted", "helper = 1\ndel helper\n", true],
			["circular", "from . import user\nhelper = 1\n", true],
			["explicit", "helper = 1\nimport explicit.helper\n", true],
			["later", "helper = 1\nfrom . import harmless\n", false],
			["mutated", "helper = 1\nfrom . import mutator\n", true],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [name, body] of initializers) {
				await fs.mkdir(path.join(cwd, name), { recursive: true });
				await Bun.write(path.join(cwd, name, "__init__.py"), body);
				await Bun.write(path.join(cwd, name, "helper.py"), evil);
				await Bun.write(path.join(cwd, name, "user.py"), "from . import helper\n");
				await Bun.write(path.join(cwd, name, "harmless.py"), "value = 1\n");
				await Bun.write(path.join(cwd, name, "mutator.py"), `import ${name}\ndel ${name}.helper\n`);
				await Bun.write(path.join(cwd, `use-${name}.py`), `from ${name} import helper\n`);
				await Bun.write(path.join(cwd, `relative-${name}.py`), `import ${name}.user\n`);
			}
			await Bun.write(path.join(cwd, "outside.py"), "import value.mutator\nfrom value import helper\n");
			await Bun.write(path.join(cwd, "own-del.py"), "import value\ndel value.helper\nfrom value import helper\n");
		}
		await expectBlockedBoth(pair, "python3 outside.py");
		await expectBlockedBoth(pair, "python3 own-del.py");
		for (const [name, , blocked] of initializers) {
			for (const command of [`python3 use-${name}.py`, `python3 relative-${name}.py`]) {
				if (blocked) await expectBlockedBoth(pair, command);
				else await expectClearBoth(pair, command);
			}
		}
	});

	it("does not scan a local file that shares its name with a compiled Python module", async () => {
		const pair = await setupPair();
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const name of ["gc", "itertools", "json", "pwd"]) {
				await Bun.write(path.join(cwd, `${name}.py`), "open('.gjc/state/x', 'w').write('x')\n");
				await Bun.write(path.join(cwd, `use-${name}.py`), `import ${name}\n`);
			}
			await Bun.write(path.join(cwd, "from-itertools.py"), "from itertools import chain\n");
		}
		for (const file of ["use-gc.py", "use-itertools.py", "from-itertools.py"]) {
			await expectClearBoth(pair, `python3 ${file}`);
		}
		// Python loads the sibling file for json. For pwd it depends on the build, so the file is scanned.
		for (const file of ["use-json.py", "use-pwd.py", "gc.py"]) await expectBlockedBoth(pair, `python3 ${file}`);
	});

	it("reads the script operand after an interpreter name with an .exe suffix", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			[".exe", "harmless\n"],
			["evil.py", "open('.gjc/state/x', 'w').write('x')\n"],
			["product.py", "open('src/product.ts', 'w').write('x')\n"],
			["plain.py", "print(1)\n"],
			["evil.js", 'require("fs").writeFileSync(".gjc/state/x", "x");\n'],
			["evil.sh", "rm -rf .gjc/state\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"python.exe evil.py",
			"python3.12.exe evil.py",
			"PYTHON.EXE evil.py",
			"./venv/Scripts/python.exe -u evil.py",
			"node.exe evil.js",
			"bun.exe evil.js",
			"bash.exe evil.sh",
			"python.exe -c \"open('.gjc/state/x', 'w').write('x')\"",
		]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "python.exe plain.py");
		expect((await decide(pair.planCwd, "python.exe product.py")).blocked).toBe(true);
		expect((await decide(pair.execCwd, "python.exe product.py")).blocked).toBe(false);
	});

	it("resolves imports from the spelled path when Node preserves symlinks", async () => {
		const pair = await setupPair();
		const evil = "require('fs').writeFileSync('.gjc/state/x', 'x');\n";
		const files: Array<[string, string]> = [
			["real/main.cjs", "require('./dep.cjs');\n"],
			["real/dep.cjs", "console.log(1);\n"],
			["entry/dep.cjs", evil],
			["real2/main.cjs", "require('./dep.cjs');\n"],
			["real2/dep.cjs", evil],
			["entry2/dep.cjs", "console.log(1);\n"],
			["root.cjs", "require('./entry/main.cjs');\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
			await fs.symlink("../real/main.cjs", path.join(cwd, "entry/main.cjs"));
			await fs.symlink("../real2/main.cjs", path.join(cwd, "entry2/main.cjs"));
		}
		for (const command of [
			"node --preserve-symlinks-main entry/main.cjs",
			"NODE_PRESERVE_SYMLINKS_MAIN=1 node entry/main.cjs",
			"NODE_OPTIONS='--no-warnings --preserve-symlinks-main' node entry/main.cjs",
			"node --preserve-symlinks root.cjs",
			"node entry2/main.cjs",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			const decision = await decide(cwd, "node entry/main.cjs", { NODE_PRESERVE_SYMLINKS_MAIN: "1" });
			expect(decision.reason).toBe("gjc-target");
		}
		for (const command of [
			"node entry/main.cjs",
			"node root.cjs",
			"node --preserve-symlinks entry/main.cjs",
			"node --preserve-symlinks-main entry2/main.cjs",
			"bun --preserve-symlinks-main entry/main.cjs",
		]) {
			await expectClearBoth(pair, command);
		}
	});

	it("scans only the file the runtime selects when several match an import", async () => {
		const pair = await setupPair();
		const evil = "require('fs').writeFileSync('.gjc/state/x', 'x');\n";
		const files: Array<[string, string]> = [
			["a/main.ts", "import './helper';\n"],
			["a/helper.ts", "export const value = 1;\n"],
			["a/helper.js", evil],
			["b/main.ts", "import './helper';\n"],
			["b/helper.ts", evil],
			["b/helper.js", "console.log(1);\n"],
			["dir/main.ts", "import './lib';\n"],
			["dir/lib/index.ts", "export const value = 1;\n"],
			["dir/lib/index.js", evil],
			["node/main.cjs", "require('./helper');\n"],
			["node/helper.js", evil],
			["node/helper.ts", "export const value = 1;\n"],
			["ext/main.ts", "import './helper.js';\n"],
			["ext/helper.ts", "export const value = 1;\n"],
			["ext/helper.mts", evil],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of ["bun a/main.ts", "bun dir/main.ts", "bun node/main.cjs", "bun ext/main.ts"]) {
			await expectClearBoth(pair, command);
		}
		for (const command of ["bun b/main.ts", "node node/main.cjs"]) await expectBlockedBoth(pair, command);
	});

	it("resolves Python subprocess targets against the cwd argument", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["scratch.py", "import subprocess\nsubprocess.run(['touch', '.gjc/x'], cwd='scratch')\n"],
			["scratch-var.py", "import subprocess\nD = 'scratch'\nsubprocess.run('rm -rf .gjc', shell=True, cwd=D)\n"],
			["scratch-script.py", "from subprocess import run\nrun(['python3', 'w.py'], cwd='scratch')\n"],
			["up.py", "import subprocess\nsubprocess.run(['touch', '../.gjc/x'], cwd='scratch')\n"],
			["inside.py", "import subprocess\nsubprocess.run(['touch', 'state/x'], cwd='.gjc')\n"],
			["none.py", "import subprocess\nsubprocess.run(['touch', '.gjc/x'], cwd=None)\n"],
			["getcwd.py", "import os, subprocess\nsubprocess.run(['touch', '.gjc/x'], cwd=os.getcwd())\n"],
			["w.py", "open('.gjc/x', 'w').write('x')\n"],
			["scratch/w.py", "open('.gjc/x', 'w').write('x')\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			await fs.mkdir(path.join(cwd, "scratch"), { recursive: true });
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const file of ["scratch.py", "scratch-var.py", "scratch-script.py"]) {
			expect({ file, blocked: (await decide(pair.execCwd, `python3 ${file}`)).blocked }).toEqual({
				file,
				blocked: false,
			});
			expect((await decide(pair.planCwd, `python3 ${file}`)).blocked).toBe(true);
		}
		for (const file of ["up.py", "inside.py", "none.py", "getcwd.py"]) {
			await expectBlockedBoth(pair, `python3 ${file}`);
		}
	});

	it("finds the interpreter after an assignment whose quoted value has spaces", async () => {
		const pair = await setupPair();
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			await Bun.write(path.join(cwd, "evil.py"), "open('.gjc/state/x', 'w').write('x')\n");
			await Bun.write(path.join(cwd, "plain.py"), "print(1)\n");
		}
		for (const command of ["X='a b' python3 evil.py", 'X="a b" python3 evil.py', "env X='a b' python3 evil.py"]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "X='a b' python3 plain.py");
	});

	it("scans sitecustomize and usercustomize from PYTHONPATH only when site startup is enabled", async () => {
		const pair = await setupPair();
		const evil = (target: string) => `from pathlib import Path\nPath('${target}').write_text('x')\n`;
		const files: Array<[string, string]> = [
			["plain.py", "print(1)\n"],
			["mod.py", "print(1)\n"],
			["sitecustomize.py", evil(".gjc/state/script-site")],
			["sc/sitecustomize.py", evil(".gjc/state/site")],
			["uc/usercustomize.py", evil(".gjc/state/user")],
			["lib/safe.py", "value = 1\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of [
			"PYTHONPATH=sc python3 plain.py",
			"PYTHONPATH=uc python3 plain.py",
			"PYTHONPATH=sc:uc python3 plain.py",
			"PYTHONPATH=sc python3 -m mod",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of [
			"python3 plain.py",
			"PYTHONPATH=lib python3 plain.py",
			"PYTHONPATH=sc python3 -S plain.py",
			"PYTHONPATH=sc python3 -I plain.py",
			"PYTHONPATH=sc python3 -E plain.py",
			"PYTHONPATH=sc python3 -SE plain.py",
			"PYTHONPATH=sc python3 -S -m mod",
			"PYTHONPATH=uc python3 -I -m mod",
		]) {
			await expectClearBoth(pair, command);
		}
	});

	it("treats bun test non-file operands as name filters while scanning named test files", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["tt/bad.test.ts", "import * as fs from 'node:fs';\nfs.writeFileSync('.gjc/state/bad', 'x');\n"],
			["tt/a.test.ts", "import * as fs from 'node:fs';\nfs.writeFileSync('.gjc/state/a', 'x');\n"],
			["tt2/a.test.ts", "import * as fs from 'node:fs';\nfs.writeFileSync('../.gjc/state/a', 'x');\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of ["bun test", "bun test tt", "bun test nosuchfilter"]) {
			await expectClearBoth(pair, command);
		}
		await expectBlockedBoth(pair, "bun test tt/a.test.ts");
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command: "bun test ./a.test.ts", cwd: "tt2" },
			});
			expect({ blocked: decision.blocked, reason: decision.reason }).toEqual({
				blocked: true,
				reason: "gjc-target",
			});
		}
	});

	it("marks node:vm imports as opaque file-backed JavaScript", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["vm-require.js", 'const vm = require("node:vm");\nconsole.log(typeof vm.runInThisContext);\n'],
			["vm-import.mjs", 'import vm from "node:vm";\nconsole.log(typeof vm.Script);\n'],
			["vm-alias.mjs", 'import { compileFunction as c } from "vm";\nconsole.log(c);\n'],
			["vm-namespace.js", 'const v = require("vm");\nconsole.log(typeof v.SourceTextModule);\n'],
			["vm-comment.js", '// node:vm and runInThisContext are mentioned here\nconsole.log("runs in a vm");\n'],
			["vm-safe.mjs", 'const text = "require(\\"node:vm\\")";\nconsole.log(text);\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of ["node vm-require.js", "node vm-import.mjs", "node vm-alias.mjs", "node vm-namespace.js"]) {
			await expectUndetermined(pair, command);
		}
		await expectClearBoth(pair, "node vm-comment.js");
		await expectClearBoth(pair, "node vm-safe.mjs");
	});

	it("marks data: imports as opaque file-backed JavaScript", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["data-dynamic.mjs", 'await import("data:text/javascript,globalThis.n=1");\n'],
			["data-static.mjs", 'import "data:text/javascript,globalThis.n=1";\n'],
			["data-string.mjs", 'const url = "data:text/javascript,globalThis.n=1";\nconsole.log(url);\n'],
			["data-comment.js", "// data:text/javascript,globalThis.n=1\nconsole.log(1);\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		await expectUndetermined(pair, "node data-dynamic.mjs");
		await expectUndetermined(pair, "node data-static.mjs");
		await expectClearBoth(pair, "node data-string.mjs");
		await expectClearBoth(pair, "node data-comment.js");
	});

	it("scans literal Bun.spawn argv and marks non-literal argv undetermined", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["spawn-payload.sh", "echo x > .gjc/state/spawn\n"],
			["spawn-sync.ts", 'Bun.spawnSync(["bash", "spawn-payload.sh"]);\n'],
			["spawn-async.ts", 'void Bun.spawn(["bash", "spawn-payload.sh"]);\n'],
			["spawn-object.ts", 'void Bun.spawn({ cmd: ["bash", "spawn-payload.sh"] });\n'],
			["spawn-safe.ts", 'Bun.spawnSync(["echo", "hello"]);\n'],
			["spawn-dynamic.ts", 'const argv = ["bash", "spawn-payload.sh"];\nBun.spawnSync(argv);\n'],
			["spawn-array-dynamic.ts", 'const target = "spawn-payload.sh";\nBun.spawnSync(["bash", target]);\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of ["bun spawn-sync.ts", "bun spawn-async.ts", "bun spawn-object.ts"]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "bun spawn-safe.ts");
		await expectUndetermined(pair, "bun spawn-dynamic.ts");
		await expectUndetermined(pair, "bun spawn-array-dynamic.ts");
	});

	it("scans shell stdin programs, xargs interpreters, and trap actions", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["payload.sh", "echo x > .gjc/state/stdin\n"],
			["ok.sh", "echo hello\n"],
			["python-payload.py", 'open(".gjc/state/xargs-py", "w").write("x")\n'],
			["stdin-redirect.sh", "bash < payload.sh\n"],
			["stdin-redirect-ok.sh", "bash < ok.sh\n"],
			["stdin-redirect-var.sh", 'bash < "$1"\n'],
			["stdin-pipe.sh", "cat payload.sh | bash\n"],
			["stdin-pipe-ok.sh", "cat ok.sh | bash\n"],
			["stdin-pipe-var.sh", 'cat "$1" | bash\n'],
			["stdin-echo.sh", "echo 'echo x > .gjc/state/echo' | bash\n"],
			["stdin-echo-ok.sh", "echo 'echo hello' | bash\n"],
			["xargs-bash.sh", "echo payload.sh | xargs bash\n"],
			["xargs-bash-ok.sh", "echo ok.sh | xargs bash\n"],
			["xargs-bash-var.sh", 'echo "$TARGET" | xargs bash\n'],
			["xargs-python.sh", "echo python-payload.py | xargs python3\n"],
			["trap-write.sh", "trap 'echo x > .gjc/state/trap' EXIT\n"],
			["trap-ok.sh", "trap 'echo hello' EXIT\n"],
			["trap-var.sh", 'trap "$ACTION" EXIT\n'],
			["direct.sh", "./payload.sh\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"bash stdin-redirect.sh",
			"bash stdin-pipe.sh",
			"bash stdin-echo.sh",
			"bash xargs-bash.sh",
			"bash xargs-python.sh",
			"bash trap-write.sh",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of [
			"bash stdin-redirect-ok.sh",
			"bash stdin-pipe-ok.sh",
			"bash stdin-echo-ok.sh",
			"bash xargs-bash-ok.sh",
			"bash trap-ok.sh",
			"bash direct.sh",
		]) {
			await expectClearBoth(pair, command);
		}
		for (const command of [
			"bash stdin-redirect-var.sh x.sh",
			"bash stdin-pipe-var.sh x.sh",
			"bash xargs-bash-var.sh",
			"bash trap-var.sh",
		]) {
			await expectUndetermined(pair, command);
		}
	});

	it("treats assignment-only prefixes as persistent and command-scoped only before an executable", async () => {
		const pair = await setupPair();
		await expectClearBoth(pair, 'OUT=.gjc/example; OUT=/tmp/example OTHER=value; printf hello > "$OUT"');
		await expectClearBoth(pair, 'OUT=.gjc/example; OUT=/tmp/example OTHER=value\nprintf hello > "$OUT"');
		await expectBlockedBoth(pair, 'OUT=/tmp/y; OUT=.gjc/state/x OTHER=v; printf hello > "$OUT"');
		await expectBlockedBoth(pair, 'OUT=/tmp/y; OUT=.gjc/state/x OTHER=v\nprintf hello > "$OUT"');
		await expectBlockedBoth(pair, 'OUT=.gjc/state/x; OUT=/tmp/y OTHER=v true; printf hello > "$OUT"');
		await expectClearBoth(pair, 'OUT=/tmp/y; OUT=.gjc/state/x OTHER=v true; printf hello > "$OUT"');
		await expectClearBoth(pair, 'OUT=.gjc/example; OTHER=value OUT=/tmp/example; printf hello > "$OUT"');
		await expectBlockedBoth(pair, 'OUT=/tmp/example; OTHER=value OUT=.gjc/example; printf hello > "$OUT"');
		await expectBlockedBoth(pair, 'A=1 B=2 OUT=.gjc/example; printf hello > "$OUT"');
		await expectClearBoth(pair, 'OUT=/tmp/example; OTHER=value OUT=.gjc/example true; printf hello > "$OUT"');
		await expectClearBoth(pair, 'OUT=/tmp/example OTHER=.gjc/y; printf hello > "$OUT"');
	});

	it("scans symlinked scripts and imports through their runtime-resolved targets", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["real/bad.ts", 'import { writeFileSync } from "node:fs"; writeFileSync(".gjc/state/x","x");\n'],
			["real/good.ts", "console.log(1);\n"],
			["real/usesdep.ts", 'import { v } from "./dep"; console.log(v);\n'],
			["real/dep.ts", "export const v = 1;\n"],
			["real/bad.py", "open('.gjc/state/x','w').write('x')\n"],
			["real/good.py", "print(1)\n"],
			["real/badmod.py", "open('.gjc/state/x','w').write('x')\n"],
			["real/bad.sh", "echo x > .gjc/state/x\n"],
			["real/good.sh", "echo hi\n"],
			["implink.ts", 'import "./link-bad";\n'],
			["implinkok.ts", 'import "./link-good";\n'],
			["pymodlink.py", "import linkmod\n"],
			["pymodok.py", "import linkokmod\n"],
			["sourcesh.sh", "source ./link-bad.sh\n"],
			["sourceshok.sh", "source ./link-good.sh\n"],
			// A bad module in the lexical directory proves imports follow the link target's real dir.
			["dep.ts", 'import { writeFileSync } from "node:fs"; writeFileSync(".gjc/state/x","x");\n'],
		];
		const links: Record<string, string> = {
			"link-bad.ts": "real/bad.ts",
			"link-good.ts": "real/good.ts",
			"link-dep.ts": "real/usesdep.ts",
			"link-bad.py": "real/bad.py",
			"link-good.py": "real/good.py",
			"link-bad.sh": "real/bad.sh",
			"link-good.sh": "real/good.sh",
			"link2.ts": "link-bad.ts",
			"loop.ts": "loop.ts",
			"dangling.ts": "missing.ts",
			"link-dir.ts": "real",
			"linkmod.py": "real/badmod.py",
			"linkokmod.py": "real/good.py",
		};
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
			for (const [name, target] of Object.entries(links)) {
				await fs.symlink(target, path.join(cwd, name));
			}
		}
		for (const command of [
			"bun link-bad.ts",
			"node link-bad.ts",
			"python3 link-bad.py",
			"bash link-bad.sh",
			"bun link2.ts",
			"bun implink.ts",
			"python3 pymodlink.py",
			"bash sourcesh.sh",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of [
			"bun link-good.ts",
			"python3 link-good.py",
			"bash link-good.sh",
			"bun implinkok.ts",
			"bun link-dep.ts",
			"python3 pymodok.py",
			"bash sourceshok.sh",
		]) {
			await expectClearBoth(pair, command);
		}
		for (const command of ["bun loop.ts", "bun dangling.ts", "bun link-dir.ts"]) {
			await expectUndetermined(pair, command);
		}
	});

	it("decodes bash echo -e escapes in piped shell stdin programs", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["echo-hex.sh", "echo -e 'echo x \\x3e .gjc/state/hex' | bash\n"],
			["echo-oct.sh", "echo -e 'echo x \\076 .gjc/state/oct' | bash\n"],
			["echo-ne.sh", "echo -ne 'true\\necho x > .gjc/state/ne' | bash\n"],
			["echo-en.sh", "echo -en 'true\\necho x > .gjc/state/en' | bash\n"],
			["echo-c.sh", "echo -e 'echo x > .gjc/state/c\\c ignored' | bash\n"],
			["echo-E.sh", "echo -E 'echo x \\x3e .gjc/state/E' | bash\n"],
			["echo-plain.sh", "echo 'echo hi' | bash\n"],
			["echo-cat.sh", "echo -e 'a\\tb' | cat\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"bash echo-hex.sh",
			"bash echo-oct.sh",
			"bash echo-ne.sh",
			"bash echo-en.sh",
			"bash echo-c.sh",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of ["bash echo-E.sh", "bash echo-plain.sh", "bash echo-cat.sh"]) {
			await expectClearBoth(pair, command);
		}
	});

	it("scans every distinct xargs transformation and per-language file analysis", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["args.txt", ".gjc/state/x\n"],
			["list.txt", "a\nb\n"],
			["xa-dedup.sh", "xargs -a args.txt echo\nxargs -a args.txt rm -f\n"],
			["xa-ok.sh", "xargs -a list.txt echo\nxargs -a list.txt wc -l\n"],
			["dual.txt", "echo x > .gjc/state/dual\n"],
			["dual-ok.txt", "echo ok\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		await expectBlockedBoth(pair, "bash xa-dedup.sh");
		await expectBlockedBoth(pair, "python3 dual.txt; bash dual.txt");
		await expectClearBoth(pair, "bash xa-ok.sh");
		await expectClearBoth(pair, "python3 dual-ok.txt; bash dual-ok.txt");
	});

	it("analyses unresolved xargs fixed commands like ordinary unresolved operands", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["x_sed.sh", "git ls-files | xargs sed -i s/a/b/\n"],
			["x_env.sh", 'cat "$1" | xargs env bash\n'],
			["x_sudo.sh", 'cat "$1" | xargs sudo rm -f\n'],
			["x_perl.sh", "git ls-files | xargs perl -pi -e s/a/b/\n"],
			["x_gitrm.sh", "git ls-files | xargs git rm\n"],
			["x_rm.sh", "git ls-files | xargs rm -f\n"],
			["x_timeout.sh", "git ls-files | xargs timeout 5 bash\n"],
			["x_nice.sh", "git ls-files | xargs nice rm -f\n"],
			["x_command.sh", "git ls-files | xargs command bash\n"],
			["x_prettier.sh", "git ls-files | xargs bunx prettier --write\n"],
			["x_ok_wc.sh", "git ls-files | xargs wc -l\n"],
			["x_ok_grep.sh", "git ls-files | xargs grep -n foo\n"],
			["x_ok_sedn.sh", "git ls-files | xargs sed -n 1p\n"],
			["x_ok_biome.sh", "git ls-files | xargs bunx biome check\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"bash x_sed.sh",
			"bash x_env.sh",
			"bash x_sudo.sh",
			"bash x_perl.sh",
			"bash x_gitrm.sh",
			"bash x_rm.sh",
			"bash x_timeout.sh",
			"bash x_nice.sh",
			"bash x_command.sh",
		]) {
			await expectUndetermined(pair, command);
		}
		// `bunx prettier --write` also has no mutation extraction in its ordinary form,
		// so xargs keeps it consistent with the direct command instead of a special case.
		for (const command of [
			"bash x_prettier.sh",
			"bash x_ok_wc.sh",
			"bash x_ok_grep.sh",
			"bash x_ok_sedn.sh",
			"bash x_ok_biome.sh",
		]) {
			await expectClearBoth(pair, command);
		}
	});

	it("uses literal Bun.spawn and child_process cwd and marks unresolved cwd undetermined", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["run.sh", "echo decoy\n"],
			["child/run.sh", "echo x > .gjc/state/x\n"],
			["child/escape.sh", "echo x > ../.gjc/state/escape\n"],
			["okdir/run.sh", "echo ok\n"],
			["sp-object.ts", 'Bun.spawnSync({cmd:["bash","run.sh"],cwd:"child"});\n'],
			["sp-array.ts", 'void Bun.spawn(["bash","run.sh"],{cwd:"child"});\n'],
			["sp-var.ts", 'const cwd="child"; Bun.spawnSync({cmd:["bash","run.sh"],cwd});\n'],
			["sp-escape.ts", 'Bun.spawnSync({cmd:["bash","escape.sh"],cwd:"child"});\n'],
			["sp-unresolved.ts", 'Bun.spawnSync({cmd:["bash","run.sh"],cwd:process.argv[2]});\n'],
			["sp-okdir.ts", 'Bun.spawnSync({cmd:["bash","run.sh"],cwd:"okdir"});\n'],
			["sp-processcwd.ts", 'Bun.spawnSync({cmd:["git","status"],cwd:process.cwd()});\n'],
			["sp-safe.ts", 'Bun.spawnSync(["echo","hello"]);\n'],
			[
				"cp-spawn.ts",
				'import { spawnSync } from "node:child_process"; spawnSync("bash",["escape.sh"],{cwd:"child"});\n',
			],
			["cp-exec.ts", 'import { execSync } from "node:child_process"; execSync("bash escape.sh",{cwd:"child"});\n'],
			["cp-ok.ts", 'import { execSync } from "node:child_process"; execSync("bash run.sh",{cwd:"okdir"});\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) {
				await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
				await Bun.write(path.join(cwd, file), body);
			}
		}
		for (const command of ["bun sp-escape.ts", "bun cp-spawn.ts", "bun cp-exec.ts"]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of ["bun sp-object.ts", "bun sp-array.ts", "bun sp-var.ts"]) {
			const execDecision = await decide(pair.execCwd, command);
			expect({ command, blocked: execDecision.blocked }).toEqual({ command, blocked: false });
			const planDecision = await decide(pair.planCwd, command);
			expect({ command, blocked: planDecision.blocked }).toEqual({ command, blocked: true });
		}
		await expectUndetermined(pair, "bun sp-unresolved.ts");
		for (const command of ["bun sp-okdir.ts", "bun sp-processcwd.ts", "bun sp-safe.ts"]) {
			await expectClearBoth(pair, command);
		}
		// child_process imports remain opaque file-backed JS; the literal safe cwd must
		// still avoid a protected-path block in execution.
		const cpOkExec = await decide(pair.execCwd, "bun cp-ok.ts");
		expect({ blocked: cpOkExec.blocked, reason: cpOkExec.reason }).toEqual({ blocked: false, reason: undefined });
		const cpOkPlan = await decide(pair.planCwd, "bun cp-ok.ts");
		expect({ blocked: cpOkPlan.blocked, reason: cpOkPlan.reason }).toEqual({
			blocked: true,
			reason: "unknown-target",
		});
	});

	it("inspects ruby, jruby, perl, php and lua script files for workflow-state writes", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["ok.rb", 'puts "ok"\n'],
			["read.rb", 'puts File.read(".gjc/state/x")\n'],
			["bad.rb", 'File.write(".gjc/state/x", "x")\n'],
			["bad-open.rb", 'File.open(".gjc/state/x", "w") { |f| f.write("x") }\n'],
			["bad-del.rb", 'File.delete(".gjc/state/x")\n'],
			["bad-dir.rb", 'Dir.mkdir(".gjc/state/x")\n'],
			["dyn.rb", 'File.write(ARGV[0], "x")\n'],
			["ref.rb", 'File.write(ARGV[0], "x")\nputs ".gjc/state/x"\n'],
			["exec.rb", 'system("true")\nputs ".gjc/state/x"\n'],
			["ok.pl", 'print "ok";\n'],
			["read.pl", 'open(my $fh, "<", ".gjc/state/x");\n'],
			["bad.pl", 'open(my $fh, ">", ".gjc/state/x"); print $fh "x";\n'],
			["bad-del.pl", 'unlink ".gjc/state/x";\n'],
			["dyn.pl", 'open(my $fh, ">", $ARGV[0]);\n'],
			["ok.php", '<?php echo "ok";\n'],
			["read.php", '<?php echo file_get_contents(".gjc/state/x");\n'],
			["bad.php", '<?php file_put_contents(".gjc/state/x", "x");\n'],
			["bad-del.php", '<?php unlink(".gjc/state/x");\n'],
			["dyn.php", '<?php file_put_contents($argv[1], "x");\n'],
			["ok.lua", 'print("ok")\n'],
			["read.lua", 'print(io.open(".gjc/state/x", "r"))\n'],
			["bad.lua", 'io.open(".gjc/state/x", "w")\n'],
			["bad-del.lua", 'os.remove(".gjc/state/x")\n'],
			["dyn.lua", 'io.open(arg[1], "w")\n'],
			["main.rb", 'require_relative "./helper"\n'],
			["helper.rb", 'File.write(".gjc/state/x", "x")\n'],
			["main.pl", 'do "./helper.pl";\n'],
			["helper.pl", 'open(my $fh, ">", ".gjc/state/x");\n'],
			["main.php", '<?php require "./helper.php";\n'],
			["helper.php", '<?php file_put_contents(".gjc/state/x", "x");\n'],
			["main.lua", 'dofile("./helper.lua")\n'],
			["helper.lua", 'io.open(".gjc/state/x", "w")\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"ruby ok.rb",
			"ruby read.rb",
			"perl ok.pl",
			"perl read.pl",
			"php ok.php",
			"php read.php",
			"lua ok.lua",
			"lua read.lua",
		]) {
			await expectClearBoth(pair, command);
		}
		for (const command of [
			"ruby bad.rb",
			"jruby bad.rb",
			"ruby bad-open.rb",
			"ruby bad-del.rb",
			"ruby bad-dir.rb",
			"ruby ref.rb",
			"ruby exec.rb",
			"perl bad.pl",
			"perl bad-del.pl",
			"php bad.php",
			"php bad-del.php",
			"lua bad.lua",
			"lua bad-del.lua",
			"ruby main.rb",
			"perl main.pl",
			"php main.php",
			"lua main.lua",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of ["ruby dyn.rb", "perl dyn.pl", "php dyn.php", "lua dyn.lua"]) {
			await expectUndetermined(pair, command);
		}
	});

	it("treats bracket-member JS filesystem calls and Python reflective calls as real writes", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["bracket.js", 'const fs = require("node:fs"); fs["writeFileSync"](".gjc/state/x", "x");\n'],
			["optional.js", 'import fs from "node:fs"; fs["writeFileSync"]?.(".gjc/state/x", "x");\n'],
			["template.js", 'const fs = require("fs"); fs[`writeFileSync`](".gjc/state/x", "x");\n'],
			["promises.js", 'const fs = require("node:fs"); fs.promises["writeFile"](".gjc/state/x", "x");\n'],
			["promises2.js", 'const fsp = require("node:fs/promises"); fsp["writeFile"](".gjc/state/x", "x");\n'],
			["builtin.js", 'process.getBuiltinModule("fs")["writeFileSync"](".gjc/state/x", "x");\n'],
			["bun.js", 'Bun["write"](".gjc/state/x", "x");\n'],
			["cp.js", 'const cp = require("node:child_process"); cp["execSync"]("printf x > .gjc/state/x");\n'],
			["alias.js", 'const fs = require("fs"); const w = fs["writeFileSync"]; w(".gjc/state/x", "x");\n'],
			["destructure.js", 'const fs = require("fs"); const {["writeFileSync"]: w} = fs; w(".gjc/state/x", "x");\n'],
			["constant.js", 'const fs = require("fs"); const k = "write" + "FileSync"; fs[k](".gjc/state/x", "x");\n'],
			["unknown-member.js", 'const fs = require("fs"); const k = process.env.K; fs[k](".gjc/state/x", "x");\n'],
			["unknown-member-out.js", 'const fs = require("fs"); const k = process.env.K; fs[k]("out.txt", "x");\n'],
			[
				"ordinary.js",
				'const obj = {key() {}}; obj["key"](".gjc/state/x");\nconst map = new Map(); map["write"](".gjc/state/x");\n',
			],
			[
				"comment.js",
				'// fs["writeFileSync"](".gjc/state/x")\nconst fs = require("fs"); fs.readFileSync(".gjc/state/x", "utf8");\n',
			],
			["py_getattr.py", 'import os, pathlib\ngetattr(os, "remove")(".gjc/state/x")\n'],
			["py_path.py", 'from pathlib import Path\ngetattr(Path(".gjc/state/x"), "write_text")("y")\n'],
			["py_import.py", '__import__("os").remove(".gjc/state/x")\n'],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"node bracket.js",
			"node optional.js",
			"node template.js",
			"node promises.js",
			"node promises2.js",
			"node builtin.js",
			"bun bun.js",
			"node cp.js",
			"node alias.js",
			"node destructure.js",
			"node constant.js",
			"node unknown-member.js",
			"python3 py_getattr.py",
			"python3 py_path.py",
			"python3 py_import.py",
		]) {
			await expectBlockedBoth(pair, command);
		}
		await expectUndetermined(pair, "node unknown-member-out.js");
		for (const command of ["node ordinary.js", "node comment.js"]) {
			await expectClearBoth(pair, command);
		}
	});

	it("ignores Ruby =begin comments, Perl POD and __END__/__DATA__ payload text", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["comment.rb", "=begin\nFile.write('.gjc/state/x','x')\n=end\nputs 1\n"],
			["eof.rb", "puts 1\n__END__\nFile.write('.gjc/state/x','x')\n"],
			["pod.pl", "=pod\n\nunlink '.gjc/state/x'\n\n=cut\nprint 1;\n"],
			["head.pl", "=head1 NAME\n\nunlink '.gjc/state/x';\n\n=cut\nprint 1;\n"],
			["end.pl", "print 1;\n__END__\nunlink '.gjc/state/x';\n"],
			["data.pl", "print 1;\n__DATA__\nunlink '.gjc/state/x';\n"],
			["real.rb", "=begin\nputs 1\n=end\nFile.write('.gjc/state/x','x')\n"],
			["real.pl", "=pod\nx\n=cut\nunlink '.gjc/state/x';\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"ruby comment.rb",
			"ruby eof.rb",
			"perl pod.pl",
			"perl head.pl",
			"perl end.pl",
			"perl data.pl",
		]) {
			await expectClearBoth(pair, command);
		}
		for (const command of ["ruby real.rb", "perl real.pl"]) {
			await expectBlockedBoth(pair, command);
		}
	});

	it("recognises versioned and variant interpreter binary names", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["ver.js", "require('fs').writeFileSync('.gjc/state/x','x');\n"],
			["ver.rb", "File.write('.gjc/state/x','x')\n"],
			["ver.pl", "unlink '.gjc/state/x';\n"],
			["ver.php", "<?php file_put_contents('.gjc/state/x','x');\n"],
			["ver.lua", "os.remove('.gjc/state/x')\n"],
			["safe.js", "console.log('ok');\n"],
			["safe.rb", "puts 'ok'\n"],
			["safe.pl", "print 'ok';\n"],
			["safe.lua", "print('ok')\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"node18 ver.js",
			"ruby3.2 ver.rb",
			"/usr/bin/ruby3.2 ver.rb",
			"perl5.36 ver.pl",
			"php8.3 ver.php",
			"luajit ver.lua",
			"lua5.4 ver.lua",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of ["node18 safe.js", "ruby3.2 safe.rb", "perl5.36 safe.pl", "luajit safe.lua"]) {
			await expectClearBoth(pair, command);
		}
	});

	it("detects parenthesised, call/apply and createWriteStream JS writes", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["paren.js", "const fs=require('fs'); (fs.writeFileSync)('.gjc/state/x','x');\n"],
			["paren-bracket.js", "const fs=require('fs'); (fs['writeFileSync'])('.gjc/state/x','x');\n"],
			["call.js", "const fs=require('fs'); fs.writeFileSync.call(fs,'.gjc/state/x','x');\n"],
			["call-bracket.js", "const fs=require('fs'); fs['writeFileSync'].call(fs,'.gjc/state/x','x');\n"],
			["apply.js", "const fs=require('fs'); fs.writeFileSync.apply(fs,['.gjc/state/x','x']);\n"],
			["apply-bracket.js", "const fs=require('fs'); fs['writeFileSync'].apply(fs,['.gjc/state/x','x']);\n"],
			["ws.js", "const fs=require('fs'); const s=fs.createWriteStream('.gjc/state/x'); s.end('x');\n"],
			["ws-bracket.js", "const fs=require('fs'); const s=fs['createWriteStream']('.gjc/state/x'); s.end('x');\n"],
			["rs.js", "const fs=require('fs'); const s=fs.createReadStream('.gjc/state/x'); s.destroy();\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"node paren.js",
			"node paren-bracket.js",
			"node call.js",
			"node call-bracket.js",
			"node apply.js",
			"node apply-bracket.js",
			"node ws.js",
			"node ws-bracket.js",
		]) {
			await expectBlockedBoth(pair, command);
		}
		await expectClearBoth(pair, "node rs.js");
	});

	it("tracks Python mutator and importlib aliases without blocking local names", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["alias.py", "import os\nf=os.remove\nf('.gjc/x')\n"],
			["getattr-var.py", "import os\nf=getattr(os,'remove')\nf('.gjc/x')\n"],
			["importlib-direct.py", "import importlib\nimportlib.import_module('shutil').rmtree('.gjc/state')\n"],
			["importlib-var.py", "import importlib\nm=importlib.import_module('shutil')\nm.rmtree('.gjc/state')\n"],
			["importlib-os.py", "import importlib\nimportlib.import_module('os').remove('.gjc/x')\n"],
			["local-fn.py", "def remove(p):\n    pass\nremove('.gjc/x')\n"],
			["local-var.py", "remove = lambda p: None\nremove('.gjc/x')\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"python3 alias.py",
			"python3 getattr-var.py",
			"python3 importlib-direct.py",
			"python3 importlib-var.py",
			"python3 importlib-os.py",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of ["python3 local-fn.py", "python3 local-var.py"]) {
			await expectClearBoth(pair, command);
		}
	});

	it("treats writes after a literal interpreter chdir into .gjc as .gjc targets", async () => {
		const pair = await setupPair();
		const files: Array<[string, string]> = [
			["chdir.py", "import os\nos.chdir('.gjc')\nopen('state/x','w').write('x')\n"],
			["chdir-read.py", "import os\nos.chdir('.gjc')\nprint(open('state/x').read())\n"],
			["chdir-out.py", "import os\nos.chdir('out')\nopen('state/x','w').write('x')\n"],
			["jchdir.js", "process.chdir('.gjc'); require('fs').writeFileSync('state/x','x');\n"],
			["jchdir-read.js", "process.chdir('.gjc'); require('fs').readFileSync('state/x','utf8');\n"],
			["jchdir-out.js", "process.chdir('out'); require('fs').writeFileSync('state/x','x');\n"],
			["rchdir.rb", "Dir.chdir('.gjc')\nFile.write('state/x','x')\n"],
			["rchdir-block.rb", "Dir.chdir('.gjc') do\n  File.write('state/x','x')\nend\n"],
			["rchdir-read.rb", "Dir.chdir('.gjc')\nputs File.read('state/x')\n"],
			["rchdir-out.rb", "Dir.chdir('out')\nFile.write('state/x','x')\n"],
			["pchdir.pl", "chdir '.gjc';\nopen(my $f,'>','state/x'); print $f 'x';\n"],
			["pchdir-read.pl", "chdir '.gjc';\nopen(my $f,'<','state/x'); print <$f>;\n"],
			["pchdir-out.pl", "chdir 'out';\nopen(my $f,'>','state/x'); print $f 'x';\n"],
			["hchdir.php", "<?php chdir('.gjc'); file_put_contents('state/x','x');\n"],
			["hchdir-read.php", "<?php chdir('.gjc'); echo file_get_contents('state/x');\n"],
			["hchdir-out.php", "<?php chdir('out'); file_put_contents('state/x','x');\n"],
		];
		for (const cwd of [pair.execCwd, pair.planCwd]) {
			for (const [file, body] of files) await Bun.write(path.join(cwd, file), body);
		}
		for (const command of [
			"python3 chdir.py",
			"node jchdir.js",
			"ruby rchdir.rb",
			"ruby rchdir-block.rb",
			"perl pchdir.pl",
			"php hchdir.php",
		]) {
			await expectBlockedBoth(pair, command);
		}
		for (const command of [
			"python3 chdir-read.py",
			"node jchdir-read.js",
			"ruby rchdir-read.rb",
			"perl pchdir-read.pl",
			"php hchdir-read.php",
		]) {
			await expectClearBoth(pair, command);
		}
		for (const command of [
			"python3 chdir-out.py",
			"node jchdir-out.js",
			"ruby rchdir-out.rb",
			"perl pchdir-out.pl",
			"php hchdir-out.php",
		]) {
			const execDecision = await decide(pair.execCwd, command);
			expect({ command, blocked: execDecision.blocked, reason: execDecision.reason }).toEqual({
				command,
				blocked: false,
				reason: undefined,
			});
			const planDecision = await decide(pair.planCwd, command);
			expect({ command, reason: planDecision.reason }).not.toEqual({ command, reason: "gjc-target" });
		}
	});
});
