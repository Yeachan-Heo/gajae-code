import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createArtifactNamespace, openArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

describe.skipIf(process.platform !== "linux")("offline artifact namespace interruption", () => {
	it("issues one generation when two processes reach the owner fence together", async () => {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "artifact-issuers-")));
		const launch = (index: number) =>
			Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`
			import * as fs from "node:fs";
			import {createArtifactNamespace, openArtifactNamespace} from "./artifact-namespace";
			import {ManagedSessionDescendantStore,managedDirectoryRoot} from "./managed-session-storage";
			const dir = process.env.OWNER;
			const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir),dir);
			const publish = owner.publishNoReplaceSync.bind(owner);
			owner.publishNoReplaceSync = (...args) => {
				fs.closeSync(fs.openSync(dir + "/ready-${index}", "wx", 0o600));
				const end = Date.now()+5000;
				while (!fs.existsSync(dir + "/ready-${1 - index}")) {
					if (Date.now()>end) throw new Error("peer not ready");
					Bun.sleepSync(5);
				}
				return publish(...args);
			};
			try {
				const binding = await createArtifactNamespace(owner);
				const live = openArtifactNamespace(owner,binding);
				process.stdout.write("issued:"+live.reserve(3));
				live.close();
			} catch(error) {
				if (error.message !== "destination_conflict") throw error;
				process.stdout.write("conflict");
			} finally {owner.close()}
		`,
				],
				{
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: { ...process.env, OWNER: dir },
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10000,
				},
			);
		const children = [launch(0), launch(1)];
		try {
			const results = await Promise.all(
				children.map(async child => {
					const [code, out, err] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					if (code !== 0) throw new Error(`child exit ${code}: ${err}`);
					return out;
				}),
			);
			expect(results.sort()).toEqual(["conflict", "issued:0"]);
		} finally {
			await Promise.all(children.map(child => child.exited));
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 15000);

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
});
