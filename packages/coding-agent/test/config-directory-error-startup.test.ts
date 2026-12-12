import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Args } from "../src/cli/args";
import { ConfigDirectoryError } from "../src/config/machine-identity";
import { Settings } from "../src/config/settings";
import { runRootCommand } from "../src/main";

function rootArgs(): Args {
	return {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		print: true,
		noSession: true,
		noSkills: true,
		noRules: true,
		noTools: true,
		noLsp: true,
	};
}

function eperm(): NodeJS.ErrnoException {
	return Object.assign(new Error("EPERM: operation not permitted, mkdir 'C:\\Users\\someone\\.gjc'"), {
		code: "EPERM",
		syscall: "mkdir",
	});
}

describe("startup with an unwritable config directory (#8074)", () => {
	const restore: Array<() => void> = [];
	afterEach(() => {
		for (const undo of restore.splice(0)) undo();
	});

	function captureStderr(): string[] {
		const chunks: string[] = [];
		const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		}) as typeof process.stderr.write);
		restore.push(() => spy.mockRestore());
		return chunks;
	}

	async function run(discoverError: unknown): Promise<{ stderr: string; sessionCreated: boolean }> {
		const stderr = captureStderr();
		let sessionCreated = false;
		await runRootCommand(rootArgs(), [], {
			createAgentSession: async () => {
				sessionCreated = true;
				throw new Error("createAgentSession should not run");
			},
			discoverAuthStorage: async () => {
				throw discoverError;
			},
			settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
			suppressProcessExit: true,
			initTheme: async () => {},
			readPipedInput: async () => undefined,
			runStartupCredentialAutoImportIfNeeded: async () => undefined,
			getChangelogForDisplay: async () => undefined,
			runPrintMode: async () => {},
		});
		return { stderr: stderr.join(""), sessionCreated };
	}

	test("prints the operator message instead of crashing", async () => {
		const error = new ConfigDirectoryError("C:\\Users\\someone\\.gjc\\agent", "EPERM", eperm());

		const { stderr, sessionCreated } = await run(error);

		expect(stderr).toContain(error.operatorMessage);
		expect(stderr).not.toContain("C:\\Users\\someone");
		expect(sessionCreated).toBe(false);
	});

	test("still rethrows errors that are not about the config directory", async () => {
		await expect(run(new Error("unrelated"))).rejects.toThrow("unrelated");
	});
});
