import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as dns from "node:dns/promises";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** A loopback OpenAI-compatible (and llama.cpp) server recording each request's host, path and bearer. */
function modelsServer(ids: string[]) {
	const seen: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const url = new URL(request.url);
			seen.push(`${url.hostname} ${url.pathname} ${request.headers.get("authorization") ?? "-"}`);
			if (url.pathname.endsWith("/models"))
				return Response.json({ object: "list", data: ids.map(id => ({ id, object: "model" })) });
			if (url.pathname === "/props") return Response.json({});
			return new Response("{}", { status: 404 });
		},
	});
	return { server, seen, port: server.port };
}

describe("loopback model discovery transport", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-loopback-discovery-proxy-"));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("sends the setup probe and registry refresh bearers directly, never through an environment proxy", async () => {
		const target = modelsServer(["direct-model"]);
		const proxied: string[] = [];
		const proxy = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				proxied.push(`${request.url} ${request.headers.get("authorization") ?? "-"}`);
				return new Response("{}", { status: 502 });
			},
		});
		// `*.localhost` goes direct only when it resolves to loopback; otherwise it must fail closed.
		const localhostResolves = await dns
			.lookup("models.localhost", { all: true })
			.then(records => records.some(record => record.address === "127.0.0.1"))
			.catch(() => false);
		try {
			const proxyUrl = `http://127.0.0.1:${proxy.port}`;
			const env: Record<string, string> = {};
			for (const [name, value] of Object.entries(process.env)) {
				if (value !== undefined && !/^(https?|all|no)_proxy$/i.test(name)) env[name] = value;
			}
			// Bun's fetch sends loopback requests through these, as a project `.env` could declare.
			for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
				env[name] = proxyUrl;
				env[name.toLowerCase()] = proxyUrl;
			}
			env.NO_PROXY = "";
			env.no_proxy = "";
			env.GJC_CODING_AGENT_DIR = path.join(dir, "agent");
			const child = Bun.spawn(
				[
					process.execPath,
					path.join(import.meta.dir, "fixtures", "loopback-discovery-proxy-probe.ts"),
					path.join(dir, "scratch"),
					`http://127.0.0.1:${target.port}/v1`,
					`http://models.localhost:${target.port}/v1`,
				],
				{ env, stdout: "pipe", stderr: "pipe" },
			);
			const [output, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
			expect(JSON.parse(output)).toEqual({
				probed: ["direct-model"],
				refreshed: {
					"proxy-probe-custom": ["direct-model"],
					"llama.cpp": ["direct-model"],
					"proxy-probe-localhost": localhostResolves ? ["direct-model"] : [],
				},
			});
			// Each probe and refresh reached the target with its own bearer...
			const bearers = new Set(target.seen.filter(line => line.includes("/models")));
			expect(bearers).toEqual(
				new Set([
					"127.0.0.1 /v1/models Bearer sk-probe-bearer",
					"127.0.0.1 /v1/models Bearer sk-refresh-bearer",
					"127.0.0.1 /v1/models Bearer sk-llamacpp-bearer",
					...(localhostResolves ? ["models.localhost /v1/models Bearer sk-localhost-bearer"] : []),
				]),
			);
			expect(target.seen).toContain("127.0.0.1 /props Bearer sk-llamacpp-bearer");
			// ...and the proxy received nothing, the `*.localhost` provider included.
			expect(proxied).toEqual([]);
		} finally {
			target.server.stop(true);
			proxy.stop(true);
		}
	}, 60_000);
});
