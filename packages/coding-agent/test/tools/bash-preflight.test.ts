import { expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { runBashPreflight } from "../../src/tools/bash-preflight";
import { ToolAbortError } from "../../src/tools/tool-errors";

const options = { cwd: process.cwd(), sessionRoot: process.cwd(), brushBash: true, env: { TARGET: "build" } };
const request = { command: "git status; ".repeat(1_000), options, overlay: {} };

it("uses the module-relative source worker even when PI_COMPILED is exported", async () => {
	const entry = path.resolve(import.meta.dir, "../../src/tools/bash-preflight.ts");
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
		import { runBashPreflight } from ${JSON.stringify(entry)};
		const result = await runBashPreflight({command: "echo ok", options: {cwd: process.cwd(), env: {}}, overlay: {}});
		if (result.block) process.exitCode = 1;
	`,
		],
		{ cwd: os.tmpdir(), env: { ...process.env, PI_COMPILED: "true" }, stderr: "pipe" },
	);
	expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
});

it("cancels an outstanding preflight without cancelling a sibling check", async () => {
	const controller = new AbortController();
	const pending = runBashPreflight(request, controller.signal);
	const sibling = runBashPreflight({ ...request, command: "bash -c 'echo ok'" });
	controller.abort();
	await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
	expect(await sibling).toEqual({ block: false, requiresFreshShell: true });
});

it("bounds the preflight wait before execution and accepts later checks", async () => {
	await expect(runBashPreflight(request, undefined, 1)).rejects.toThrow(/preflight timed out.*not run/i);
	expect(await runBashPreflight({ ...request, command: "echo ok" })).toEqual({
		block: false,
		requiresFreshShell: false,
	});
});

it("retains cancelled workers until close and releases exactly one slot per close", async () => {
	// Isolate the Worker double and registry from other tests and real workers still retiring.
	const entry = path.resolve(import.meta.dir, "../../src/tools/bash-preflight.ts");
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
		import assert from "node:assert/strict";
		import { runBashPreflight } from ${JSON.stringify(entry)};
		const workers = [];
		globalThis.Worker = class extends EventTarget {
			constructor() { super(); workers.push(this); }
			postMessage() {}
			unref() { this.unreferenced = true; }
			terminate() { this.terminated = true; }
		};
		const run = signal => runBashPreflight({command: "echo ok", options: {cwd: process.cwd(), env: {}}, overlay: {}}, signal, 500);
		const batch = new AbortController();
		const cancelled = Promise.all(Array.from({length: 32}, () => assert.rejects(run(batch.signal), {name: "ToolAbortError"})));
		batch.abort();
		await cancelled;
		assert.equal(workers.length, 32);
		assert.ok(workers.every(w => w.unreferenced && w.terminated));
		await assert.rejects(run(), /capacity reached/);
		workers[0].dispatchEvent(new Event("close"));
		const next = new AbortController();
		const accepted = assert.rejects(run(next.signal), {name: "ToolAbortError"});
		assert.equal(workers.length, 33);
		await assert.rejects(run(), /capacity reached/);
		next.abort();
		await accepted;
	`,
		],
		{ stderr: "pipe" },
	);
	expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
});

it("fails closed when a request cannot be sent to the worker", async () => {
	const overlay = new Proxy({ TARGET: "build" }, {});
	await expect(runBashPreflight({ ...request, overlay })).rejects.toThrow(/preflight failed.*not run/i);
});

it("speaks the Web Worker protocol in the preflight worker entrypoint", async () => {
	const entry = path.resolve(import.meta.dir, "../../src/tools/bash-rm-guard-worker.ts");
	const source = await Bun.file(entry).text();
	expect(source).not.toContain("node:worker_threads");
	const worker = new Worker(new URL("../../src/tools/bash-rm-guard-worker.ts", import.meta.url).href, {
		type: "module",
	});
	const { promise, resolve, reject } = Promise.withResolvers<{ result?: { block?: boolean } }>();
	const timer = setTimeout(() => reject(new Error("worker did not answer")), 5_000);
	worker.addEventListener("message", event => resolve((event as MessageEvent).data), { once: true });
	worker.addEventListener("error", event => reject(new Error(String((event as ErrorEvent).message))), { once: true });
	try {
		worker.postMessage({ command: "rm -rf /", options, overlay: {} });
		expect((await promise).result?.block).toBe(true);
	} finally {
		clearTimeout(timer);
		worker.terminate();
	}
});

it("checks the per-command overlay without changing the caller's environment", async () => {
	const result = await runBashPreflight({ command: 'rm -rf "$TARGET"', options, overlay: { TARGET: options.cwd } });
	expect(result.block).toBe(true);
	expect(options.env.TARGET).toBe("build");
});
