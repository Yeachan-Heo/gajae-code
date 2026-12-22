/**
 * `discovery/agents.ts`'s project SYSTEM.md loader reads candidates with
 * `capability/fs.ts`'s `readFile` directly, with no file-type pre-check: a model-
 * planted FIFO at `.agents/SYSTEM.md` must not block a session's prompt build.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadCapability } from "../../src/capability";
import { clearCache } from "../../src/capability/fs";
import { type SystemPrompt, systemPromptCapability } from "../../src/capability/system-prompt";
import "../../src/discovery";

let tempDir: string;
let project: string;

beforeEach(() => {
	clearCache();
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-project-system-prompt-fifo-"));
	project = path.join(tempDir, "project");
	fs.mkdirSync(project, { recursive: true });
});

afterEach(() => {
	clearCache();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")(
	"a FIFO planted at a project SYSTEM.md path does not block loading and yields no content",
	async () => {
		const agentsDir = path.join(project, ".agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		const fifoSystemPrompt = path.join(agentsDir, "SYSTEM.md");
		const created = Bun.spawnSync(["mkfifo", fifoSystemPrompt]);
		expect(created.exitCode).toBe(0);

		// Opening a FIFO for read blocks until a writer appears, so a hang here (rather
		// than resolving quickly with no content from the FIFO) means a prompt rebuild
		// leaked a blocked fs-pool thread for a candidate the model planted.
		const result = await Promise.race([
			loadCapability<SystemPrompt>(systemPromptCapability.id, { cwd: project, providers: ["agents"] }),
			Bun.sleep(2_000).then(() => {
				throw new Error("project SYSTEM.md discovery blocked on a planted FIFO");
			}),
		]);

		expect(result.items.some(item => item.level === "project")).toBe(false);
	},
);
