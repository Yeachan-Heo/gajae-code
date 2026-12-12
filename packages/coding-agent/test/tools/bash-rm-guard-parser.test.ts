import { describe, expect, it } from "bun:test";
import { checkRecursiveDeletion } from "@gajae-code/coding-agent/tools/bash-rm-guard";

const home = "/home/agent";
const sessionRoot = `${home}/work/repo`;
const options = { home, sessionRoot, cwd: "/tmp", env: { HOME: home }, platform: "linux" as const };

describe("recursive deletion preflight (parser only)", () => {
	it.each([
		'false && HOME=/tmp; rm -rf "$HOME"',
		'true || export HOME=/tmp; rm -rf "$HOME"',
		"D=/home/agent*; rm -rf $D",
		"D='/home/agent dist'; rm -rf $D",
		"rm -rf /home/agent/work",
		"rm -rf /home/agent/w*",
		"rm -rf /home",
		"find . -maxdepth 0 -exec rm -rf /home/agent/work/repo \\;",
		"find . -delete -exec rm -rf /home/agent {} +",
		"find build -exec rm -rf {}/../.. \\;",
		"find build -execdir rm -rf ../.. \\;",
		"echo 'rm -rf ~' | cat | bash",
		"printf '%s' 'rm -rf ~' | cat | sh -s arg",
		'echo "$SCRIPT" | cat | bash',
		"generate | bash",
	])("blocks %s", command => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it.each([
		'D=/home/agent*; rm -rf "$D"',
		"find build -exec rm -rf {} +",
		"echo 'echo ok' | cat | bash",
	])("allows %s", command => {
		expect(checkRecursiveDeletion(command, options).block).toBe(false);
	});

	it.each([
		"rm.exe -rf /c/Users/Alice",
		"env.exe RM.EXE -rf /c/Users/Alice",
		"find.exe . -exec rm.exe -r /c/Users/Alice \\;",
		"echo /c/Users/Alice | xargs.exe rm.exe -rf",
	])("protects the Windows profile across drives: %s", command => {
		const windows = {
			platform: "win32" as const,
			home: "C:/Users/Alice",
			cwd: "D:/work",
			env: { HOME: "C:/custom" },
		};
		expect(checkRecursiveDeletion(command, windows).block).toBe(true);
	});

	it.skipIf(process.platform !== "linux")("checks globs from the physical cwd", () => {
		const alias = { ...options, sessionRoot: process.cwd(), cwd: "/proc/self/cwd" };
		expect(checkRecursiveDeletion("rm -rf *", alias).block).toBe(true);
	});
});
