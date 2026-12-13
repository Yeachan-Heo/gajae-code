import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkRecursiveDeletion } from "@gajae-code/coding-agent/tools/bash-rm-guard";

const home = "/home/agent";
const sessionRoot = `${home}/work/repo`;
const options = { home, sessionRoot, cwd: "/tmp", env: { HOME: home }, platform: "linux" as const };

describe("recursive deletion preflight (parser only)", () => {
	it.each([
		"mv -Tf /tmp/home-link /tmp/alias && rm -rf /tmp/alias/agent",
		"find /tmp -maxdepth 0 -exec sh -c 'rm -rf /home/agent' \\;",
		"printf x | xargs sh -c 'rm -rf /home/agent' _",
		'f() { local HOME=/tmp; }; f; rm -rf "$HOME"',
		`unset HOME; cd /tmp && rm -rf "\${HOME-/home/agent}"`,
		`D=; rm -rf "\${D:-/home/agent}"`,
		'rm -rf (echo "$HOME")',
	])("rejects uncertain recursive targets: %s", command => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it.skipIf(process.platform === "win32")("matches partial globs through a synthetic parent alias", () => {
		const local = { ...options, platform: process.platform };
		const realpath = spyOn(fs, "realpathSync").mockImplementation(((input: fs.PathLike) =>
			input === "/tmp/alias" ? "/home" : String(input)) as typeof fs.realpathSync);
		try {
			expect(checkRecursiveDeletion("rm -rf /tmp/alias/agent*", local).block).toBe(true);
			expect(checkRecursiveDeletion("find /tmp/alias/agent* -delete", local).block).toBe(true);
			expect(checkRecursiveDeletion("rm -rf /tmp/alias/*.log", local).block).toBe(false);
		} finally {
			realpath.mockRestore();
		}
	});

	it.each([
		`TMPDIR=/ bash -c 'rm -rf --no-preserve-root "$TMPDIR"'`,
		`env X=1 'TMPDIR=/' sh -c 'rm -rf "$TMPDIR"'`,
		`TMPDIR=/ env X=1 bash -c 'rm -rf "$TMPDIR"'`,
		`env TMPDIR="$UNKNOWN" bash -c 'rm -rf "$TMPDIR"'`,
		`env HOME=/tmp X=1 rm -rf "$HOME"`,
		`sudo X=1 find "$HOME" -delete`,
		`HOME=/tmp rm -rf "$HOME"`,
		`HOME=/tmp echo ok; rm -rf "$HOME"`,
		`shopt -s expand_aliases; alias wipe='rm -rf "$HOME"'\nwipe`,
	])("rejects unsafe command-local resolution: %s", command => {
		expect(checkRecursiveDeletion(command, { ...options, env: { HOME: home, TMPDIR: "/tmp" } }).block).toBe(true);
	});

	it("does not use the non-PTY prefix when checking a raw PTY command", () => {
		const command = "rm -rf ../repo";
		const raw = { ...options, cwd: "/tmp/build/deep" };
		expect(checkRecursiveDeletion(command, raw).block).toBe(false);
		expect(checkRecursiveDeletion(command, { ...raw, prefix: `cd ${sessionRoot} &&` }).block).toBe(true);
	});

	it.skipIf(process.platform === "darwin")("protects case variants on simulated Darwin", () => {
		const mac = { ...options, home: "/Users/Alice", platform: "darwin" as const };
		expect(checkRecursiveDeletion("rm -rf /USERS/ALICE", mac).block).toBe(true);
	});

	it.skipIf(process.platform !== "darwin" || !fs.existsSync("/uSeRs"))(
		"recognizes an existing directory on a case-insensitive Darwin volume",
		() => {
			const mac = { ...options, home: "/Users", platform: "darwin" as const };
			expect(checkRecursiveDeletion("rm -rf /uSeRs", mac).block).toBe(true);
		},
	);

	it.each([
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax under test
		'echo "${UNSET:-$(rm -rf /home/agent)}"',
		"echo $((1 + $(rm -rf /home/agent)))",
		"rm --rec /home/agent",
		'rm "$(printf \'%s\' -rf)" "$HOME"',
		'find -O3 "$HOME" -delete',
		'find -D tree -O 2 "$HOME" -delete',
		'find -unknown "$HOME" -delete',
		"rm -rf /tmp/h/*/repo",
		'if false; then export HOME=/tmp/scratch; fi; rm -rf "$HOME"',
		'if true; then :; else export HOME=/tmp; fi; rm -rf "$HOME"',
		'export HOME=/tmp | cat; rm -rf "$HOME"',
		'echo ok | export HOME=/tmp; rm -rf "$HOME"',
		'P=$(mktemp -d >/dev/null; printf /home/agent); rm -rf "$P"',
		"find -L /tmp/link -delete",
		"find -H /tmp/link -delete",
		"find -files0-from /tmp/roots -delete",
		'echo "/tmp/safe /home/agent" | xargs rm -rf',
		"printf '%s' '/tmp/safe /home/agent' | xargs rm -rf",
		"env -C /home rm -rf agent",
		"sudo -D /home/agent rm -rf ../agent",
		"sudo -D/home rm -rf agent",
		"sudo --chdir=/home rm -rf agent",
		"sudo --chdir /home --user root rm -rf agent",
		"sudo --user root rm -rf /home/agent",
		'sudo -D "$UNKNOWN" rm -rf child',
		'case "$MODE" in prep) HOME=/tmp ;; delete) rm -rf "$HOME" ;; esac',
		'find /tmp -maxdepth 0 -printf "$HOME\\n" | xargs rm -rf',
		"fd pattern /tmp -x echo /home/agent | xargs rm -rf",
		"env --chdir /home rm -rf agent",
		"env --chdir=/home rm -rf agent",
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
		'cmd="rm -rf $HOME"; $cmd',
		'D="rm -rf"; command $D /home/agent',
		"$D /home/agent",
		'while false; do export HOME=/tmp; done; rm -rf "$HOME"',
		'until true; do HOME=/tmp; done; rm -rf "$HOME"',
		'for d in; do export HOME=/tmp; done; rm -rf "$HOME"',
		'D=$HOME; for D in; do :; done; rm -rf "$D"',
		'D=dist; for i in a b; do rm -rf "$D"; D=$HOME; done',
		`eval "$(printf 'rm -rf /home/agent')"`,
		`bash -c "$(printf 'rm -rf /home/agent')"`,
		"ln -s /home /tmp/gjc-home-alias; rm -rf /tmp/gjc-home-alias/agent",
		"(ln -s /home /tmp/alias); find /tmp/alias/agent -delete",
	])("blocks %s", command => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it("does not assume a single operand under custom field splitting", () => {
		const root = { ...options, cwd: "/" };
		const script = "IFS=/; p=home/agent/work/repo/tmp;";
		expect(checkRecursiveDeletion(`${script} rm -rf $p`, root).block).toBe(true);
		expect(checkRecursiveDeletion(`${script} rm -rf "$p"`, root).block).toBe(false);
	});

	it("keeps ordinary calls reusable but isolates deletion from prior shell state", () => {
		for (const command of ["export REVIEW_VAR=kept", `printf '%s' "$REVIEW_VAR"`]) {
			expect(checkRecursiveDeletion(command, options).requiresFreshShell).toBe(false);
		}
		expect(checkRecursiveDeletion("sudo -D /tmp rm -rf build", options)).toEqual({
			block: false,
			requiresFreshShell: true,
		});
	});

	it.each(["cd --", "cd -L --"])("tracks the directory after %s", cd => {
		const local = { ...options, cwd: sessionRoot };
		expect(checkRecursiveDeletion(`${cd} "$HOME" && rm -rf work/repo`, local).block).toBe(true);
		expect(checkRecursiveDeletion(`${cd} "$HOME" && rm -rf work/cache`, local).block).toBe(false);
	});

	it("treats CDPATH search as uncertain only for searchable directories", () => {
		const search = { ...options, env: { ...options.env, CDPATH: home } };
		expect(checkRecursiveDeletion("cd work && rm -rf repo", search).block).toBe(true);
		expect(checkRecursiveDeletion("cd ./work && rm -rf repo", search).block).toBe(false);
		expect(checkRecursiveDeletion("cd /tmp/work && rm -rf repo", search).block).toBe(false);
		expect(checkRecursiveDeletion("CDPATH= cd work && rm -rf repo", search).block).toBe(false);
	});

	it.each(['CDPATH="$HOME" cd', 'CDPATH="$HOME"; cd'])("tracks shell search paths for %s", cd => {
		expect(checkRecursiveDeletion(`${cd} -- work && rm -rf repo`, options).block).toBe(true);
	});

	it("checks the configured prefix in the same shell as the command", () => {
		const prefixed = { ...options, prefix: "cd /home/agent &&" };
		expect(checkRecursiveDeletion("rm -rf *", prefixed).block).toBe(true);
	});

	it.each([
		"rm -- -r /home/agent",
		"mv /tmp/source /tmp/dest; echo ok",
		"find build -exec sh -c 'echo ok' \\;",
		"printf x | xargs sh -c 'rm -rf /tmp/build' _",
		`D=; rm -rf "\${D-/home/agent}"`,
		`unset D; rm -rf "\${D-/tmp/build}"`,
		`TMPDIR=/tmp/build sh -c 'rm -rf "$TMPDIR"'`,
		`env TMPDIR=/tmp/build bash -c 'rm -rf "$TMPDIR"'`,
		"find -O3 build -delete",
		"rm -rf /tmp/h/*.log",
		'tmp=$(mktemp -d); rm -rf "$tmp"',
		"echo '/tmp/one /tmp/two' | xargs rm -rf",
		"find -P build -delete",
		"env -C /tmp rm -rf build",
		'D=/home/agent*; rm -rf "$D"',
		"find build -exec rm -rf {} +",
		"echo 'echo ok' | cat | bash",
		'eval "$(ssh-agent -s)"',
		'for d in dist build; do rm -rf "$d"; done',
		'cmd="echo hello"; "$cmd"',
		"ln -s /home /tmp/alias; echo ok",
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

	it.each([
		"rm -rf /d/",
		"find /cygdrive/d -delete",
		"rm -rf //server/share/",
		"rm -rf //server/share/*",
		"rm -rf /d/*",
		"rm -rf /mnt/c/Users/Alice",
		"rm -rf /home/alice",
		"find /root -delete",
		"find /mnt/c/work/repo -delete",
	])("protects drive and share roots and WSL mounts: %s", command => {
		const windows = {
			platform: "win32" as const,
			home: "C:/Users/Alice",
			cwd: "C:/tmp",
			sessionRoot: "C:/work/repo",
		};
		expect(checkRecursiveDeletion(command, windows).block).toBe(true);
	});

	it.skipIf(process.platform !== "linux")("follows intermediate links before .. but not final links", () => {
		const alias = { ...options, sessionRoot: process.cwd() };
		const leaf = path.basename(process.cwd());
		expect(checkRecursiveDeletion(`rm -rf "/proc/self/cwd/../${leaf}"`, alias).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /proc/self/cwd", alias).block).toBe(false);
	});

	it.skipIf(process.platform !== "linux")("checks globs from the physical cwd", () => {
		const alias = { ...options, sessionRoot: process.cwd(), cwd: "/proc/self/cwd" };
		expect(checkRecursiveDeletion("rm -rf *", alias).block).toBe(true);
	});
});
