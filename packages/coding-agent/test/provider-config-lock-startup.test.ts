import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import { YAML } from "bun";
import { FILE_LOCK_CLOUD_SYNC_HINT, FileLockAcquireError } from "../src/config/file-lock";
import { ModelRegistry } from "../src/config/model-registry";
import { ModelSettingsLockedError } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const repoPackageDir = path.resolve(import.meta.dir, "..");
const fileLockModule = path.join(repoPackageDir, "src/config/file-lock.ts");
const cliEntry = path.join(repoPackageDir, "src/cli.ts");

let tempRoot: string | undefined;

afterEach(async () => {
	if (!tempRoot) return;
	closeModelCache(path.join(tempRoot, "agent", "models.db"));
	await fsPromises.rm(tempRoot, { recursive: true, force: true });
	tempRoot = undefined;
});

async function waitForLine(stream: ReadableStream<Uint8Array>, expected: string): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let output = "";
	const deadline = Date.now() + 10_000;
	while (!output.includes(expected)) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new Error(`Timed out waiting for ${expected}`);
		const chunk = await Promise.race([
			reader.read(),
			Bun.sleep(remaining).then(() => ({ done: true, value: undefined }) as const),
		]);
		if (chunk.done) throw new Error(`Stream ended before ${expected}: ${output}`);
		output += decoder.decode(chunk.value, { stream: true });
	}
	reader.releaseLock();
}

describe("saved-model restore lock failure classification", () => {
	test("keeps access-denial guidance instead of claiming an abandoned lock", () => {
		const error = new FileLockAcquireError(
			"/tmp/models.yml",
			"/tmp/models.yml.lock",
			2,
			"unknown",
			"acquire_timeout",
			undefined,
			undefined,
			"access_denied",
			false,
		);
		const mapped = ModelSettingsLockedError.fromFileLockError(error);

		expect(mapped.retryable).toBe(false);
		expect(mapped.message).toContain(FILE_LOCK_CLOUD_SYNC_HINT.trim());
		expect(mapped.message).toContain("access_denied");
		expect(mapped.message).not.toContain("didn't finish");
		expect(mapped.message).not.toContain("cleaned up");
	});

	test("reports ordinary live-writer contention as retryable", () => {
		const error = new FileLockAcquireError(
			"/tmp/models.yml",
			"/tmp/models.yml.lock",
			50,
			"peer",
			"acquire_timeout",
			undefined,
			undefined,
			undefined,
			true,
		);
		const mapped = ModelSettingsLockedError.fromFileLockError(error);

		expect(mapped.retryable).toBe(true);
		expect(mapped.message).toBe("Model settings are being saved; try again in a moment.");
	});
});

describe("saved-model restore during provider config lock contention", () => {
	test("gjc --continue -p reports a retryable startup error without crashing or recording a crash", async () => {
		tempRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "gjc-provider-lock-restore-"));
		const root = tempRoot;
		const home = path.join(root, "home");
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "project");
		await Promise.all([
			fsPromises.mkdir(home, { recursive: true }),
			fsPromises.mkdir(agentDir, { recursive: true }),
			fsPromises.mkdir(cwd, { recursive: true }),
		]);
		const modelsPath = path.join(agentDir, "models.yml");
		await fsPromises.writeFile(
			modelsPath,
			YAML.stringify({
				providers: {
					saved: {
						baseUrl: "https://saved.example.test/v1",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
					fallback: {
						baseUrl: "https://fallback.example.test/v1",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
				},
				profiles: {
					p: {
						display_name: "Fallback profile",
						required_providers: [],
						model_mapping: { default: "fallback/fallback-model" },
					},
				},
			}),
		);
		await fsPromises.writeFile(path.join(agentDir, "config.yml"), YAML.stringify({ modelProfile: { default: "p" } }));

		const authStorage = await AuthStorage.create(path.join(agentDir, "agent.db"));
		const registry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
		using _hosts = hookFetch(input => {
			const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
			return Response.json({
				data: [{ id: host === "saved.example.test" ? "other-model" : "fallback-model" }],
			});
		});
		try {
			await registry.refreshProvider("saved", "online", undefined);
			await registry.refreshProvider("fallback", "online", undefined);
		} finally {
			await registry.dispose();
			authStorage.close();
		}

		const sessionManager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		sessionManager.appendModelChange("saved/missing-model", "default");
		sessionManager.appendConfiguredModelChain({
			role: "default",
			entries: ["saved/missing-model"],
			origin: "model_selection",
			explicitHead: true,
		});
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		await sessionManager.close();

		const holder = Bun.spawn({
			cmd: [
				process.execPath,
				"-e",
				`import { withFileLock } from ${JSON.stringify(fileLockModule)};
					await withFileLock(${JSON.stringify(modelsPath)}, async () => {
						console.log("locked");
						await Bun.sleep(60000);
					});`,
			],
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			await waitForLine(holder.stdout, "locked");
			const env: Record<string, string> = {};
			for (const [key, value] of Object.entries(process.env)) {
				if (value === undefined) continue;
				if (
					key === "GJC_AGENT_DIR" ||
					key === "GJC_CODING_AGENT_DIR" ||
					key === "GJC_CONFIG_DIR" ||
					key === "GAJAEWAY_HOME" ||
					key === "GJC_SESSION_CWD" ||
					key === "GJC_SESSION_ID" ||
					key === "GJC_STATE_ROOT" ||
					key === "GJC_SDK_LIFECYCLE_REQUEST"
				)
					continue;
				env[key] = value;
			}
			env.HOME = home;
			env.GJC_CODING_AGENT_DIR = agentDir;
			const cli = Bun.spawn({
				cmd: [process.execPath, cliEntry, "--continue", "-p", "hi"],
				cwd,
				env,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stderr] = await Promise.all([
				cli.exited,
				new Response(cli.stderr).text(),
				new Response(cli.stdout).text(),
			]);
			expect(exitCode).toBe(1);
			expect(stderr).toContain("Model settings are being saved; try again in a moment.");
			expect(stderr).not.toContain("Uncaught Exception");
			expect(stderr).not.toContain("Unhandled Rejection");
			expect(fs.existsSync(path.join(agentDir, "gjc-crash.log"))).toBe(false);
			expect(fs.existsSync(path.join(agentDir, "gjc-crash-events.jsonl"))).toBe(false);
		} finally {
			holder.kill();
			await holder.exited;
		}
	}, 60_000);
});
