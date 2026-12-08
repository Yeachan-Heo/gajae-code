import { CString, dlopen, FFIType, type Pointer, ptr } from "bun:ffi";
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
 * The confined `search`/`find` walk worker: load the native walker, sandbox this
 * process to the session root, run the one request on stdin, and exit.
 */
export async function runConfineWalkWorker(): Promise<void> {
	try {
		const request = JSON.parse(await Bun.stdin.text()) as ConfineWalkRequest;
		// Everything the walk needs is loaded before the sandbox closes the filesystem.
		const natives = await import("@gajae-code/natives");
		enterSandbox(confineWalkProfile(request.root));
		const stream = (error: Error | null, match: ConfineWalkMatch | null | undefined) => {
			if (!error && match) write({ type: "match", match });
		};
		switch (request.op) {
			case "grep":
				write({
					type: "result",
					result: await natives.grep(request.options, request.stream ? stream : undefined),
				});
				break;
			case "glob":
				write({ type: "result", result: await natives.glob(request.options, stream) });
				break;
		}
	} catch (error) {
		write({ type: "error", message: error instanceof Error ? error.message : String(error) });
	} finally {
		await new Promise<void>(resolve => process.stdout.write("", () => resolve()));
		process.exit(0);
	}
}
