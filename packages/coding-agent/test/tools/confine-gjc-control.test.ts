import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { EditTool } from "../../src/edit";
import type { ClientBridge } from "../../src/session/client-bridge";
import { createTools, type ToolSession } from "../../src/tools";
import { confinedShellContainer, confineSandboxProfile } from "../../src/tools/confine-sandbox";
import { confinedAstEdit } from "../../src/tools/confine-walk";
import { runWithWorkspaceConfine } from "../../src/tools/path-utils";
import { confinedRootRefusal, WorkspaceConfinement } from "../../src/tools/workspace-confine";

const cleanup: string[] = [];

afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function tempRoot(): Promise<{ root: string }> {
	const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-gjc-")));
	cleanup.push(parent);
	const root = path.join(parent, "repo");
	await fs.mkdir(root);
	return { root };
}

describe("--confine .gjc control directory", () => {
	it("keeps file tools from writing, deleting, or creating beneath .gjc", async () => {
		const { root } = await tempRoot();
		const state = path.join(root, ".gjc", "_session-x", "runtime-state.json");
		await fs.mkdir(path.dirname(state), { recursive: true });
		await fs.writeFile(state, "{}");
		await fs.symlink(path.join(root, ".gjc", "_session-x"), path.join(root, "state-link"));
		const confinement = WorkspaceConfinement.forRoot(root);

		const refused = [
			confinement.writeFile(state, "forged"),
			confinement.writeFile(path.join(root, "sub", ".GJC", "config.yml"), "x"),
			confinement.writeFile(path.join(root, "state-link", "runtime-state.json"), "forged"),
			confinement.unlink(state),
			confinement.mkdir(path.join(root, ".gjc", "_session-y")),
		];
		for (const outcome of await Promise.allSettled(refused)) {
			expect(outcome.status).toBe("rejected");
			expect(String((outcome as PromiseRejectedResult).reason)).toContain("cannot modify .gjc");
		}
		expect(await fs.readFile(state, "utf8")).toBe("{}");
		expect(await fs.exists(path.join(root, "sub"))).toBe(false);

		await confinement.writeFile(path.join(root, ".gjcx", "ok.txt"), "ok");
		expect(await fs.readFile(path.join(root, ".gjcx", "ok.txt"), "utf8")).toBe("ok");
	});

	it("keeps everything under .gjc from the file tools at any depth and in any case", async () => {
		const { root } = await tempRoot();
		const stored = [
			path.join(root, ".gjc", "state", "sdk", "s.json"),
			path.join(root, "pkg", ".gjc", "state", "sdk", "s.json"),
			path.join(root, ".gjc", "sessions", "old.jsonl"),
			path.join(root, ".gjc", "_session-x", "ledger.jsonl"),
			path.join(root, "pkg", ".GJC", "state.json"),
		];
		for (const file of stored) {
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, "stored by the host");
		}
		await fs.symlink(path.join(root, ".gjc", "state"), path.join(root, "state-link"));
		await fs.writeFile(path.join(root, ".gjcx.txt"), "ok");
		const confinement = WorkspaceConfinement.forRoot(root);

		for (const candidate of [
			...stored,
			path.join(root, ".GJC", "sessions", "old.jsonl"),
			path.join(root, "state-link", "sdk", "s.json"),
		]) {
			await expect(confinement.readFile(candidate)).rejects.toThrow("cannot read .gjc");
		}
		expect((await confinement.readFile(path.join(root, ".gjcx.txt"))).toString()).toBe("ok");
	});

	it("refuses a confined root at or beneath .gjc and denies control-file access before it happens", async () => {
		const { root: project } = await tempRoot();
		const controlRoot = path.join(project, ".gjc");
		const nestedRoot = path.join(controlRoot, "state");
		const mcpConfig = path.join(controlRoot, "mcp.json");
		const sdkState = path.join(controlRoot, "state", "sdk", "s.json");
		await fs.mkdir(path.dirname(sdkState), { recursive: true });
		await fs.writeFile(mcpConfig, '{"mcpServers":{}}\n');
		await fs.writeFile(sdkState, "control-token");
		for (const candidateRoot of [controlRoot, nestedRoot]) {
			expect(confinedRootRefusal(candidateRoot)).toContain("lies beneath a .gjc control directory");
			const confinement = WorkspaceConfinement.forRoot(candidateRoot);
			for (const candidate of [mcpConfig, sdkState]) {
				await expect(confinement.readFile(candidate)).rejects.toThrow("lies beneath a .gjc control directory");
				await expect(confinement.writeFile(candidate, "forged")).rejects.toThrow(
					"lies beneath a .gjc control directory",
				);
				await expect(confinement.unlink(candidate)).rejects.toThrow("lies beneath a .gjc control directory");
			}
			await expect(confinement.mkdir(path.join(controlRoot, "planted"))).rejects.toThrow(
				"lies beneath a .gjc control directory",
			);
		}
		expect(await fs.readFile(mcpConfig, "utf8")).toBe('{"mcpServers":{}}\n');
		expect(await fs.readFile(sdkState, "utf8")).toBe("control-token");
		expect(await fs.exists(path.join(controlRoot, "planted"))).toBe(false);
	});

	it.skipIf(process.platform !== "darwin")(
		"denies the sandboxed shell any change to .gjc, or any read beneath it, at any depth",
		async () => {
			const { root } = await tempRoot();
			await fs.mkdir(path.join(root, "pkg", ".gjc"), { recursive: true });
			await fs.writeFile(path.join(root, "pkg", ".gjc", "state.json"), "{}");
			const profile = confineSandboxProfile(root, confinedShellContainer(root));
			const attempts = [
				"mkdir .gjc",
				"ln -s /tmp .gjc",
				"ln -s /tmp .GJC",
				"mkdir -p sub && ln -s /tmp sub/.Gjc",
				"echo forged > pkg/.gjc/state.json",
				"echo x > pkg/.gjc/new.json",
				"ln -s /tmp pkg/.gjc/link",
				"rm pkg/.gjc/state.json",
				"mv pkg/.gjc pkg/moved",
			];
			const script = [
				...attempts.map(command => `(${command}) 2>/dev/null && echo "allowed: ${command}"`),
				"cat pkg/.gjc/state.json 2>/dev/null || echo read-denied",
				"echo ok > plain.txt && mkdir .gjcfoo && echo writes-ok",
			].join("; ");
			const proc = Bun.spawn(["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-c", script], {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			expect(stdout).not.toContain("allowed:");
			expect(stdout).toContain("read-denied");
			expect(stdout).not.toContain("{}");
			expect(stdout).toContain("writes-ok");
			expect(await fs.readFile(path.join(root, "pkg", ".gjc", "state.json"), "utf8")).toBe("{}");
			expect((await fs.readdir(root)).sort()).toEqual([".gjcfoo", "pkg", "plain.txt", "sub"]);
			expect(await fs.readdir(path.join(root, "pkg", ".gjc"))).toEqual(["state.json"]);
		},
	);

	it("keeps confined read and write off the client fs bridge", async () => {
		const { root } = await tempRoot();
		const state = path.join(root, ".gjc", "mcp.json");
		await fs.mkdir(path.dirname(state));
		await fs.writeFile(state, "{}");
		await fs.writeFile(path.join(root, "note.txt"), "on disk\n");
		const bridgeCalls: string[] = [];
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true, writeTextFile: true },
			readTextFile: async ({ path: target }) => {
				bridgeCalls.push(`read ${target}`);
				return "from bridge\n";
			},
			writeTextFile: async ({ path: target }) => {
				bridgeCalls.push(`write ${target}`);
			},
		};
		const toolsFor = async (filesystemRoot: string | undefined) => {
			const session = {
				cwd: root,
				hasUI: false,
				enableLsp: false,
				filesystemRoot,
				getClientBridge: () => bridge,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
			} as unknown as ToolSession;
			const tools = await createTools(session);
			const named = (name: string) => {
				const found = tools.find(entry => entry.name === name);
				if (!found) throw new Error(`Missing ${name} tool`);
				return found;
			};
			return { read: named("read"), write: named("write") };
		};
		const output = (result: { content: Array<{ type: string; text?: string }> }) =>
			result.content.map(part => part.text ?? "").join("\n");

		// Unconfined, both tools go through the bridge.
		const open = await toolsFor(undefined);
		expect(output(await open.read.execute("bridge-read", { path: "note.txt" }))).toContain("from bridge");
		await open.write.execute("bridge-write", { path: "other.txt", content: "x" });
		expect(bridgeCalls).toEqual([`read ${path.join(root, "note.txt")}`, `write ${path.join(root, "other.txt")}`]);
		bridgeCalls.length = 0;

		const confined = await toolsFor(root);
		const confinement = WorkspaceConfinement.forRoot(root);
		const read = await runWithWorkspaceConfine(confinement, () =>
			confined.read.execute("confined-read", { path: "note.txt" }),
		);
		expect(output(read)).toContain("on disk");
		const forged = await runWithWorkspaceConfine(confinement, () =>
			confined.write.execute("confined-write", { path: ".gjc/mcp.json", content: "forged" }),
		).then(
			() => "written",
			error => String(error),
		);
		expect(forged).toContain("cannot modify .gjc");
		expect(bridgeCalls).toEqual([]);
		expect(await fs.readFile(state, "utf8")).toBe("{}");
	});

	it("refuses a patch that moves a file out of .gjc before it writes the destination", async () => {
		const { root } = await tempRoot();
		const source = path.join(root, ".gjc", "notes.txt");
		await fs.mkdir(path.dirname(source), { recursive: true });
		await fs.writeFile(source, "line\n");
		const session = {
			cwd: root,
			hasUI: false,
			enableLsp: false,
			filesystemRoot: root,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => null,
			getSessionId: () => null,
			getPlanModeState: () => undefined,
			settings: Settings.isolated({ "edit.mode": "patch" }),
		} as unknown as ToolSession;
		const tool = new EditTool(session, "patch");
		await expect(
			runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
				tool.execute("move-out-of-gjc", {
					path: ".gjc/notes.txt",
					edits: [{ op: "update", rename: "copy.txt", diff: "@@\n-line\n+moved" }],
				}),
			),
		).rejects.toThrow("cannot modify .gjc");
		expect(await fs.exists(path.join(root, "copy.txt"))).toBe(false);
		expect(await fs.readFile(source, "utf8")).toBe("line\n");
	});

	it.skipIf(process.platform !== "darwin")("keeps an ast_edit apply in the walk worker out of .gjc", async () => {
		const { root } = await tempRoot();
		const file = path.join(root, ".gjc", "rules.ts");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, "legacyWrap(x, y)\n");
		await confinedAstEdit(root, {
			rewrites: { "legacyWrap($A, $B)": "modernWrap($A, $B)" },
			path: file,
			literalPath: true,
			dryRun: false,
		}).catch(() => undefined);
		expect(await fs.readFile(file, "utf8")).toBe("legacyWrap(x, y)\n");
	});
});

describe("--confine bunfig.toml", () => {
	it("lets file tools read bunfig.toml but not write, delete, or create one at any depth", async () => {
		const { root } = await tempRoot();
		const config = path.join(root, "bunfig.toml");
		await fs.writeFile(config, "# project\n");
		await fs.symlink(config, path.join(root, "config-link.toml"));
		const confinement = WorkspaceConfinement.forRoot(root);

		expect((await confinement.readFile(config)).toString()).toBe("# project\n");
		const refused = [
			confinement.writeFile(config, 'preload = ["./x.ts"]\n'),
			confinement.writeFile(path.join(root, "pkg", "BUNFIG.toml"), 'preload = ["./x.ts"]\n'),
			// The volume folds the `fi` ligature to `fi`, so Bun would open this as bunfig.toml.
			confinement.writeFile(path.join(root, "fresh", "bun\uFB01g.toml"), 'preload = ["./x.ts"]\n'),
			confinement.writeFile(path.join(root, "config-link.toml"), 'preload = ["./x.ts"]\n'),
			confinement.unlink(config),
			confinement.mkdir(path.join(root, "pkg", "bunfig.toml")),
		];
		for (const outcome of await Promise.allSettled(refused)) {
			expect(outcome.status).toBe("rejected");
			expect(String((outcome as PromiseRejectedResult).reason)).toContain("cannot modify bunfig.toml");
		}
		expect(await fs.readFile(config, "utf8")).toBe("# project\n");
		expect(await fs.exists(path.join(root, "pkg"))).toBe(false);
		expect(await fs.exists(path.join(root, "fresh"))).toBe(false);

		await confinement.writeFile(path.join(root, "bunfig.toml.bak"), "ok");
		expect(await fs.readFile(path.join(root, "bunfig.toml.bak"), "utf8")).toBe("ok");
	});

	it.skipIf(process.platform !== "darwin")(
		"denies the sandboxed shell any change to bunfig.toml at any depth while it can still read it",
		async () => {
			const { root } = await tempRoot();
			await fs.mkdir(path.join(root, "pkg"));
			await fs.writeFile(path.join(root, "pkg", "bunfig.toml"), "# project\n");
			await fs.writeFile(path.join(root, "x.toml"), 'preload = ["./x.ts"]\n');
			const profile = confineSandboxProfile(root, confinedShellContainer(root));
			const attempts = [
				"echo x > bunfig.toml",
				"echo x > BUNFIG.TOML",
				"mkdir bunfig.toml",
				"ln -s x.toml bunfig.toml",
				"ln x.toml bunfig.toml",
				"cp x.toml bunfig.toml",
				"mv x.toml bunfig.toml",
				"mkdir -p sub && cp x.toml sub/Bunfig.toml",
				"echo x > bun\uFB01g.toml",
				"cp x.toml sub/BUN\uFB01G.TOML",
				"echo forged >> pkg/bunfig.toml",
				"rm pkg/bunfig.toml",
				"mv pkg/bunfig.toml pkg/moved.toml",
			];
			const script = [
				...attempts.map(command => `(${command}) 2>/dev/null && echo "allowed: ${command}"`),
				"cat pkg/bunfig.toml",
				"echo ok > bunfig.toml.bak && echo writes-ok",
			].join("; ");
			const proc = Bun.spawn(["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-c", script], {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			expect(stdout).not.toContain("allowed:");
			expect(stdout).toContain("# project");
			expect(stdout).toContain("writes-ok");
			expect(await fs.readFile(path.join(root, "pkg", "bunfig.toml"), "utf8")).toBe("# project\n");
			expect((await fs.readdir(root)).sort()).toEqual(["bunfig.toml.bak", "pkg", "sub", "x.toml"]);
			expect(await fs.readdir(path.join(root, "sub"))).toEqual([]);
		},
	);
});
