import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
const cliMainPath = path.join(repoRoot, "packages", "coding-agent", "src", "cli-main.ts");

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		reader.releaseLock();
	}
}

function itWithTempRoot(name: string, prefix: string, run: (root: string) => Promise<void>, timeout: number): void {
	it(
		name,
		async () => {
			if (Bun.semver.order(Bun.version, "1.3.14") < 0) return;
			const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
			try {
				await run(root);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		timeout,
	);
}

/**
 * Every module reachable from `entry` through static imports only (dynamic `import()`
 * edges excluded). The bundler runs in a child Bun so the test runner's own module
 * resolution state cannot leak into the graph.
 */
async function eagerModuleGraph(entry: string): Promise<string[]> {
	const script = `
const entry = process.argv[1];
const result = await Bun.build({ entrypoints: [entry], target: "bun", metafile: true, external: ["mupdf"] });
if (!result.success || !result.metafile) { for (const log of result.logs) console.error(String(log)); process.exit(1); }
const inputs = result.metafile.inputs;
const start = Object.keys(inputs).find(input => require("node:path").resolve(input) === entry);
if (!start) { console.error("entry missing from metafile"); process.exit(1); }
const reached = new Set([start]);
const queue = [start];
for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
	for (const edge of inputs[current]?.imports ?? []) {
		if (edge.kind === "dynamic-import" || reached.has(edge.path)) continue;
		reached.add(edge.path);
		queue.push(edge.path);
	}
}
process.stdout.write(JSON.stringify([...reached]));
`;
	const proc = Bun.spawn([process.execPath, "-e", script, entry], { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		readStream(proc.stdout as ReadableStream<Uint8Array>),
		readStream(proc.stderr as ReadableStream<Uint8Array>),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout) as string[];
}

describe("CLI help load order", () => {
	it("keeps provider SDKs out of the eager startup graph that every gjc invocation evaluates (#5941)", async () => {
		// cli-main.ts is statically loaded by every ordinary gjc invocation, including
		// --help and --version. Reaching the @gajae-code/ai barrel here evaluated every
		// provider SDK (~550 modules) before argv was even parsed.
		const graph = await eagerModuleGraph(cliMainPath);
		const offenders = graph.filter(
			input =>
				input.endsWith(path.join("packages", "ai", "src", "core.ts")) ||
				input.endsWith(path.join("packages", "ai", "src", "index.ts")) ||
				/node_modules\/(openai|@anthropic-ai\/sdk|@google\/genai|beautiful-mermaid)\//.test(input),
		);
		expect(offenders).toEqual([]);
		expect(graph.length).toBeLessThan(150);
	}, 60_000);

	it("keeps utils/env out of the eager CLI module graph", async () => {
		// Importing it installs the project .env, which must not happen before routing and
		// the malloc-guard re-exec.
		const graph = await eagerModuleGraph(path.join(path.dirname(cliMainPath), "cli-ordinary.ts"));
		expect(graph.some(entry => entry.endsWith("bash-shell-worker-protocol.ts"))).toBe(true);
		expect(graph.filter(entry => entry.endsWith(path.join("utils", "src", "env.ts")))).toEqual([]);
	}, 60_000);

	it("keeps model preset command out of the eager CLI module graph", async () => {
		const source = await fs.readFile(cliMainPath, "utf8");
		expect(source).not.toContain('import ModelPresets from "./commands/model-presets"');
		expect(source).toContain('{ name: "model-presets", load: () => import("./commands/model-presets")');
	});

	it("keeps the models config loader out of the eager setup module graph (#5949)", async () => {
		// `gjc setup <component>` loads setup-cli eagerly. Provider setup shares the
		// models-config validator and loader, but only through a dynamic import so
		// unrelated setup components do not pay for evaluating the registry.
		const setupCliPath = path.join(repoRoot, "packages", "coding-agent", "src", "cli", "setup-cli.ts");
		const graph = await eagerModuleGraph(setupCliPath);
		// The entry must actually reach provider setup, or the absence check is vacuous.
		expect(graph.some(entry => entry.endsWith(path.join("setup", "provider-onboarding.ts")))).toBe(true);
		expect(graph.filter(entry => entry.endsWith(path.join("config", "model-registry.ts")))).toEqual([]);
	}, 60_000);
	itWithTempRoot(
		"loads the root help command without tripping config/model-registry cycles",
		"gjc-help-load-order-",
		async root => {
			const home = path.join(root, "home");
			const xdg = path.join(root, "xdg");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(xdg, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			const proc = Bun.spawn([process.execPath, cliEntry, "--help"], {
				cwd: repoRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: home,
					XDG_CONFIG_HOME: xdg,
					XDG_DATA_HOME: xdg,
					PI_CODING_AGENT_DIR: agentDir,
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
				},
			});

			const [, , exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);

			expect(exitCode).toBe(0);
		},
		15_000,
	);

	itWithTempRoot(
		"renders --help offline without touching the provider/model path (issue #438)",
		"gjc-help-offline-",
		async root => {
			const home = path.join(root, "home");
			const xdg = path.join(root, "xdg");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(xdg, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			const proc = Bun.spawn([process.execPath, cliEntry, "--help"], {
				cwd: repoRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: home,
					XDG_CONFIG_HOME: xdg,
					XDG_DATA_HOME: xdg,
					PI_CODING_AGENT_DIR: agentDir,
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
					// Strip provider credentials so any accidental provider call would fail
					// loudly, and point network at a black hole so help can never reach out.
					ANTHROPIC_API_KEY: "",
					ANTHROPIC_OAUTH_TOKEN: "",
					OPENAI_API_KEY: "",
					GEMINI_API_KEY: "",
					GITHUB_TOKEN: "",
					HTTP_PROXY: "http://127.0.0.1:1",
					HTTPS_PROXY: "http://127.0.0.1:1",
				},
			});

			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);

			expect(exitCode).toBe(0);
			const combined = `${stdout}\n${stderr}`;
			// Help text must render.
			expect(combined).toContain("USAGE");
			// And must not leak provider/model failures or raw request-log hints.
			expect(combined).not.toMatch(/does not exist/i);
			expect(combined).not.toContain("raw-http-request");
			expect(combined).not.toContain("http-400-requests");
		},
		15_000,
	);

	itWithTempRoot(
		"renders contribute-pr --help without loading native-dependent commands",
		"gjc-contribute-pr-help-native-",
		async root => {
			const home = path.join(root, "home");
			const xdg = path.join(root, "xdg");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(xdg, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			const proc = Bun.spawn([process.execPath, cliEntry, "contribute-pr", "--help"], {
				cwd: repoRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: home,
					XDG_CONFIG_HOME: xdg,
					XDG_DATA_HOME: xdg,
					GJC_CODING_AGENT_DIR: agentDir,
					PI_CODING_AGENT_DIR: agentDir,
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
				},
			});

			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);
			const combined = `${stdout}\n${stderr}`;

			expect(exitCode, combined).toBe(0);
			expect(stdout).toContain("USAGE");
			expect(stdout).toContain("$ gjc contribute-pr");
			expect(stdout).not.toContain("--no-spawn");
			expect(stdout).not.toContain("--spawn-worker");
			expect(combined).not.toContain("Failed to load pi_natives native addon");
		},
		15_000,
	);

	itWithTempRoot(
		"lists representative commands in root --help",
		"gjc-help-commands-",
		async root => {
			const home = path.join(root, "home");
			const xdg = path.join(root, "xdg");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(xdg, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			const proc = Bun.spawn([process.execPath, cliEntry, "--help"], {
				cwd: repoRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: home,
					XDG_CONFIG_HOME: xdg,
					XDG_DATA_HOME: xdg,
					GJC_CODING_AGENT_DIR: agentDir,
					PI_CODING_AGENT_DIR: agentDir,
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
				},
			});

			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);
			const combined = `${stdout}\n${stderr}`;

			expect(exitCode, combined).toBe(0);
			expect(stdout).toContain("Commands:");
			expect(stdout).toContain("gjc setup");
			expect(stdout).toContain("gjc session");
			expect(stdout).toContain("gjc state");
			expect(stdout).toContain("gjc harness");
			expect(stdout).toContain("gjc config");
			expect(stdout).toContain("gjc ralplan");
			expect(stdout).toContain("gjc ultragoal");
			expect(stdout).toContain("gjc mcp");
			expect(stdout).toContain("gjc mcp-serve");
			expect(stdout).toContain("gjc contribute-pr");
			expect(stdout).toContain("gjc web-search");
			expect(stdout).toContain("gjc codex-native-hook");
			expect(stdout).toContain("gjc gc");
			expect(stdout).toContain("gjc <command> --help");
			expect(stdout).toContain("Available Tools");
			expect(stdout).toContain("Useful Commands");
			expect(stderr).toBe("");
		},
		15_000,
	);

	itWithTempRoot(
		"fast-paths root --tmux --help before runtime globals",
		"gjc-tmux-help-fast-path-",
		async root => {
			const home = path.join(root, "home");
			const xdg = path.join(root, "xdg");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(xdg, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			const proc = Bun.spawn([process.execPath, cliEntry, "--tmux", "--help"], {
				cwd: repoRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: home,
					XDG_CONFIG_HOME: xdg,
					XDG_DATA_HOME: xdg,
					PI_CODING_AGENT_DIR: agentDir,
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
				},
			});

			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);

			expect(exitCode).toBe(0);
			expect(stdout).toContain("USAGE");
			expect(stderr).toBe("");
		},
		15_000,
	);

	itWithTempRoot(
		"fast-paths root --tmux --version before runtime globals",
		"gjc-tmux-version-fast-path-",
		async root => {
			const home = path.join(root, "home");
			const xdg = path.join(root, "xdg");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(xdg, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			for (const versionFlag of ["--version", "-v"]) {
				const proc = Bun.spawn([process.execPath, cliEntry, "--tmux", versionFlag], {
					cwd: repoRoot,
					stdout: "pipe",
					stderr: "pipe",
					env: {
						...process.env,
						HOME: home,
						XDG_CONFIG_HOME: xdg,
						XDG_DATA_HOME: xdg,
						PI_CODING_AGENT_DIR: agentDir,
						PI_NO_TITLE: "1",
						NO_COLOR: "1",
					},
				});

				const [stdout, stderr, exitCode] = await Promise.all([
					readStream(proc.stdout as ReadableStream<Uint8Array>),
					readStream(proc.stderr as ReadableStream<Uint8Array>),
					proc.exited,
				]);

				expect(exitCode).toBe(0);
				expect(stdout).toMatch(/^gjc\/\d+\.\d+\.\d+\n$/);
				expect(stderr).toBe("");
			}
		},
		15_000,
	);
	itWithTempRoot(
		"package bin wrapper executes CLI help when imported by a Bun global shim",
		"gjc-bin-wrapper-help-",
		async root => {
			const home = path.join(root, "home");
			const xdg = path.join(root, "xdg");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(xdg, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			const wrapperPath = path.join(repoRoot, "packages", "coding-agent", "bin", "gjc.js");
			const proc = Bun.spawn([process.execPath, wrapperPath, "--help"], {
				cwd: repoRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: home,
					XDG_CONFIG_HOME: xdg,
					XDG_DATA_HOME: xdg,
					GJC_CODING_AGENT_DIR: agentDir,
					PI_CODING_AGENT_DIR: agentDir,
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
				},
			});

			const [stdout, stderr, exitCode] = await Promise.all([
				readStream(proc.stdout as ReadableStream<Uint8Array>),
				readStream(proc.stderr as ReadableStream<Uint8Array>),
				proc.exited,
			]);
			const combined = `${stdout}
${stderr}`;

			expect(exitCode, combined).toBe(0);
			expect(stdout).toContain("gjc v");
			expect(stdout).toContain("USAGE");
			expect(combined).not.toContain("Bun is a fast JavaScript runtime");
		},
		15_000,
	);
});

const argsPath = path.join(repoRoot, "packages", "coding-agent", "src", "cli", "args.ts");
const fastHelpPath = path.join(repoRoot, "packages", "coding-agent", "src", "cli", "fast-help.ts");

describe("CLI help single source of truth", () => {
	it("cli-main.ts sources help from fast-help.ts, not args.ts", async () => {
		const cliSource = await Bun.file(cliMainPath).text();

		// Root help is rendered via the live fast-help module; the dead
		// args.ts help exports must not be on the import path.
		expect(cliSource).toContain('import("./cli/fast-help")');
		expect(cliSource).not.toContain('import("./cli/args")');
	});

	it("fast-help.ts is the live help SSOT and renders the retained sections", async () => {
		const fastHelpSource = await Bun.file(fastHelpPath).text();

		// fast-help.ts owns the live help export that cli-main.ts calls.
		expect(fastHelpSource).toContain("export function getExtraHelpText");

		// Every section fast-help.ts emits must be present so the live --help
		// output keeps the documented command/env/tool surface.
		expect(fastHelpSource).toContain("Commands:");
		expect(fastHelpSource).toContain("Environment Variables:");
		expect(fastHelpSource).toContain("Available Tools (default-enabled unless noted):");
		expect(fastHelpSource).toContain("Useful Commands:");
		expect(fastHelpSource).toContain("search        - Search file contents");
		expect(fastHelpSource).not.toContain("grep          - Search file contents");
	});

	it("fast-help.ts never emits the stale pre-rebrand tagline", async () => {
		const fastHelpSource = await Bun.file(fastHelpPath).text();

		// The old product name tagline must not leak into live help output.
		expect(fastHelpSource).not.toContain("red-claw");
	});

	it("args.ts no longer carries the dead duplicate help exports or stale tagline", async () => {
		const argsSource = await Bun.file(argsPath).text();

		// The dead getExtraHelpText/printHelp duplicates could drift silently from
		// fast-help.ts; they must be gone, along with the stale tagline they held
		// and the chalk/import bindings only they used.
		expect(argsSource).not.toContain("export function getExtraHelpText");
		expect(argsSource).not.toContain("export function printHelp");
		expect(argsSource).not.toContain("red-claw");
		expect(argsSource).not.toContain("chalk");
	});
});

describe("public family inert bootstrap", () => {
	itWithTempRoot(
		"nested help and malformed JSON-mode requests bypass invalid runtime settings",
		"gjc-public-help-",
		async root => {
			const agentDir = path.join(root, "agent");
			await fs.mkdir(agentDir, { recursive: true });
			await fs.writeFile(path.join(agentDir, "settings.json"), "{ invalid settings secret }");
			for (const argv of [
				["sdk", "session", "raw", "query", "--help", "--json"],
				["daemon", "reload", "--help", "--json"],
				["sdk", "spawn", "--prompt", "--json"],
			]) {
				const proc = Bun.spawn([process.execPath, cliEntry, ...argv], {
					cwd: repoRoot,
					stdout: "pipe",
					stderr: "pipe",
					env: {
						...process.env,
						HOME: root,
						XDG_CONFIG_HOME: path.join(root, "config"),
						XDG_DATA_HOME: path.join(root, "data"),
						GJC_CODING_AGENT_DIR: agentDir,
						PI_CODING_AGENT_DIR: agentDir,
						NO_COLOR: "1",
					},
				});
				const [stdout, stderr, exitCode] = await Promise.all([
					readStream(proc.stdout),
					readStream(proc.stderr),
					proc.exited,
				]);
				expect(stderr).toBe("");
				expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(8192);
				const result = JSON.parse(stdout);
				expect(result.schema).toBe(argv[1] === "spawn" ? "gjc.command-error" : "gjc.command-help");
				expect(exitCode).toBe(argv[1] === "spawn" ? 2 : 0);
				expect(stdout).not.toContain("invalid settings secret");
			}
			expect(await fs.readdir(agentDir)).toEqual(["settings.json"]);
		},
		30_000,
	);
});
