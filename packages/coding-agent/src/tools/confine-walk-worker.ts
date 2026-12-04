import { dlopen, FFIType, ptr } from "bun:ffi";
import { confineWalkProfile } from "./confine-sandbox";
import type { ConfineWalkRequest, ConfineWalkResponse } from "./confine-walk-protocol";

/**
 * Apply `profile` to this process with `sandbox_init(3)`, the call `sandbox-exec -p`
 * makes. It cannot be undone; threads already running are covered too.
 */
function enterSandbox(profile: string): void {
	const lib = dlopen("/usr/lib/libsandbox.1.dylib", {
		sandbox_init: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
	});
	try {
		const errorOut = new BigUint64Array(1);
		const source = Buffer.from(`${profile}\0`, "utf8");
		if (lib.symbols.sandbox_init(ptr(source), 0n, ptr(errorOut)) !== 0) {
			throw new Error("sandbox_init rejected the confined walk profile");
		}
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
		const result =
			request.op === "grep"
				? await natives.grep(request.options)
				: await natives.glob(request.options, (error, match) => {
						if (!error && match) write({ type: "match", match });
					});
		write({ type: "result", result });
	} catch (error) {
		write({ type: "error", message: error instanceof Error ? error.message : String(error) });
	}
	await new Promise<void>(resolve => process.stdout.write("", () => resolve()));
	process.exit(0);
}
