import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { registerTelegramFileSink } from "../src/sdk/bus/attachment-registry";
import type { ToolSession } from "../src/tools";
import { runWithWorkspaceConfine } from "../src/tools/path-utils";
import { TelegramSendTool } from "../src/tools/telegram-send";
import { WorkspaceConfinement } from "../src/tools/workspace-confine";

function makeSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionId: () => "S",
		settings: Settings.isolated(),
	} as unknown as ToolSession;
}

describe("telegram_send egress containment", () => {
	const created: string[] = [];
	const sinkCalls: Array<{ path: string; caption?: string; mime?: string }> = [];
	let disposeSink: (() => void) | undefined;

	afterEach(() => {
		disposeSink?.();
		disposeSink = undefined;
		sinkCalls.length = 0;
		for (const d of created.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	});

	function setup() {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "tg-egress-root-"));
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "tg-egress-out-"));
		created.push(root, outside);
		fs.writeFileSync(path.join(root, "inside.txt"), "hello");
		fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
		disposeSink = registerTelegramFileSink("S", async f => {
			sinkCalls.push({ ...f });
			return { ok: true };
		});
		return { root, outside, tool: new TelegramSendTool(makeSession(root)) };
	}

	it("sends a regular file inside the workspace", async () => {
		const { root, tool } = setup();
		const res = await tool.execute("c", { path: "inside.txt" });
		expect(res.isError).toBeFalsy();
		expect(sinkCalls).toHaveLength(1);
		expect(sinkCalls[0]?.path).toBe(fs.realpathSync(path.join(root, "inside.txt")));
	});

	it("preserves common image MIME types for Telegram uploads", async () => {
		const { root, tool } = setup();
		for (const [name, mime] of [
			["image.webp", "image/webp"],
			["image.png", "image/png"],
			["image.jpg", "image/jpeg"],
			["image.gif", "image/gif"],
			["image.svg", "image/svg+xml"],
			["image.avif", "image/avif"],
		] as const) {
			fs.writeFileSync(path.join(root, name), "image");
			const res = await tool.execute("c", { path: name });
			expect(res.isError).toBeFalsy();
			expect(sinkCalls.at(-1)).toMatchObject({ mime });
		}
	});

	it("rejects an absolute path outside the workspace", async () => {
		const { outside, tool } = setup();
		const res = await tool.execute("c", { path: path.join(outside, "secret.txt") });
		expect(res.isError).toBe(true);
		expect(res.details?.error ?? "").toContain("escapes the workspace root");
		expect(sinkCalls).toHaveLength(0);
	});

	it("rejects a `..` traversal that escapes the workspace", async () => {
		const { outside, tool } = setup();
		const res = await tool.execute("c", { path: path.join("..", path.basename(outside), "secret.txt") });
		expect(res.isError).toBe(true);
		expect(sinkCalls).toHaveLength(0);
	});

	it("rejects a symlink inside the workspace that escapes it", async () => {
		const { root, outside, tool } = setup();
		fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
		const res = await tool.execute("c", { path: "link.txt" });
		expect(res.isError).toBe(true);
		expect(sinkCalls).toHaveLength(0);
	});

	it("rejects a missing file", async () => {
		const { tool } = setup();
		const res = await tool.execute("c", { path: "nope.txt" });
		expect(res.isError).toBe(true);
		expect(sinkCalls).toHaveLength(0);
	});

	it("rejects oversized files before invoking the Telegram sink", async () => {
		const { root, tool } = setup();
		const bigPath = path.join(root, "too-large.bin");
		fs.writeFileSync(bigPath, "");
		fs.truncateSync(bigPath, 50 * 1024 * 1024 + 1);

		const res = await tool.execute("c", { path: "too-large.bin" });

		expect(res.isError).toBe(true);
		expect(res.details?.error ?? "").toContain("Telegram document limit");
		expect(sinkCalls).toHaveLength(0);
	});

	it("answers a confined session the same way for outside paths that exist and that do not", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tg-egress-root-")));
		const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tg-egress-out-")));
		created.push(root, outside);
		fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
		fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
		fs.symlinkSync(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
		disposeSink = registerTelegramFileSink("S", async f => {
			sinkCalls.push({ ...f });
			return { ok: true };
		});
		const tool = new TelegramSendTool(makeSession(root));
		const errors: string[] = [];
		for (const requested of [
			path.join(outside, "secret.txt"),
			path.join(outside, "missing.txt"),
			path.join("..", path.basename(outside), "secret.txt"),
			path.join("..", path.basename(outside), "missing.txt"),
			"link.txt",
			"dangling.txt",
		]) {
			const res = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
				tool.execute("c", { path: requested }),
			);
			expect(res.isError).toBe(true);
			errors.push(res.details?.error ?? "");
		}
		expect(new Set(errors)).toEqual(
			new Set(["path escapes the workspace root; only files inside the project can be sent"]),
		);
		expect(sinkCalls).toHaveLength(0);
	});

	it("hands a confined sink a pinned copy, not the workspace path a shell could swap", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tg-egress-root-")));
		const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tg-egress-out-")));
		created.push(root, outside);
		const inside = path.join(root, "inside.txt");
		const secret = path.join(outside, "secret.txt");
		fs.writeFileSync(inside, "hello");
		fs.writeFileSync(secret, "secret");
		const sent: string[] = [];
		disposeSink = registerTelegramFileSink("S", async f => {
			// The shell swaps the checked path just before the sink opens its argument by name.
			fs.renameSync(inside, `${inside}-old`);
			fs.symlinkSync(secret, inside);
			sent.push(fs.readFileSync(f.path, "utf8"));
			return { ok: true };
		});
		const tool = new TelegramSendTool(makeSession(root));
		const res = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
			tool.execute("c", { path: "inside.txt" }),
		);
		expect(res.isError).toBeFalsy();
		expect(fs.readlinkSync(inside)).toBe(secret);
		expect(sent).toEqual(["hello"]);
	});
});
