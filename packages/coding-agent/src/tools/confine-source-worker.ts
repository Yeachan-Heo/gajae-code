import * as path from "node:path";
import { pathIsWithin, resolveEquivalentPath } from "@gajae-code/utils";
import { isEmbeddedCompiledModule } from "@gajae-code/utils/env";

/**
 * A source-run worker is a Bun program started from source files beneath gjc's
 * source tree, and Bun evaluates those files and their imports before the worker
 * applies its sandbox. A confined session rooted where those files live could have
 * them replaced by the confined model, so the next search or shell operation would
 * execute workspace-controlled code on the host. The compiled binary carries its
 * workers in the executable and never loads them from the session root.
 */
export function confineSourceWorkerRefusal(root: string, compiled = isEmbeddedCompiledModule()): string | undefined {
	if (compiled) return undefined;
	const sourceDir = path.resolve(import.meta.dir, "..");
	const sourcePaths = [
		path.join(sourceDir, "tools", "confine-walk-worker-entry.ts"),
		path.join(sourceDir, "exec", "bash-shell-worker-entry.ts"),
		path.join(sourceDir, "exec", "bash-shell-supervisor-entry.ts"),
		path.join(sourceDir, "exec", "bash-shell-runtime-entry.ts"),
		sourceDir,
		path.resolve(sourceDir, "../../utils/src"),
		path.resolve(sourceDir, "../../natives"),
		...["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64", "win32-arm64"].map(target =>
			path.resolve(sourceDir, "../../natives-", target),
		),
	];
	const normalizedRoot = resolveEquivalentPath(root);
	for (const sourcePath of sourcePaths) {
		const normalizedSource = resolveEquivalentPath(sourcePath);
		if (!pathIsWithin(normalizedRoot, normalizedSource) && !pathIsWithin(normalizedSource, normalizedRoot)) continue;
		return `--confine refused: this source-run gjc starts its confined workers from ${normalizedSource}, which is available inside the writable session root ${root}; a confined model could replace worker code that Bun evaluates before the worker sandbox starts. Run the prebuilt gjc binary, which carries its workers in the executable, or omit --confine.`;
	}
	return undefined;
}
