import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createArtifactNamespace, openArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"offline artifact namespace interruption",
	() => {
		it("does not adopt an unpublished generation or reissue its owner after a crash", async () => {
			const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "artifact-incomplete-")));
			const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
			try {
				const child = Bun.spawnSync(
					[
						process.execPath,
						"--no-env-file",
						"-e",
						`
				import { createArtifactNamespace } from "./artifact-namespace";
				import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
				const dir = process.env.OWNER;
				const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
				owner.moveTreeAtomicNoReplaceAsync = () => process.kill(process.pid, "SIGKILL");
				await createArtifactNamespace(owner);
			`,
					],
					{
						cwd: path.join(import.meta.dir, "../src/session/internal"),
						env: { ...process.env, OWNER: dir },
						timeout: 8000,
					},
				);
				expect(child.signalCode).toBe("SIGKILL");
				const pending = (await fs.readdir(dir)).filter(name => name.startsWith(".issuing-artifacts-"));
				expect(pending).toHaveLength(1);
				const counter = Bun.file(path.join(dir, pending[0]!, "control/next-id"));
				const before = await counter.bytes();
				await expect(createArtifactNamespace(owner)).rejects.toThrow("destination_conflict");
				expect(await counter.bytes()).toEqual(before);
				expect(await fs.readdir(dir)).not.toContain("artifacts-v2");
			} finally {
				owner.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		}, 15000);

		it("leaves a committed range consumed when another process dies before publishing a body", async () => {
			const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "artifact-resume-")));
			const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
			try {
				const binding = await createArtifactNamespace(owner);
				const child = Bun.spawnSync(
					[
						process.execPath,
						"--no-env-file",
						"-e",
						`
				import { openArtifactNamespace } from "./artifact-namespace";
				import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
				const dir = process.env.OWNER;
				const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
				const binding = JSON.parse(process.env.BINDING,(key,value)=>key==="dev"||key==="ino"?BigInt(value):value);
				const store = openArtifactNamespace(owner,binding);
				if (store.reserve(7) !== 0) throw new Error("unexpected start");
				process.kill(process.pid, "SIGKILL");
			`,
					],
					{
						cwd: path.join(import.meta.dir, "../src/session/internal"),
						env: {
							...process.env,
							OWNER: dir,
							BINDING: JSON.stringify(binding, (_, v) => (typeof v === "bigint" ? String(v) : v)),
						},
						timeout: 8000,
					},
				);
				expect(child.signalCode).toBe("SIGKILL");
				const resumed = openArtifactNamespace(owner, binding);
				try {
					expect(resumed.reserve(1)).toBe(7);
				} finally {
					resumed.close();
				}
				await fs.rename(path.join(dir, "artifacts-v2"), path.join(dir, "displaced"));
				await expect(createArtifactNamespace(owner)).rejects.toThrow("destination_conflict");
				expect(await fs.readdir(dir)).not.toContain("artifacts-v2");
			} finally {
				owner.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		}, 15000);
	},
);
