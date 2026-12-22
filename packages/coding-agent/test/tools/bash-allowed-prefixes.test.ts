import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyStateArgv } from "../../src/gjc-runtime/state-argv";
import { checkBashAllowedPrefixes, type GjcSessionBinding } from "../../src/tools/bash-allowed-prefixes";
import { WorkspaceConfinement } from "../../src/tools/workspace-confine";

const ROLE_AGENT_PREFIXES = ["gjc ralplan --write", "gjc state"] as const;
describe("shared state argv classification", () => {
	it("preserves argv and runtime first-occurrence precedence", () => {
		const argv = ["write", "--mode", "", "--mode", "ralplan", "--input", "{}"];
		const classification = classifyStateArgv(argv);

		expect(classification.argv).toEqual(argv);
		expect(classification.action).toBe("write");
		expect(classification.effectiveAction).toBe("write");
		expect(classification.runtimeSelectorCandidates.map(candidate => candidate.value)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
		]);
	});

	it("classifies read migration by its runtime-effective action", () => {
		const classification = classifyStateArgv(["ralplan", "read", "--migrate", "--force"]);

		expect(classification.action).toBe("read");
		expect(classification.effectiveAction).toBe("migrate");
		expect(classification.runtimeSelectorCandidates.find(candidate => candidate.value)?.value).toBe("ralplan");
	});
	it("retains positional metadata while ignoring empty positional selectors", () => {
		const explicitSkill = classifyStateArgv(["ralplan", "", "--json"]);
		expect(explicitSkill.runtimeSelectorCandidates[1]).toEqual({
			source: "positional",
			value: "ralplan",
			index: 0,
		});

		const emptyActionSelector = classifyStateArgv(["read", "", "--json"]);
		expect(emptyActionSelector.positionalSkill).toBeUndefined();
		expect(emptyActionSelector.runtimeSelectorCandidates[1]).toEqual({
			source: "positional",
			value: undefined,
			index: -1,
		});
	});

	it("classifies known manifest flags with their declared arity", () => {
		const classification = classifyStateArgv(["write", "--mode", "ralplan", "--args", "manifest-value", "--json"]);

		expect(classification.unknownFlags).toEqual([]);
		expect(classification.flags.find(flag => flag.name === "--args")).toMatchObject({
			arity: "value",
			value: "manifest-value",
			malformed: false,
		});
		expect(classification.flags.find(flag => flag.name === "--json")).toMatchObject({
			arity: "boolean",
			malformed: false,
		});
	});

	it("keeps classifier-effective actions and restricted policy decisions conformant", () => {
		const cases = [
			{
				command: "gjc state read --mode ralplan --json",
				argv: ["read", "--mode", "ralplan", "--json"],
				effectiveAction: "read",
				allowed: true,
			},
			{
				command: "gjc state ralplan read --migrate --force --json",
				argv: ["ralplan", "read", "--migrate", "--force", "--json"],
				effectiveAction: "migrate",
				allowed: false,
			},
			{
				command: "gjc state clear --mode ralplan --json",
				argv: ["clear", "--mode", "ralplan", "--json"],
				effectiveAction: "clear",
				allowed: false,
			},
		] as const;

		for (const testCase of cases) {
			expect(classifyStateArgv(testCase.argv).effectiveAction).toBe(testCase.effectiveAction);
			expect(checkBashAllowedPrefixes(testCase.command, ROLE_AGENT_PREFIXES).allowed).toBe(testCase.allowed);
		}
	});
});

describe("checkBashAllowedPrefixes", () => {
	it("blocks git diff options that write or read outside the repository", () => {
		for (const command of ["git diff --output=/tmp/pwn", "git diff --no-index a b"]) {
			const result = checkBashAllowedPrefixes(command, ["git diff"]);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("git --output or --no-index");
		}
		expect(checkBashAllowedPrefixes("git diff --stat", ["git diff"])).toEqual({ allowed: true });
	});

	it("allows ralplan artifact writes for role agents", () => {
		expect(
			checkBashAllowedPrefixes(
				"gjc ralplan --write --stage architect --stage_n 1 --artifact 'Architect verdict'",
				ROLE_AGENT_PREFIXES,
			),
		).toEqual({ allowed: true });
	});

	it("allows ralplan artifact env writes for role agents", () => {
		expect(
			checkBashAllowedPrefixes(
				"gjc ralplan --write --stage critic --stage_n 1 --artifact-env GJC_RALPLAN_ARTIFACT --json",
				ROLE_AGENT_PREFIXES,
			),
		).toEqual({ allowed: true });
	});

	it("blocks non-write ralplan commands", () => {
		const result = checkBashAllowedPrefixes("gjc ralplan --consensus 'task'", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("gjc ralplan --write");
	});

	it("allows GJC state writes through the sanctioned workflow CLI", () => {
		expect(
			checkBashAllowedPrefixes(
				'gjc state ralplan write --input \'{"current_phase":"handoff"}\' --json',
				ROLE_AGENT_PREFIXES,
			),
		).toEqual({ allowed: true });
	});
	it("allows canonical GJC state reads, writes, and contracts", () => {
		const commands = [
			"gjc state deep-interview",
			"gjc state read --mode ralplan --json",
			'gjc state ultragoal write --input \'{"current_phase":"handoff"}\' --json',
			"gjc state autoresearch contract",
		];

		for (const command of commands) {
			expect(checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES)).toEqual({ allowed: true });
		}
	});

	it("blocks bare or unknown GJC state targets", () => {
		const commands = ["gjc state", "gjc state unknown write --json", "gjc state write --mode unknown --input '{}'"];

		for (const command of commands) {
			const result = checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("canonical workflow skill");
		}
	});
	it("blocks equals-form state modes that the runtime does not recognize", () => {
		const result = checkBashAllowedPrefixes("gjc state write --mode=ralplan --input '{}'", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("documented `gjc state` action shapes");
	});

	it("blocks destructive state clears", () => {
		const result = checkBashAllowedPrefixes("gjc state ralplan clear --json", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("gjc state clear");
	});

	it("blocks direct GJC state handoffs", () => {
		const result = checkBashAllowedPrefixes("gjc state ralplan handoff --to team --json", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("gjc state handoff");
	});
	it("preserves empty quoted argv values when classifying destructive state actions", () => {
		const commands = [
			'gjc state --thread-id "" handoff ralplan --to team --session-id SESSION --json',
			"gjc state --thread-id '' clear ralplan --session-id SESSION --json",
		];

		for (const command of commands) {
			const direct = command.replace(/--thread-id (?:''|"") /u, "");
			expect(checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES).allowed).toBe(false);
			expect(checkBashAllowedPrefixes(direct, ROLE_AGENT_PREFIXES).allowed).toBe(false);
		}
	});

	it("blocks state modifiers that change the runtime-effective action", () => {
		const result = checkBashAllowedPrefixes("gjc state ralplan read --migrate --force --json", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("gjc state migrate");
	});

	it("allows agreeing canonical state targets across distinct selector sources", () => {
		const result = checkBashAllowedPrefixes(
			`gjc state ralplan write --input '{"mode":"ralplan","current_phase":"handoff"}' --json`,
			ROLE_AGENT_PREFIXES,
		);

		expect(result).toEqual({ allowed: true });
	});
	it("fails closed when canonical state target selectors conflict", () => {
		const commands = [
			"gjc state ralplan write --mode team --input '{}'",
			"gjc state write --mode ralplan --mode team --input '{}'",
		];

		for (const command of commands) {
			const result = checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("conflicting");
		}
	});
	it("rejects repeated selectors when runtime first-occurrence precedence differs", () => {
		const commands = [
			`gjc state write --mode "" --mode ralplan --input '{"current_phase":"handoff"}' --json`,
			`gjc state write --input '{}' --input '{"mode":"ralplan","current_phase":"handoff"}' --json`,
			"gjc state write --mode '' --mode ralplan --input '{}'",
			"gjc state write --mode ralplan --mode ralplan --input '{}'",
			"gjc state write --mode ralplan --input '{}' --input '{}'",
			"gjc state write --mode ralplan --input \"\" --input '{}'",
			"gjc state write --mode ralplan --input '' --input '{}'",
		];

		for (const command of commands) {
			const result = checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("repeated");
		}
	});

	it("rejects selectors that disagree with runtime precedence", () => {
		const commands = [
			"gjc state write team --mode ralplan --input '{}'",
			'gjc state write --mode ralplan --input \'{"mode":"team"}\'',
		];

		for (const command of commands) {
			const result = checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("disagree");
		}
	});

	it("rejects unknown and malformed state flags", () => {
		const commands = [
			"gjc state ralplan read --unknown",
			"gjc state ralplan write --mode",
			"gjc state ralplan write --input",
		];

		for (const command of commands) {
			const result = checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES);
			expect(result.allowed).toBe(false);
			expect(result.reason).toContain("documented `gjc state` action shapes");
		}
	});
	it("rejects file-backed state input", () => {
		const result = checkBashAllowedPrefixes(
			"gjc state write --mode ralplan --input @payload.json",
			ROLE_AGENT_PREFIXES,
		);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("file-backed");
	});

	it("blocks destructive actions after every empty quoted selector value", () => {
		const quoteForms = ['""', "''"];
		const selectors = ["--thread-id", "--turn-id", "--session-id"];

		for (const action of ["clear", "handoff"]) {
			for (const selector of selectors) {
				for (const empty of quoteForms) {
					const suffix = action === "handoff" ? "--to team" : "--json";
					const command = `gjc state ${selector} ${empty} ${action} ralplan ${suffix}`;
					expect(checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES).allowed).toBe(false);
				}
			}
		}
	});

	it("blocks shell expansion that could synthesize a state action", () => {
		const result = checkBashAllowedPrefixes("gjc state ralplan $ACTION --json", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("shell expansion character");
	});

	it("blocks double-quoted shell expansion that could synthesize a state action", () => {
		const dollar = "$";
		const result = checkBashAllowedPrefixes(
			`gjc state "${dollar}{X:-handoff}" --mode ralplan --to team`,
			ROLE_AGENT_PREFIXES,
		);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("shell expansion character");
	});

	it("allows literal mid-word tildes so git revision syntax works unquoted", () => {
		const gitPrefixes = [...ROLE_AGENT_PREFIXES, "git diff", "git show", "git log", "git rev-parse"];

		// bash performs tilde expansion only at the start of a word, so `HEAD~1` is a
		// literal argument and must not be rejected as an expansion attempt.
		for (const command of [
			"git diff HEAD~1",
			"git show HEAD~2",
			"git diff HEAD~1..HEAD",
			"git log HEAD~5",
			"git rev-parse HEAD~3",
			"git diff HEAD~1 -- src/a.ts",
		]) {
			expect({ command, ...checkBashAllowedPrefixes(command, gitPrefixes) }).toMatchObject({ allowed: true });
		}
	});

	it("still blocks word-initial tildes that bash would expand to a home directory", () => {
		const gitPrefixes = [...ROLE_AGENT_PREFIXES, "git diff", "git show", "git log"];

		for (const command of ["git diff ~/secrets", "git show ~", "git log ~root", "git diff -- ~/x"]) {
			const result = checkBashAllowedPrefixes(command, gitPrefixes);

			expect({ command, allowed: result.allowed }).toMatchObject({ allowed: false });
			expect(result.reason).toContain("shell expansion character");
		}
	});

	it("blocks tildes at bash expansion positions inside assignment words", () => {
		const gitPrefixes = [...ROLE_AGENT_PREFIXES, "git diff", "git show", "git log"];

		// bash expands a tilde directly after the first `=` of an assignment word and
		// after each `:` in that word's value, so every one of these expands for real.
		for (const command of [
			"git diff A=~",
			"git diff A=~/p",
			"git diff A=~user",
			"git diff foo=~root/bar",
			"git diff A=x:~",
			"git diff b=pre:~",
			"git diff a=x:~:y:~",
			"git diff a=:~",
			"git diff a=~~",
		]) {
			const result = checkBashAllowedPrefixes(command, gitPrefixes);

			expect({ command, allowed: result.allowed }).toMatchObject({ allowed: false });
			expect(result.reason).toContain("shell expansion character '~'");
		}
	});

	it("blocks tildes at bash expansion positions inside compound `+=` assignment words", () => {
		const gitPrefixes = [...ROLE_AGENT_PREFIXES, "git diff", "git show", "git log"];

		// bash treats `name+=value` as an assignment word too, so its value expands
		// tildes at the same positions as `name=value`.
		for (const command of [
			"git diff A+=~",
			"git diff A+=~/p",
			"git diff A+=~user",
			"git diff A+=x:~",
			"git diff A+=x:~:y:~",
		]) {
			const result = checkBashAllowedPrefixes(command, gitPrefixes);

			expect({ command, allowed: result.allowed }).toMatchObject({ allowed: false });
			expect(result.reason).toContain("shell expansion character '~'");
		}
	});

	it("allows tildes that compound `+=` recognition must not newly block", () => {
		const gitPrefixes = [...ROLE_AGENT_PREFIXES, "git diff", "git show", "git log"];

		for (const command of [
			// compound assignment words, but the tilde is not at an expansion position
			"git diff a+=x~y",
			"git diff a+=b=~",
			// not assignment words: `a++`, an empty name, and `a+b` are not valid names
			"git diff a++=~",
			"git diff +=~",
			"git diff a+b=~",
		]) {
			expect({ command, ...checkBashAllowedPrefixes(command, gitPrefixes) }).toMatchObject({ allowed: true });
		}
	});

	it("allows tildes at positions bash does not expand in assignment-like words", () => {
		const gitPrefixes = [...ROLE_AGENT_PREFIXES, "git diff", "git show", "git log"];

		for (const command of [
			// not assignment words: the region before `=` is not a plain assignment name
			"git diff --opt=~",
			"git diff a-b=~",
			"git diff 1abc=~",
			"git diff =~",
			"git diff a~b=c:~",
			// assignment words, but the tilde is not at an expansion position
			"git diff a=x~y",
			"git diff a=x:y~z",
			"git diff a=b=~",
		]) {
			expect({ command, ...checkBashAllowedPrefixes(command, gitPrefixes) }).toMatchObject({ allowed: true });
		}
	});

	it("keeps quoted assignment tildes literal and resets tilde state at token boundaries", () => {
		const gitPrefixes = [...ROLE_AGENT_PREFIXES, "git diff", "git show", "git log"];

		for (const command of ["git diff a='~'", 'git diff a="~"', "git diff a=b HEAD~1", "git diff HEAD~1 a=b"]) {
			expect({ command, ...checkBashAllowedPrefixes(command, gitPrefixes) }).toMatchObject({ allowed: true });
		}

		// a new token after whitespace restarts assignment tracking
		const result = checkBashAllowedPrefixes("git diff HEAD~1 A=~", gitPrefixes);
		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("shell expansion character '~'");
	});

	it("blocks backslash escape smuggling", () => {
		const result = checkBashAllowedPrefixes("gjc state ralplan\\ clear --json", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("backslash escapes");
	});

	it("blocks malformed or unknown state action shapes", () => {
		const result = checkBashAllowedPrefixes("gjc state ralplan nope --json", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("documented `gjc state` action shapes");
	});

	it("blocks shell chaining that could smuggle destructive commands", () => {
		const result = checkBashAllowedPrefixes(
			"gjc ralplan --write --stage critic --artifact ok; rm -rf .gjc",
			ROLE_AGENT_PREFIXES,
		);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("shell control operator");
	});

	it("tells the agent how to fix a chained `cd \u2026 &&` command", () => {
		const result = checkBashAllowedPrefixes("git status && git log", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("shell control operator '&'");
		expect(result.reason).toContain("one simple command per bash call");
		expect(result.reason).toContain("pass the directory as `cwd`");
	});

	it("blocks ordinary shell commands for restricted role agents", () => {
		const result = checkBashAllowedPrefixes("echo verdict", ROLE_AGENT_PREFIXES);

		expect(result.allowed).toBe(false);
		expect(result.reason).toContain("restricted role-agent bash only allows commands starting with");
	});
});

describe("restricted gjc session and worktree binding", () => {
	function binding(root: string, invocation = root): GjcSessionBinding {
		return {
			sessionId: "current-session",
			credentialSessionId: "owner-session",
			worktreeRoot: root,
			invocationCwd: invocation,
		};
	}

	it("rejects another session and still allows the current and credential sessions", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bind-session-")));
		try {
			const options = { gjcSessionBinding: binding(root) };
			const foreign = [
				'gjc state ralplan write --session-id victim-session --input \'{"current_phase":"handoff"}\' --json',
				'gjc state ralplan write --input \'{"session_id":"victim-session","current_phase":"handoff"}\' --json',
				"gjc ralplan --write --session-id victim-session --stage critic --stage_n 1 --artifact x",
			];
			for (const command of foreign) {
				const result = checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES, options);
				expect(result.allowed).toBe(false);
				expect(result.reason).toContain("current session");
			}
			const allowed = [
				"gjc state ralplan read --json",
				'gjc state ralplan write --session-id current-session --input \'{"current_phase":"handoff"}\' --json',
				'gjc state ralplan write --input \'{"session_id":"owner-session","current_phase":"handoff"}\' --json',
				"gjc ralplan --write --session-id owner-session --stage critic --stage_n 1 --artifact x",
			];
			for (const command of allowed) {
				expect(checkBashAllowedPrefixes(command, ROLE_AGENT_PREFIXES, options).allowed).toBe(true);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects a foreign worktree root and still allows this directory via a symlink", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bind-wt-")));
		const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bind-other-")));
		const link = path.join(root, "self-link");
		try {
			fs.symlinkSync(root, link);
			const options = { gjcSessionBinding: binding(root) };
			const blocked = checkBashAllowedPrefixes(
				`gjc ralplan --write --worktree-root '${other}' --stage critic --stage_n 1 --artifact x`,
				ROLE_AGENT_PREFIXES,
				options,
			);
			expect(blocked.allowed).toBe(false);
			expect(blocked.reason).toContain("current repository");
			expect(
				checkBashAllowedPrefixes(
					`gjc ralplan --write --worktree-root '${link}' --stage critic --stage_n 1 --artifact x`,
					ROLE_AGENT_PREFIXES,
					options,
				).allowed,
			).toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
			fs.rmSync(other, { recursive: true, force: true });
		}
	});

	it.skipIf(!Bun.which("git"))("still allows a linked worktree of the same repository", () => {
		const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bind-repo-")));
		const root = path.join(parent, "main");
		const linked = path.join(parent, "linked");
		const foreign = path.join(parent, "foreign");
		const git = (cwd: string, args: string[]) => {
			const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		try {
			fs.mkdirSync(root);
			git(root, ["init"]);
			git(root, ["config", "user.email", "bind@example.com"]);
			git(root, ["config", "user.name", "bind"]);
			fs.writeFileSync(path.join(root, "a.txt"), "a\n");
			git(root, ["add", "a.txt"]);
			git(root, ["commit", "-m", "init"]);
			git(root, ["worktree", "add", "--detach", linked]);
			fs.mkdirSync(foreign);
			git(foreign, ["init"]);
			const options = { gjcSessionBinding: binding(linked) };
			expect(
				checkBashAllowedPrefixes(
					`gjc ralplan --write --worktree-root '${root}' --stage critic --stage_n 1 --artifact x`,
					ROLE_AGENT_PREFIXES,
					options,
				).allowed,
			).toBe(true);
			const blocked = checkBashAllowedPrefixes(
				`gjc ralplan --write --worktree-root '${foreign}' --stage critic --stage_n 1 --artifact x`,
				ROLE_AGENT_PREFIXES,
				options,
			);
			expect(blocked.allowed).toBe(false);
			expect(blocked.reason).toContain("current repository");
		} finally {
			fs.rmSync(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(!Bun.which("git") || process.platform === "win32")(
		"runs no git in a confined root to match a worktree of it",
		() => {
			const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bind-confined-")));
			const root = path.join(parent, "main");
			const linked = path.join(parent, "linked");
			const git = (cwd: string, args: string[]) => {
				const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
				if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			};
			try {
				fs.mkdirSync(root);
				git(root, ["init"]);
				git(root, ["config", "user.email", "bind@example.com"]);
				git(root, ["config", "user.name", "bind"]);
				fs.writeFileSync(path.join(root, "a.txt"), "a\n");
				git(root, ["add", "a.txt"]);
				git(root, ["commit", "-m", "init"]);
				git(root, ["worktree", "add", "--detach", linked]);
				WorkspaceConfinement.forRoot(root);
				const spawn = vi.spyOn(Bun, "spawnSync");
				try {
					const result = checkBashAllowedPrefixes(
						`gjc ralplan --write --worktree-root '${linked}' --stage critic --stage_n 1 --artifact x`,
						ROLE_AGENT_PREFIXES,
						{ gjcSessionBinding: binding(root) },
					);
					expect(result.allowed).toBe(false);
					expect(result.reason).toContain("current repository");
					expect(spawn.mock.calls.filter(([argv]) => Array.isArray(argv) && argv.includes(root))).toEqual([]);
				} finally {
					spawn.mockRestore();
				}
			} finally {
				fs.rmSync(parent, { recursive: true, force: true });
			}
		},
	);
});
