import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	__setCreateOwnerIsolationForTests,
	createGjcTmuxSession,
	createManagedGjcTmuxSession,
} from "@gajae-code/coding-agent/gjc-runtime/tmux-sessions";

/**
 * A tmux server keeps the environment of the process that started it. When that was a gjc in
 * another repository, it holds the values of that project's `.env`. A session the broker
 * starts in the server must not receive them.
 */
const tmux = process.platform === "win32" ? null : Bun.which("tmux");
const roots: string[] = [];
const servers: string[] = [];

function tempRoot(): string {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-tmux-env-")));
	roots.push(root);
	return root;
}

afterEach(() => {
	__setCreateOwnerIsolationForTests(null);
	for (const dir of servers.splice(0)) Bun.spawnSync([tmux!, "kill-server"], { env: { TMUX_TMPDIR: dir } });
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("managed tmux launch in a running server", () => {
	it("removes the names only the server has, without putting a value on the command line", () => {
		const root = tempRoot();
		const fake = path.join(root, "tmux");
		// `show-environment -s` output, with a key and a quoted text that look like entries themselves.
		const server = [
			'OPENAI_API_KEY="project-secret"; export OPENAI_API_KEY;',
			"unset REMOVED;",
			'DEPLOY_KEY="-----BEGIN KEY-----',
			"KeyTail42==",
			'-----END KEY-----"; export DEPLOY_KEY;',
			'TEXT="first=line \\"; export quoted-secret;',
			'last\\\\"; export TEXT;',
			'TERM="screen"; export TERM;',
			'PATH="/server"; export PATH;',
			'SHARED="server"; export SHARED;',
			'ODD-NAME="x"; export ODD-NAME;',
			'GJC_DEVIN_PERMISSION_MODE="deny"; export GJC_DEVIN_PERMISSION_MODE;',
			'GJC_NOTIFY="on"; export GJC_NOTIFY;',
		].join("\n");
		fs.writeFileSync(
			fake,
			`#!/bin/sh\ncase "$*" in *show-environment*) cat <<'ENV'\n${server}\nENV\n;; *) exit 1 ;; esac\n`,
			{ mode: 0o755 },
		);
		let command = "";
		__setCreateOwnerIsolationForTests({
			probe: { readCallerCgroup: () => null, probeServer: () => ({ state: "absent" }) },
			execute: plan => {
				if (!plan.ok) throw new Error("expected owner-isolation plan");
				command = plan.execution.argv.at(-1) ?? "";
				return { ok: false, code: "scope_bootstrap_failed", diagnostic: "test-stop" };
			},
		});
		expect(() =>
			createGjcTmuxSession(
				{
					GJC_TMUX_COMMAND: fake,
					PATH: process.env.PATH,
					SHARED: "broker",
					GJC_AGY_PERMISSION_MODE: "broker-secret",
					HINDSIGHT_AUTO_RETAIN: "broker-secret",
				},
				{
					platform: "darwin",
					launch: { childSessionId: "child", cwd: root, argv: ["child"], env: { REQUESTED: "value" } },
				},
			),
		).toThrow("test-stop");
		const removed = [...command.matchAll(/-u '([^']+)'/g)].map(match => match[1]);
		expect(removed).toEqual(["OPENAI_API_KEY", "DEPLOY_KEY", "TEXT", "ODD-NAME", "GJC_NOTIFY"]);
		expect(command).not.toMatch(/project-secret|broker-secret|KeyTail42|first|quoted-secret/);
		expect(command).toContain("REQUESTED='value'");
		// A restriction is named with a fixed word: these two settings accept any text.
		expect(command).toContain("GJC_AGY_PERMISSION_MODE='deny'");
		expect(command).toContain("HINDSIGHT_AUTO_RETAIN='false'");
	});

	// Linux managed launches may need a systemd user scope; macOS has no such precondition.
	it.skipIf(!tmux || process.platform !== "darwin")(
		"gives the child the environment of the launch",
		async () => {
			const root = tempRoot();
			const env = { HOME: root, PATH: process.env.PATH ?? "", SHELL: "/bin/sh", TMPDIR: root, TMUX_TMPDIR: root };
			servers.push(root);
			const started = Bun.spawnSync([tmux!, "-f", "/dev/null", "new-session", "-d", "sleep 60"], {
				env: {
					...env,
					OPENAI_API_KEY: "project",
					NODE_OPTIONS: "--title=project",
					DEPLOY_KEY: "BEGIN\nKeyTail42==\nEND",
					SHARED: "shell",
					GJC_DEVIN_PERMISSION_MODE: "deny",
					GJC_AGY_PERMISSION_MODE: "allow",
				},
			});
			expect(started.exitCode).toBe(0);
			const seen = path.join(root, "seen");
			const entry = process.argv[1];
			// The pane runs the managed-owner supervisor from the running entry, here the test file.
			process.argv[1] = path.resolve(import.meta.dir, "../../src/cli.ts");
			try {
				createManagedGjcTmuxSession(
					{
						childSessionId: crypto.randomUUID(),
						cwd: root,
						argv: ["/bin/sh", "-c", `env > ${seen}.tmp && mv ${seen}.tmp ${seen}; exec sleep 30`],
					},
					{ ...env, SHARED: "shell", GJC_AGY_PERMISSION_MODE: "deny", GJC_NOTIFY: "off" },
					{ platform: process.platform },
				);
			} finally {
				process.argv[1] = entry!;
			}
			for (let i = 0; i < 1000 && !fs.existsSync(seen); i++) await Bun.sleep(10);
			const lines = fs.readFileSync(seen, "utf8").split("\n");
			const names = lines.map(line => line.slice(0, line.indexOf("=")));
			expect(names).not.toContain("OPENAI_API_KEY");
			expect(names).not.toContain("NODE_OPTIONS");
			expect(names).not.toContain("DEPLOY_KEY");
			const panes = Bun.spawnSync([tmux!, "list-panes", "-a", "-F", "#{pane_start_command}"], { env });
			expect(panes.stdout.toString()).toContain("DEPLOY_KEY");
			expect(panes.stdout.toString()).not.toContain("KeyTail42");
			expect(names).toEqual(expect.arrayContaining(["TMUX", "TERM", "PATH", "HOME"]));
			expect(lines).toContain("SHARED=shell");
			// Restrictions of the server and of the launch both apply.
			expect(lines).toContain("GJC_DEVIN_PERMISSION_MODE=deny");
			expect(lines).toContain("GJC_AGY_PERMISSION_MODE=deny");
			expect(lines).toContain("GJC_NOTIFY=off");
		},
		30_000,
	);
});
