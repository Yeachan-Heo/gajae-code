import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createHerdrHistoryScroller } from "../src/utils/herdr-pane";

const paneId = "wT:p1";

function response(id: string, pane_id = paneId): string {
	const scroll = { offset_from_bottom: 12, max_offset_from_bottom: 12 };
	return `${JSON.stringify({ id, result: { type: "pane_info", pane: { pane_id, scroll } } })}\n`;
}

describe.skipIf(process.platform === "win32")("Herdr native history", () => {
	let directory: string;
	let socketPath: string;
	let env: NodeJS.ProcessEnv;
	let server: net.Server;
	let requests: unknown[];
	let reply: (socket: net.Socket, id: string) => void;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-scroll-"));
		socketPath = path.join(directory, "pane.sock");
		env = {
			HERDR_ENV: "1",
			HERDR_PANE_ID: paneId,
			HERDR_BIN_PATH: "/usr/bin/herdr",
			HERDR_SOCKET_PATH: socketPath,
		} as NodeJS.ProcessEnv;
		requests = [];
		reply = socket => socket.end();
		server = net.createServer(socket => {
			let input = "";
			socket.on("data", chunk => {
				input += chunk.toString();
				if (!input.includes("\n")) return;
				const request = JSON.parse(input) as { id: string };
				requests.push(request);
				reply(socket, request.id);
			});
		});
		const ready = Promise.withResolvers<void>();
		server.once("error", ready.reject);
		server.listen(socketPath, ready.resolve);
		await ready.promise;
	});

	afterEach(async () => {
		if (server.listening) {
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
		}
		await fs.rm(directory, { recursive: true, force: true });
	});

	it("sends one absolute request to the current pane and accepts a clamped reply without waiting for EOF", async () => {
		reply = (socket, id) => {
			const line = response(id);
			socket.write(line.slice(0, 10));
			socket.write(line.slice(10));
		};
		const scroll = createHerdrHistoryScroller({ env });
		expect(await scroll?.(40)).toBe(12);
		expect(requests).toEqual([
			{ id: expect.any(String), method: "pane.scroll", params: { pane_id: paneId, offset_from_bottom: 40 } },
		]);
	});

	it("reports an uncertain result on EOF, mismatched replies, malformed data and excessive frames", async () => {
		const scroll = createHerdrHistoryScroller({ env });
		expect(await scroll?.(0)).toBeUndefined();
		reply = socket => socket.end(response("wrong-id"));
		expect(await scroll?.(1)).toBeUndefined();
		reply = (socket, id) => socket.end(response(id, "wT:p2"));
		expect(await scroll?.(2)).toBeUndefined();
		reply = socket => socket.end("invalid\n");
		expect(await scroll?.(3)).toBeUndefined();
		reply = (socket, id) => socket.end(" ".repeat(65536) + response(id));
		expect(await scroll?.(4)).toBeUndefined();
		expect(requests).toHaveLength(5);
	});

	it("closes a stalled request", async () => {
		reply = socket => socket.write("{");
		expect(await createHerdrHistoryScroller({ env })?.(0)).toBeUndefined();
		expect(requests).toHaveLength(1);
	});

	it("does not connect for invalid offsets or after the socket directory becomes unsafe", async () => {
		const scroll = createHerdrHistoryScroller({ env });
		for (const offset of [-1, 1.5, Number.NaN, Infinity]) expect(await scroll?.(offset)).toBe("unsent");
		await fs.chmod(directory, 0o770);
		expect(createHerdrHistoryScroller({ env })).toBeUndefined();
		expect(await scroll?.(9)).toBe("unsent");
		expect(await scroll?.(0)).toBe("unsent");
		expect(requests).toHaveLength(0);
	});

	it("reports an unsent page when a stale socket refuses the connection", async () => {
		const stale = path.join(directory, "stale.sock");
		// Move the socket before close so the server cannot unlink its inode.
		await fs.rename(socketPath, stale);
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
		const scroll = createHerdrHistoryScroller({ env: { ...env, HERDR_SOCKET_PATH: stale } });
		expect(await scroll?.(9)).toBe("unsent");
		expect(requests).toHaveLength(0);
	});

	it("reports an unsent page when the socket disappears after initialization", async () => {
		const scroll = createHerdrHistoryScroller({ env });
		await fs.unlink(socketPath);
		expect(await scroll?.(9)).toBe("unsent");
		expect(requests).toHaveLength(0);
	});

	it("reports an unsent page when connecting to a stale socket fails", async () => {
		const staleSocket = path.join(directory, "stale.sock");
		const child = Bun.spawnSync([
			process.execPath,
			"-e",
			'import * as net from "node:net"; const server = net.createServer(); server.listen(process.argv[1], () => process.exit(0));',
			staleSocket,
		]);
		expect(child.exitCode).toBe(0);
		expect((await fs.lstat(staleSocket)).isSocket()).toBe(true);
		const scroll = createHerdrHistoryScroller({ env: { ...env, HERDR_SOCKET_PATH: staleSocket } });
		expect(await scroll?.(9)).toBe("unsent");
		expect(requests).toHaveLength(0);
	});

	it("requires a Herdr host, a direct socket and permission to claim the pane", async () => {
		const link = path.join(directory, "alias");
		await fs.symlink(socketPath, link);
		for (const target of [undefined, "pane.sock", link, directory]) {
			expect(createHerdrHistoryScroller({ env: { ...env, HERDR_SOCKET_PATH: target } })).toBeUndefined();
		}
		delete env.HERDR_ENV;
		expect(createHerdrHistoryScroller({ env })).toBeUndefined();
		env.HERDR_ENV = "1";
		env.GJC_HERDR_PANE_OWNER = JSON.stringify({
			version: 1,
			paneId,
			pid: 100,
			incarnation: "parent",
			token: "parent-owner-token",
		});
		expect(createHerdrHistoryScroller({ env, pid: 101, processIncarnation: () => "parent" })).toBeUndefined();
	});
});
