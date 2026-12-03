import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** A loopback OpenAI-compatible server recording each request's path and bearer. */
function modelsServer(ids: string[]) {
	const seen: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const url = new URL(request.url);
			seen.push(`${url.pathname} ${request.headers.get("authorization") ?? "-"}`);
			if (url.pathname.endsWith("/models"))
				return Response.json({ object: "list", data: ids.map(id => ({ id, object: "model" })) });
			return new Response("{}", { status: 404 });
		},
	});
	return { server, seen, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

describe("loopback model discovery transport", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-loopback-discovery-proxy-"));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("sends the setup probe and a registry refresh bearer directly, never through an environment proxy", async () => {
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
					target.baseUrl,
				],
				{ env, stdout: "pipe", stderr: "pipe" },
			);
			const [output, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
			expect(JSON.parse(output)).toEqual({ probed: ["direct-model"], refreshed: ["direct-model"] });
			// The probe and the registry refresh each reached the target with their bearer...
			expect(target.seen).toEqual(["/v1/models Bearer sk-probe-bearer", "/v1/models Bearer sk-refresh-bearer"]);
			// ...and the proxy received nothing.
			expect(proxied).toEqual([]);
		} finally {
			target.server.stop(true);
			proxy.stop(true);
		}
	}, 60_000);
});
