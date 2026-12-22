import { CString, dlopen, FFIType, type Pointer, ptr } from "bun:ffi";
import * as fs from "node:fs";
import { buildDirectoryTree } from "../workspace-tree";
import { confineWalkProfile } from "./confine-sandbox";
import type { ConfineWalkMatch, ConfineWalkRequest, ConfineWalkResponse } from "./confine-walk-protocol";

/**
 * Apply `profile` to this process with `sandbox_init(3)`, the call `sandbox-exec -p`
 * makes. It cannot be undone; threads already running are covered too. A rejected
 * profile reports the reason `sandbox_init` gives.
 */
function enterSandbox(profile: string): void {
	const lib = dlopen("/usr/lib/libsandbox.1.dylib", {
		sandbox_init: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
		sandbox_free_error: { args: [FFIType.ptr], returns: FFIType.void },
	});
	try {
		const errorOut = new BigUint64Array(1);
		const source = Buffer.from(`${profile}\0`, "utf8");
		if (lib.symbols.sandbox_init(ptr(source), 0n, ptr(errorOut)) === 0) return;
		const errorPointer = Number(errorOut[0]) as Pointer;
		let reason = "no reason given";
		if (errorPointer) {
			reason = new CString(errorPointer).toString();
			lib.symbols.sandbox_free_error(errorPointer);
		}
		throw new Error(`sandbox_init rejected the confined walk profile: ${reason}`);
	} finally {
		lib.close();
	}
}

function write(response: ConfineWalkResponse): void {
	process.stdout.write(`${JSON.stringify(response)}\n`);
}

/**
 * The confined walk worker (`search`, `find`, `ast_grep`, `ast_edit`): load the native
 * walker, sandbox this process to the session root, run the one request on stdin, and
 * exit. Only an `ast_edit` apply may write, and only beneath the root.
 */
export async function runConfineWalkWorker(): Promise<void> {
	try {
		const request = JSON.parse(await Bun.stdin.text()) as ConfineWalkRequest;
		// Everything the walk needs is loaded before the sandbox closes the filesystem.
		const natives = await import("@gajae-code/natives");
		const writable = request.op === "astEdit" && request.options.dryRun === false;
		enterSandbox(confineWalkProfile(request.root, writable));
		// The profile names the root the session pinned; walk only if that path is still
		// the pinned directory itself.
		const root = fs.lstatSync(request.root, { bigint: true });
		if (!root.isDirectory() || `${root.dev}:${root.ino}` !== request.rootId) {
			throw new Error(
				`The confined session root (${request.root}) was moved or replaced after the session started.`,
			);
		}
		const stream = (error: Error | null, match: ConfineWalkMatch | null | undefined) => {
			if (!error && match) write({ type: "match", match });
		};
		switch (request.op) {
			case "directory":
				write({ type: "result", result: await buildDirectoryTree(request.directory, request.options) });
				break;
			case "grep":
				write({
					type: "result",
					result: await natives.grep(
						{ ...request.options, rejectHardLinks: true },
						request.stream ? stream : undefined,
					),
				});
				break;
			case "glob":
				write({
					type: "result",
					result: await natives.glob({ ...request.options, rejectHardLinks: true }, stream),
				});
				break;
			case "astGrep":
				write({
					type: "result",
					result: await natives.astGrep({ ...request.options, rejectHardLinks: true }),
				});
				break;
			case "astEdit":
				write({
					type: "result",
					result: await natives.astEdit({ ...request.options, rejectHardLinks: true }),
				});
				break;
		}
	} catch (error) {
		write({ type: "error", message: error instanceof Error ? error.message : String(error) });
	} finally {
		await new Promise<void>(resolve => process.stdout.write("", () => resolve()));
		process.exit(0);
	}
}
