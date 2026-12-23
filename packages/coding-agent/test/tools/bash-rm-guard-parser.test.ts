import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	applyBrushWindowsPath,
	checkRecursiveDeletion,
	loadWindowsPosixMounts,
	parseWindowsPosixMounts,
} from "@gajae-code/coding-agent/tools/bash-rm-guard";

const home = "/home/agent";
const sessionRoot = `${home}/work/repo`;
// Pin the Linux mount table to the root filesystem. Left unset, the guard reads the
// host's /proc/self/mountinfo, and a host with /home on its own partition turns a
// plain `rm -rf /home/AGENT*` into a "crosses a mounted alias" block.
const options = {
	home,
	sessionRoot,
	cwd: "/tmp",
	env: { HOME: home },
	platform: "linux" as const,
	linuxMountPoints: ["/"],
};

describe("recursive deletion preflight (parser only)", () => {
	it.each([
		"/usr/bin/time -f '%E' /bin/rm -rf /home/agent",
		"time --output /tmp/log --format '%E' rm -rf /home/agent",
		"time --unknown value rm -rf /home/agent",
		"bash --rcfile /dev/null -c 'rm -rf /home/agent'",
		"bash --init-file /dev/null -O extglob -c 'rm -rf /home/agent'",
		"shopt -s extglob dotglob\nrm -rf !(no-such-entry)",
		"rm -rf /home/agent/work/@(repo|other)",
		'rm -rf "$HOME"/^keep',
		'tmp=$(mktemp -d); rm -rf "$tmp"',
		'PATH=/custom/bin:/usr/bin:/bin; tmp=$(mktemp -d); rm -rf "$tmp"',
		'env -a harmless rm -rf "$HOME"',
	])("refuses protected or indeterminate targets in %s", command => {
		expect(checkRecursiveDeletion(command, { ...options, cwd: `${home}/work` }).block).toBe(true);
	});

	it.each(["/d", "/cygdrive/d"])("protects inherited HOME on %s", mount => {
		const inheritedHome = `${mount}/agent-home`;
		const windows = {
			platform: "win32" as const,
			home: "C:/Users/Alice",
			cwd: "C:/work",
			inheritedHome,
			env: { HOME: inheritedHome },
		};
		expect(checkRecursiveDeletion('rm -rf "$HOME"', windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf D:/agent-home/build", windows).block).toBe(false);
	});

	it("does not assume /mnt is a drive prefix without mount configuration", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0"]),
			home: "D:/Users/Alice",
			cwd: "D:/work",
			sessionRoot: "D:/work/repo",
			env: { HOME: "D:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		// An ordinary /mnt tree or symlink can still reach the protected home; do not
		// reinterpret it as C:\\ through an implicit drive prefix.
		expect(checkRecursiveDeletion("rm -rf /mnt/c/Users/Alice", windows).block).toBe(true);
	});

	it("does not trust caller HOME inside sudo shells", () => {
		const local = { ...options, env: { HOME: "/scratch" } };
		expect(checkRecursiveDeletion(`sudo -n -H -u agent sh -c 'rm -rf "$HOME"'`, local).block).toBe(true);
		expect(checkRecursiveDeletion(`sudo --set-home sh -c 'rm -rf ~'`, local).block).toBe(true);
		expect(checkRecursiveDeletion(`sudo -H rm -rf "$HOME"`, local).block).toBe(false);
	});

	it("propagates env unset and cleared environments into nested shell tilde expansion", () => {
		const scratch = { ...options, env: { HOME: "/tmp/scratch", TMPDIR: "/tmp" } };
		for (const command of [
			"env -u HOME bash -c 'rm -rf ~'",
			"env --unset HOME bash -c 'rm -rf ~'",
			"env --unset=HOME bash -c 'rm -rf ~'",
			"env -u HOME sh -c 'rm -rf ~'",
			"env -i bash -c 'rm -rf ~'",
		]) {
			expect(checkRecursiveDeletion(command, scratch).block).toBe(true);
		}
		expect(checkRecursiveDeletion("env -u HOME bash -c 'rm -rf ~/build'", scratch).block).toBe(false);
	});

	it("parses GNU env argv0 and fails closed for unsupported env options", () => {
		for (const command of [
			'env -a harmless rm -rf "$HOME"',
			"env -a harmless rm -rf /home/agent",
			"env --argv0 harmless rm -rf /home/agent",
			"env --argv0=harmless rm -rf /home/agent",
			"env -ia harmless rm -rf /home/agent",
			"env --unknown harmless rm -rf /home/agent",
			"env -x harmless rm -rf /home/agent",
			"env -a",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("env --argv0 harmless rm -rf /tmp/build-output", options).block).toBe(false);
	});

	it("fails closed for nested interactive and login shell startup files", () => {
		for (const command of [
			"bash --rcfile /tmp/rc -ic 'rm -rf ./build'",
			"bash --init-file /tmp/rc -ic 'rm -rf ./build'",
			"bash -ic 'rm -rf ./build'",
			"bash -lc 'rm -rf ./build'",
			"bash --login -c 'rm -rf ./build'",
			"sh -lc 'rm -rf ./build'",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("bash --rcfile /tmp/rc -c 'rm -rf ./build'", options).block).toBe(false);
		expect(checkRecursiveDeletion("bash --noprofile --login -c 'rm -rf ./build'", options).block).toBe(false);
	});

	it("models GNU env -S splitting and escapes instead of reparsing shell source", () => {
		expect(checkRecursiveDeletion("env -S 'rm\\_-rf\\_--no-preserve-root\\_/'", options).block).toBe(true);
		expect(checkRecursiveDeletion("env -S 'rm -rf /home/agent'", options).block).toBe(true);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal env split-string expansion syntax under test
		expect(checkRecursiveDeletion("env -S 'rm -rf ${HOME}'", options).block).toBe(true);
		expect(checkRecursiveDeletion("env -S 'rm -rf /tmp/build-output'", options).block).toBe(false);
		// Unsupported GNU env escapes and expansions fail closed.
		expect(checkRecursiveDeletion("env -S 'rm -rf \\x41'", options).block).toBe(true);
		expect(checkRecursiveDeletion("env -S 'rm -rf $HOME'", options).block).toBe(true);
	});

	it("fails closed when BASH_ENV can redefine command resolution", () => {
		const inherited = { ...options, env: { HOME: home, TMPDIR: "/tmp", BASH_ENV: "/tmp/bash-hook" } };
		expect(checkRecursiveDeletion("bash -c 'rm -rf ./build'", inherited).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", inherited).block).toBe(true);
		expect(checkRecursiveDeletion("rm -f /tmp/scratch", inherited).block).toBe(false);
		expect(checkRecursiveDeletion("bash -c 'rm -rf ./build'", options).block).toBe(false);
		// Per-command BASH_ENV reaches the nested bash interpreter.
		expect(checkRecursiveDeletion("BASH_ENV=/tmp/bash-hook bash -c 'rm -rf ./build'", options).block).toBe(true);
		expect(checkRecursiveDeletion("env BASH_ENV=/tmp/bash-hook bash -c 'rm -rf ./build'", options).block).toBe(true);
		expect(checkRecursiveDeletion("export BASH_ENV=/tmp/bash-hook; bash -c 'rm -rf ./build'", options).block).toBe(
			true,
		);
	});

	it("inspects su -c commands under the target shell", () => {
		for (const command of [
			"su -c 'rm -rf /home/agent' root",
			"su --command 'rm -rf /home/agent' root",
			"su --command='rm -rf /home/agent' root",
			"su -s /bin/sh -c 'rm -rf /home/agent' root",
			"su -lc 'rm -rf /home/agent' root",
			"su -c 'rm -rf ./scratch' root",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("su -c 'ls' root", options).block).toBe(false);
		expect(checkRecursiveDeletion('su -c "$UNKNOWN" root', options).block).toBe(true);
		expect(checkRecursiveDeletion("su -Z root", options).block).toBe(true);
	});

	it("uses the sudo -i target home before checking relative recursive deletes", () => {
		const local = { ...options, cwd: "/tmp/safe", env: { HOME: home, TMPDIR: "/tmp" } };
		const self = os.userInfo().username;
		expect(checkRecursiveDeletion(`sudo -i -u ${self} rm -rf work/repo`, local).block).toBe(true);
		expect(checkRecursiveDeletion(`sudo --login -u ${self} rm -rf work/repo`, local).block).toBe(true);
		// A target login profile can redefine rm, so recursive deletions fail closed.
		expect(checkRecursiveDeletion(`sudo -i -u ${self} rm -rf scratch`, local).block).toBe(true);
		// An unknown target account home cannot be verified and fails closed.
		expect(checkRecursiveDeletion("sudo -i -u gjc-rm-guard-missing-user rm -rf build", local).block).toBe(true);
	});

	it("parses bundled sudo short options before dispatching the command", () => {
		const local = { ...options, cwd: "/tmp/safe", env: { HOME: home, TMPDIR: "/tmp" } };
		const self = os.userInfo().username;
		expect(checkRecursiveDeletion(`sudo -iu ${self} rm -rf scratch`, local).block).toBe(true);
		expect(checkRecursiveDeletion("sudo -iu root rm -rf /home/agent", local).block).toBe(true);
		expect(checkRecursiveDeletion("sudo -nu root rm -rf /home/agent", local).block).toBe(true);
		expect(checkRecursiveDeletion("sudo -nu root rm -rf /tmp/build-output", local).block).toBe(false);
	});

	it("bounds brace products before materializing them", () => {
		const check = (count: number) => checkRecursiveDeletion(`rm -rf /scratch/${"{a,b}".repeat(count)}`, options);
		expect(check(6).block).toBe(false);
		expect(check(40).block).toBe(true);
	});

	it("combines modeled xargs stdin with find's fixed arguments", () => {
		expect(checkRecursiveDeletion("echo '/home/agent -delete' | xargs find", options).block).toBe(true);
		expect(checkRecursiveDeletion("echo '-delete' | xargs find /home/agent", options).block).toBe(true);
		expect(checkRecursiveDeletion("echo /home/agent | xargs find -name '*.tmp' -delete", options).block).toBe(true);
		expect(checkRecursiveDeletion("git ls-files | xargs find", options).block).toBe(true);
		expect(checkRecursiveDeletion("echo /tmp/build-output | xargs find", options).block).toBe(false);
	});

	it("fails closed for nested xargs commands and their input modes", () => {
		for (const command of [
			`printf '%s\\n' "$HOME" | xargs -a /etc/passwd xargs rm -rf`,
			"echo /home/agent | xargs xargs rm -rf",
			"echo /tmp/build-output | xargs -a /etc/passwd xargs rm -rf",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
	});

	it("refuses unknown find actions but permits literal searches", () => {
		expect(checkRecursiveDeletion(`find "$HOME" "$(printf '%s' -delete)"`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`find "$HOME" -name '*.ts' -print`, options).block).toBe(false);
	});

	it("recognizes a Linux directory exposed under another mount path", () => {
		const directoryId = (dir: string) => (dir === home || dir === "/alias" ? "1:2" : undefined);
		expect(checkRecursiveDeletion("rm -rf /alias", { ...options, directoryId }).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /other", { ...options, directoryId }).block).toBe(false);
	});

	it("distinguishes Windows case siblings only with distinct directory identities", () => {
		const local = { platform: "win32" as const, cwd: "C:/work", home: "C:/Users/agent", sessionRoot: "C:/work/repo" };
		const check = (id?: string) =>
			checkRecursiveDeletion("rm -rf C:/work/Repo", {
				...local,
				directoryId: dir => (dir.endsWith("Repo") ? id : dir.endsWith("repo") ? "1:2" : undefined),
			});
		expect(check("1:3").block).toBe(false);
		expect(check("1:2").block).toBe(true);
		expect(check().block).toBe(true);
	});

	it.each([
		"mv -Tf /tmp/home-link /tmp/alias && rm -rf /tmp/alias/agent",
		"find /tmp -maxdepth 0 -exec sh -c 'rm -rf /home/agent' \\;",
		"printf x | xargs sh -c 'rm -rf /home/agent' _",
		'f() { local HOME=/tmp; }; f; rm -rf "$HOME"',
		'function f { local HOME=/tmp; }; f; rm -rf "$HOME"',
		`unset HOME; cd /tmp && rm -rf "\${HOME-/home/agent}"`,
		`HOME=; cd /tmp && rm -rf "\${HOME:-/home/agent}"`,
	])("refuses unsafe replay: %s", command => {
		expect(checkRecursiveDeletion(command, options).block).toBe(true);
	});

	it("distinguishes set-empty from unset for a non-colon fallback", () => {
		expect(checkRecursiveDeletion(`HOME=; rm -rf "\${HOME-/home/agent}"`, options).block).toBe(false);
	});

	it("refuses recursive deletion under an unsupported dialect, not ordinary commands", () => {
		const fish = { ...options, shell: "/usr/bin/fish" };
		expect(checkRecursiveDeletion('rm -rf (echo "$HOME")', fish).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf build", fish).block).toBe(true);
		expect(checkRecursiveDeletion('echo (echo "$HOME")', fish).block).toBe(false);
		// Non-PTY execution runs Brush Bash mode, not the configured shell executable.
		expect(checkRecursiveDeletion("rm -rf build", { ...fish, brushBash: true }).block).toBe(false);
		expect(checkRecursiveDeletion("rm -rf /", { ...fish, brushBash: true }).block).toBe(true);
	});

	it.skipIf(process.platform === "win32")("matches partial globs through a linked parent", async () => {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-glob-"));
		try {
			const home = path.join(root, "homes", "agent");
			await fs.promises.mkdir(home, { recursive: true });
			await fs.promises.symlink(path.dirname(home), path.join(root, "alias"));
			const local = { home, cwd: root, env: { HOME: home } };
			expect(checkRecursiveDeletion("rm -rf alias/agent*", local).block).toBe(true);
			expect(checkRecursiveDeletion("find alias/agen? -delete", local).block).toBe(true);
			expect(checkRecursiveDeletion("rm -rf alias/build*", local).block).toBe(false);
		} finally {
			await fs.promises.rm(root, { recursive: true, force: true });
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

	it("does not apply background shell state changes to the parent shell", () => {
		const local = { ...options, env: { HOME: home, TMPDIR: "/tmp" } };
		for (const command of [
			'HOME=/tmp & rm -rf "$HOME"',
			'export HOME=/tmp & rm -rf "$HOME"',
			'HOME=/tmp && : & rm -rf "$HOME"',
		]) {
			expect(checkRecursiveDeletion(command, local).block).toBe(true);
		}
		expect(checkRecursiveDeletion("cd /tmp & rm -rf repo", { ...local, cwd: `${home}/work` }).block).toBe(true);
		expect(checkRecursiveDeletion("HOME=/tmp & rm -rf /tmp/build-output", local).block).toBe(false);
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

	it("fails closed for recursive deletions in a login shell whose startup files can redefine commands", () => {
		const login = { ...options, cwd: "/tmp/start", env: { HOME: home }, loginShell: true };
		expect(checkRecursiveDeletion("rm -rf build", login).block).toBe(true);
		expect(checkRecursiveDeletion("cd work && rm -rf ../../alice", login).block).toBe(true);
		expect(checkRecursiveDeletion("cd ./work && rm -rf ../../alice", login).block).toBe(true);
		expect(checkRecursiveDeletion("rm -f build", login).block).toBe(false);
		expect(checkRecursiveDeletion("cd work && rm -rf ../../alice", { ...login, loginShell: false }).block).toBe(
			false,
		);
	});

	it("checks rm options supplied through xargs stdin", () => {
		expect(checkRecursiveDeletion("printf '%s\\n' '-rf /home/agent' | xargs rm", options).block).toBe(true);
		expect(checkRecursiveDeletion("printf '%s\\n' '-rf' | xargs rm /home/agent", options).block).toBe(true);
		expect(checkRecursiveDeletion("printf '%s\\n' '/home/agent' | xargs rm -rf", options).block).toBe(true);
		expect(checkRecursiveDeletion("printf '%s\\n' '-rf /tmp/build' | xargs rm", options).block).toBe(false);
		expect(checkRecursiveDeletion("git ls-files | xargs rm", options).block).toBe(true);
		expect(checkRecursiveDeletion("git ls-files | xargs rm -rf --", options).block).toBe(true);
		expect(checkRecursiveDeletion("printf '%s\\n' '-rf' | xargs rm -- /home/agent", options).block).toBe(false);
	});

	it("checks BSD xargs -J replacement operands", () => {
		expect(checkRecursiveDeletion(`printf '%s\\n' "$HOME" | xargs -J % rm -rf %`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`printf '%s\\n' "$HOME" | xargs -J% rm -rf %`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`printf '%s\\n' "$HOME" | xargs -J % find % -delete`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`printf '%s\\n' /tmp/build | xargs -J % rm -rf %`, options).block).toBe(false);
		expect(checkRecursiveDeletion(`git ls-files | xargs -J % rm -rf %`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`printf '%s\\n' /tmp/build | xargs -J % rm -rf`, options).block).toBe(false);
		expect(checkRecursiveDeletion(`printf '%s\\n' /tmp/build | xargs -J % find % -delete`, options).block).toBe(
			false,
		);
	});

	it("invalidates default destinations for read, mapfile and readarray", () => {
		const local = { ...options, env: { HOME: home, REPLY: "/tmp/scratch", MAPFILE: "/tmp/scratch" } };
		expect(checkRecursiveDeletion('read -r <<< "$HOME"; rm -rf "$REPLY"', local).block).toBe(true);
		expect(checkRecursiveDeletion('read -a arr <<< "$HOME"; rm -rf "$arr"', local).block).toBe(true);
		expect(checkRecursiveDeletion('read -p prompt out <<< "$HOME"; rm -rf "$out"', local).block).toBe(true);
		expect(checkRecursiveDeletion('readarray -t <<< "$HOME"; rm -rf "$MAPFILE"', local).block).toBe(true);
		expect(checkRecursiveDeletion('mapfile <<< "$HOME"; rm -rf "$MAPFILE"', local).block).toBe(true);
		expect(checkRecursiveDeletion('mapfile -n 1 <<< "$HOME"; rm -rf "$MAPFILE"', local).block).toBe(true);
		expect(checkRecursiveDeletion('mapfile arr <<< "$HOME"; rm -rf "$arr"', local).block).toBe(true);
		expect(checkRecursiveDeletion('read -r <<< "$HOME"; rm -rf /tmp/build', local).block).toBe(false);
	});

	it("tracks nocaseglob and globstar before recursive wildcard deletion", () => {
		expect(checkRecursiveDeletion("shopt -s nocaseglob; rm -rf /home/AGENT*", options).block).toBe(true);
		expect(checkRecursiveDeletion("shopt -s nocaseglob && rm -rf /home/AGENT*", options).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /home/AGENT*", options).block).toBe(false);
		expect(
			checkRecursiveDeletion("shopt -s nocaseglob; shopt -u nocaseglob; rm -rf /home/AGENT*", options).block,
		).toBe(false);
		expect(checkRecursiveDeletion("shopt -s nocaseglob; rm -rf /tmp/BUILD*", options).block).toBe(false);
		expect(
			checkRecursiveDeletion("rm -rf /home/AGENT*", { ...options, env: { HOME: home, BASHOPTS: "nocaseglob" } })
				.block,
		).toBe(true);
		const repo = { ...options, cwd: sessionRoot };
		expect(checkRecursiveDeletion("shopt -s nocaseglob; rm -rf /HOME/AGENT/WORK/REPO/*", repo).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /HOME/AGENT/WORK/REPO/*", repo).block).toBe(false);
		expect(checkRecursiveDeletion("shopt -s globstar; rm -rf /home/agent/**", options).block).toBe(true);
		expect(checkRecursiveDeletion("bash -O nocaseglob -c 'rm -rf /home/AGENT*'", options).block).toBe(true);
		expect(checkRecursiveDeletion("bash +O nocaseglob -c 'rm -rf /home/AGENT*'", options).block).toBe(false);
		expect(checkRecursiveDeletion(`eval "shopt -s nocaseglob"; rm -rf /home/AGENT*`, options).block).toBe(true);
		const scratch = { ...options, env: { HOME: "/tmp/scratch" } };
		expect(checkRecursiveDeletion(`eval "HOME=/home/agent"; rm -rf "$HOME"`, scratch).block).toBe(true);
	});

	it("propagates prefixed eval state changes to later commands", () => {
		const scratch = { ...options, env: { HOME: "/tmp/scratch" } };
		expect(checkRecursiveDeletion(`FOO=1 eval 'HOME=/home/agent'; rm -rf "$HOME"`, scratch).block).toBe(true);
		expect(
			checkRecursiveDeletion(`FOO=1 eval 'HOME=$(getent passwd "$USER" | cut -d: -f6)'; rm -rf "$HOME"`, scratch)
				.block,
		).toBe(true);
		// Prefix-only assignments stay scoped; the eval still persists a changed HOME.
		expect(checkRecursiveDeletion(`FOO=1 eval 'HOME=/tmp/scratch'; rm -rf "$HOME"`, scratch).block).toBe(false);
		// A skipped branch that would change HOME must not leave a stale safe value.
		expect(
			checkRecursiveDeletion(`if false; then FOO=1 eval 'HOME=/home/agent'; fi; rm -rf "$HOME"`, scratch).block,
		).toBe(true);
	});

	it.each(['CDPATH="$HOME" cd', 'CDPATH="$HOME"; cd'])("tracks shell search paths for %s", cd => {
		expect(checkRecursiveDeletion(`${cd} -- work && rm -rf repo`, options).block).toBe(true);
	});

	it("checks the configured prefix in the same shell as the command", () => {
		const prefixed = { ...options, prefix: "cd /home/agent &&" };
		expect(checkRecursiveDeletion("rm -rf *", prefixed).block).toBe(true);
	});

	it("refuses recursive deletion after a sourced configured prefix", () => {
		for (const prefix of ["source /tmp/rm-helper;", ". /tmp/rm-helper;"]) {
			const prefixed = { ...options, cwd: "/tmp/build", prefix };
			expect(checkRecursiveDeletion("rm -rf build", prefixed).block).toBe(true);
			expect(checkRecursiveDeletion("rm -f build", prefixed).block).toBe(false);
		}
		expect(checkRecursiveDeletion("source /tmp/rm-helper; rm -rf build", options).block).toBe(true);
		expect(checkRecursiveDeletion(". /tmp/rm-helper; rm -rf build", options).block).toBe(true);
	});

	it("fails closed for glob-expanded command words", () => {
		for (const command of [
			"/usr/bin/r[m] -rf /home/agent",
			"/usr/bin/r[m] -rf /home/agent/work",
			"env -a harmless /usr/bin/r[m] -rf /home/agent",
			`find /tmp -maxdepth 0 -exec /usr/bin/r[m] -rf /home/agent \\;`,
			"echo /home/agent | xargs /usr/bin/r[m] -rf",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
	});

	it("treats unmatched brackets in command names as literal", () => {
		expect(checkRecursiveDeletion('[ -n "$HOME" ] && printf ok', options).block).toBe(false);
		expect(checkRecursiveDeletion('[ -n "$HOME" ] && rm -rf /home/agent', options).block).toBe(true);
	});

	it("fails closed for glob-expanded deletion options and find actions", () => {
		for (const command of [
			"rm --rec* /home/agent",
			"rm --recursive* /home/agent",
			"rm -r* /home/agent",
			"find /home/agent -de*",
			"find /tmp/build -exe* rm -rf /home/agent \\;",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("rm -rf /tmp/h/*.log", options).block).toBe(false);
		expect(checkRecursiveDeletion("find /tmp/build -name '*.log' -delete", options).block).toBe(false);
	});

	it("refuses recursive deletion after mount-namespace changes", () => {
		for (const command of [
			"sudo mount --bind /home/agent /tmp/alias; sudo rm -rf /tmp/alias",
			"mount --bind /home/agent /tmp/alias && find /tmp/alias -delete",
			"env mount --bind /home/agent /tmp/alias; rm -rf /tmp/alias",
			"sudo umount /tmp/alias; sudo rm -rf /tmp/alias",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("sudo mount --bind /home/agent /tmp/alias", options).block).toBe(false);
	});

	it.each([
		"rm -- -r /home/agent",
		`TMPDIR=/tmp/build sh -c 'rm -rf "$TMPDIR"'`,
		`env TMPDIR=/tmp/build bash -c 'rm -rf "$TMPDIR"'`,
		"find -O3 build -delete",
		"rm -rf /tmp/h/*.log",
		"time -f '%E' rm -rf build",
		"bash --rcfile /dev/null -c 'rm -rf build'",
		"rm -rf '^keep' '!(keep)'",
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

	it.each([
		"git clone /tmp/repo /tmp/pivot && rm -rf /tmp/pivot/home/agent",
		"git -C /tmp clone --depth 1 /tmp/repo /tmp/pivot; rm -rf /tmp/pivot/home/agent",
		"git checkout -- . && rm -rf /tmp/pivot/home/agent",
		"git switch main && rm -rf /tmp/pivot/home/agent",
		"tar -xf /tmp/pivot.tar -C /tmp/pivot && rm -rf /tmp/pivot/home/agent",
		"unzip /tmp/pivot.zip -d /tmp/pivot && rm -rf /tmp/pivot/home/agent",
		"cp -a /tmp/source /tmp/pivot && rm -rf /tmp/pivot/home/agent",
	])("refuses recursive deletion after opaque path mutation: %s", command => {
		expect(checkRecursiveDeletion(command, { ...options, cwd: "/tmp/start" }).block).toBe(true);
	});

	it("allows recursive deletion after a read-only git command", () => {
		expect(checkRecursiveDeletion("git status && rm -rf /tmp/pivot", { ...options, cwd: "/tmp/start" }).block).toBe(
			false,
		);
	});

	it.skipIf(process.platform === "win32")("resolves cd -P component-by-component before ..", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rm-guard-cdp-")));
		try {
			const protectedHome = path.join(root, "home", "agent");
			const subdir = path.join(protectedHome, "subdir");
			const start = path.join(root, "start");
			fs.mkdirSync(subdir, { recursive: true });
			fs.mkdirSync(start, { recursive: true });
			fs.symlinkSync(subdir, path.join(start, "link"));
			const local = { home: protectedHome, cwd: start, env: { HOME: protectedHome } };
			expect(checkRecursiveDeletion('CDPATH=; cd -P link/.. && rm -rf "$PWD"', local).block).toBe(true);
			expect(checkRecursiveDeletion('CDPATH=; cd -LP link/.. && rm -rf "$PWD"', local).block).toBe(true);
			expect(checkRecursiveDeletion('CDPATH=; cd -PL link/.. && rm -rf "$PWD"', local).block).toBe(false);
			expect(checkRecursiveDeletion('CDPATH=; set -P; cd link/.. && rm -rf "$PWD"', local).block).toBe(true);
			expect(checkRecursiveDeletion('CDPATH=; set -o physical; cd link/.. && rm -rf "$PWD"', local).block).toBe(
				true,
			);
			expect(checkRecursiveDeletion('CDPATH=; set -P; pushd link/.. && rm -rf "$PWD"', local).block).toBe(true);
			expect(checkRecursiveDeletion('CDPATH=; set -P; set +P; cd link/.. && rm -rf "$PWD"', local).block).toBe(
				false,
			);
			expect(
				checkRecursiveDeletion('CDPATH=; set -P; set +o physical; cd link/.. && rm -rf "$PWD"', local).block,
			).toBe(false);
			expect(checkRecursiveDeletion('CDPATH=; set -P; cd -L link/.. && rm -rf "$PWD"', local).block).toBe(false);
			expect(checkRecursiveDeletion('CDPATH=; set -o "$UNSET"; cd link/.. && rm -rf "$PWD"', local).block).toBe(
				true,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["Git Bash", "C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin"],
		["MSYS2", "C:\\msys64\\usr\\bin\\bash.exe", "C:\\msys64\\usr\\bin"],
		["Cygwin", "C:\\cygwin64\\bin\\bash.exe", "C:\\cygwin64\\usr\\bin"],
	])("maps POSIX-rooted cleanup through the %s shell root", (_name, shell, runtimePath) => {
		const windows = {
			platform: "win32" as const,
			shell,
			home: "C:/Users/Alice",
			cwd: "C:/Users/Alice/work/repo",
			sessionRoot: "C:/Users/Alice/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: runtimePath },
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(false);
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output/*", windows).block).toBe(false);
		expect(checkRecursiveDeletion("rm -rf /tmp/../../c/Users/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /c/Users/Alice", windows).block).toBe(true);
	});

	it("keeps POSIX-rooted cleanup fail-closed when the shell mapping is unavailable", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\Windows\\System32\\bash.exe",
			home: "C:/Users/Alice",
			cwd: "C:/Users/Alice/work/repo",
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(true);
	});

	it("derives the Brush-selected runtime mapping when the shell POSIX root is unavailable", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\Windows\\System32\\bash.exe",
			home: "C:/Users/Alice",
			cwd: "C:/work",
			sessionRoot: "C:/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\Program Files\\Git\\usr\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(false);
		expect(checkRecursiveDeletion("rm -rf /workspace", windows).block).toBe(true);
		const mounted = {
			...windows,
			posixMounts: parseWindowsPosixMounts(["C:/work/repo /workspace ntfs binary 0 0"]),
		};
		expect(checkRecursiveDeletion("rm -rf /workspace", mounted).block).toBe(true);
		expect(checkRecursiveDeletion("find /workspace -delete", mounted).block).toBe(true);
		// A runtime whose mount mapping cannot be established fails closed even with a mount table.
		expect(
			checkRecursiveDeletion("rm -rf /workspace", {
				...windows,
				env: { HOME: "C:/Users/Alice", PATH: "C:\\Windows\\System32" },
				posixMounts: mounted.posixMounts,
			}).block,
		).toBe(true);
	});

	it("applies Cygwin direct mounts before drive-prefix shorthand", () => {
		const shell = "C:\\cygwin64\\bin\\bash.exe";
		const directMounts = parseWindowsPosixMounts([
			"D:/agent /mnt/c ntfs binary,posix=0,user 0 0",
			"C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0",
		]);
		const windows = {
			platform: "win32" as const,
			shell,
			posixMounts: directMounts,
			home: "C:/Users/Alice",
			cwd: "D:/agent/repo",
			sessionRoot: "D:/agent/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /mnt/c/repo", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /mnt/c/Users/Alice", windows).block).toBe(false);
		expect(checkRecursiveDeletion("rm -rf /cygdrive/c/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /cygdrive/c/Users/Alice", windows).block).toBe(false);

		// Without an overriding direct mount, the ordinary drive shorthand still maps.
		const overridesOnlyCygdrive = parseWindowsPosixMounts(["C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0"]);
		expect(
			checkRecursiveDeletion("rm -rf /mnt/c/Users/Alice", { ...windows, posixMounts: overridesOnlyCygdrive }).block,
		).toBe(true);
	});

	it("fails closed when a Cygwin direct mount target cannot be mapped", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["//server/share /mnt/c smbfs binary 0 0"]),
			home: "C:/Users/Alice",
			cwd: "D:/agent/repo",
			sessionRoot: "D:/agent/repo",
			env: { HOME: "C:/Users/Alice" },
		};
		expect(checkRecursiveDeletion("rm -rf /mnt/c/repo", windows).block).toBe(true);
	});

	it("resolves Cygwin /proc/cygdrive aliases through the configured drive prefix", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			home: "C:/Users/Alice",
			cwd: "D:/work",
			sessionRoot: "D:/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		for (const command of ["rm -rf /proc/cygdrive/c/Users/Alice", "find /proc/cygdrive/c/Users/Alice -delete"]) {
			expect(checkRecursiveDeletion(command, windows).block).toBe(true);
		}
		expect(checkRecursiveDeletion("rm -rf /proc/cygdrive/c/Users/Alice/work/out", windows).block).toBe(false);
		const custom = {
			...windows,
			posixMounts: parseWindowsPosixMounts(["none /mnt cygdrive binary,posix=1,user 0 0"]),
		};
		for (const command of ["rm -rf /proc/cygdrive/c/Users/Alice", "find /proc/cygdrive/c/Users/Alice -delete"]) {
			expect(checkRecursiveDeletion(command, custom).block).toBe(true);
		}
		expect(checkRecursiveDeletion("rm -rf /proc/cygdrive/c/Users/Alice/work/out", custom).block).toBe(false);
		// Mapping failure for /proc/cygdrive stays fail-closed.
		expect(checkRecursiveDeletion("rm -rf /proc/cygdrive/Users", windows).block).toBe(true);
	});

	it("fails closed for unverified Cygwin custom drive-mount prefixes", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			home: "C:/Users/Alice",
			cwd: "C:/Users/Alice/work/repo",
			sessionRoot: "C:/Users/Alice/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /drives/c/Users/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /drives/c/Users/Alice/work/repo", windows).block).toBe(true);
		// Standard directories under a verified install root remain allowed.
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(false);
	});

	it("resolves .. out of a Windows mount through its POSIX mountpoint parent", () => {
		const shell = "C:\\cygwin64\\bin\\bash.exe";
		const posixMounts = parseWindowsPosixMounts([
			"D:/agent /mnt/c ntfs binary,posix=0,user 0 0",
			"C:/Users /mnt/home ntfs binary,posix=0,user 0 0",
		]);
		const windows = {
			platform: "win32" as const,
			shell,
			posixMounts,
			home: "C:/Users/Alice",
			cwd: "D:/agent/repo",
			sessionRoot: "D:/agent/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /mnt/c/../home/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /mnt/home/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /mnt/c/../c/repo", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /mnt/c/../home/safe", windows).block).toBe(false);
	});

	it("honors a configured /mnt cygdrive prefix", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["none /mnt cygdrive binary,posix=1,user 0 0"]),
			home: "C:/Users/Alice",
			cwd: "D:/work",
			sessionRoot: "D:/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /mnt/c/Users/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /mnt/d/Users/Alice", windows).block).toBe(false);
	});

	it("disables stale drive-prefix shortcuts after a custom cygdrive prefix", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["none /mnt cygdrive binary,posix=1,user 0 0"]),
			home: "D:/Users/Alice",
			cwd: "C:\\cygwin64\\cygdrive\\c\\work\\repo",
			sessionRoot: "C:\\cygwin64\\cygdrive\\c\\work\\repo",
			env: { HOME: "D:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		// Under a custom prefix, /cygdrive and bare /c are ordinary root-relative
		// paths rather than drive aliases.
		expect(checkRecursiveDeletion("rm -rf /cygdrive/c/work/repo", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /c/work/repo", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /mnt/d/Users/Alice", windows).block).toBe(true);
	});

	it("decodes Cygwin fstab escapes and rejects unsupported encodings", () => {
		const base = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			cwd: "D:/work",
			env: { HOME: "D:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		const escapedDevice = parseWindowsPosixMounts(["D:/Users/Alice\\040Smith /home/alice ntfs binary 0 0"]);
		expect(
			checkRecursiveDeletion("rm -rf /home/alice", {
				...base,
				posixMounts: escapedDevice,
				home: "D:/Users/Alice Smith",
				sessionRoot: "D:/work/repo",
				env: { HOME: "D:/Users/Alice Smith", PATH: "C:\\cygwin64\\bin" },
			}).block,
		).toBe(true);
		const escapedMount = parseWindowsPosixMounts(["D:/Users/Alice/work /home/alice\\040work ntfs binary 0 0"]);
		expect(
			checkRecursiveDeletion("rm -rf '/home/alice work/repo'", {
				...base,
				posixMounts: escapedMount,
				home: "D:/Users/Alice",
				sessionRoot: "D:/Users/Alice/work/repo",
			}).block,
		).toBe(true);
		const unsupported = parseWindowsPosixMounts(["D:/Users/Alice\\xSmith /home/alice ntfs binary 0 0"]);
		expect(
			checkRecursiveDeletion("rm -rf /home/alice", {
				...base,
				posixMounts: unsupported,
				home: "D:/Users/Alice",
				sessionRoot: "D:/work/repo",
			}).block,
		).toBe(true);
	});

	it("honors a Cygwin root mount override and refuses an unverified root", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["D:/ / ntfs binary 0 0"]),
			home: "D:/Users/Alice",
			cwd: "D:/home/Alice/work/repo",
			sessionRoot: "D:/home/Alice/work/repo",
			env: { HOME: "D:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /home/Alice/work/repo", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(false);
		expect(
			checkRecursiveDeletion("rm -rf /tmp/build-output", {
				...windows,
				posixMounts: parseWindowsPosixMounts(["//server/share / ntfs binary 0 0"]),
			}).block,
		).toBe(true);
	});

	it("loads only the active user's Cygwin fstab.d entry", async () => {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-fstab-"));
		try {
			const fstabDir = path.join(root, "etc", "fstab.d");
			await fs.promises.mkdir(fstabDir, { recursive: true });
			await fs.promises.writeFile(path.join(fstabDir, "Alice"), "D:/Users/Alice /home/alice ntfs binary 0 0\n");
			await fs.promises.writeFile(path.join(fstabDir, "Bob"), "D:/scratch /home/alice/sub ntfs binary 0 0\n");
			const windows = {
				platform: "win32" as const,
				shell: "C:\\cygwin64\\bin\\bash.exe",
				home: "D:/Users/Alice",
				cwd: "D:/work",
				sessionRoot: "D:/Users/Alice/sub",
				env: { HOME: "D:/Users/Alice", USER: "Alice", PATH: "C:\\cygwin64\\bin" },
			};
			const aliceMounts = loadWindowsPosixMounts(root, path, { accountIdentity: "Alice" });
			expect(checkRecursiveDeletion("rm -rf /home/alice/sub", { ...windows, posixMounts: aliceMounts }).block).toBe(
				true,
			);
			const unknownMounts = loadWindowsPosixMounts(root, path, { accountIdentity: "" });
			expect(unknownMounts.configurationUnverified).toBe(true);
			expect(
				checkRecursiveDeletion("rm -rf /tmp/build-output", { ...windows, posixMounts: unknownMounts }).block,
			).toBe(true);
			// Caller-supplied environment values must not select another account's fstab.d entry.
			const callerSelected = loadWindowsPosixMounts(root, path, { env: { USER: "Bob" } } as never);
			expect(callerSelected.configurationUnverified).toBe(true);
			expect(
				checkRecursiveDeletion("rm -rf /home/alice/sub", { ...windows, posixMounts: callerSelected }).block,
			).toBe(true);
			const missingMounts = loadWindowsPosixMounts(root, path, { accountIdentity: "Carol" });
			expect(missingMounts.configurationUnverified).toBe(true);
		} finally {
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("fails closed when PATH selects a POSIX runtime with a different mount mapping", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\Program Files\\Git\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0"]),
			home: "C:/Users/Alice",
			cwd: "C:/work",
			sessionRoot: "C:/work/repo",
			env: {
				HOME: "C:/Users/Alice",
				PATH: "C:\\cygwin64\\bin;C:\\Program Files\\Git\\usr\\bin",
			},
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(true);
		expect(checkRecursiveDeletion("find /tmp/build-output -delete", windows).block).toBe(true);
		expect(checkRecursiveDeletion("echo /tmp/build-output | xargs rm -rf", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm.exe -rf /tmp/build-output", windows).block).toBe(true);
		expect(checkRecursiveDeletion("env PATH=C:\\cygwin64\\bin rm -rf /tmp/build-output", windows).block).toBe(true);
		expect(
			checkRecursiveDeletion("find . -exec env PATH=C:\\cygwin64\\bin rm -r /tmp/build-output \\;", windows).block,
		).toBe(true);
		// The same runtime mapping from PATH remains allowed.
		const matching = {
			...windows,
			env: { HOME: "C:/Users/Alice", PATH: "C:\\Program Files\\Git\\usr\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", matching).block).toBe(false);
		// An unestablished executable runtime fails closed for POSIX-rooted targets.
		const noPath = { ...windows, env: { HOME: "C:/Users/Alice" } };
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", noPath).block).toBe(true);
	});

	it("mirrors Brush PATHEXT order when selecting the Windows runtime executable", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\Program Files\\Git\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0"]),
			home: "C:/Users/Alice",
			cwd: "C:/work",
			sessionRoot: "C:/work/repo",
			env: {
				HOME: "C:/Users/Alice",
				PATH: "C:\\cygwin64\\bin;C:\\Program Files\\Git\\usr\\bin",
			},
		};
		const probe = (files: readonly string[]) => (target: string) => {
			const normalized = path.win32.normalize(target).toLowerCase();
			const found = files.some(file => path.win32.normalize(file).toLowerCase() === normalized);
			return found ? ("file" as const) : ("missing" as const);
		};
		// Brush checks .com before .exe in the earlier PATH directory, so a later
		// rm.exe must not be used to validate the shell's POSIX mount mapping.
		expect(
			checkRecursiveDeletion("rm -rf /tmp/build-output", {
				...windows,
				windowsPathKind: probe(["C:\\cygwin64\\bin\\rm.com", "C:\\Program Files\\Git\\usr\\bin\\rm.exe"]),
			}).block,
		).toBe(true);
		expect(
			checkRecursiveDeletion("rm -rf /tmp/build-output", {
				...windows,
				env: {
					...windows.env,
					PATH: "C:\\Program Files\\Git\\usr\\bin;C:\\cygwin64\\bin",
				},
				windowsPathKind: probe(["C:\\Program Files\\Git\\usr\\bin\\rm.com", "C:\\cygwin64\\bin\\rm.exe"]),
			}).block,
		).toBe(false);
		// A first selected executable whose runtime root cannot be established fails closed.
		expect(
			checkRecursiveDeletion("rm -rf /tmp/build-output", {
				...windows,
				env: { ...windows.env, PATH: "C:\\bin;C:\\Program Files\\Git\\usr\\bin" },
				windowsPathKind: probe(["C:\\bin\\rm.com", "C:\\Program Files\\Git\\usr\\bin\\rm.exe"]),
			}).block,
		).toBe(true);
	});

	it("resolves earlier relative Windows PATH entries in search order", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\Program Files\\Git\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0"]),
			home: "C:/Users/Alice",
			cwd: "C:/work/start",
			sessionRoot: "C:/work/cygwin64/work/repo",
			env: {
				HOME: "C:/Users/Alice",
				PATH: "..\\cygwin64\\bin;C:\\Program Files\\Git\\usr\\bin",
			},
		};
		expect(checkRecursiveDeletion("rm -rf /work/repo", windows).block).toBe(true);
		// A command-scoped PATH is applied after startup normalization and can
		// inject the same earlier relative runtime entry.
		expect(
			checkRecursiveDeletion("PATH='..\\cygwin64\\bin;C:\\Program Files\\Git\\usr\\bin' rm -rf /work/repo", {
				...windows,
				env: { HOME: "C:/Users/Alice", PATH: "C:\\Program Files\\Git\\usr\\bin" },
			}).block,
		).toBe(true);
		// An unresolved working directory cannot establish which runtime an
		// earlier relative entry selects.
		expect(
			checkRecursiveDeletion('cd "$UNKNOWN"; rm -rf /tmp/build-output', {
				...windows,
				env: {
					HOME: "C:/Users/Alice",
					PATH: "..\\cygwin64\\bin;C:\\Program Files\\Git\\usr\\bin",
				},
			}).block,
		).toBe(true);
		// A relative entry resolving to the shell's own runtime remains allowed.
		const matching = {
			...windows,
			cwd: "C:/Program Files/start",
			sessionRoot: "C:/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "..\\Git\\usr\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", matching).block).toBe(false);
	});

	it.skipIf(process.platform === "win32")("keeps literal U+E000 in recursive-delete paths", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rm-guard-marker-")));
		try {
			const protectedHome = path.join(root, "home", "agent");
			const start = path.join(root, "start");
			fs.mkdirSync(protectedHome, { recursive: true });
			fs.mkdirSync(start, { recursive: true });
			const link = path.join(start, "link\uE000");
			fs.symlinkSync(path.dirname(protectedHome), link);
			const local = { home: protectedHome, cwd: start, env: { HOME: protectedHome } };
			expect(checkRecursiveDeletion(`rm -rf ${link}/agent`, local).block).toBe(true);
			expect(checkRecursiveDeletion("rm -rf link\uE000/agent", local).block).toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform !== "linux")("checks globs from the physical cwd", () => {
		const alias = { ...options, sessionRoot: process.cwd(), cwd: "/proc/self/cwd" };
		expect(checkRecursiveDeletion("rm -rf *", alias).block).toBe(true);
	});

	it("refuses deletion redirected by a link-changing find action", () => {
		const linkCommand = `find /tmp -maxdepth 0 -exec ln -s /home /tmp/guard-link-8339 \\; ; rm -rf /tmp/guard-link-8339/agent`;
		expect(checkRecursiveDeletion(linkCommand, options).block).toBe(true);
		expect(
			checkRecursiveDeletion(
				`find /tmp -maxdepth 0 -exec env ln -s /home /tmp/guard-link-8339 \\; ; rm -rf /tmp/guard-link-8339/agent`,
				options,
			).block,
		).toBe(true);
		expect(
			checkRecursiveDeletion(`find /tmp -maxdepth 0 -exec ln -s /home /tmp/guard-link-8339 \\;`, options).block,
		).toBe(false);
	});

	it("parses GNU timeout long and attached option arguments before its command", () => {
		for (const command of [
			`timeout --kill-after 1 5 rm -rf "$HOME"`,
			`timeout --kill-after=1 5 rm -rf /home/agent`,
			`timeout --signal=KILL --kill-after 1 5 rm -rf /home/agent`,
			`timeout -k1 -sKILL 5 rm -rf /home/agent`,
			`timeout --kill 1 5 rm -rf /home/agent`,
			`timeout --unknown 1 5 rm -rf /home/agent`,
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion(`timeout --kill-after 1 5 rm -rf /tmp/build-output`, options).block).toBe(false);
	});

	it("canonicalizes Windows PATH keys with explicit override precedence", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\Program Files\\Git\\bin\\bash.exe",
			posixMounts: parseWindowsPosixMounts(["C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0"]),
			home: "C:/Users/Alice",
			cwd: "C:/work",
			sessionRoot: "C:/work/repo",
		};
		const gitPath = "C:\\Program Files\\Git\\usr\\bin";
		const cygwinPath = "C:\\cygwin64\\bin";
		expect(
			checkRecursiveDeletion("rm -rf /tmp/build-output", {
				...windows,
				env: { HOME: "C:/Users/Alice", Path: gitPath, PATH: cygwinPath },
			}).block,
		).toBe(true);
		expect(
			checkRecursiveDeletion("rm -rf /tmp/build-output", {
				...windows,
				env: { HOME: "C:/Users/Alice", Path: cygwinPath, PATH: gitPath },
			}).block,
		).toBe(false);
		expect(
			checkRecursiveDeletion(`env Path=${cygwinPath} rm -rf /tmp/build-output`, {
				...windows,
				env: { HOME: "C:/Users/Alice", PATH: gitPath },
			}).block,
		).toBe(true);
	});

	it("refuses deletion redirected by a link-mutating xargs command", () => {
		const mutate = "printf '%s\\n' /tmp/gjc-home-link | xargs ln -s /home";
		expect(checkRecursiveDeletion(`${mutate}; rm -rf /tmp/gjc-home-link/agent`, options).block).toBe(true);
		expect(checkRecursiveDeletion(`${mutate} && rm -rf /tmp/gjc-home-link/agent`, options).block).toBe(true);
		// Another xargs-dispatched utility is not modeled for link effects either.
		expect(
			checkRecursiveDeletion(
				"printf '%s\\n' /tmp/gjc-home-link | xargs touch; rm -rf /tmp/gjc-home-link/agent",
				options,
			).block,
		).toBe(true);
		expect(checkRecursiveDeletion("printf '%s\\n' /tmp/kept | xargs rm -rf", options).block).toBe(false);
		expect(checkRecursiveDeletion(mutate, options).block).toBe(false);
	});

	it("updates OLDPWD when cd changes directories", () => {
		const local = { ...options, cwd: sessionRoot, env: { HOME: home, OLDPWD: "/tmp" } };
		expect(checkRecursiveDeletion('cd /tmp && rm -rf "$OLDPWD"', local).block).toBe(true);
		expect(checkRecursiveDeletion('cd /tmp; rm -rf "$OLDPWD"', local).block).toBe(true);
		expect(checkRecursiveDeletion('cd /tmp; rm -rf "$OLDPWD"', { ...local, cwd: "/tmp" }).block).toBe(false);
		// An uncertain cd cannot establish OLDPWD and fails closed.
		expect(checkRecursiveDeletion('cd "$UNKNOWN"; rm -rf "$OLDPWD"', local).block).toBe(true);
	});

	it("uses the Windows PATH augmented by Brush shell setup", () => {
		const gitRoot = "C:\\Program Files\\Git";
		const windows = {
			platform: "win32" as const,
			shell: `${gitRoot}\\bin\\bash.exe`,
			posixMounts: parseWindowsPosixMounts(["C:/Users /cygdrive/c ntfs binary,posix=0,user 0 0"]),
			home: "C:/Users/Alice",
			cwd: "C:/work",
			sessionRoot: "C:/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\Windows\\System32" },
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(true);
		const setupPath = applyBrushWindowsPath(windows.env.PATH, {
			installRoots: [gitRoot],
			gitPaths: [`${gitRoot}\\cmd`, `${gitRoot}\\bin`, `${gitRoot}\\usr\\bin`],
			isDirectory: () => true,
		});
		expect(setupPath.split(";")).toContain(`${gitRoot}\\usr\\bin`);
		const translated = applyBrushWindowsPath("/usr/bin;C:\\Windows\\System32", {
			installRoots: [gitRoot],
			gitPaths: [],
			isDirectory: directory => directory.toLowerCase() === `${gitRoot}\\usr\\bin`.toLowerCase(),
		});
		expect(translated).toBe(`${gitRoot}\\usr\\bin;C:\\Windows\\System32`);
		expect(
			checkRecursiveDeletion("rm -rf /tmp/build-output", {
				...windows,
				env: { ...windows.env, PATH: setupPath },
			}).block,
		).toBe(false);
		// A command-level PATH override still replaces the setup PATH.
		expect(
			checkRecursiveDeletion("env PATH=C:\\cygwin64\\bin rm -rf /tmp/build-output", {
				...windows,
				env: { ...windows.env, PATH: setupPath },
			}).block,
		).toBe(true);
	});

	it("refuses nested find and xargs deletion actions inside -exec", () => {
		for (const command of [
			'find /tmp -maxdepth 0 -exec find "$HOME" -delete \\;',
			"find /tmp -maxdepth 0 -exec find /home/agent -delete \\;",
			'find /tmp -maxdepth 0 -exec find "$HOME" -exec rm -rf {} + \\;',
			'find /tmp -maxdepth 0 -exec env find "$HOME" -delete \\;',
			"find /tmp -maxdepth 0 -exec xargs rm -rf \\;",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(
			checkRecursiveDeletion("find /tmp -maxdepth 0 -exec find /tmp/build-output -delete \\;", options).block,
		).toBe(false);
		expect(checkRecursiveDeletion(`find /tmp -maxdepth 0 -exec find "$HOME" -name '*.log' \\;`, options).block).toBe(
			false,
		);
	});

	it.skipIf(process.platform !== "linux")(
		"fails closed when find traversal cannot resolve an inaccessible symlink",
		async () => {
			const root1 = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-inaccessible-session-"));
			const root2 = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-inaccessible-alias-"));
			const aliasDir = path.join(root2, "sub", "aliases");
			try {
				const protectedHome = path.join(root1, "home", "agent");
				const sessionRoot = path.join(protectedHome, "work", "repo");
				await fs.promises.mkdir(sessionRoot, { recursive: true });
				await fs.promises.mkdir(aliasDir, { recursive: true });
				await fs.promises.symlink(sessionRoot, path.join(aliasDir, "link"));
				await fs.promises.chmod(aliasDir, 0o000);
				const local = {
					home: protectedHome,
					cwd: sessionRoot,
					sessionRoot,
					env: { HOME: protectedHome },
				};
				const operand = `${aliasDir}/link/../..`;
				expect(checkRecursiveDeletion(`sudo find ${operand} -delete`, local).block).toBe(true);
			} finally {
				await fs.promises.chmod(aliasDir, 0o755).catch(() => {});
				await fs.promises.rm(root1, { recursive: true, force: true });
				await fs.promises.rm(root2, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")("follows symlink parents forced by a trailing dot", async () => {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-dot-"));
		try {
			const realHome = path.join(root, "home");
			await fs.promises.mkdir(realHome);
			await fs.promises.symlink(realHome, path.join(root, "home-link"));
			const local = { home: realHome, cwd: root, env: { HOME: realHome } };
			expect(checkRecursiveDeletion("find home-link/. -delete", local).block).toBe(true);
			expect(checkRecursiveDeletion("find home-link/./ -delete", local).block).toBe(true);
			expect(checkRecursiveDeletion("rm -rf home-link", local).block).toBe(false);
		} finally {
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("resolves executable symlink aliases before dispatch", async () => {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-exe-"));
		try {
			const rm = ["/bin/rm", "/usr/bin/rm"].find(candidate => fs.existsSync(candidate));
			const findBin = ["/bin/find", "/usr/bin/find"].find(candidate => fs.existsSync(candidate));
			if (!rm || !findBin) return;
			const realHome = path.join(root, "home");
			await fs.promises.mkdir(realHome);
			const purge = path.join(root, "purge");
			const sweep = path.join(root, "sweep");
			await fs.promises.symlink(rm, purge);
			await fs.promises.symlink(findBin, sweep);
			const local = { home: realHome, cwd: root, env: { HOME: realHome } };
			expect(checkRecursiveDeletion(`"${purge}" -rf "${realHome}"`, local).block).toBe(true);
			expect(checkRecursiveDeletion(`"${sweep}" "${realHome}" -delete`, local).block).toBe(true);
			expect(
				checkRecursiveDeletion(`find /tmp -maxdepth 0 -exec "${purge}" -rf "${realHome}" \\;`, local).block,
			).toBe(true);
			expect(checkRecursiveDeletion(`echo "${realHome}" | xargs "${purge}" -rf`, local).block).toBe(true);
			const created = path.join(root, "created");
			expect(checkRecursiveDeletion(`ln -s ${rm} ${created} && "${created}" -rf "${realHome}"`, local).block).toBe(
				true,
			);
		} finally {
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"resolves command-local PATH executable symlinks before dispatch",
		async () => {
			const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-path-alias-"));
			try {
				const rm = ["/bin/rm", "/usr/bin/rm"].find(candidate => fs.existsSync(candidate));
				if (!rm) return;
				const realHome = path.join(root, "home");
				const deleteBin = path.join(root, "delete-bin");
				await fs.promises.mkdir(realHome);
				await fs.promises.mkdir(deleteBin);
				await fs.promises.symlink(rm, path.join(deleteBin, "fake"));
				const local = { home: realHome, cwd: root, env: { HOME: realHome, PATH: "/usr/bin:/bin" } };
				expect(checkRecursiveDeletion(`PATH=${deleteBin} fake -rf "$HOME"`, local).block).toBe(true);
				expect(checkRecursiveDeletion(`echo "$HOME" | PATH=${deleteBin} xargs fake -rf`, local).block).toBe(true);
				expect(
					checkRecursiveDeletion(`PATH=${deleteBin} find /tmp -maxdepth 0 -exec fake -rf "$HOME" \\;`, local)
						.block,
				).toBe(true);
			} finally {
				await fs.promises.rm(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")("treats BusyBox applet symlinks as the invoked applet", async () => {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-busybox-"));
		try {
			const busybox = path.join(root, "busybox");
			await fs.promises.writeFile(busybox, "#!/bin/sh\n");
			await fs.promises.symlink(busybox, path.join(root, "rm"));
			const local = { ...options, env: { HOME: home, PATH: root } };
			expect(checkRecursiveDeletion("rm -rf /home/agent", local).block).toBe(true);
			expect(checkRecursiveDeletion("busybox rm -rf /home/agent", local).block).toBe(true);
			expect(checkRecursiveDeletion("rm -rf /tmp/build-output", local).block).toBe(false);
		} finally {
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("refuses find deletion through a nested mount alias", () => {
		const directoryId = (dir: string) => (dir === home || dir === "/tmp/traverse/mounted" ? "9:9" : undefined);
		expect(
			checkRecursiveDeletion("find /tmp/traverse -delete", {
				...options,
				directoryId,
				linuxMountPoints: ["/tmp/traverse/mounted"],
			}).block,
		).toBe(true);
		expect(
			checkRecursiveDeletion("find /tmp/traverse -delete", {
				...options,
				directoryId,
				linuxMountPoints: ["/var/elsewhere"],
			}).block,
		).toBe(false);
	});

	it("refuses recursive rm through a nested mount alias", () => {
		const directoryId = (dir: string) => (dir === home || dir === "/tmp/traverse/mounted" ? "9:9" : undefined);
		expect(
			checkRecursiveDeletion("rm -rf /tmp/traverse", {
				...options,
				directoryId,
				linuxMountPoints: ["/tmp/traverse/mounted"],
			}).block,
		).toBe(true);
		expect(
			checkRecursiveDeletion("rm -rf /tmp/traverse/*", {
				...options,
				directoryId,
				linuxMountPoints: ["/tmp/traverse/mounted"],
			}).block,
		).toBe(true);
		expect(
			checkRecursiveDeletion("rm -rf /tmp/traverse", {
				...options,
				directoryId,
				linuxMountPoints: ["/var/elsewhere"],
			}).block,
		).toBe(false);
	});

	it("refuses nested Bash xtrace prompts with executable command substitutions", () => {
		for (const command of [
			`env SHELLOPTS=xtrace PS4='$(/bin/rm -rf "$HOME")' bash -c 'echo safe'`,
			`SHELLOPTS=xtrace PS4='$(/bin/rm -rf "$HOME")' bash -c 'echo safe'`,
			`env PS4='$(/bin/rm -rf "$HOME")' bash -c 'set -x; echo safe'`,
			`env PS4='$(/bin/rm -rf "$HOME")' bash -c 'set -o xtrace; echo safe'`,
			`env PS4='$(/bin/rm -rf "$HOME")' bash -xc 'echo safe'`,
			`env SHELLOPTS=xtrace PS4='$(rm -rf "$HOME")' env bash -c 'echo safe'`,
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(
			checkRecursiveDeletion(`env SHELLOPTS=xtrace PS4='+ ' bash -c 'rm -rf /tmp/build-output'`, options).block,
		).toBe(false);
	});

	it("refuses nested zsh recursive deletion unless startup files are disabled", () => {
		for (const command of [`env ZDOTDIR="$PWD" zsh -c 'rm -rf ./build'`, `zsh -c 'rm -rf ./build'`]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		for (const command of [
			`zsh -f -c 'rm -rf ./build'`,
			`zsh --no-rcs -c 'rm -rf ./build'`,
			`zsh -o NO_RCS -c 'rm -rf ./build'`,
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(false);
		}
	});

	it("allows shell test builtins while refusing globbed command names", () => {
		for (const command of ["[ -n x ]", "if [ -n x ]; then printf ok; fi", "[[ -n x ]]", "[ x = y ]"]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(false);
		}
		for (const command of ["[r]m -rf /home/agent", "?m -rf /home/agent", "*m -rf /home/agent"]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
	});

	it("classifies bracket expressions assembled across expansions", () => {
		for (const command of [
			"x=a; rm -rf /home/[$x]gent",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell parameter expansion syntax under test
			"x='['; rm -rf /home/${x}a]gent",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell parameter expansion syntax under test
			"x=']'; rm -rf /home/[a${x}gent",
			"x='[a]'; rm -rf /home/$xgent",
			"x=a; y=gent; rm -rf /home/[$x]$y",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		for (const command of [
			"rm -rf '/home/[a]gent'",
			"rm -rf /home/\\[a\\]gent",
			"x=a; printf '%s\\n' /home/[$x]gent",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(false);
		}
	});

	it("classifies glob-generated destructive options and actions", () => {
		for (const command of [
			"rm [-]rf /home/agent",
			"rm --[r]ecursive /home/agent",
			"shopt -s nocaseglob; rm --[R]ecursive /home/agent",
			"find /home/agent [-]delete",
			"shopt -s nocaseglob; find /home/agent [-]DELETE",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", options).block).toBe(false);
	});

	it("does not treat a lone bracket as a glob", () => {
		for (const command of [
			'i=0; while [ "$i" -lt 2000 ]; do printf x; i=$((i + 1)); done',
			"if [ -f /tmp/build-output ]; then rm -rf /tmp/build-output; fi",
			"rm -rf /tmp/build-output/[",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(false);
		}
		expect(checkRecursiveDeletion("rm -rf /home/age[n]t", options).block).toBe(true);
		expect(checkRecursiveDeletion("x=n; rm -rf /home/age[$x]t", options).block).toBe(true);
	});

	it("treats unquoted assignment expansions as active pattern characters", () => {
		for (const command of [
			"x='t]'; rm -rf /home/agen[$x",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell syntax under test
			"x='['; rm -rf /home/agen${x}t]",
			"x=']'; rm -rf /home/agen[t$x",
			// The assignment carries a backslash, so fail closed rather than guess its pattern provenance.
			"x='t\\]'; rm -rf /home/agen\\[$x",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("x='t]'; rm -rf /tmp/build-output/[$x", options).block).toBe(false);
	});

	it("keeps glob provenance for quoted for-list loop values", () => {
		for (const command of [
			'for x in /home/*; do rm -rf "$x"; done',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell syntax under test
			'for x in /home/*; do rm -rf "${x}"; done',
			'select x in /home/*; do rm -rf "$x"; done',
			'for x in /home/*; do rm -rf "$x/sub"; done',
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion('for x in /tmp/build-output/*; do rm -rf "$x"; done', options).block).toBe(false);
	});

	it("scans long unmatched-bracket words linearly", () => {
		const command = `rm -rf /tmp/build-output/${"[".repeat(30000)}`;
		const started = performance.now();
		expect(checkRecursiveDeletion(command, options).block).toBe(false);
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it.skipIf(process.platform === "win32")(
		"continues PATH lookup past a non-executable decoy when classifying rm",
		async () => {
			const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-decoy-"));
			try {
				const decoyDir = path.join(root, "decoy");
				await fs.promises.mkdir(decoyDir);
				const innocent = path.join(decoyDir, "innocent");
				await fs.promises.writeFile(innocent, "not executable");
				await fs.promises.chmod(innocent, 0o644);
				await fs.promises.symlink(innocent, path.join(decoyDir, "rm"));
				const local = {
					...options,
					env: { HOME: home, PATH: `${decoyDir}:/usr/bin:/bin` },
				};
				expect(checkRecursiveDeletion("rm -rf /home/agent", local).block).toBe(true);
				expect(checkRecursiveDeletion("rm -rf /tmp/build-output", local).block).toBe(false);
			} finally {
				await fs.promises.rm(root, { recursive: true, force: true });
			}
		},
	);

	it("checks commands launched through mount namespaces", () => {
		for (const command of [
			`unshare -Urnm sh -c 'mkdir -p /tmp/gjc-alias && mount --bind "$HOME" /tmp/gjc-alias && rm -rf /tmp/gjc-alias'`,
			"unshare -Urnm rm -rf /home/agent",
			"unshare --map-user root sh -c 'rm -rf /home/agent'",
			"nsenter -t 1 -m sh -c 'rm -rf /home/agent'",
		]) {
			expect(checkRecursiveDeletion(command, options).block).toBe(true);
		}
		expect(checkRecursiveDeletion("unshare -Urnm true", options).block).toBe(false);
	});

	it("fails closed when an active Cygwin drive prefix could alias a protected path", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\cygwin64\\bin\\bash.exe",
			home: "C:/Users/Alice",
			cwd: "C:/work",
			sessionRoot: "C:/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\cygwin64\\bin" },
		};
		for (const command of ["rm -rf /home/c/Users/Alice", "find /home/c/Users/Alice -delete"]) {
			expect(checkRecursiveDeletion(command, windows).block).toBe(true);
		}
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"resolves command -p targets through the default standard-utility search",
		async () => {
			const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-command-p-"));
			try {
				const realHome = path.join(root, "home");
				const shadow = path.join(root, "shadow");
				await fs.promises.mkdir(realHome);
				await fs.promises.mkdir(shadow);
				const innocent = ["/bin/true", "/usr/bin/true"].find(file => fs.existsSync(file));
				if (!innocent) return;
				await fs.promises.symlink(innocent, path.join(shadow, "rm"));
				const local = {
					home: realHome,
					cwd: root,
					env: { HOME: realHome, PATH: `${shadow}:/usr/bin:/bin` },
				};
				// Ordinary PATH lookup follows the benign shadow; command -p ignores PATH.
				expect(checkRecursiveDeletion('rm -rf "$HOME"', local).block).toBe(false);
				expect(checkRecursiveDeletion('command -p rm -rf "$HOME"', local).block).toBe(true);
				expect(checkRecursiveDeletion(`PATH=${shadow}:/usr/bin:/bin command -p rm -rf "$HOME"`, local).block).toBe(
					true,
				);
				expect(checkRecursiveDeletion("command -p rm -rf /tmp/build-output", local).block).toBe(false);
				// Default-path resolution that cannot be verified fails closed.
				const windows = {
					platform: "win32" as const,
					home: "C:/Users/Alice",
					cwd: "C:/work",
					env: { HOME: "C:/Users/Alice", PATH: "C:\\Windows\\System32" },
				};
				expect(checkRecursiveDeletion("command -p rm -rf /tmp/build-output", windows).block).toBe(true);
			} finally {
				await fs.promises.rm(root, { recursive: true, force: true });
			}
		},
	);

	it("synchronizes PWD after modeled cd with explicit PWD assignments", () => {
		const local = { ...options, cwd: "/tmp" };
		expect(checkRecursiveDeletion(`PWD=/tmp; cd ${sessionRoot} && rm -rf "$PWD"`, local).block).toBe(true);
		expect(checkRecursiveDeletion(`PWD=/tmp; cd ${sessionRoot}; rm -rf "$PWD"`, local).block).toBe(true);
		expect(checkRecursiveDeletion(`PWD=${sessionRoot}; cd /tmp && rm -rf "$PWD"`, local).block).toBe(false);
		expect(checkRecursiveDeletion(`PWD=/tmp; cd ${sessionRoot} && true; rm -rf "$PWD"`, local).block).toBe(true);
	});

	it("validates Brush POSIX-rooted deletes with the selected runtime mapping", () => {
		const windows = {
			platform: "win32" as const,
			shell: "C:\\Program Files\\Git\\bin\\bash.exe",
			brushBash: true,
			home: "C:/Users/Alice",
			cwd: "C:/work",
			sessionRoot: "C:/work/repo",
			env: { HOME: "C:/Users/Alice", PATH: "C:\\msys64\\usr\\bin" },
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", windows).block).toBe(false);
		expect(checkRecursiveDeletion("rm -rf /c/Users/Alice", windows).block).toBe(true);
		expect(checkRecursiveDeletion("rm -rf /", windows).block).toBe(true);
		// The selected runtime still must be verifiable.
		const unknownRuntime = {
			...windows,
			env: { HOME: "C:/Users/Alice", PATH: "C:\\Windows\\System32" },
		};
		expect(checkRecursiveDeletion("rm -rf /tmp/build-output", unknownRuntime).block).toBe(true);
	});
	it.skipIf(process.platform === "win32")(
		"preserves PATH lookup order and classifies ambiguous fresh-shell identity after the cwd cap",
		async () => {
			const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "guard-cwd-path-")));
			try {
				const bin = path.join(root, "bin");
				await fs.promises.mkdir(bin);
				const fixture = path.join(bin, "echo-fixture");
				await fs.promises.writeFile(fixture, "#!/bin/sh\necho ok\n");
				await fs.promises.chmod(fixture, 0o755);
				const bash = ["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash"].find(candidate =>
					fs.existsSync(candidate),
				);
				if (!bash) return;
				await fs.promises.symlink(bash, path.join(bin, "shell-fixture"));
				// Use the host platform: simulated platforms skip filesystem identity probes.
				const local = { home, cwd: root, sessionRoot: root, env: { HOME: home } };
				const overCap = `${Array.from({ length: 64 }, (_, index) => `cd /tmp/gjc-cwd-budget-${index} && true`).join("\n")}\n`;
				// With cwd known, a relative PATH entry is resolved against the cwd.
				expect(checkRecursiveDeletion(`PATH=missing:${bin} echo-fixture ok`, local)).toEqual({
					block: false,
					requiresFreshShell: false,
				});
				// Once the cwd budget is exhausted, an earlier relative entry makes
				// shell identity ambiguous; fail closed for fresh-shell classification.
				expect(checkRecursiveDeletion(`${overCap}PATH=missing:${bin} echo-fixture ok`, local)).toEqual({
					block: false,
					requiresFreshShell: true,
				});
				// Known candidates before the ambiguous entry still resolve in order.
				expect(checkRecursiveDeletion(`${overCap}PATH=${bin}:missing echo-fixture ok`, local)).toEqual({
					block: false,
					requiresFreshShell: false,
				});
				expect(checkRecursiveDeletion(`${overCap}PATH=${bin}:missing shell-fixture -c 'echo ok'`, local)).toEqual({
					block: false,
					requiresFreshShell: true,
				});
				expect(checkRecursiveDeletion(`${overCap}PATH=missing:${bin} shell-fixture -c 'echo ok'`, local)).toEqual({
					block: false,
					requiresFreshShell: true,
				});
			} finally {
				await fs.promises.rm(root, { recursive: true, force: true });
			}
		},
	);
});
