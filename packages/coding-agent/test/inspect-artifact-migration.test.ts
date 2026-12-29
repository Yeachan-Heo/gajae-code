import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import { resolveManagedScope } from "../src/sdk/session-readonly/scope";
import {
	managedDirectoryAuthorityForScope,
	prepareManagedSessionScopeForWriteSync,
} from "../src/session/internal/managed-session-scope";

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"reports only the unique owned session and never starts recovery or prints source content",
	async () => {
		const cwd = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "preflight-private-"));
		const agentDir = path.join(cwd, "agent");
		const sessionsRoot = path.join(agentDir, "sessions");
		const id = "inspect-me";
		const inspect = () =>
			Bun.$`${process.execPath} ${path.join(import.meta.dir, "../scripts/inspect-artifact-migration.ts")} --offline ${agentDir} ${cwd} ${id}`
				.quiet()
				.nothrow();
		try {
			const empty = await inspect();
			expect(empty.exitCode).toBe(1);
			expect(await fs.readdir(cwd)).toEqual([]);
			await fs.mkdir(sessionsRoot, { recursive: true, mode: 0o700 });
			const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
			if (resolved.kind !== "resolved") throw new Error(resolved.code);
			const { scope } = resolved;
			const prepared = prepareManagedSessionScopeForWriteSync(scope);
			if (prepared.kind !== "resolved") throw new Error(prepared.code);
			managedDirectoryAuthorityForScope(scope)?.close();
			const header = JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id,
				timestamp: "2026-06-01",
				cwd,
				title: "private artifact://99",
			});
			const transcript = path.join(scope.directoryPath, "time_s.jsonl");
			await fs.writeFile(transcript, `${header}\n`, { mode: 0o600 });
			const payload = path.join(scope.directoryPath, "time_s");
			const recovery = path.join(payload, ".gjc-recovery");
			await fs.mkdir(recovery, { recursive: true, mode: 0o700 });
			await fs.writeFile(path.join(payload, "3.bash.log"), "private output", { mode: 0o600 });
			const report = await inspect();
			expect(report.exitCode).toBe(0);
			expect(report.json()).toMatchObject({
				transcript: { highestMentionedId: 99 },
				artifacts: { observedNextIdLowerBound: "4" },
				allocation: "historical_bound_unproven",
			});
			expect(report.text()).not.toContain("private");
			expect(await fs.readdir(recovery)).toEqual([]);
			await fs.copyFile(transcript, path.join(scope.directoryPath, "other.jsonl"));
			const ambiguous = await inspect();
			expect(ambiguous.exitCode).toBe(1);
			expect(ambiguous.text()).toBe("");
			expect(ambiguous.stderr.toString()).not.toContain(cwd);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	},
	30000,
);
