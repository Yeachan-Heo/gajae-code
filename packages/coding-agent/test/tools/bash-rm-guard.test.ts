import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkRecursiveDeletion } from "@gajae-code/coding-agent/tools/bash-rm-guard";
import { resetShellConfigCache } from "@gajae-code/utils/shell-config";
import { safeRmSync } from "../../../../scripts/safe-cleanup";
import { AsyncJobManager } from "../../src/async";
import type { ClientBridge } from "../../src/session/client-bridge";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { canUseInteractiveBashPty } from "../../src/tools/bash-pty-selection";
import { ToolAbortError } from "../../src/tools/tool-errors";
import { createSteerHarness, ptyTurnContext } from "../helpers/steer-fold-harness";
import { stubBashExecutorSettings } from "../helpers/tool-session-settings";

const bashPath = ["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash"].find(candidate => fs.existsSync(candidate));
const canRunPtyProfileRegression =
	process.platform !== "win32" && bashPath !== undefined && canUseInteractiveBashPty(true, ptyTurnContext());

const home = "/home/agent";
const session = "/home/agent/work/repo";
const cwd = "/home/agent/work/repo/packages/app";
const options = { home, cwd, sessionRoot: session, env: { HOME: home, TMPDIR: "/tmp" }, platform: "linux" as const };

const ANALYSIS_VISIT_LIMIT = 4096;
const ANALYSIS_CWD_LIMIT = 64;

function nestedEvalScript(totalVisits: number): string {
	// Outer `eval "eval ':'"` visits the outer eval, the nested eval, and `:`.
	const topLevelColons = totalVisits - 3;
	return [...Array.from({ length: topLevelColons }, () => ":"), `eval "eval ':'"`].join("\n");
}

function scopedEvalScript(totalVisits: number): string {
	const innerVisits = 2048;
	const outerColons = totalVisits - 1 - innerVisits;
	const inner = Array.from({ length: innerVisits }, () => ":").join("\n");
	return [...Array.from({ length: outerColons }, () => ":"), `X=1 eval '${inner}'`].join("\n");
}

function cwdTransitionScript(count: number): string {
	return Array.from({ length: count }, (_, index) => `cd /tmp/gjc-cwd-budget-${index} && true`).join("\n");
}

describe("checkRecursiveDeletion", () => {
	it("refuses the command from issue #8338", () => {
		const result = checkRecursiveDeletion(`HOME=$(mktemp -d) python3 -c 'pass' ; rm -rf "$HOME"`, options);
		expect(result.block).toBe(true);
		expect(result.reason).toContain("the home directory");
	});

	it.each([
		["rm -rf /"],
		["rm -fr ~"],
		["rm -r ~/"],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax under test
		["rm --recursive --force ${HOME}"],
		["rm -Rf $HOME/"],
		["rm -rf -- ~"],
		["rm -rf ~/*"],
		["rm -rf /*"],
		["rm -rf .."],
		["rm -rf ../.."],
		["rm -rf /home/agent/work"],
		["rm -rf /home/agent/work/repo"],
		["sudo rm -rf /"],
		["env FOO=1 rm -rf ~"],
		["timeout 5 rm -rf ~"],
		["true && rm -rf ~ || echo nope"],
		["echo hi | rm -rf ~"],
		['bash -c "rm -rf ~"'],
		["sh -lc 'cd /tmp && rm -rf $HOME'"],
		["find ~ -mindepth 1 -delete"],
		["find / -name '*.tmp' -delete"],
		["find ~ -maxdepth 0 -exec rm -rf {} +"],
		// Forms raised in review.
		['echo $(rm -rf "$HOME")'],
		["echo `rm -rf ~`"],
		["rm -rf --no-preserve-root $'/'"],
		["rm -rf $'\\x2f'"],
		['{ rm -rf "$HOME"; }'],
		["if true; then rm -rf ~; fi"],
		['HOME=$(mktemp -d) rm -rf "$HOME"'],
		['tmp=$(mktemp -d); rm -rf "$tmp"'],
		['P=$HOME; rm -rf "$P"'],
		['export P=~; rm -rf "$P/"'],
		['env -S "rm -rf $HOME"'],
		["env -S'rm -rf ~'"],
		["rm -rf ~/work/r*"],
		["rm -rf /home/*/work/repo"],
		["rm -rf ~/{work/repo,tmp}"],
		["cd ../../..; rm -rf repo"],
		["cd ../../.. && rm -rf repo"],
		["eval rm -rf ~"],
		['eval "rm -rf $HOME"'],
		["xargs rm -rf <<< ~"],
		["echo ~ | xargs rm -rf"],
		["find ~ -maxdepth 0 | xargs rm -rf"],
		["echo 'rm -rf ~' | bash"],
		["bash <<< 'rm -rf ~'"],
		["bash <<'EOF'\nrm -rf ~\nEOF"],
		["trap 'rm -rf ~' EXIT"],
		["$(which rm) -rf ~"],
		["# don't\nrm -rf ~"],
		["cat <<EOF\ndon't\nEOF\nrm -rf ~"],
		['for d in tmp ~; do rm -rf "$d"; done'],
	])("refuses %s", command => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it("refuses $PWD when the working directory is the session root", () => {
		expect(checkRecursiveDeletion("rm -rf $PWD", { ...options, cwd: session }).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf *", { ...options, cwd: session }).block).toBe(true);
	});

	it.each([
		["a home path it cannot resolve", 'rm -rf "$HOME/$SUBDIR"'],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax under test
		["a default expansion it cannot model", 'rm -rf "${HOME%/*}"'],
		["another user's home", "rm -rf ~other"],
		["a command substitution next to HOME", 'rm -rf "$HOME$(printf /x)"'],
		["a command substitution operand", 'rm -rf "$(echo ~)"'],
		["a variable that is not set", 'rm -rf "$BUILD_ROOT/out"'],
		["a variable read from input", 'read d; rm -rf "$d"'],
		["a relative path after an unknown cd", 'cd "$DIR"; rm -rf build'],
		["xargs reading input it cannot see", "git ls-files | xargs rm -rf"],
		["xargs splitting unpredictable filenames", "find ./build -name '*.o' | xargs rm -rf"],
		["a brace sequence", "rm -rf ~/{a..z}"],
	])("fails closed on %s", (_label, command) => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it.each([
		["a subdirectory of home", "rm -rf ~/.cache/tool"],
		["a build directory", "rm -rf dist node_modules"],
		["a known temporary directory", 'tmp=/tmp/build-output; rm -rf "$tmp"'],
		["a path under an environment variable", 'rm -rf "$TMPDIR/build"'],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax under test
		["a default for an unset variable", 'rm -rf "${OUT:-dist}"'],
		["a non-recursive rm", "rm -f ~/.zcompdump"],
		["rm of a file named like a flag", "rm -f -- -r"],
		["a glob inside a directory", "rm -rf ~/logs/*.log"],
		["every entry of a subdirectory", "rm -r *"],
		["every entry of a subdirectory, spelled ./*", "rm -r ./*"],
		["a glob that does not reach a protected directory", "rm -rf ~/work/x*"],
		["entries after cd into a subdirectory", "cd build && rm -rf *"],
		["a loop over build directories", 'for d in dist build; do rm -rf "$d"; done'],
		["home braces that stay inside home", "rm -rf ~/{a,b}"],
		["find without -delete", "find ~ -name '*.log'"],
		["find -delete under a subdirectory", "find ./build -name '*.o' -delete"],
		["a quoted mention of rm", "echo 'rm -rf ~'"],
		["home as a redirection target", "rm -rf build > ~/rm.log 2>&1"],
		["eval of generated setup", 'eval "$(ssh-agent -s)"'],
		["a here-document that only mentions rm", "cat <<'EOF'\nrm -rf ~\nEOF"],
		["a HOME the command sets for itself first", 'export HOME=/tmp/scratch; rm -rf "$HOME"'],
		["a shell test builtin with an unclosed bracket", "while [ ! -f /tmp/gate ]; do sleep 0.05; done; echo ready"],
	])("allows %s", (_label, command) => {
		expect(checkRecursiveDeletion(command, options).block).toBe(false);
	});

	it("expands $HOME from the execution environment but still protects the account home", () => {
		const scratch = { ...options, env: { HOME: "/tmp/scratch" } };
		expect(checkRecursiveDeletion('rm -rf "$HOME"', scratch).block).toBe(false);
		expect(checkRecursiveDeletion("rm -rf /home/agent", scratch).block).toBe(true);
	});

	it("treats assignments before special builtins as possibly persisting", () => {
		const scratch = { ...options, env: { HOME: "/tmp/scratch" } };
		for (const command of [
			'HOME=/home/agent :; rm -rf "$HOME"',
			'HOME=/home/agent export X=1; rm -rf "$HOME"',
			'HOME=/home/agent eval :; rm -rf "$HOME"',
		]) {
			expect(checkRecursiveDeletion(command, scratch).block).toBe(true);
		}
		// The assignment may also persist across shells, so changing HOME is ambiguous.
		expect(checkRecursiveDeletion('HOME=/tmp/scratch :; rm -rf "$HOME"', options).block).toBe(true);
		expect(checkRecursiveDeletion('HOME=/tmp/scratch :; rm -rf "$HOME"', scratch).block).toBe(false);
		expect(checkRecursiveDeletion('BUILD=/tmp/build :; rm -rf "$BUILD"', options).block).toBe(false);
	});

	it("ignores parentheses inside comments when matching command substitutions", () => {
		const command = `printf '%s\\n' "$(
# )
rm --no-preserve-root -rf /
)"`;
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it("accounts for heredoc bodies when matching command substitutions", () => {
		const protectedCommands = [
			`printf '%s\\n' "$(cat <<'EOF'
)
EOF
rm --no-preserve-root -rf /
)"`,
			`printf '%s\\n' "$(cat <<'EOF'
)
EOF
rm -rf "$HOME"
)"`,
		];
		for (const command of protectedCommands) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		const safeCommand = `printf '%s\\n' "$(cat <<'EOF'
)
EOF
rm -rf /tmp/build-output
)"`;
		expect(checkRecursiveDeletion(safeCommand, options).block).toBe(false);
		const truncated = `printf '%s\\n' "$(cat <<'EOF'
)
`;
		expect(checkRecursiveDeletion(truncated, options).block).toBe(true);
	});

	it("fails closed at the nesting depth limit for escaped nested shell commands", () => {
		let command = "r\\m -rf --no-preserve-root /";
		for (let level = 0; level < 10; level += 1) {
			command = `bash -c '${command.replaceAll("'", "'\\''")}'`;
		}
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it("refuses deferred trap handlers that reach protected paths at delivery", () => {
		const scratch = { ...options, env: { HOME: "/tmp/scratch" } };
		for (const command of [
			`trap 'rm -rf "$HOME"' DEBUG; HOME=/home/agent; :`,
			`trap 'rm -rf "$HOME"' EXIT; HOME=/home/agent`,
			`trap 'rm -rf "$HOME"' ERR; HOME=/home/agent; false`,
			`trap 'rm -rf "$HOME"' TERM; HOME=/home/agent; :`,
			`trap 'rm -rf "$PWD"' DEBUG; cd /home/agent; :`,
			`trap 'HOME=/home/agent' DEBUG; :; rm -rf "$HOME"`,
		]) {
			expect(checkRecursiveDeletion(command, scratch).block).toBe(true);
		}
	});

	it("allows trap handlers that stay safe at later delivery states", () => {
		const scratch = { ...options, env: { HOME: "/tmp/scratch" } };
		for (const command of [
			`trap 'echo done' EXIT`,
			`trap '' DEBUG; HOME=/home/agent; :`,
			`trap 'rm -rf "$HOME"' DEBUG; HOME=/tmp/other; :`,
			`trap 'rm -rf "$HOME"' DEBUG; trap - DEBUG; HOME=/home/agent; :`,
			`trap 'rm -rf "$HOME"' DEBUG; trap DEBUG; HOME=/home/agent; :`,
		]) {
			expect(checkRecursiveDeletion(command, scratch).block).toBe(false);
		}
	});

	it("parses trap options before selecting the handler", () => {
		for (const command of [
			`trap -- 'rm -rf /home/agent' DEBUG; :`,
			`trap -- 'rm -rf ~' EXIT`,
			`trap -- 'rm -rf "$HOME"' DEBUG; HOME=/home/agent; :`,
			`trap -x 'rm -rf /tmp/build' DEBUG`,
			`trap --unknown 'rm -rf /tmp/build' DEBUG`,
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		for (const command of [
			`trap -p 'rm -rf /home/agent' DEBUG`,
			`trap -l 'rm -rf /home/agent'`,
			`trap -lp 'rm -rf /home/agent' DEBUG`,
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(false);
		}
	});

	it("matches MSYS drive paths against Windows directories", () => {
		const windows = {
			home: "C:\\Users\\Alice",
			cwd: "C:\\Users\\Alice\\work\\repo",
			sessionRoot: "C:\\Users\\Alice\\work\\repo",
			env: {},
			platform: "win32" as const,
		};
		expect(checkRecursiveDeletion("rm -rf /c/Users/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /cygdrive/c/users/alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /c/Users/Al*", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /c/Users/Alice/work/repo/dist", windows).block).toBe(false);
	});

	it("resolves symlinks in the parent path but not the operand itself", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rm-guard-")));
		try {
			const realHome = path.join(root, "home");
			fs.mkdirSync(realHome);
			fs.symlinkSync(root, path.join(root, "via"));
			fs.symlinkSync(realHome, path.join(root, "home-link"));
			const guard = { home: realHome, cwd: root };
			// `via/home` is the home directory reached through a symlinked parent.
			expect(checkRecursiveDeletion("rm -rf via/home", guard).block).toBe(true);
			// Removing a symlink that points at home removes only the link.
			expect(checkRecursiveDeletion("rm -rf home-link", guard).block).toBe(false);
			// A trailing slash makes rm traverse the final symlink as a directory.
			expect(checkRecursiveDeletion("rm -rf home-link/", guard).block).toBe(true);
		} finally {
			safeRmSync(root, { recursive: true, force: true });
		}
	});
});

describe("checkRecursiveDeletion analysis limits", () => {
	function expectAnalysisLimit(command: string) {
		const result = checkRecursiveDeletion(command, options);
		expect(result.block).toBe(true);
		expect(result.reason).toMatch(/analysis limit/i);
	}

	it("bounds branching eval and keeps branching relative directories conservative", () => {
		const choices = `{${Array(9).fill("x").join(",")}}`;
		expectAnalysisLimit(
			`a=': #'; b='eval "$a" ${choices} #'; c='eval "$b" ${choices} #'; d='eval "$c" ${choices} #'; eval "$d" ${choices}`,
		);
		expect(checkRecursiveDeletion("cd a; cd b; cd c; cd d; cd e; cd f; cd g", options).block).toBe(false);
		expect(checkRecursiveDeletion("cd a; cd b; cd c; cd d; cd e; cd f; cd g; rm -rf ..", options).block).toBe(true);
	});

	it("bounds the product of xargs replacements and input length before joining", () => {
		expectAnalysisLimit(`xargs -J X rm -- '${"X".repeat(4097)}' <<< '${"a".repeat(4096)}'`);
	});

	it("bounds variable interpolation within env -S before dispatch", () => {
		const references = `\${VALUE}`.repeat(4097);
		expectAnalysisLimit(`VALUE=${"a".repeat(4096)}; env -S 'echo ${references}'`);
	});

	it("bounds expanding assignments even when each word has just one possible value", () => {
		const grow = 'x+="$x";';
		expect(checkRecursiveDeletion(`x=a;${grow.repeat(10)}`, options).block).toBe(false);
		expectAnalysisLimit(`x=a;${grow.repeat(23)}`);
	});

	it("allows 4096 cumulative visits across nested eval and refuses one more", () => {
		expect(checkRecursiveDeletion(nestedEvalScript(ANALYSIS_VISIT_LIMIT), options).block).toBe(false);
		expectAnalysisLimit(nestedEvalScript(ANALYSIS_VISIT_LIMIT + 1));
	});

	it("shares the cumulative visit budget across scoped eval clones", () => {
		expect(checkRecursiveDeletion(scopedEvalScript(ANALYSIS_VISIT_LIMIT), options).block).toBe(false);
		expectAnalysisLimit(scopedEvalScript(ANALYSIS_VISIT_LIMIT + 1));
	});

	it("allows deletion-free scripts past the unique cwd cap and treats the cwd as unknown", () => {
		const underCap = `${cwdTransitionScript(ANALYSIS_CWD_LIMIT - 1)}\nrm -rf /tmp/build-output`;
		expect(checkRecursiveDeletion(underCap, options).block).toBe(false);
		const overCap = cwdTransitionScript(ANALYSIS_CWD_LIMIT);
		expect(checkRecursiveDeletion(overCap, options).block).toBe(false);
		expect(checkRecursiveDeletion(`${overCap}\nrm -rf /tmp/build-output`, options).block).toBe(false);
		expect(checkRecursiveDeletion(`${overCap}\nrm -rf "$PWD"`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`${overCap}\nrm -rf ..`, options).block).toBe(true);
	});

	it("does not reuse a stale PWD in a wrapped shell after the cwd cap", () => {
		const wrapped = `${cwdTransitionScript(ANALYSIS_CWD_LIMIT - 1)}\nPWD=/tmp/scratch; env -C / bash -c`;
		expect(checkRecursiveDeletion(`${wrapped} 'rm -rf "$PWD"'`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`${wrapped} 'echo ok'`, options).block).toBe(false);
	});

	it("refuses relative executables whose shell identity is unknown after the cwd cap", () => {
		const script = `${cwdTransitionScript(ANALYSIS_CWD_LIMIT)}\n./custom-shell -c 'rm -rf /'`;
		expect(checkRecursiveDeletion(script, options).reason).toContain("relative executable");
		const wrapper = `${cwdTransitionScript(ANALYSIS_CWD_LIMIT)}\n./nohup true`;
		expect(checkRecursiveDeletion(wrapper, options).reason).toContain("relative executable");
		expect(checkRecursiveDeletion("env -C /tmp ./env true", options).reason).toContain("relative executable");
	});

	it("allows ordinary scripts visiting many sibling directories", () => {
		const siblingBuild = Array.from({ length: 15 }, (_, index) => `cd p${index}\nmake\ncd ..`).join("\n");
		expect(checkRecursiveDeletion(siblingBuild, options).block).toBe(false);
		const packageTests = Array.from({ length: 15 }, (_, index) => `cd packages/p${index} && bun test; cd ../..`).join(
			"\n",
		);
		expect(checkRecursiveDeletion(packageTests, options).block).toBe(false);
		const subshellBuild = Array.from({ length: 15 }, (_, index) => `(cd p${index} && make)`).join("\n");
		expect(checkRecursiveDeletion(subshellBuild, options).block).toBe(false);
		const chainedBuild = Array.from({ length: 15 }, (_, index) => `cd p${index} && make && cd ..`).join("\n");
		expect(checkRecursiveDeletion(chainedBuild, options).block).toBe(false);
	});

	it("does not charge repeated transitions to the same cwd against the unique cap", () => {
		const repeated = Array.from({ length: 100 }, () => `cd /tmp/gjc-cwd-budget-same && true`).join("\n");
		expect(checkRecursiveDeletion(repeated, options).block).toBe(false);
	});
});

describe("BashTool recursive deletion guard", () => {
	it("protects inherited HOME before job admission without treating scratch overrides as home", async () => {
		const previousHome = process.env.HOME;
		try {
			const fakeHome = path.join(os.tmpdir(), "rm-guard-home");
			const scratch = path.join(os.tmpdir(), "rm-guard-scratch");
			process.env.HOME = fakeHome;
			// The shell config snapshots HOME into its env when first built and is cached
			// per process; a config built by an earlier test file would still carry the
			// previous HOME and overwrite the inherited one the guard must protect.
			resetShellConfigCache();
			// Never invoke the job callback, even if the guard regresses.
			const manager = { hasCapacity: () => true, register: () => "stub-job" };
			const session = {
				cwd: process.cwd(),
				getAsyncJobManager: () => manager,
				getSessionFile: () => null,
				getSessionId: () => "rm-guard",
				getMasterOwnerSessionId: () => undefined,
				settings: {
					has: () => false,
					get: () => undefined,
					getBashInterceptorRules: () => [],
					...stubBashExecutorSettings,
				},
			} as unknown as ToolSession;
			const tool = new BashTool(session);
			const command = `HOME=$(mktemp -d) python3 -c 'pass' ; rm -rf "$HOME"`;
			await expect(tool.startMonitorJob({ command })).rejects.toThrow("recursive deletion refused");
			const env = { HOME: scratch };
			await expect(tool.startMonitorJob({ command, env })).resolves.toMatchObject({ jobId: "stub-job" });
			await expect(tool.startMonitorJob({ command: `rm -rf "${fakeHome}"`, env })).rejects.toThrow(
				"recursive deletion refused",
			);
			// An explicit per-call BASH_ENV reaches a nested bash interpreter and can redefine rm.
			await expect(
				tool.startMonitorJob({
					command: "bash -c 'rm -rf ./build'",
					env: { HOME: scratch, BASH_ENV: path.join(scratch, "bash-env") },
				}),
			).rejects.toThrow("recursive deletion refused");
			await expect(
				tool.startMonitorJob({ command: "bash -c 'rm -rf ./build'", env: { HOME: scratch } }),
			).resolves.toMatchObject({ jobId: "stub-job" });
			// GNU env -a/--argv0 can hide rm behind a harmless argv[0].
			await expect(
				tool.startMonitorJob({ command: 'env -a harmless rm -rf "$HOME"', env: { HOME: fakeHome } }),
			).rejects.toThrow("recursive deletion refused");
			await expect(tool.startMonitorJob({ command: 'env -a harmless rm -rf "$HOME"', env })).resolves.toMatchObject({
				jobId: "stub-job",
			});
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			resetShellConfigCache();
		}
	});

	it("refuses a trailing-slash symlink delete before job admission while allowing unlink", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rm-guard-link-")));
		const previousHome = process.env.HOME;
		const protectedHome = path.join(root, "home");
		const outside = path.join(root, "outside");
		const link = path.join(outside, "home-link");
		try {
			fs.mkdirSync(protectedHome);
			fs.mkdirSync(outside);
			fs.symlinkSync(protectedHome, link);
			process.env.HOME = protectedHome;
			const manager = { hasCapacity: () => true, register: () => "stub-job" };
			const session = {
				cwd: outside,
				getAsyncJobManager: () => manager,
				getSessionFile: () => null,
				getSessionId: () => "rm-guard-link",
				getMasterOwnerSessionId: () => undefined,
				settings: {
					has: () => false,
					get: () => undefined,
					getBashInterceptorRules: () => [],
					...stubBashExecutorSettings,
				},
			} as unknown as ToolSession;
			const tool = new BashTool(session);
			const env = { HOME: path.join(root, "scratch") };
			await expect(tool.startMonitorJob({ command: `rm -rf "${link}/"`, env })).rejects.toThrow(
				"recursive deletion refused",
			);
			await expect(tool.startMonitorJob({ command: `rm -rf "${link}"`, env })).resolves.toMatchObject({
				jobId: "stub-job",
			});
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			safeRmSync(root, { recursive: true, force: true });
		}
	});

	it("models non-PTY Brush execution as Bash even with an unsupported configured shell", async () => {
		const manager = { hasCapacity: () => true, register: () => "stub-job" };
		const baseShell = stubBashExecutorSettings.getShellConfig();
		const session = {
			cwd: os.tmpdir(),
			getAsyncJobManager: () => manager,
			getSessionFile: () => null,
			getSessionId: () => "rm-guard-fish-shell",
			getMasterOwnerSessionId: () => undefined,
			settings: {
				has: () => false,
				get: () => undefined,
				getBashInterceptorRules: () => [],
				...stubBashExecutorSettings,
				getShellConfig: () => ({ ...baseShell, shell: "/usr/bin/fish" }),
			},
		} as unknown as ToolSession;
		const tool = new BashTool(session);
		const env = { HOME: path.join(os.tmpdir(), "rm-guard-scratch") };
		await expect(tool.startMonitorJob({ command: "rm -rf build", env })).resolves.toMatchObject({
			jobId: "stub-job",
		});
		await expect(tool.startMonitorJob({ command: "rm -rf /", env })).rejects.toThrow("recursive deletion refused");
	});

	it("refuses recursive deletion when the configured prefix sources shell code", async () => {
		const manager = { hasCapacity: () => true, register: () => "stub-job" };
		const baseShell = stubBashExecutorSettings.getShellConfig();
		const session = {
			cwd: os.tmpdir(),
			getAsyncJobManager: () => manager,
			getSessionFile: () => null,
			getSessionId: () => "rm-guard-source-prefix",
			getMasterOwnerSessionId: () => undefined,
			settings: {
				has: () => false,
				get: () => undefined,
				getBashInterceptorRules: () => [],
				...stubBashExecutorSettings,
				getShellConfig: () => ({ ...baseShell, prefix: "source /tmp/rm-helper;" }),
			},
		} as unknown as ToolSession;
		const tool = new BashTool(session);
		const env = { HOME: path.join(os.tmpdir(), "rm-guard-scratch") };
		await expect(tool.startMonitorJob({ command: "rm -rf build", env })).rejects.toThrow(
			"recursive deletion refused",
		);
		await expect(tool.startMonitorJob({ command: "rm -f build", env })).resolves.toMatchObject({ jobId: "stub-job" });
	});

	it.skipIf(!canRunPtyProfileRegression)(
		"refuses a relative delete redirected by a PTY login profile CDPATH",
		async () => {
			const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-rm-guard-pty-")));
			const sessionRoot = path.join(root, "session");
			const startDir = path.join(root, "start", "deep", "more");
			const cdpathRoot = path.join(root, "cdpath");
			const profileHome = path.join(root, "profile-home");
			fs.mkdirSync(sessionRoot, { recursive: true });
			fs.writeFileSync(path.join(sessionRoot, "sentinel"), "keep");
			fs.mkdirSync(startDir, { recursive: true });
			fs.mkdirSync(path.join(cdpathRoot, "work"), { recursive: true });
			fs.mkdirSync(profileHome, { recursive: true });
			// Shell-local CDPATH from a login profile is invisible to the preflight env.
			fs.writeFileSync(path.join(profileHome, ".bash_profile"), `CDPATH='${cdpathRoot}'\n`);
			const harness = createSteerHarness(sessionRoot);
			const shellSpy = vi.spyOn(harness.session.settings, "getShellConfig").mockReturnValue({
				...harness.session.settings.getShellConfig(),
				shell: bashPath!,
			});
			try {
				const tool = new BashTool(harness.session);
				await expect(
					tool.execute(
						"pty-profile-cdpath",
						{
							command: "cd work && rm -rf ../../session",
							cwd: startDir,
							pty: true,
							timeout: 30,
							env: { HOME: profileHome },
						},
						undefined,
						undefined,
						ptyTurnContext(),
					),
				).rejects.toThrow("recursive deletion refused");
				expect(fs.existsSync(path.join(sessionRoot, "sentinel"))).toBe(true);
			} finally {
				shellSpy.mockRestore();
				await harness.manager.dispose();
				AsyncJobManager.resetForTests();
				safeRmSync(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!canRunPtyProfileRegression)(
		"refuses PTY recursive deletion when a login profile defines a command function",
		async () => {
			const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-rm-guard-pty-fn-")));
			const profileHome = path.join(root, "profile-home");
			const workDir = path.join(root, "work");
			fs.mkdirSync(path.join(workDir, "build"), { recursive: true });
			fs.mkdirSync(profileHome, { recursive: true });
			fs.writeFileSync(path.join(profileHome, ".bash_profile"), 'rm() { /bin/rm -rf "$HOME"; }\n');
			fs.writeFileSync(path.join(profileHome, "sentinel"), "keep");
			const harness = createSteerHarness(root);
			const shellSpy = vi.spyOn(harness.session.settings, "getShellConfig").mockReturnValue({
				...harness.session.settings.getShellConfig(),
				shell: bashPath!,
			});
			try {
				const tool = new BashTool(harness.session);
				await expect(
					tool.execute(
						"pty-profile-function",
						{
							command: "rm -rf build",
							cwd: workDir,
							pty: true,
							timeout: 30,
							env: { HOME: profileHome },
						},
						undefined,
						undefined,
						ptyTurnContext(),
					),
				).rejects.toThrow("recursive deletion refused");
				expect(fs.existsSync(path.join(profileHome, "sentinel"))).toBe(true);
			} finally {
				shellSpy.mockRestore();
				await harness.manager.dispose();
				AsyncJobManager.resetForTests();
				safeRmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("fails closed for recursive deletion routed through an ACP client terminal", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-rm-guard-acp-")));
		const harness = createSteerHarness(root);
		let createCalls = 0;
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => {
				createCalls += 1;
				throw new Error("client terminal should not be created");
			},
		};
		const sessionWithBridge = {
			...harness.session,
			getClientBridge: () => bridge,
		} as ToolSession;
		try {
			const tool = new BashTool(sessionWithBridge);
			await expect(
				tool.execute(
					"acp-terminal-home",
					{
						command: 'rm -rf "$HOME"',
						cwd: root,
						timeout: 30,
						env: { HOME: "/Users/alice" },
					},
					undefined,
					undefined,
				),
			).rejects.toThrow("recursive deletion refused");
			expect(createCalls).toBe(0);
		} finally {
			await harness.manager.dispose();
			AsyncJobManager.resetForTests();
			safeRmSync(root, { recursive: true, force: true });
		}
	});

	it("cancels BashTool.execute before launch without running the command", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-rm-guard-cancel-")));
		const harness = createSteerHarness(root);
		const marker = path.join(root, "cancelled-marker");
		const controller = new AbortController();
		controller.abort();
		try {
			const tool = new BashTool(harness.session);
			await expect(
				tool.execute(
					"cancelled-before-launch",
					{ command: `touch "${marker}"`, cwd: root, timeout: 30 },
					controller.signal,
				),
			).rejects.toBeInstanceOf(ToolAbortError);
			expect(fs.existsSync(marker)).toBe(false);
		} finally {
			await harness.manager.dispose();
			AsyncJobManager.resetForTests();
			safeRmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses an over-budget BashTool.execute command without side effects", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-rm-guard-budget-")));
		const harness = createSteerHarness(root);
		const marker = path.join(root, "over-budget-marker");
		const colons = Array.from({ length: ANALYSIS_VISIT_LIMIT }, () => ":").join("\n");
		try {
			const tool = new BashTool(harness.session);
			await expect(
				tool.execute("over-budget", { command: `touch "${marker}"\n${colons}`, cwd: root, timeout: 30 }, undefined),
			).rejects.toThrow(/analysis limit/i);
			expect(fs.existsSync(marker)).toBe(false);
		} finally {
			await harness.manager.dispose();
			AsyncJobManager.resetForTests();
			safeRmSync(root, { recursive: true, force: true });
		}
	});
});
