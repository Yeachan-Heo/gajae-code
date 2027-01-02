import * as fs from "node:fs/promises";
import * as path from "node:path";
import { signMacOSBinary } from "../../../scripts/macos-code-signing";
import { buildCompileArgs, releaseDefineFlags, releaseEntrypoints } from "../../coding-agent/scripts/compile-args";

const root = path.resolve(import.meta.dir, "../../..");
const binaries = path.resolve(import.meta.dir, "../src-tauri/binaries");
const hostEntrypoints = ["./packages/desktop-host/src/entry.ts", ...releaseEntrypoints.slice(1)];
const remoteBinary = path.join(binaries, "gjc-remote-linux-x64");
const remoteTarget = {
	compileTarget: "bun-linux-x64-baseline",
	// The remote binary is compiled as baseline x64, matching the release target.
	embedEnvironment: {
		TARGET_PLATFORM: "linux",
		TARGET_ARCH: "x64",
		EMBED_VARIANTS: "baseline",
	},
};

export interface BuildHostOptions {
	/** Also build the Linux x64 remote helper. Requires the Linux x64 baseline native addon. */
	remote?: boolean;
}

async function run(command: string[], env = Bun.env): Promise<void> {
	const child = Bun.spawn(command, { cwd: root, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
	const code = await child.exited;
	if (code !== 0) throw new Error(`${command[0]} failed with exit code ${code}`);
}
const outputs = [
	{
		name: "gjc-desktop-host",
		// The host serves its own internal shell-worker modes before host setup.
		entrypoints: hostEntrypoints,
	},
	// Workflow shell commands and task subprocesses need the real CLI, not a host
	// protocol process. Keep it app-local rather than installing into the user's PATH.
	{ name: "gjc", entrypoints: releaseEntrypoints },
];

async function compileBinary(
	runCommand: (command: string[], env?: NodeJS.ProcessEnv) => Promise<void>,
	options: { entrypoints: string[]; outfile: string; target: string; env?: NodeJS.ProcessEnv },
): Promise<void> {
	const args = buildCompileArgs({
		root: ".",
		entrypoints: options.entrypoints,
		outfile: options.outfile,
		target: options.target,
		// These binaries ship inside the packaged app; local development runs the
		// host from source through `tauri dev` instead of these compiled outputs.
		defines: releaseDefineFlags,
	});
	await runCommand([process.execPath, ...args.slice(1)], options.env);
}

// The runner seam exercises build/cleanup ordering without compiling binaries.
export async function buildHost(
	runCommand: (command: string[], env?: NodeJS.ProcessEnv) => Promise<void> = run,
	options: BuildHostOptions = {},
): Promise<void> {
	const errors: unknown[] = [];
	try {
		await runCommand([process.execPath, "--cwd=packages/stats", "scripts/generate-client-bundle.ts", "--generate"]);
		if (options.remote) {
			// embed:native inlines exactly one target's addon, so build the Linux helper
			// before the host embed replaces embedded-addon.js for macOS.
			await runCommand([process.execPath, "--cwd=packages/natives", "run", "embed:native"], {
				...Bun.env,
				...remoteTarget.embedEnvironment,
			});
			await compileBinary(runCommand, {
				entrypoints: hostEntrypoints,
				outfile: remoteBinary,
				target: remoteTarget.compileTarget,
			});
		}
		await runCommand([process.execPath, "--cwd=packages/natives", "run", "embed:native"]);
		for (const binary of outputs) {
			const output = path.join(binaries, `${binary.name}-aarch64-apple-darwin`);
			await compileBinary(runCommand, {
				entrypoints: binary.entrypoints,
				outfile: output,
				target: "bun-darwin-arm64",
				env: { ...Bun.env, BUN_NO_CODESIGN_MACHO_BINARY: "1" },
			});
			await signMacOSBinary(output, runCommand);
		}
	} catch (error) {
		errors.push(error);
	} finally {
		for (const command of [
			[process.execPath, "--cwd=packages/natives", "run", "embed:native", "--reset"],
			[process.execPath, "--cwd=packages/stats", "scripts/generate-client-bundle.ts", "--reset"],
		]) {
			try {
				await runCommand(command);
			} catch (error) {
				errors.push(error);
			}
		}
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) {
		throw new AggregateError(errors, "Desktop host build or embed cleanup failed", { cause: errors[0] });
	}
}

if (import.meta.main) {
	if (process.platform !== "darwin" || process.arch !== "arm64") {
		throw new Error("Desktop packaging currently supports native macOS arm64 builds only.");
	}
	await fs.mkdir(binaries, { recursive: true });
	await buildHost(run, { remote: process.argv.includes("--remote") });
}
