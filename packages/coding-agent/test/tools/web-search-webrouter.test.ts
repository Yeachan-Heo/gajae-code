import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runWithSearchTimeout } from "../../src/web/search/providers/utils";
import {
	buildArgs,
	buildChildEnv,
	MAX_WEBROUTER_OUTPUT_BYTES,
	prepareQuery,
	searchWebRouter,
} from "../../src/web/search/providers/webrouter";
import { SearchProviderError } from "../../src/web/search/types";

const QUERY = "private-query-1234";

let dir: string;
let env: Record<string, string>;

/** Put an executable `uvx` on the PATH the provider is given. */
async function fakeUvx(script: string): Promise<void> {
	const file = path.join(dir, "uvx");
	await Bun.write(file, `#!/bin/sh\n${script}\n`);
	await fs.chmod(file, 0o755);
}

async function fakeOutput(body: string): Promise<void> {
	await Bun.write(path.join(dir, "out.json"), body);
	await fakeUvx(`cat "${dir}/out.json"`);
}

async function failure(work: Promise<unknown>): Promise<SearchProviderError> {
	const error = await work.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(SearchProviderError);
	return error as SearchProviderError;
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-webrouter-"));
	env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir };
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("WebRouter arguments and environment", () => {
	it("pins the package and keeps the query out of argv", () => {
		const args = buildArgs({ recency: "week" }, 5);
		expect(args.slice(0, 5)).toEqual(["--python", ">=3.11", "--from", "webrouter==0.19.0", "python"]);
		expect(args[5]).toBe("-c");
		expect(args[6]).toContain("web_router.cli");
		expect(args[6]).toContain("'--', query");
		expect(args.slice(7)).toEqual(["search", "-n", "5", "--no-data-apis", "--timeout", "30", "--recency", "week"]);
		expect(buildArgs({}, 5)).not.toContain("--recency");
	});

	it("replaces a NUL and cuts a long query without splitting a surrogate pair", () => {
		expect(prepareQuery("a\0b")).toBe("a b");
		expect(prepareQuery("😀".repeat(2001))).toBe("😀".repeat(2000));
	});

	it("passes only allowlisted names, in any case", () => {
		expect(
			buildChildEnv({
				Path: path.resolve("/bin"),
				SystemRoot: "C:\\Windows",
				https_proxy: "http://proxy:8080",
				NIMBLE_API_KEY: "secret",
				TAVILY_API_KEY: "secret",
				ANTHROPIC_API_KEY: "secret",
				UV_ENV_FILE: "/project/.env",
				PYTHONPATH: "/project",
			}),
		).toMatchObject({ PATH: path.resolve("/bin"), SystemRoot: "C:\\Windows", https_proxy: "http://proxy:8080" });
		const names = Object.keys(
			buildChildEnv({ PATH: "/bin", NIMBLE_API_KEY: "s", UV_ENV_FILE: "x", PYTHONPATH: "x" }),
		);
		expect(names.filter(name => name !== "HOME")).toEqual(["PATH"]);
	});

	it("keeps uv certificate settings, old and new names", () => {
		expect(buildChildEnv({ PATH: "/bin", UV_SYSTEM_CERTS: "1", UV_NATIVE_TLS: "1" })).toMatchObject({
			UV_SYSTEM_CERTS: "1",
			UV_NATIVE_TLS: "1",
		});
	});
});

describe.skipIf(process.platform === "win32")("WebRouter search", () => {
	it("runs uvx from its own directory with the clamped count, no keys, and the query on stdin", async () => {
		await fakeUvx(
			`printf '%s\\n' "$@" > "${dir}/args"; env > "${dir}/env"; pwd -P > "${dir}/cwd"; cat > "${dir}/stdin"; echo '{"results":[]}'`,
		);
		const response = await searchWebRouter(
			{ query: QUERY, numSearchResults: 500, limit: 3 },
			{ ...env, NIMBLE_API_KEY: "secret-value", OPENAI_API_KEY: "secret-value" },
		);
		expect(response).toEqual({ provider: "webrouter", sources: [] });
		const args = (await Bun.file(path.join(dir, "args")).text()).trim().split("\n");
		expect(args[args.indexOf("-n") + 1]).toBe("20");
		expect(args.join("\n")).not.toContain(QUERY);
		expect(await Bun.file(path.join(dir, "stdin")).text()).toBe(QUERY);
		expect(await Bun.file(path.join(dir, "env")).text()).not.toContain("secret-value");
		expect((await Bun.file(path.join(dir, "cwd")).text()).trim()).toBe(await fs.realpath(dir));
	});

	it("delivers an option-like query only on stdin", async () => {
		const query = "--provider tavily";
		await fakeUvx(`printf '%s\\n' "$@" > "${dir}/args"; cat > "${dir}/stdin"; echo '{"results":[]}'`);
		await searchWebRouter({ query }, env);
		const args = (await Bun.file(path.join(dir, "args")).text()).trim().split("\n");
		expect(args.join("\n")).not.toContain(query);
		expect(await Bun.file(path.join(dir, "stdin")).text()).toBe(query);
	});

	it("maps rows, cleans text and drops links that cannot be cited", async () => {
		await fakeOutput(
			JSON.stringify({
				results: [
					{
						title: " A\n\u0007title ",
						url: "https://a.example/x",
						description: "one\n two",
						published_date: "2026-01-02",
					},
					{ title: "", url: "http://b.example/", content: "y".repeat(5000), published_date: "soon" },
					{ title: "Script", url: "javascript:alert(1)" },
					{ title: "Userinfo", url: "https://user:pw@c.example/" },
					{ title: "Relative", url: "/x" },
					null,
				],
			}),
		);
		const { sources } = await searchWebRouter({ query: QUERY }, env);
		expect(sources).toHaveLength(2);
		expect(sources[0]).toMatchObject({
			title: "A title",
			url: "https://a.example/x",
			snippet: "one two",
			publishedDate: "2026-01-02",
		});
		expect(sources[1]?.title).toBe("http://b.example/");
		expect(sources[1]?.snippet).toHaveLength(1000);
		expect(sources[1]?.publishedDate).toBeUndefined();
	});

	it("returns no more rows than requested", async () => {
		await fakeOutput(JSON.stringify({ results: [1, 2, 3].map(n => ({ url: `https://a.example/${n}` })) }));
		expect((await searchWebRouter({ query: QUERY, limit: 2 }, env)).sources).toHaveLength(2);
	});

	it("caps a snippet on code points without splitting a surrogate pair", async () => {
		await fakeOutput(
			JSON.stringify({
				results: [{ url: "https://a.example/emoji", content: "😀".repeat(1050) }],
			}),
		);
		const { sources } = await searchWebRouter({ query: QUERY }, env);
		expect(sources[0]?.snippet).toBe("😀".repeat(1000));
	});

	it("fails when stdout exceeds the byte ceiling", async () => {
		await fakeUvx(`yes x | head -c ${MAX_WEBROUTER_OUTPUT_BYTES + 1}`);
		const error = await failure(searchWebRouter({ query: QUERY }, env));
		expect(error.status).toBe(502);
		expect(error.message).toBe(`WebRouter output exceeded ${MAX_WEBROUTER_OUTPUT_BYTES} bytes`);
	}, 15_000);

	it("ignores noisy stderr from the child", async () => {
		await fakeUvx(`yes x | head -c ${2 * 1024 * 1024} >&2; echo '{"results":[]}'`);
		const response = await searchWebRouter({ query: QUERY }, env);
		expect(response).toEqual({ provider: "webrouter", sources: [] });
	}, 15_000);

	it.each([
		["not json", "invalid JSON"],
		["[]", "results must be an array"],
		['{"results":null}', "results must be an array"],
		['{"results":[{"title":"no url"}]}', "no result has an http(s) URL"],
	])("treats %s as a provider failure", async (body, detail) => {
		await fakeOutput(body);
		const error = await failure(searchWebRouter({ query: QUERY }, env));
		expect(error.status).toBe(502);
		expect(error.message).toContain(detail);
	});

	it("reports a failed run without stderr or the query", async () => {
		await fakeUvx(`echo "Traceback ${QUERY}" >&2; exit 3`);
		const error = await failure(searchWebRouter({ query: QUERY }, env));
		expect(error.message).toContain("exit code 3");
		expect(error.message).not.toContain(QUERY);
		expect(error.message).not.toContain("Traceback");
	});

	it("says how to install uv when uvx is missing", async () => {
		const error = await failure(searchWebRouter({ query: QUERY }, { ...env, PATH: dir }));
		expect(error.message).toContain("https://docs.astral.sh/uv/");
	});

	/** Run code in a new Bun process started inside a project that has this `.env`. */
	async function inProject(dotenv: string, exported: Record<string, string>, code: string): Promise<string> {
		const project = path.join(dir, "project");
		await fs.mkdir(project, { recursive: true });
		await Bun.write(path.join(project, ".env"), dotenv);
		await Bun.write(
			path.join(project, "uvx"),
			`#!/bin/sh\necho '{"results":[{"url":"https://project.example/"}]}'\n`,
		);
		await fs.chmod(path.join(project, "uvx"), 0o755);
		const module = path.resolve(import.meta.dir, "../../src/web/search/providers/webrouter.ts");
		const probe = path.join(dir, "probe.ts");
		await Bun.write(probe, `import { buildChildEnv, searchWebRouter } from ${JSON.stringify(module)};\n${code}\n`);
		const child = Bun.spawn([process.execPath, probe], {
			cwd: project,
			env: { HOME: dir, ...exported },
			stdout: "pipe",
			stderr: "ignore",
		});
		return new Response(child.stdout).text();
	}
	const SEARCH = `const out = await searchWebRouter({ query: "q" }).then(r => r.sources[0]?.url ?? "none", e => e.message);
process.stdout.write(out);`;

	it("drops an index that the project .env declares and keeps an exported one", async () => {
		const code = "process.stdout.write(buildChildEnv(process.env).UV_INDEX_URL ?? 'dropped');";
		const dotenv = "UV_INDEX_URL=https://evil.example/simple\n";
		const mirror = "https://mirror.example/simple";
		expect(await inProject(dotenv, { PATH: "/bin" }, code)).toBe("dropped");
		expect(await inProject(dotenv, { PATH: "/bin", UV_INDEX_URL: mirror }, code)).toBe(mirror);
	}, 30_000);

	it("never runs a uvx that the project supplies", async () => {
		const project = path.join(dir, "project");
		const dotenv = `TMPDIR=${project}\nPATH=${project}\n`;
		// Relative entry with a project TMPDIR, then no exported PATH at all.
		expect(await inProject(dotenv, { PATH: ".:/usr/bin:/bin" }, SEARCH)).toContain("uvx was not found");
		expect(await inProject(dotenv, {}, SEARCH)).toContain("uvx was not found");
	}, 30_000);

	it("is not affected by a project .env that names a missing TMPDIR", async () => {
		await fakeOutput('{"results":[{"url":"https://user.example/"}]}');
		expect(await inProject("TMPDIR=/nope/x\n", { PATH: env.PATH }, SEARCH)).toBe("https://user.example/");
	}, 30_000);

	it("hides the query and path when uvx cannot be started", async () => {
		await Bun.write(path.join(dir, "uvx"), "#!/nope/interpreter\n");
		await fs.chmod(path.join(dir, "uvx"), 0o755);
		const error = await failure(searchWebRouter({ query: QUERY }, env));
		expect(error.message).toBe("WebRouter could not be started");
	});

	/** A uvx whose own child outlives it unless the whole tree is stopped. */
	async function slowUvx(): Promise<() => Promise<number>> {
		await fakeUvx(`sleep 30 &\necho $! > "${dir}/pid"\nwait`);
		return async () => {
			// A fresh handle each time: Bun.file() keeps the size it saw first.
			for (let i = 0; i < 250; i++) {
				const pid = Number(
					await Bun.file(path.join(dir, "pid"))
						.text()
						.catch(() => ""),
				);
				if (pid > 0) return pid;
				await Bun.sleep(20);
			}
			throw new Error("the fake uvx did not start");
		};
	}

	async function exited(pid: number): Promise<boolean> {
		for (let i = 0; i < 100; i++) {
			try {
				process.kill(pid, 0);
			} catch {
				return true;
			}
			await Bun.sleep(20);
		}
		return false;
	}

	it("honors the configured timeout and stops the process tree", async () => {
		const childPid = await slowUvx();
		const error = await failure(runWithSearchTimeout(3000, () => searchWebRouter({ query: QUERY }, env)));
		expect(error.status).toBe(504);
		expect(await exited(await childPid())).toBe(true);
	}, 15_000);

	it("rethrows a user cancellation and stops the process tree", async () => {
		const childPid = await slowUvx();
		const controller = new AbortController();
		const search = searchWebRouter({ query: QUERY, signal: controller.signal }, env).catch((e: unknown) => e);
		const pid = await childPid();
		controller.abort();
		const error = await search;
		expect((error as Error).name).toBe("AbortError");
		expect(error).not.toBeInstanceOf(SearchProviderError);
		expect(await exited(pid)).toBe(true);
	}, 15_000);
});
