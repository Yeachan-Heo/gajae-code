import { vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as pathUtils from "@gajae-code/coding-agent/tools/path-utils";

/**
 * Let a tool's confinement path checks pass, then swap `inside` for a symlink to
 * `outside` right after the `atCheck`-th check of `inside` (1-based), as a shell racing
 * the tool inside a confined session would. Later checks pass, as if the swap landed
 * after them. Restore with `vi.restoreAllMocks()`.
 */
export function swapAfterCheck(inside: string, outside: string, atCheck = 1): void {
	const real = pathUtils.assertRealpathInsideActiveWorkspace;
	let checks = 0;
	let swapped = false;
	vi.spyOn(pathUtils, "assertRealpathInsideActiveWorkspace").mockImplementation(async candidate => {
		if (swapped) return;
		await real(candidate);
		if (path.resolve(candidate) === inside && ++checks === atCheck) {
			swapped = true;
			await fs.rename(inside, `${inside}-old`);
			await fs.symlink(outside, inside);
		}
	});
}
