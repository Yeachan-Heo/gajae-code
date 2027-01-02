import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { safeRm } from "../../../scripts/safe-cleanup";
import {
	buildRemoteConnectCommand,
	buildRemoteEnsureCommand,
	buildSSHArguments,
	connectSSH,
	resolveRemoteHelperPath,
	SSH_EXECUTABLE,
	sshAliases,
	validateTarget,
} from "../src/remote/ssh";

const DIGEST = "a".repeat(64);
const NONCE = "b".repeat(32);

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-remote-ssh-"));
	const previousHome = process.env.HOME;
	process.env.HOME = home;
	try {
		await run(home);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		await safeRm(home, { recursive: true, force: true });
	}
}

async function writeText(home: string, relativePath: string, contents: string): Promise<void> {
	const filePath = path.join(home, relativePath);
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, contents, "utf8");
}

test("validateTarget accepts strict destinations and returns them unchanged", () => {
	const valid = ["snowy@snowyserver-n100", "snowyserver-n100", "my.alias_1", "user.name@host.example.com", "a"];
	for (const target of valid) expect(validateTarget(target)).toBe(target);
});

test("validateTarget rejects options, whitespace, controls, and malformed destinations", () => {
	const invalid = [
		"",
		"-oProxyCommand=id",
		"snowy@snowyserver-n100 -o ProxyCommand=id",
		" snowy@snowyserver-n100",
		"snowy@snowyserver-n100\n",
		"snowy@snowyserver-n100\t",
		"snowy@snowyserver-n100\u0000",
		"a@b@c",
		"@host",
		"snowy@",
		"snowy@-host",
		"snowy@host/path",
		"snowy@host:22",
		"snowy@host;id",
		"snowy@host'",
		"a".repeat(513),
	];
	for (const target of invalid) expect(() => validateTarget(target)).toThrow("Invalid SSH target");
});

test("resolveRemoteHelperPath uses the bundled Resource when compiled and the source binary otherwise", () => {
	expect(resolveRemoteHelperPath(false)).toBe(
		path.resolve(import.meta.dir, "../../desktop/src-tauri/binaries/gjc-remote-linux-x64"),
	);
	expect(resolveRemoteHelperPath(true)).toBe(path.resolve(process.execPath, "../../Resources/gjc-remote-linux-x64"));
});

test("SSH invocation uses /usr/bin/ssh with fixed strict, batch, no-forward options and no target options", () => {
	expect(SSH_EXECUTABLE).toBe("/usr/bin/ssh");
	const destination = "snowy@snowyserver-n100";
	const remoteCommand = buildRemoteConnectCommand(DIGEST, NONCE);
	const args = buildSSHArguments(destination, remoteCommand);
	expect(args[0]).toBe("-T");
	expect(args).toContain("-a");
	expect(args).toContain("-x");
	for (const option of [
		"BatchMode=yes",
		"StrictHostKeyChecking=yes",
		"ForwardAgent=no",
		"ForwardX11=no",
		"ClearAllForwardings=yes",
		"PermitLocalCommand=no",
		"Tunnel=no",
	]) {
		expect(args).toContain(option);
	}
	expect(args.slice(-2)).toEqual([destination, remoteCommand]);
	expect(args.filter(arg => arg === destination)).toHaveLength(1);
	expect(() => buildSSHArguments("-oProxyCommand=id", remoteCommand)).toThrow("Invalid SSH target");
});

test("ensure command checks the versioned helper, uploads raw bytes atomically as owner-only, and never touches the CLI", () => {
	const command = buildRemoteEnsureCommand(DIGEST, NONCE);
	expect(command.startsWith("exec bash -lc '")).toBe(true);
	expect(command.endsWith("'")).toBe(true);
	const script = command.slice("exec bash -lc '".length, -1);
	expect(script).not.toContain("'");
	expect(script).toContain('cd "$HOME" || exit 1');
	expect(script).toContain("umask 077");
	expect(script).toContain(`dir="$HOME/.cache/gjc/desktop/${DIGEST}"`);
	expect(script).toContain(`helper="$HOME/.cache/gjc/desktop/${DIGEST}/gjc-remote-linux-x64"`);
	expect(script).toContain("sha256sum");
	expect(script).toContain("chmod 700");
	expect(script).toContain("mktemp");
	expect(script).toContain('chmod 600 -- "$tmp"');
	expect(script).toContain(`GJC_REMOTE_HELPER_PRESENT_${NONCE}`);
	expect(script).toContain(`GJC_REMOTE_HELPER_UPLOAD_${NONCE}`);
	expect(script).not.toContain(process.cwd());
	expect(script).not.toMatch(/\bln\s+-s\b/);
	expect(script).not.toContain(".local/bin");

	const existingCheck = script.indexOf('if [ -e "$helper" ]');
	const makeDirectory = script.indexOf('mkdir -p -- "$dir"');
	const uploadMarker = script.indexOf(`GJC_REMOTE_HELPER_UPLOAD_${NONCE}`);
	const receive = script.indexOf('cat > "$tmp"');
	const uploadDigest = script.lastIndexOf("sha256sum");
	const publish = script.indexOf('mv -nT -- "$tmp" "$helper"');
	expect(script.indexOf('chmod 700 -- "$tmp"')).toBeGreaterThan(uploadDigest);
	expect(existingCheck).toBeGreaterThan(-1);
	expect(makeDirectory).toBeGreaterThan(existingCheck);
	expect(uploadMarker).toBeGreaterThan(makeDirectory);
	expect(receive).toBeGreaterThan(uploadMarker);
	expect(uploadDigest).toBeGreaterThan(receive);
	expect(publish).toBeGreaterThan(uploadDigest);

	expect(() => buildRemoteEnsureCommand("a".repeat(63), NONCE)).toThrow("Invalid helper digest");
	expect(() => buildRemoteEnsureCommand(DIGEST, "z".repeat(32))).toThrow("Invalid connection nonce");
});

test("connect command verifies the digest right before a clean login-shell exec with HOME cwd", () => {
	const command = buildRemoteConnectCommand(DIGEST, NONCE);
	expect(command.startsWith("exec bash -lc '")).toBe(true);
	expect(command.endsWith("'")).toBe(true);
	const script = command.slice("exec bash -lc '".length, -1);
	expect(script).not.toContain("'");
	expect(script).toContain('cd "$HOME" || exit 1');
	expect(script).toContain(`helper="$HOME/.cache/gjc/desktop/${DIGEST}/gjc-remote-linux-x64"`);
	expect(script).toContain("sha256sum");

	const verify = script.indexOf("sha256sum");
	const marker = script.indexOf(`GJC_REMOTE_HELPER_READY_${NONCE}`);
	const exec = script.indexOf('exec "$helper" --remote-connect');
	expect(verify).toBeGreaterThan(-1);
	expect(marker).toBeGreaterThan(verify);
	expect(exec).toBeGreaterThan(marker);
	expect(script).not.toContain(process.cwd());
	expect(script).not.toContain("--remote-daemon");

	expect(() => buildRemoteConnectCommand("a".repeat(63), NONCE)).toThrow("Invalid helper digest");
	expect(() => buildRemoteConnectCommand(DIGEST, "z".repeat(32))).toThrow("Invalid connection nonce");
});

test("sshAliases returns no aliases when no user SSH config exists", async () => {
	await withTempHome(async () => {
		expect(await sshAliases()).toEqual([]);
	});
});

test("sshAliases returns concrete named Host entries and ignores wildcard, negated, and duplicate patterns", async () => {
	await withTempHome(async home => {
		await writeText(
			home,
			".ssh/config",
			`# Host commented
Host snowy
  HostName snowy.example
Host web-* api !blocked multi1 multi2
Host=inline
hOsT "quoted"
Host snowy # duplicate
Host visible # trailing comment
Host *
`,
		);
		expect(await sshAliases()).toEqual(["snowy", "api", "multi1", "multi2", "inline", "quoted", "visible"]);
	});
});

test("sshAliases follows Include files in order", async () => {
	await withTempHome(async home => {
		await writeText(
			home,
			".ssh/config",
			`Host root
Include config.d/*.conf
Host after
`,
		);
		await writeText(home, ".ssh/config.d/a.conf", "Host included-a\n");
		await writeText(home, ".ssh/config.d/b.conf", "Host included-b\n");
		expect(await sshAliases()).toEqual(["root", "included-a", "included-b", "after"]);
	});
});

test("connectSSH rejects an invalid target before spawning anything", async () => {
	const controller = new AbortController();
	await expect(connectSSH("-oProxyCommand=id", controller.signal)).rejects.toThrow("Invalid SSH target");
});

test("connectSSH honors a signal aborted before the local helper is read", async () => {
	const controller = new AbortController();
	const reason = new Error("cancelled before connect");
	controller.abort(reason);
	await expect(connectSSH("snowy@snowyserver-n100", controller.signal)).rejects.toBe(reason);
});

test("connectSSH rejects an already aborted signal with an AbortError by default", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(connectSSH("snowy@snowyserver-n100", controller.signal)).rejects.toMatchObject({
		name: "AbortError",
	});
});
