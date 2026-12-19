import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { activeEntryPath, modeStatePath } from "../../src/gjc-runtime/session-layout";
import {
	ABSENT_MODE_STATE_DIGEST,
	modeStateDigest,
	runNativeStateCommand,
	STATE_CLEAR_PRECONDITION_FAILED_STATUS,
} from "../../src/gjc-runtime/state-runtime";

async function snapshotTree(root: string): Promise<Record<string, string | null>> {
	const snapshot: Record<string, string | null> = {};
	for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		snapshot[path.relative(root, file)] = entry.isFile() ? await Bun.file(file).text() : null;
	}
	return snapshot;
}

it("rejects invalid clear guard syntax without changing a live Ralplan run", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-clear-argv-"));
	try {
		const sessionId = "clear-argv";
		const selectors = ["--mode", "ralplan", "--session-id", sessionId];
		const root = path.join(cwd, ".gjc");
		const modePath = modeStatePath(cwd, sessionId, "ralplan");
		const entryPath = activeEntryPath(cwd, sessionId, "ralplan");
		const opened = await runNativeStateCommand(
			["write", ...selectors, "--input", '{"active":true,"current_phase":"planner"}'],
			cwd,
		);
		expect(opened.status, opened.stderr).toBe(0);
		const { activated_at: activatedAt } = (await Bun.file(entryPath).json()) as { activated_at: string };
		const digest = await modeStateDigest(modePath);
		const before = await snapshotTree(root);

		const cli = path.join(import.meta.dir, "../../src/cli.ts");
		for (const [suffix, diagnostic] of [
			[["--expect-state-sha256=absent"], "--expect-state-sha256 requires a separate, non-empty value"],
			[["--force", "--expect-activated-at", activatedAt], "--expect-activated-at requires --expect-state-sha256"],
		] as const) {
			const child = Bun.spawn([process.execPath, "--no-env-file", cli, "state", "clear", ...selectors, ...suffix], {
				cwd,
				env: { HOME: cwd, USERPROFILE: cwd, GJC_CODING_AGENT_DIR: path.join(cwd, "agent") },
				stdout: "ignore",
				stderr: "pipe",
			});
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(exitCode, stderr).toBe(2);
			expect(stderr).toContain(diagnostic);
			expect(await snapshotTree(root)).toEqual(before);
		}

		for (const [flag, current, stale] of [
			["--expect-activated-at", activatedAt, "1970-01-01T00:00:00.000Z"],
			["--expect-state-sha256", digest, ABSENT_MODE_STATE_DIGEST],
		] as const) {
			const invalid = `${flag} requires a separate, non-empty value`;
			const duplicate = `${flag} may only be specified once`;
			for (const [suffix, diagnostic] of [
				[[`${flag}=${current}`], invalid],
				[[flag], invalid],
				[[flag, " \t"], invalid],
				[[flag, "--json"], invalid],
				[[flag, "-x"], invalid],
				[[flag, current, flag, stale], duplicate],
				[[flag, current, `${flag}=${stale}`], duplicate],
			] as const) {
				const rejected = await runNativeStateCommand(["clear", ...selectors, ...suffix], cwd);
				expect(rejected.status, `${JSON.stringify(suffix)}: ${rejected.stderr}`).toBe(2);
				expect(rejected.stderr).toContain(diagnostic);
				expect(await snapshotTree(root)).toEqual(before);
			}
			for (const misplaced of [[flag, current], [`${flag}=${current}`]]) {
				const rejected = await runNativeStateCommand(
					["write", ...selectors, "--input", '{"state":{"marker":"unwanted write"}}', ...misplaced],
					cwd,
				);
				expect(rejected.status, rejected.stderr).toBe(2);
				expect(rejected.stderr).toContain(`${flag} applies only to gjc state clear`);
				expect(await snapshotTree(root)).toEqual(before);
			}
			const guards =
				flag === "--expect-activated-at" ? [flag, stale, "--expect-state-sha256", digest] : [flag, stale];
			const changed = await runNativeStateCommand(["clear", ...selectors, ...guards], cwd);
			expect(changed.status, changed.stderr).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await snapshotTree(root)).toEqual(before);
		}

		const cleared = await runNativeStateCommand(
			["clear", ...selectors, "--expect-activated-at", activatedAt, "--expect-state-sha256", digest],
			cwd,
		);
		expect(cleared.status, cleared.stderr).toBe(0);
		expect(await Bun.file(modePath).json()).toMatchObject({ active: false, current_phase: "complete" });
		expect(await Bun.file(entryPath).exists()).toBe(false);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});
