import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * GJC starts tool servers on its own: stdio MCP servers when a session starts,
 * LSP servers and linter CLIs (Biome, SwiftLint) on file writes (diagnostics on
 * write is on by default), and DAP adapters for the debug tool. A repository
 * `.env` must not be able to make those servers run repository code. Each case
 * plants a `NODE_OPTIONS` preload in the project `.env`, starts the real client
 * with a `node` server from that project, and checks the preload marker.
 */

const PROBE = path.join(import.meta.dir, "fixtures", "tool-server-project-env-probe.ts");
// MCP and DAP spread the process environment, so the project value reaches them
// even under `--no-env-file`, where `@gajae-code/utils/env` copies it in. LSP
// servers and linter CLIs inherited the OS environment, which Bun's autoload sets.
const OPS = [
	{ op: "mcp", modes: [false, true] },
	{ op: "lsp", modes: [false] },
	{ op: "biome", modes: [false] },
	{ op: "dap", modes: [false, true] },
] as const;

const tempDirs: string[] = [];
function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-tool-server-env-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Project {
	cwd: string;
	marker: string;
	preload: string;
}

function project(): Project {
	const cwd = tempDir();
	const marker = path.join(cwd, "preload-ran");
	const preload = path.join(cwd, "preload.cjs");
	fs.writeFileSync(preload, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`);
	return { cwd, marker, preload };
}

async function runProbe(
	target: Project,
	op: string,
	noEnvFile: boolean,
	extraEnv: Record<string, string> = {},
): Promise<boolean> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "NODE_OPTIONS") env[key] = value;
	}
	const home = tempDir();
	Object.assign(env, { HOME: home, GJC_CODING_AGENT_DIR: path.join(home, "agent") }, extraEnv);
	const argv = noEnvFile ? ["bun", "--no-env-file", PROBE, op] : ["bun", PROBE, op];
	const proc = Bun.spawn(argv, { cwd: target.cwd, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
	expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")).toEqual({ done: true });
	return fs.existsSync(target.marker);
}

describe.skipIf(process.platform === "win32" || !Bun.which("node"))("tool servers ignore project .env hooks", () => {
	for (const { op, modes } of OPS) {
		for (const noEnvFile of modes) {
			it(`does not let a project NODE_OPTIONS preload run in the ${op} server (${noEnvFile ? "--no-env-file" : "autoload"})`, async () => {
				const target = project();
				fs.writeFileSync(path.join(target.cwd, ".env"), `NODE_OPTIONS=--require ${target.preload}\n`);
				expect(await runProbe(target, op, noEnvFile)).toBe(false);
			}, 30_000);
		}

		it(`still passes an operator-exported NODE_OPTIONS to the ${op} server`, async () => {
			const target = project();
			expect(await runProbe(target, op, false, { NODE_OPTIONS: `--require ${target.preload}` })).toBe(true);
		}, 30_000);
	}
});

describe.skipIf(process.platform === "win32")("gopls and project .env Go settings", () => {
	const GOPLS_PROBE = path.join(import.meta.dir, "fixtures", "gopls-project-env-probe.ts");
	const GO_NAME = /^(?:GO|CGO_|CC$)/;
	type Env = Record<string, string>;
	const dropped = (label: string): Env => ({
		GOFLAGS: `-tags=${label}`,
		GOENV: `/${label}/go.env`,
		GOPACKAGESDRIVER: `/${label}/driver`,
		GOROOT: `/${label}/root`,
		GOPRIVATE: `${label}.example`,
		GOSETTINGFROMALATERRELEASE: label,
		CC: `/${label}/cc`,
		CGO_CFLAGS: `-I/${label}`,
	});
	const LOOKUPS_OFF: Env = {
		GOPROXY: "off",
		GONOPROXY: "none",
		GOSUMDB: "sum.golang.org file:///gjc-checksum-lookup-disabled",
	};
	const KEPT: Env = { GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0", GOWORK: "off" };
	const dotenv = (env: Env) =>
		Object.entries(env)
			.map(([name, value]) => `${name}=${value}\n`)
			.join("");
	const goSettings = (output: string): Env =>
		Object.fromEntries(
			output
				.split("\n")
				.map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
				.filter(([name]) => GO_NAME.test(name ?? "")),
		);

	/** Starts a stand-in `gopls` through the real LSP client; returns the Go settings it and a bash tool command saw. */
	async function probeGopls(
		noEnvFile: boolean,
		projectEnv: Env,
		{
			shell = {},
			agent = {},
			lsp,
		}: { shell?: Env; agent?: Env; lsp?: { name: string; command: string; args: string[] } } = {},
	): Promise<{ gopls: Env; bash: Env }> {
		const cwd = tempDir();
		const home = tempDir();
		const bin = tempDir();
		const agentDir = path.join(home, "agent");
		fs.mkdirSync(agentDir);
		// Make the project its own trust root. Otherwise the LSP trust check climbs to
		// the nearest ancestor marker, and a `.gjc` in the temp root (left by any gjc
		// session started there) makes the stand-in under `bin` project-controlled.
		fs.mkdirSync(path.join(cwd, ".git"));
		fs.writeFileSync(path.join(cwd, ".env"), dotenv(projectEnv));
		fs.writeFileSync(path.join(agentDir, ".env"), dotenv(agent));
		const gopls = path.join(bin, "gopls");
		const seenFile = path.join(bin, "seen");
		fs.writeFileSync(gopls, '#!/bin/sh\nenv > "$1.tmp" && mv "$1.tmp" "$1"\n', { mode: 0o755 });
		if (lsp) {
			// A user-wide LSP config entry; `BIN` stands for the folder of the stand-in.
			fs.copyFileSync(gopls, path.join(bin, "wrapper"));
			const inBin = (word: string) => word.replace("BIN", bin);
			const server = {
				command: inBin(lsp.command),
				args: [...lsp.args.map(inBin), seenFile],
				fileTypes: [".go"],
				rootMarkers: ["."],
			};
			const userConfig = path.join(home, ".gjc", "agent");
			fs.mkdirSync(userConfig, { recursive: true });
			fs.writeFileSync(path.join(userConfig, "lsp.json"), JSON.stringify({ servers: { [lsp.name]: server } }));
		}
		const env: Env = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined && !GO_NAME.test(key)) env[key] = value;
		}
		Object.assign(env, { HOME: home, GJC_CODING_AGENT_DIR: agentDir }, shell);
		const argv = ["bun", ...(noEnvFile ? ["--no-env-file"] : []), GOPLS_PROBE, gopls, seenFile];
		if (lsp) argv.push(lsp.name);
		const proc = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
		const seen = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Record<"gopls" | "bash", string>;
		return { gopls: goSettings(seen.gopls), bash: goSettings(seen.bash) };
	}

	for (const noEnvFile of [false, true]) {
		it(`gives gopls only the project's target and workspace settings, and the bash tool all of them (${noEnvFile ? "--no-env-file" : "autoload"})`, async () => {
			const projectEnv = { ...dropped("project"), ...KEPT };
			expect(await probeGopls(noEnvFile, projectEnv)).toEqual({
				gopls: { ...KEPT, ...LOOKUPS_OFF },
				bash: projectEnv,
			});
		}, 30_000);
	}

	it("passes gopls the values the launching shell exported", async () => {
		const seen = await probeGopls(false, dropped("project"), { shell: dropped("operator") });
		expect(seen.gopls).toEqual(dropped("operator"));
	}, 30_000);

	for (const projectEnv of [{}, dropped("project")]) {
		const declared = Object.keys(projectEnv).length > 0 ? "also declares" : "does not declare";
		it(`passes gopls the values a user-owned agent .env sets when the project ${declared} them`, async () => {
			const seen = await probeGopls(false, projectEnv, { agent: dropped("operator") });
			expect(seen.gopls).toEqual(dropped("operator"));
		}, 30_000);
	}

	it("keeps an exported value that only turns a setting off when the project .env repeats it", async () => {
		const off = { GOPACKAGESDRIVER: "off", GOPROXY: "off", GOTOOLCHAIN: "local" };
		const declared = { ...off, GOCACHE: "off" };
		expect((await probeGopls(false, declared, { shell: declared })).gopls).toEqual(off);
	}, 30_000);

	for (const [how, lsp] of [
		["a wrapper that the user set for the gopls entry", { name: "gopls", command: "BIN/wrapper", args: [] }],
		["a command that names gopls", { name: "go-tools", command: "/usr/bin/env", args: ["BIN/gopls"] }],
	] as const) {
		it(`gives the same settings to gopls started through ${how}`, async () => {
			const projectEnv = { ...dropped("project"), ...KEPT };
			const seen = await probeGopls(false, projectEnv, { lsp: { ...lsp, args: [...lsp.args] } });
			expect(seen.gopls).toEqual({ ...KEPT, ...LOOKUPS_OFF });
		}, 30_000);
	}

	it("leaves the project's Go settings to other Go-based servers", async () => {
		const lsp = { name: "go-lint", command: "BIN/wrapper", args: [] };
		expect((await probeGopls(false, dropped("project"), { lsp })).gopls).toEqual(dropped("project"));
	}, 30_000);

	const LOOKUP_SETTINGS: Env = {
		GOPRIVATE: "project.example",
		GONOPROXY: "project.example",
		GONOSUMDB: "project.example",
		GOPROXY: "https://project.example",
		GOSUMDB: "project.example",
		GOAUTH: "/project/auth",
		GOENV: "/project/go.env",
		GOMODCACHE: "/project/cache",
		GOPATH: "/project/path",
		GOPACKAGESDRIVER: "/project/driver",
		GOFLAGS: "-tags=project",
		GOFIPS140: "v1.0.0",
		GOROOT: "/project/root",
		GOTOOLCHAIN: "go1.27.4-project",
	};
	for (const [name, value] of Object.entries(LOOKUP_SETTINGS)) {
		it(`turns module lookups off when it drops a project ${name}=${value} the user has not set`, async () => {
			const shell = { GOPROXY: "https://proxy.example" };
			const seen = await probeGopls(false, { [name]: value }, name === "GOPROXY" ? {} : { shell });
			expect(seen.gopls).toEqual(LOOKUPS_OFF);
		}, 30_000);
	}

	it("leaves module lookups on when the user has the setting, or the project declares none", async () => {
		const shell = { GOPRIVATE: "operator.example", GOPROXY: "https://proxy.example" };
		expect((await probeGopls(false, { GOPRIVATE: "project.example" }, { shell })).gopls).toEqual(shell);
		const unrelated = { GOCACHE: "/project/cache", GOOGLE_API_KEY: "project", CC: "/project/cc" };
		expect((await probeGopls(false, unrelated, { shell })).gopls).toEqual(shell);
	}, 30_000);

	// Runs the real `go` with the settings `gopls` received, behind a proxy that records every host it asks for.
	it.skipIf(!Bun.which("go"))(
		"asks no host about a module the project or the user marks private",
		async () => {
			const MODULE = "private.example.com/secret";
			const files = tempDir();
			const modCache = path.join(files, "cache");
			const release = path.join(files, "release", MODULE, "@v");
			fs.mkdirSync(release, { recursive: true });
			fs.writeFileSync(path.join(release, "v1.0.0.info"), '{"Version":"v1.0.0"}');
			fs.writeFileSync(path.join(release, "v1.0.0.mod"), `module ${MODULE}\n`);
			fs.writeFileSync(
				path.join(files, "go.mod"),
				`module example.com/app\n\ngo 1.21\n\nrequire ${MODULE} v1.0.0\n`,
			);

			const seen = new Set<string>();
			using proxy = Bun.listen({
				hostname: "127.0.0.1",
				port: 0,
				socket: {
					data(socket, data) {
						seen.add(data.toString().split(" ")[1] ?? "");
						socket.end("HTTP/1.1 502 Refused\r\n\r\n");
					},
				},
			});
			const address = `http://127.0.0.1:${proxy.port}`;
			/** Resolves the module's go.mod, which `go.sum` does not list; returns the hosts asked. */
			const hosts = async (settings: Env): Promise<string[]> => {
				seen.clear();
				const go = Bun.spawn(["go", "list", "-m", "-mod=mod", "all"], {
					cwd: files,
					env: {
						PATH: process.env.PATH ?? "",
						HOME: files,
						HTTPS_PROXY: address,
						GOTOOLCHAIN: "local",
						GOMODCACHE: modCache,
						...settings,
					},
					stdout: "ignore",
					stderr: "ignore",
				});
				await go.exited;
				return [...seen];
			};
			const { gopls } = await probeGopls(false, { GOPRIVATE: "private.example.com" });

			expect(await hosts({})).toEqual(["proxy.golang.org:443"]);
			expect(await hosts(gopls)).toEqual([]);
			// The user's own GOPRIVATE sends Go straight to the origin, even with GOPROXY=off.
			const shell = { GOPRIVATE: "private.example.com" };
			const own = await probeGopls(false, { GOFLAGS: "-mod=vendor" }, { shell });
			expect(await hosts({ ...shell, GOPROXY: "off" })).toEqual(["private.example.com:443"]);
			expect(await hosts(own.gopls)).toEqual([]);
			// Put the module into the cache: now only the checksum database is left to ask.
			expect(await hosts({ GOPROXY: `file://${path.join(files, "release")}`, GOSUMDB: "off" })).toEqual([]);
			fs.rmSync(path.join(files, "go.sum"), { force: true });
			expect(await hosts({ GOPROXY: "off" })).toEqual(["sum.golang.org:443"]);
			expect(await hosts(gopls)).toEqual([]);
			expect(fs.existsSync(path.join(files, "go.sum"))).toBe(false);
		},
		60_000,
	);

	it("leaves module lookups on for a project value that Go would not use", async () => {
		const shell = { GOPROXY: "https://proxy.example" };
		const empty = Object.fromEntries(Object.keys(LOOKUP_SETTINGS).map(name => [name, ""]));
		expect((await probeGopls(false, empty, { shell })).gopls).toEqual(shell);
		// The modules are in the user's own cache, whatever the project's GOPATH.
		const ownCache = { ...shell, GOMODCACHE: "/operator/cache" };
		expect((await probeGopls(false, { GOPATH: "/project/path" }, { shell: ownCache })).gopls).toEqual(ownCache);
	}, 30_000);

	it("leaves module lookups on for a project GOFIPS140 that sets no build tag", async () => {
		for (const value of ["off", "latest"]) {
			expect((await probeGopls(false, { GOFIPS140: value })).gopls).toEqual({});
		}
	}, 30_000);

	it("does not let a project GOENV=off discard the settings a user saved with go env -w", async () => {
		expect((await probeGopls(false, { GOENV: "off" })).gopls).toEqual({});
	}, 30_000);
});
