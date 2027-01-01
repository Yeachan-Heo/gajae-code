import { expect, it } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { inspect } from "../scripts/inspect-artifact-migration";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	bindArtifactInventoryCandidate,
	listManagedCandidates,
	MANAGED_TOMBSTONES_DIRECTORY,
	ManagedSessionScopeTestHooks,
	managedInternalDirectory,
	resolveManagedScope,
} from "../src/sdk/session-readonly/scope";
import {
	managedDirectoryAuthorityForScope,
	prepareManagedSessionScopeForWriteSync,
} from "../src/session/internal/managed-session-scope";
import { ManagedSessionStorageTestHooks } from "../src/session/internal/managed-session-storage";

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"reports only the unique owned session and never starts recovery or prints source content",
	async () => {
		const cwd = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "preflight-private-�-"));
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
			for (const marker of ["artifact-checkpoint", "artifact-work"]) {
				const checkpoint = path.join(payload, marker);
				await fs.symlink("absent-host-record", checkpoint);
				const fenced = await inspect();
				expect(fenced.exitCode).toBe(1);
				expect(fenced.text()).toBe("");
				expect(fenced.stderr.toString()).toBe(
					"Artifact preflight refused: session or artifact evidence could not be verified.\n",
				);
				expect(await fs.readlink(checkpoint)).toBe("absent-host-record");
				expect(await fs.readdir(recovery)).toEqual([]);
				await fs.unlink(checkpoint);
			}
			await fs.copyFile(transcript, path.join(scope.directoryPath, "other.jsonl"));
			const ambiguous = await inspect();
			expect(ambiguous.exitCode).toBe(1);
			expect(ambiguous.text()).toBe("");
			expect(ambiguous.stderr.toString()).not.toContain(cwd);
			await fs.unlink(path.join(scope.directoryPath, "other.jsonl"));

			for (const directory of [scope.directoryPath, payload]) {
				const receipt = path.join(directory, ".gjc-replace-receipt-pending-1-2-receipt-3-4.json");
				await Bun.write(receipt, "private receipt");
				await fs.chmod(receipt, 0o600);
				const blocked = await inspect();
				expect(blocked.exitCode).toBe(1);
				expect(blocked.text()).toBe("");
				expect(blocked.stderr.toString()).toBe(ambiguous.stderr.toString());
				expect(await Bun.file(receipt).text()).toBe("private receipt");
				expect(await fs.readdir(recovery)).toEqual([]);
				await fs.unlink(receipt);
			}

			if (process.platform === "linux") {
				// Invalid bytes must not disappear when their decoded spelling is
				// deduplicated against the known path for this workspace.
				const encoded = `--${cwd.slice(1).replaceAll("/", "-")}--`;
				const split = encoded.indexOf("�");
				const raw = Buffer.concat([
					Buffer.from(`${sessionsRoot}/${encoded.slice(0, split)}`),
					Buffer.from([0xff]),
					Buffer.from(encoded.slice(split + 1)),
				]);
				const file = Buffer.concat([raw, Buffer.from("/copy.jsonl")]);
				await fs.mkdir(raw, { mode: 0o700 });
				try {
					await fs.writeFile(file, `${header}\n`, { mode: 0o600 });
					const refused = await inspect();
					expect(refused.exitCode).toBe(1);
					expect(refused.text()).toBe("");
				} finally {
					await fs.unlink(file);
					await fs.rmdir(raw);
				}
			}

			// The ordinary picker may truncate legacy discovery. A diagnostic cannot
			// claim uniqueness when the matching legacy copy sorts past its cap.
			for (let index = 0; index < 256; index++) {
				await fs.mkdir(path.join(sessionsRoot, `-legacy-${index}`), { mode: 0o700 });
			}
			expect((await inspect()).exitCode).toBe(0);
			const last = path.join(sessionsRoot, "-legacy-z");
			await fs.mkdir(last, { mode: 0o700 });
			await fs.copyFile(transcript, path.join(last, "copy.jsonl"));
			const truncated = await inspect();
			expect(truncated.exitCode).toBe(1);
			expect(truncated.text()).toBe("");
			await fs.rmdir(path.join(sessionsRoot, "-legacy-0"));
			expect((await inspect()).exitCode).toBe(1);
			await fs.unlink(path.join(last, "copy.jsonl"));
			const retired = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
			await fs.mkdir(retired, { recursive: true, mode: 0o700 });
			await fs.writeFile(path.join(retired, "unparsed"), "unknown");
			expect((await inspect()).exitCode).toBe(1);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	},
	30000,
);

it.skipIf(process.platform !== "linux")(
	"preserves full Windows ReFS directory identity under platform hooks",
	async () => {
		const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "preflight-refs-"));
		const cwd = root;
		const agentDir = path.join(cwd, "agent");
		const sessionsRoot = path.join(agentDir, "sessions");
		const id = "inspect-refs";
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = fsSync.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\${path.basename(String(pathname))}`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
				fileId: stat.ino.toString(16).padStart(32, "0").slice(-32),
				fileSystem: "ReFS",
			};
		};
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		try {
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
			});
			await fs.writeFile(path.join(scope.directoryPath, "time_s.jsonl"), `${header}\n`, { mode: 0o600 });
			const payload = path.join(scope.directoryPath, "time_s");
			await fs.mkdir(payload, { recursive: true, mode: 0o700 });
			await fs.writeFile(path.join(payload, "3.bash.log"), "private output", { mode: 0o600 });
			const report = await inspect(agentDir, cwd, id);
			expect(report.artifacts).toMatchObject({ observedNextIdLowerBound: 4n });
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
			await fs.rm(root, { recursive: true, force: true });
		}
	},
);

it.skipIf(process.platform !== "linux")("refuses ENAMETOOLONG only in strict legacy discovery", async () => {
	const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "preflight-length-"));
	const cwd = path.join(root, "x".repeat(240), "workspace");
	const agentDir = path.join(root, "agent");
	const sessionsRoot = path.join(agentDir, "sessions");
	try {
		await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
		await fs.mkdir(sessionsRoot, { recursive: true, mode: 0o700 });
		const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved") throw new Error(resolved.code);
		const { scope } = resolved;
		const prepared = prepareManagedSessionScopeForWriteSync(scope);
		if (prepared.kind !== "resolved") throw new Error(prepared.code);
		managedDirectoryAuthorityForScope(scope)?.close();
		const id = "long-path";
		const header = { type: "session", version: CURRENT_SESSION_VERSION, id, cwd, timestamp: "2026-06-01" };
		await fs.writeFile(path.join(scope.directoryPath, "time_s.jsonl"), `${JSON.stringify(header)}\n`, {
			mode: 0o600,
		});
		// Use NAME_MAX to exercise the same filesystem error as an overlong
		// full pathname, without relying on a particular temporary root length.
		const listing = listManagedCandidates(scope);
		expect(listing.kind).toBe("complete");
		if (listing.kind === "complete") expect(listing.owned).toHaveLength(1);
		expect(() => bindArtifactInventoryCandidate(scope, id)).toThrow(/ENAMETOOLONG/);
		const result =
			await Bun.$`${process.execPath} ${path.join(import.meta.dir, "../scripts/inspect-artifact-migration.ts")} --offline ${agentDir} ${cwd} ${id}`
				.quiet()
				.nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.text()).toBe("");
		expect(result.stderr.toString()).not.toContain(cwd);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
