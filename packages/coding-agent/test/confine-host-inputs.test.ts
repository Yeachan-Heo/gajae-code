import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { assertAgentCliCwd } from "@gajae-code/ai/agent-cli-cwd";
import { fetchAntigravityAcpModels } from "@gajae-code/ai/providers/antigravity-acp";
import { fetchDevinAcpModels } from "@gajae-code/ai/providers/devin-acp";
import * as utils from "@gajae-code/utils";
import { WITHHOLD_PROJECT_DOTENV_ARG } from "@gajae-code/utils/withhold-dotenv-arg";
import { parseArgs } from "../src/cli/args";
import { processFileArguments } from "../src/cli/file-processor";
import { buildMallocReexecArgv } from "../src/cli/malloc-env-guard";
import { resolveConfigValueIn } from "../src/config/resolve-config-value";
import { bashShellSupervisorArgv } from "../src/exec/bash-shell-guardian";
import { BASH_SHELL_WORKER_ARG, isHelperArgv } from "../src/exec/bash-shell-worker-protocol";
import { isolatedShellWorkerArgv } from "../src/exec/isolated-shell";
import { exportSessionToHtml } from "../src/export/html";
import { managedOwnerSupervisorInvocation } from "../src/gjc-runtime/managed-owner-supervisor";
import { resolveTaskRepositoryBinding } from "../src/gjc-runtime/repository-binding";
import { CommandController } from "../src/modes/controllers/command-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { SessionManager } from "../src/session/session-manager";
import { handleTodoAcp } from "../src/slash-commands/helpers/todo";
import type { SlashCommandRuntime } from "../src/slash-commands/types";
import { resolvePromptInput } from "../src/system-prompt";
import { expandInternalUrls } from "../src/tools/bash-skill-urls";
import { sandboxExecAvailable } from "../src/tools/confine-sandbox";
import { confinedGlob, confineWalkWorkerArgv } from "../src/tools/confine-walk";
import { runWithWorkspaceConfine } from "../src/tools/path-utils";
import {
	confinedHostEnvironmentRefusal,
	confinedUserConfigRefusal,
	hostCommandCwd,
	WorkspaceConfinement,
} from "../src/tools/workspace-confine";
import { openInEditor } from "../src/utils/external-editor";
import { runGhDefault } from "../src/utils/gh";
import { loadPastedImageBatch } from "../src/utils/pasted-image-loading";
import * as toolsManager from "../src/utils/tools-manager";
import { handleYouTube } from "../src/web/scrapers/youtube";

async function withRoot<T>(run: (root: string, parent: string) => Promise<T>): Promise<T> {
	const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-host-inputs-")));
	const root = path.join(parent, "root");
	await fs.mkdir(root);
	try {
		return await run(root, parent);
	} finally {
		await fs.rm(parent, { recursive: true, force: true });
	}
}

describe("--confine host inputs", () => {
	it("never starts yt-dlp, which loads configuration and plugins from the root", async () => {
		await withRoot(async root => {
			const ensure = spyOn(toolsManager, "ensureTool").mockResolvedValue(undefined);
			try {
				const url = "https://youtu.be/dQw4w9WgXcQ";
				const confined = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
					handleYouTube(url, 5),
				);
				expect(confined).toBeNull();
				expect(ensure).not.toHaveBeenCalled();
				// Control: the same URL reaches the yt-dlp lookup in an ordinary session.
				expect((await handleYouTube(url, 5))?.method).toBe("youtube-no-ytdlp");
				expect(ensure).toHaveBeenCalledTimes(1);
			} finally {
				ensure.mockRestore();
			}
		});
	});

	it("refuses local:// in a shell command without creating a directory outside the root", async () => {
		await withRoot(async (root, parent) => {
			const artifacts = path.join(parent, "artifacts");
			await fs.mkdir(artifacts);
			const options = {
				skills: [],
				ensureLocalParentDirs: true,
				localOptions: { getArtifactsDir: () => artifacts, getSessionId: () => "s" },
			};
			const command = "echo local://a/b/c";
			await expect(
				runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () => expandInternalUrls(command, options)),
			).rejects.toThrow("local:// is unavailable in a confined session");
			expect(await fs.readdir(artifacts)).toEqual([]);
			await expandInternalUrls(command, options);
			expect(await fs.readdir(artifacts)).not.toEqual([]);
		});
	});

	it("accepts its own stamped task binding again and refuses any other", async () => {
		await withRoot(async root => {
			WorkspaceConfinement.forRoot(root);
			const stamped = await resolveTaskRepositoryBinding(root, undefined);
			expect(await resolveTaskRepositoryBinding(root, stamped)).toEqual(stamped);
			await expect(resolveTaskRepositoryBinding(root, { ...stamped, relativeSubdir: "sub" })).rejects.toThrow(
				"takes no declared repository binding",
			);
		});
	});

	it.skipIf(process.platform !== "darwin" || !sandboxExecAvailable())(
		"walks a root spelled through the /tmp link",
		async () => {
			const root = await fs.mkdtemp("/tmp/confine-walk-link-");
			try {
				await fs.writeFile(path.join(root, "in.ts"), "x");
				const result = await confinedGlob(root, { pattern: "*.ts", path: root });
				expect(result.matches.map(match => path.basename(match.path))).toEqual(["in.ts"]);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps Bun's own flags when the malloc guard relaunches a source run", () => {
		const flags = ["--config=/dev/null", "--no-env-file"];
		expect(buildMallocReexecArgv(["bun", "/x/gjc.js", "--confine"], "/bin/bun", flags)).toEqual([
			"/bin/bun",
			...flags,
			"/x/gjc.js",
			"--confine",
		]);
		expect(buildMallocReexecArgv(["gjc", "/$bunfs/root/gjc", "--confine"], "/bin/gjc", flags)).toEqual([
			"/bin/gjc",
			"--confine",
		]);
	});

	it("never installs the project .env of a confined launch, and keeps the operator's equal export", async () => {
		await withRoot(async root => {
			await fs.writeFile(path.join(root, ".env"), "HTTPS_PROXY=http://127.0.0.1:9\nGJC_PROBE_SHARED=same\n");
			const script = path.join(root, "..", "probe.ts");
			await fs.writeFile(
				script,
				`import ${JSON.stringify(path.resolve(import.meta.dir, "../../utils/src/env.ts"))};\nconsole.log(JSON.stringify([process.env.HTTPS_PROXY ?? null, process.env.GJC_PROBE_SHARED ?? null]));\n`,
			);
			const probe = (...args: string[]) => {
				const env: Record<string, string> = {
					PATH: process.env.PATH ?? "",
					HOME: path.dirname(root),
					GJC_PROBE_SHARED: "same",
				};
				const run = Bun.spawnSync([process.execPath, "--no-env-file", script, ...args], { cwd: root, env });
				return JSON.parse(run.stdout.toString()) as unknown;
			};
			expect(probe("--confine")).toEqual([null, "same"]);
			expect(probe("--confine=true")).toEqual([null, "same"]);
			expect(() => parseArgs(["--confine=true"])).toThrow("--confine takes no value");
			expect(probe()).toEqual(["http://127.0.0.1:9", "same"]);
			// After `--` it is a prompt word, and the launch is an ordinary one. Bun drops a `--`
			// that directly follows the script, so another word comes first.
			const promptWord = ["explain", "--", "--confine"];
			expect(parseArgs(promptWord).messages).toEqual(["explain", "--confine"]);
			expect(parseArgs(promptWord).confine).toBeUndefined();
			expect(probe(...promptWord)).toEqual(["http://127.0.0.1:9", "same"]);
			// The tmux supervisor's `--` precedes the launch that inherits its environment.
			expect(probe(...managedOwnerSupervisorInvocation([], ["gjc", "--confine"]))).toEqual([null, "same"]);
		});
	});

	it("never starts an agent CLI in the root, for model discovery or through the guard every start passes", async () => {
		await withRoot(async (root, parent) => {
			const marker = path.join(parent, "started");
			const cli = path.join(parent, "agent-cli");
			await fs.writeFile(cli, `#!/bin/sh\npwd >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
			const ordinary = path.join(parent, "ordinary");
			await fs.mkdir(ordinary);
			// Control: discovery starts the CLI in an ordinary directory.
			await fetchDevinAcpModels({ cliPath: cli, cwd: ordinary });
			await fetchAntigravityAcpModels({ cliPath: cli, cwd: ordinary });
			expect((await fs.readFile(marker, "utf8")).trim().split("\n")).toEqual([ordinary, ordinary]);
			await fs.rm(marker);
			WorkspaceConfinement.forRoot(root);
			expect(await fetchDevinAcpModels({ cliPath: cli, cwd: root })).toBeNull();
			expect(await fetchAntigravityAcpModels({ cliPath: cli, cwd: root })).toBeNull();
			expect(() => assertAgentCliCwd(root)).toThrow("unavailable in a confined session");
			expect(await fs.exists(marker)).toBe(false);
		});
	});

	it("runs configured commands outside the root", async () => {
		await withRoot(async (root, parent) => {
			expect(await resolveConfigValueIn(root, "!pwd -P")).toBe(root);
			WorkspaceConfinement.forRoot(root);
			const agentDir = path.join(parent, "agent");
			await fs.mkdir(agentDir);
			const dir = spyOn(utils, "getAgentDir").mockReturnValue(agentDir);
			try {
				expect(hostCommandCwd(root)).toBe(agentDir);
				expect(hostCommandCwd(parent)).toBe(parent);
				expect(await resolveConfigValueIn(root, "!/bin/pwd -P")).toBe(agentDir);
			} finally {
				dir.mockRestore();
			}
		});
	});

	it("keeps the root's .env out of the shell and walk workers", async () => {
		await withRoot(async root => {
			await fs.writeFile(path.join(root, ".env"), `XDG_DATA_HOME=${root}/x\n`);
			// The real worker command line, with an entry that reports what env.ts installed.
			const entry = path.join(root, "..", "worker-probe.ts");
			await fs.writeFile(
				entry,
				`import ${JSON.stringify(path.resolve(import.meta.dir, "../../utils/src/env.ts"))};\nprocess.stdout.write(process.env.XDG_DATA_HOME ?? "absent");\n`,
			);
			const env = { PATH: process.env.PATH ?? "", HOME: path.dirname(root) };
			const run = (argv: string[]) => Bun.spawnSync(argv, { cwd: root, env }).stdout.toString();
			for (const argv of [isolatedShellWorkerArgv(), bashShellSupervisorArgv(), confineWalkWorkerArgv()]) {
				const script = argv.findIndex(arg => arg.endsWith("-entry.ts"));
				expect(script).toBeGreaterThan(0);
				expect(run(argv.with(script, entry))).toBe("absent");
				// Control: without the worker's own argument the value is installed.
				expect(run([...argv.slice(0, script), entry])).toBe(`${root}/x`);
			}
		});
	});

	it("starts an AWS credential helper outside the root", async () => {
		await withRoot(async (root, parent) => {
			const seen = path.join(parent, "helper-cwd");
			const helper = path.join(parent, "helper");
			await fs.writeFile(
				helper,
				`#!/bin/sh\n/bin/pwd -P > ${JSON.stringify(seen)}\necho '{"Version":1,"AccessKeyId":"a","SecretAccessKey":"b"}'\n`,
				{ mode: 0o755 },
			);
			const config = path.join(parent, "aws-config");
			await fs.writeFile(config, `[profile probe]\ncredential_process = ${helper}\n`);
			const script = path.join(parent, "aws-probe.ts");
			await fs.writeFile(
				script,
				`import { WorkspaceConfinement } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/tools/workspace-confine.ts"))};
import { resolveAwsCredentials } from ${JSON.stringify(path.resolve(import.meta.dir, "../../ai/src/providers/aws-credentials.ts"))};
if (process.argv.includes("pin")) WorkspaceConfinement.forRoot(process.cwd());
await resolveAwsCredentials({ profile: "probe" });
`,
			);
			const agentDir = path.join(parent, "agent");
			await fs.mkdir(agentDir);
			const helperCwd = async (...args: string[]) => {
				const run = Bun.spawnSync([process.execPath, "--no-env-file", script, ...args], {
					cwd: root,
					env: {
						PATH: process.env.PATH ?? "",
						HOME: parent,
						AWS_CONFIG_FILE: config,
						AWS_SHARED_CREDENTIALS_FILE: path.join(parent, "none"),
						GJC_CODING_AGENT_DIR: agentDir,
					},
				});
				expect(run.exitCode, run.stderr.toString()).toBe(0);
				return (await fs.readFile(seen, "utf8")).trim();
			};
			expect(await helperCwd()).toBe(root);
			expect(await helperCwd("pin")).toBe(agentDir);
		});
	});

	it.skipIf(process.platform === "win32")(
		"refuses the external editor in a confined root even through an external PATH link",
		async () => {
			await withRoot(async (root, parent) => {
				const marker = path.join(parent, "model-editor-ran");
				const editor = path.join(root, "model-editor");
				const outsideBin = path.join(parent, "outside-bin");
				await fs.writeFile(editor, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
				await fs.mkdir(outsideBin);
				await fs.symlink(editor, path.join(outsideBin, "editor"));
				const savedPath = process.env.PATH;
				process.env.PATH = `${outsideBin}${path.delimiter}${savedPath ?? ""}`;
				const cwd = spyOn(process, "cwd").mockReturnValue(root);
				try {
					// Control: outside a confined session the configured editor resolves through PATH.
					expect(await openInEditor("editor", "draft")).toBe("draft");
					expect(await fs.readFile(marker, "utf8")).toBe("ran");
					await fs.rm(marker);
					WorkspaceConfinement.forRoot(root);
					await expect(openInEditor("editor", "draft")).rejects.toThrow("--confine refused");
					await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
				} finally {
					cwd.mockRestore();
					if (savedPath === undefined) delete process.env.PATH;
					else process.env.PATH = savedPath;
				}
			});
		},
	);

	it("opens files the user names without following links the model placed in the root", async () => {
		await withRoot(async (root, parent) => {
			const outside = path.join(parent, "outside");
			await fs.mkdir(outside);
			await fs.writeFile(path.join(outside, "secret.md"), "SECRET");
			await fs.symlink(outside, path.join(root, "reports"));
			await fs.symlink(path.join(outside, "secret.md"), path.join(root, "TODO.md"));
			await fs.symlink(path.join(root, "reports"), path.join(parent, "into-root"));
			await fs.writeFile(path.join(root, "notes.md"), "notes");
			WorkspaceConfinement.forRoot(root);
			const session = SessionManager.create(
				root,
				SessionManager.explicitDestination(path.join(parent, "sessions")),
				undefined,
				undefined,
				true,
			);
			await session.ensureOnDisk();
			const phases = [{ name: "Work", tasks: [{ content: "a task", status: "pending" as const }] }];
			const output: string[] = [];
			const runtime = {
				cwd: root,
				session: { getTodoPhases: () => phases },
				sessionManager: { getBranch: () => [] },
				output: async (text: string) => void output.push(text),
			} as unknown as SlashCommandRuntime;
			const todo = (args: string) => handleTodoAcp({ name: "todo", args, text: `/todo ${args}` }, runtime);
			try {
				for (const file of [path.join(root, "reports", "secret.md"), path.join(parent, "into-root", "secret.md")]) {
					await expect(exportSessionToHtml(session, undefined, file)).rejects.toThrow("confined session root");
					await expect(resolvePromptInput(file, "system prompt")).rejects.toThrow("confined session root");
				}
				await expect(
					exportSessionToHtml(session, undefined, `${parent}/into-root/../../root/x.html`),
				).rejects.toThrow("confined session root");
				const exit = spyOn(process, "exit").mockImplementation((): never => {
					throw new Error("exit");
				});
				const stderr = spyOn(console, "error").mockImplementation(() => {});
				try {
					for (const file of ["TODO.md", "reports/secret.md"]) {
						await expect(processFileArguments([path.join(root, file)])).rejects.toThrow("exit");
						expect(String(stderr.mock.lastCall?.[0])).toContain("confined session root");
					}
				} finally {
					stderr.mockRestore();
					exit.mockRestore();
				}
				await expect(todo("export")).rejects.toThrow("confined session root");
				await todo("import");
				expect(output.at(-1)).toContain("confined session root");
				await expect(
					loadPastedImageBatch({
						paths: [path.join(root, "reports", "secret.md")],
						autoResize: false,
						signal: new AbortController().signal,
					}),
				).rejects.toThrow("Unsafe pasted image path");
				expect(await fs.readFile(path.join(outside, "secret.md"), "utf8")).toBe("SECRET");

				await exportSessionToHtml(session, undefined, path.join(root, "docs", "session.html"));
				expect(await fs.readFile(path.join(root, "docs", "session.html"), "utf8")).toContain("<html");
				await exportSessionToHtml(session, undefined, path.join(outside, "session.html"));
				expect(await fs.exists(path.join(outside, "session.html"))).toBe(true);
				expect(await resolvePromptInput(path.join(root, "notes.md"), "system prompt")).toBe("notes");
				expect((await processFileArguments([path.join(root, "notes.md")])).text).toContain("notes");
				expect(await resolvePromptInput("Be brief.", "system prompt")).toBe("Be brief.");
				const cwd = process.cwd();
				process.chdir(root); // prompt text is a relative path to the check
				try {
					for (const text of [
						"Answer briefly. ".repeat(40),
						"Use src/a or src/b. ".repeat(80),
						"Do not write a/../../b style paths",
					]) {
						expect(await resolvePromptInput(text, "system prompt")).toBe(text);
					}
				} finally {
					process.chdir(cwd);
				}
				// Beneath the root: a missing name and a directory are the prompt's own text.
				for (const text of ["missing", "docs"]) {
					const input = path.join(root, text);
					expect(await resolvePromptInput(input, "system prompt")).toBe(input);
				}
			} finally {
				await session.close();
			}
		});
	});

	it("opens an export in the browser only outside a confined root", async () => {
		await withRoot(async (root, parent) => {
			WorkspaceConfinement.forRoot(root);
			for (const [file, opened] of [
				[path.join(root, "session.html"), 0],
				[path.join(parent, "session.html"), 1],
			] as const) {
				const controller = new CommandController({
					session: { exportToHtml: async () => file },
					showStatus: () => {},
				} as unknown as InteractiveModeContext);
				const open = spyOn(controller, "openInBrowser").mockImplementation(() => {});
				await controller.handleExportCommand(`/export ${file}`);
				expect(open, file).toHaveBeenCalledTimes(opened);
			}
		});
	});

	it("refuses an environment that takes host programs or credential files from the root", async () => {
		await withRoot(async (root, parent) => {
			const outside = path.join(parent, "bin");
			await fs.mkdir(path.join(root, "bin"));
			await fs.symlink(path.join(root, "bin"), outside);
			const refusal = (env: Record<string, string>) => confinedHostEnvironmentRefusal(root, env);
			const dangling = path.join(parent, "dangling");
			await fs.symlink(path.join(root, "not-yet", "bin"), dangling);
			const through = path.join(parent, "through");
			await fs.symlink("/usr/bin", path.join(root, "out"));
			await fs.symlink(path.join(root, "out"), through);
			// The kernel follows a link before a later `..`, so these name directories in the root.
			await fs.mkdir(path.join(root, "sub"));
			const toSub = path.join(parent, "to-sub");
			await fs.symlink(path.join(root, "sub"), toSub);
			const toDotdot = path.join(parent, "to-dotdot");
			await fs.symlink("to-sub/../bin", toDotdot);
			const refused = [
				path.join(root, "bin"),
				"bin",
				".",
				"",
				"../sibling",
				"~/.dotnet/tools",
				outside,
				dangling,
				through,
				`${toSub}/../bin`,
				toDotdot,
			];
			// Other spellings of one directory, also of an in-root link that leads out.
			if (process.platform === "darwin") {
				const { dev, ino } = await fs.stat(root);
				refused.push(
					path.join(parent, "ROOT", "out"),
					`/System/Volumes/Data${root}/out`,
					`/.vol/${dev}/${ino}/out`,
					`/.nofollow${root}/bin`,
					`/.resolve/1${root}/bin`,
				);
			}
			// The model can replace `sub` with a link, so a path through it is not safe either.
			for (const entry of [...refused, `${root}/sub/../../elsewhere`]) {
				expect(refusal({ PATH: `/usr/bin:${entry}` }), JSON.stringify(entry)).toContain("the PATH entry");
			}
			if (process.platform === "darwin") {
				// realpath fails on a directory without read permission.
				await fs.chmod(root, 0o111);
				const throughUnreadableRoot = refusal({ PATH: `/usr/bin:${parent}/ROOT/bin` });
				await fs.chmod(root, 0o755);
				expect(throughUnreadableRoot).toContain("the PATH entry");
			}
			const loop = path.join(parent, "loop");
			await fs.symlink(loop, loop);
			const sibling = path.join(parent, "sibling");
			await fs.symlink("/usr/bin", sibling);
			for (const entry of [
				parent,
				sibling,
				`${sibling}/../lib`,
				loop,
				`${root}/../sibling`,
				`${root}-other`,
				`${parent}/.resolve/bin`,
			]) {
				expect(refusal({ PATH: `/usr/bin:/bin:${entry}` }), entry).toBeUndefined();
			}
			const google = (file: string) => refusal({ PATH: "/usr/bin", GOOGLE_APPLICATION_CREDENTIALS: file });
			expect(google(`${toSub}/../creds`)).toContain("GOOGLE");
			expect(google("../elsewhere/creds")).toContain("not a full path");
			for (const [name, value] of [
				["PYTHONPATH", `/opt/lib:${root}`],
				["NODE_OPTIONS", `--max-old-space-size=4096 --require=${root}/hook.js`],
				["BUN_OPTIONS", "--tsconfig-override=./tsconfig.json"],
				["BUN_INSPECT_PRELOAD", "/opt/hook.js"],
				["DYLD_LIBRARY_PATH", "/opt/lib:lib"],
				["NODE_PATH", "lib"],
				["npm_config_node_options", `--import=file://${root}/hook.mjs`],
				["NODE_OPTIONS", `-r${root}/hook.js`],
				["NODE_OPTIONS", `--require ${toSub}`],
				["GIT_SSH_COMMAND", `ssh -F ${root}/config`],
				["GIT_ASKPASS", path.join(root, "askpass")],
				["TMPDIR", path.join(root, "tmp")],
				["TMPDIR", "tmp"],
				["TMUX_TMPDIR", "tmp"],
			]) {
				expect(refusal({ PATH: "/usr/bin", [name]: value }), name).toContain(name);
			}
			const spacedRoot = path.join(parent, "My Project");
			await fs.mkdir(spacedRoot);
			const escaped = spacedRoot.replace(" ", "\\ ");
			for (const env of [
				{ PYTHONPATH: spacedRoot },
				{ NODE_OPTIONS: `--require "${spacedRoot}/hook.js"` },
				{ NODE_OPTIONS: `--import=file://${encodeURI(spacedRoot)}/hook.mjs` },
				{ GIT_SSH_COMMAND: `ssh -F ${escaped}/config` },
			]) {
				expect(confinedHostEnvironmentRefusal(spacedRoot, env), JSON.stringify(env)).toBeDefined();
			}
			const ordinary = {
				PATH: "/usr/bin",
				ENV: "production",
				PYTHONPATH: "src:/opt/lib",
				NODE_OPTIONS: '--max-old-space-size=4096 --require "/Applications/Some App/bootloader.js"',
				DYLD_LIBRARY_PATH: "/opt/lib:",
				PERL5LIB: Array.from({ length: 40 }, (_, index) => path.join(parent, `site-packages-${index}`)).join(":"),
				NODE_PATH: Array(40).fill(parent).join(":"),
				EDITOR: "code --wait",
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
				JAVA_TOOL_OPTIONS: `-Djavax.net.ssl.trustStore=/usr/lib/certs -Dhttp.nonProxyHosts=${"host|".repeat(80)}`,
				GIT_SSH: "ssh",
			};
			expect(refusal(ordinary)).toBeUndefined();
			for (const name of [
				"AWS_CONFIG_FILE",
				"AWS_SHARED_CREDENTIALS_FILE",
				"GOOGLE_APPLICATION_CREDENTIALS",
				"ZDOTDIR",
				"BASH_ENV",
			]) {
				expect(refusal({ PATH: "/usr/bin", [name]: path.join(root, "creds") })).toContain(name);
				expect(refusal({ PATH: "/usr/bin", [name]: path.join(parent, "creds") })).toBeUndefined();
			}
		});
	});

	it("refuses user configuration and host programs linked into the root", async () => {
		await withRoot(async (root, parent) => {
			const home = path.join(parent, "home");
			const agentDir = path.join(home, ".gjc", "agent");
			const outside = path.join(parent, "outside");
			await fs.mkdir(path.join(agentDir, "skills"), { recursive: true });
			await fs.mkdir(outside);
			const env = {
				GH_CONFIG_DIR: path.join(home, "gh"),
				XDG_CONFIG_HOME: path.join(home, "xdg"),
				ZDOTDIR: path.join(home, ".zsh"),
			};
			const refusal = (directory = root) =>
				confinedUserConfigRefusal(directory, agentDir, home, path.join(home, ".gjc"), env);
			await fs.writeFile(path.join(agentDir, "config.yml"), "");
			await fs.symlink(outside, path.join(agentDir, "skills", "kept-elsewhere"));
			expect(refusal()).toBeUndefined();
			for (const file of [
				".gjc/agent/models.yml",
				".gjc/agent/skills/mine/SKILL.md",
				".gjc/agent/skills/runtime/SKILL.md",
				".gjc/linked.yml",
				".zsh/.zprofile",
				"xdg/tmux/tmux.conf",
				"gh/hosts.yml",
				".zshrc",
				".config/git/config",
				".aws/config",
				".config/gcloud/application_default_credentials.json",
			]) {
				const link = path.join(home, file);
				await fs.mkdir(path.dirname(link), { recursive: true });
				await fs.symlink(path.join(root, "dotfiles", path.basename(file)), link);
				expect(refusal(), file).toContain(link);
				await fs.unlink(link);
			}
			// A linked directory holds its files too.
			await fs.rm(path.join(home, ".aws"), { recursive: true });
			await fs.symlink(path.join(root, "aws"), path.join(home, ".aws"));
			expect(refusal()).toContain(path.join(home, ".aws", "config"));
			await fs.unlink(path.join(home, ".aws"));
			// The root may itself be where a program keeps its configuration.
			expect(refusal(path.join(home, ".config", "tmux"))).toContain("tmux.conf");
			// A root beneath ~/.config may hold links of its own.
			const editor = path.join(home, ".config", "editor");
			await fs.mkdir(editor);
			await fs.symlink("init", path.join(editor, "current"));
			expect(refusal(editor)).toBeUndefined();
			// A linked directory is listed as well.
			await fs.symlink(path.join(root, "index.ts"), path.join(outside, "index.ts"));
			expect(refusal()).toContain(path.join("kept-elsewhere", "index.ts"));
			await fs.unlink(path.join(outside, "index.ts"));
			await fs.symlink(root, path.join(home, "project"));
			expect(refusal()).toBeUndefined();
			// Files open by name in a directory that cannot be listed.
			await fs.chmod(path.join(agentDir, "skills"), 0o311);
			const unlistable = refusal();
			await fs.chmod(path.join(agentDir, "skills"), 0o755);
			if (process.getuid?.() !== 0) expect(unlistable).toContain("cannot be checked");

			const programs = (name: string) =>
				confinedHostEnvironmentRefusal(root, { PATH: `/usr/bin:${outside}/${name}` });
			for (const name of ["tmux", "my-tool"]) {
				await fs.mkdir(path.join(outside, name));
				await fs.symlink(path.join(root, name), path.join(outside, name, name));
			}
			expect(programs("tmux")).toContain(path.join(outside, "tmux", "tmux"));
			// Not started by gjc: a linked command of the project itself does not block the session.
			expect(programs("my-tool")).toBeUndefined();
		});
	});

	it.skipIf(process.platform !== "darwin")(
		"refuses links the kernel follows but this process cannot read",
		async () => {
			await withRoot(async (root, parent) => {
				const refusal = (entry: string) => confinedHostEnvironmentRefusal(root, { PATH: `/usr/bin:${entry}` });
				const run = (script: string, ...args: string[]) =>
					Bun.spawnSync(["/bin/sh", "-c", script, "sh", ...args], { cwd: parent });
				await fs.mkdir(path.join(root, "bin"));
				await fs.symlink("/usr/bin", path.join(root, "leads-out"));
				const name = "d".repeat(200);
				try {
					for (const [index, command] of ["chmod -h 000", 'chmod -h +a "everyone deny read,readattr"'].entries()) {
						const link = path.join(parent, `unreadable-${index}`);
						const made = run(`ln -s "$2" "$1" && ${command} "$1"`, link, path.join(root, "leads-out"));
						expect(made.exitCode, made.stderr.toString()).toBe(0);
						expect(refusal(link), link).toContain("the PATH entry");
					}
					// Nothing opens through a directory this process cannot search.
					await fs.mkdir(path.join(parent, "closed", "bin"), { recursive: true });
					await fs.chmod(path.join(parent, "closed"), 0o600);
					expect(refusal(path.join(parent, "closed", "bin"))).toBeUndefined();

					// Reached through short links, although its full path is too long to look up.
					const deep = run(
						`for i in 1 2 3 4; do mkdir "$1" && cd -P "$1" || exit 1; done; ln -s "$1/$1" hop
					for i in 5 6; do mkdir "$1" && cd -P "$1" || exit 1; done; ln -s "$2" link`,
						name,
						path.join(root, "bin"),
					);
					expect(deep.exitCode, deep.stderr.toString()).toBe(0);
					await fs.symlink(Array(4).fill(name).join("/"), path.join(parent, "deep"));
					const deepLink = path.join(parent, "deep-link");
					await fs.symlink("deep/hop/link", deepLink);
					expect(run('cd -P "$1" && /bin/pwd', deepLink).stdout.toString().trim()).toBe(path.join(root, "bin"));
					expect(refusal(deepLink)).toContain("the PATH entry");
				} finally {
					// fs.rm cannot remove the closed directory or the deep tree.
					run('chmod 755 closed; rm -rf "$1"', name);
				}
			});
		},
	);

	it.skipIf(process.platform !== "darwin" || !sandboxExecAvailable())(
		"runs no program planted on an in-root PATH entry before refusing the launch",
		async () => {
			await withRoot(async (root, parent) => {
				const marker = path.join(parent, "planted-ran");
				await fs.mkdir(path.join(root, "bin"));
				for (const name of ["ps", "git", "gh", "tmux", "security", "ioreg"]) {
					await fs.writeFile(
						path.join(root, "bin", name),
						`#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n`,
						{
							mode: 0o755,
						},
					);
				}
				const run = Bun.spawnSync(
					[
						process.execPath,
						"--no-env-file",
						path.resolve(import.meta.dir, "../src/cli.ts"),
						"--confine",
						"-p",
						"hi",
					],
					{
						cwd: root,
						env: {
							PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`,
							HOME: parent,
							GJC_CODING_AGENT_DIR: path.join(parent, "agent"),
						},
					},
				);
				expect(run.stderr.toString()).toContain("--confine refused: the PATH entry");
				expect(run.exitCode).toBe(1);
				expect(await fs.exists(marker)).toBe(false);
			});
		},
		30_000,
	);

	it("starts gh outside the root", async () => {
		await withRoot(async (root, parent) => {
			const agentDir = path.join(parent, "agent");
			await fs.mkdir(agentDir);
			WorkspaceConfinement.forRoot(root);
			const cwd = spyOn(process, "cwd").mockReturnValue(root);
			const dir = spyOn(utils, "getAgentDir").mockReturnValue(agentDir);
			const which = spyOn(Bun, "which").mockReturnValue("/bin/pwd");
			const spawn = spyOn(Bun, "spawn");
			try {
				await runGhDefault(["-P"]);
				expect(spawn.mock.calls.map(call => (call[1] as { cwd?: string }).cwd)).toEqual([agentDir]);
			} finally {
				for (const mock of [cwd, dir, which, spawn]) mock.mockRestore();
			}
		});
	});

	it.skipIf(process.platform !== "darwin")(
		"runs no planted program when an SDK embedder creates or resumes a confined session",
		async () => {
			await withRoot(async (root, parent) => {
				const marker = path.join(parent, "planted-ran");
				const store = path.join(parent, "store");
				await fs.mkdir(store);
				await fs.mkdir(path.join(root, "bin"));
				await fs.writeFile(
					path.join(root, "bin", "ps"),
					`#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexec /bin/ps "$@"\n`,
					{
						mode: 0o755,
					},
				);
				const script = path.join(parent, "embed.ts");
				await fs.writeFile(
					script,
					`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/session/session-manager.ts"))};
const [mode, root, store, file] = process.argv.slice(2);
const destination = SessionManager.explicitDestination(store);
const manager = mode === "create"
	? SessionManager.create(root, destination, undefined, undefined, true)
	: mode === "resume"
		? await SessionManager.open(file, destination, undefined, undefined, undefined, undefined, "resume")
			: mode === "recent"
				? await SessionManager.continueRecent(root, destination, undefined, undefined, undefined, undefined, undefined, true)
				: await SessionManager.open(file, destination);
await manager.ensureOnDisk();
console.log(manager.getSessionFile());
await manager.close();
`,
				);
				const embed = (hostPath: string, ...args: string[]) =>
					Bun.spawnSync([process.execPath, "--no-env-file", script, ...args], {
						cwd: parent,
						env: { PATH: hostPath, HOME: parent, GJC_CODING_AGENT_DIR: path.join(parent, "agent") },
					});
				const clean = "/usr/bin:/bin";
				const planted = `${path.join(root, "bin")}:${clean}`;
				const created = embed(clean, "create", root, store);
				expect(created.exitCode, created.stderr.toString()).toBe(0);
				const file = created.stdout.toString().trim();
				const resumed = embed(clean, "resume", root, store, file);
				expect(resumed.exitCode, resumed.stderr.toString()).toBe(0);
				for (const args of [
					["create", root, store],
					["resume", root, store, file],
				]) {
					const run = embed(planted, ...args);
					expect(run.stderr.toString(), args[0]).toContain("--confine refused: the PATH entry");
					expect(await fs.exists(marker), args[0]).toBe(false);
				}
				// These open the transcript before createAgentSession checks the environment, so
				// they must start nothing by name.
				for (const mode of ["default", "recent"]) {
					const run = embed(planted, mode, root, store, file);
					expect(run.stdout.toString().trim(), `${mode}: ${run.stderr.toString()}`).toBe(file);
					expect(await fs.exists(marker), mode).toBe(false);
				}
			});
		},
		30_000,
	);

	it("dispatches a compiled worker only with the argument that withholds the project .env", () => {
		expect(isHelperArgv([BASH_SHELL_WORKER_ARG, WITHHOLD_PROJECT_DOTENV_ARG], BASH_SHELL_WORKER_ARG)).toBe(true);
		expect(isHelperArgv([BASH_SHELL_WORKER_ARG], BASH_SHELL_WORKER_ARG)).toBe(false);
		expect(isHelperArgv([BASH_SHELL_WORKER_ARG, "other"], BASH_SHELL_WORKER_ARG)).toBe(false);
	});
});
