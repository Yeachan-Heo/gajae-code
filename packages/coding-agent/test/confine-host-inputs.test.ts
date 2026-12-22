import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { assertAgentCliCwd } from "@gajae-code/ai/agent-cli-cwd";
import { fetchAntigravityAcpModels } from "@gajae-code/ai/providers/antigravity-acp";
import { fetchDevinAcpModels } from "@gajae-code/ai/providers/devin-acp";
import * as utils from "@gajae-code/utils";
import { parseArgs } from "../src/cli/args";
import { buildMallocReexecArgv } from "../src/cli/malloc-env-guard";
import { resolveConfigValueIn } from "../src/config/resolve-config-value";
import { resolveTaskRepositoryBinding } from "../src/gjc-runtime/repository-binding";
import { expandInternalUrls } from "../src/tools/bash-skill-urls";
import { sandboxExecAvailable } from "../src/tools/confine-sandbox";
import { confinedGlob } from "../src/tools/confine-walk";
import { runWithWorkspaceConfine } from "../src/tools/path-utils";
import { hostCommandCwd, WorkspaceConfinement } from "../src/tools/workspace-confine";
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
		});
	});

	it("never starts an agent CLI in the root, for a turn, model discovery, or a usage check", async () => {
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
});
