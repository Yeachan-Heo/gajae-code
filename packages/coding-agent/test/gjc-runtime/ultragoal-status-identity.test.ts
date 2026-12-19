import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { activeEntryPath, modeStatePath } from "../../src/gjc-runtime/session-layout";
import { modeStateDigest, runNativeStateCommand } from "../../src/gjc-runtime/state-runtime";
import { runNativeUltragoalCommand } from "../../src/gjc-runtime/ultragoal-runtime";
import { syncSkillActiveState } from "../../src/skill-state/active-state";

it.each([
	"same stamp",
	"new stamp",
	"missing",
])("no-op status repairs only missing projections (%s)", async scenario => {
	const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "goal-identity-")));
	const sessionId = "status-identity";
	const previous = process.env.GJC_SESSION_ID;
	process.env.GJC_SESSION_ID = sessionId;
	try {
		const created = await runNativeUltragoalCommand(["create-goals", "--brief", "Original export"], cwd);
		expect(created.status, created.stderr).toBe(0);
		const file = activeEntryPath(cwd, sessionId, "ultragoal");
		const original = JSON.parse(await fs.readFile(file, "utf8"));
		if (scenario === "missing") await fs.unlink(file);
		else
			await syncSkillActiveState({
				cwd,
				sessionId,
				skill: "ultragoal",
				active: true,
				phase: "goal-planning",
				nowIso: scenario === "same stamp" ? original.activated_at : "2099-01-01T00:00:00.000Z",
			});
		const replacement = scenario === "missing" ? undefined : await fs.readFile(file, "utf8");
		for (let i = 0; i < 2; i++) {
			const status = await runNativeUltragoalCommand(["status", "--json"], cwd);
			expect(status.status, status.stderr).toBe(0);
			const actual = await fs.readFile(file, "utf8");
			if (replacement) expect(actual).toBe(replacement);
			else expect(JSON.parse(actual).receipt.mutation_id).toBe(original.receipt.mutation_id);
		}
		const mode = modeStatePath(cwd, sessionId, "ultragoal");
		const digest = await modeStateDigest(mode);
		if (scenario === "missing") await fs.unlink(file);
		let published = false;
		const result = await runNativeStateCommand(
			["clear", "--mode", "ultragoal", "--session-id", sessionId, "--expect-state-sha256", digest],
			cwd,
			{
				ultragoalClear: {
					capturedStateSha256: digest,
					capturedProjectionSha256: null,
					projectionSha256: null,
					retire: {
						planSha256: "a".repeat(64),
						publish: async entry => {
							if (entry !== null) throw new Error("Expected no active entry");
							published = true;
							return true;
						},
					},
				},
			},
		);
		expect(result.status, result.stderr).toBe(replacement ? 3 : 0);
		expect(published).toBe(!replacement);
		if (replacement) expect(await fs.readFile(file, "utf8")).toBe(replacement);
		else expect(JSON.parse(await fs.readFile(mode, "utf8")).active).toBe(false);
	} finally {
		if (previous === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = previous;
		await fs.rm(cwd, { recursive: true, force: true });
	}
});
