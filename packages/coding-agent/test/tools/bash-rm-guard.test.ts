import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkRecursiveDeletion } from "@gajae-code/coding-agent/tools/bash-rm-guard";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { stubBashExecutorSettings } from "../helpers/tool-session-settings";

const home = "/home/agent";
const session = "/home/agent/work/repo";
const cwd = "/home/agent/work/repo/packages/app";
const options = { home, cwd, sessionRoot: session };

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
	])("refuses %s", command => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it.each([
		["a home path it cannot resolve", 'rm -rf "$HOME/$SUBDIR"'],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax under test
		["a default expansion of HOME", 'rm -rf "${HOME:-/tmp/x}"'],
		["another user's home", "rm -rf ~other"],
		["a command substitution next to HOME", 'rm -rf "$HOME$(printf /x)"'],
	])("fails closed on %s", (_label, command) => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it.each([
		["a subdirectory of home", "rm -rf ~/.cache/tool"],
		["a build directory", "rm -rf dist node_modules"],
		["a temporary directory", 'tmp=$(mktemp -d); rm -rf "$tmp"'],
		["an unresolved path that does not mention home", 'rm -rf "$TMPDIR/build"'],
		["a non-recursive rm", "rm -f ~/.zcompdump"],
		["rm of a file named like a flag", "rm -f -- -r"],
		["a glob inside a directory", "rm -rf ~/logs/*.log"],
		["find without -delete", "find ~ -name '*.log'"],
		["a quoted mention of rm", "echo 'rm -rf ~'"],
		["home as a redirection target", "rm -rf build > ~/rm.log 2>&1"],
	])("allows %s", (_label, command) => {
		expect(checkRecursiveDeletion(command, options).block).toBe(false);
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
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("BashTool recursive deletion guard", () => {
	it("refuses the #8338 command before it runs and leaves home in place", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rm-guard-tool-")));
		const previousHome = process.env.HOME;
		try {
			const fakeHome = path.join(root, "home");
			const project = path.join(root, "project");
			fs.mkdirSync(fakeHome);
			fs.mkdirSync(project);
			fs.writeFileSync(path.join(fakeHome, "sentinel"), "keep");
			process.env.HOME = fakeHome;
			const session = {
				cwd: project,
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
			await expect(
				new BashTool(session).execute("call", {
					command: `HOME=$(mktemp -d) python3 -c 'pass' ; rm -rf "$HOME"`,
					cwd: project,
				}),
			).rejects.toThrow("recursive deletion refused");
			expect(fs.existsSync(path.join(fakeHome, "sentinel"))).toBe(true);
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
