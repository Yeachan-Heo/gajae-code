export interface CompileArgOptions {
	root: string;
	entrypoints: string[];
	outfile: string;
	target?: string;
	defines?: string[];
	externals?: string[];
}

export const compileAutoloadDisableFlags = [
	"--no-compile-autoload-bunfig",
	"--no-compile-autoload-dotenv",
	"--no-compile-autoload-tsconfig",
	"--no-compile-autoload-package-json",
];

// `bun build --compile` inlines `process.env.NODE_ENV` as "development" when it is not
// defined, which made every shipped binary run development/test-only branches. Keep it
// a runtime read: `Bun.env` is not substituted, so the process environment decides.
const compiledDefineFlags = ['process.env.PI_COMPILED="true"', "process.env.NODE_ENV=Bun.env.NODE_ENV"];
export const releaseDefineFlags = [...compiledDefineFlags, 'process.env.GJC_BUILD_CHANNEL="release"'];
export const devDefineFlags = [...compiledDefineFlags, 'process.env.GJC_BUILD_CHANNEL="dev"'];

export const releaseEntrypoints = [
	"./packages/coding-agent/src/cli.ts",
	"./packages/stats/src/sync-worker.ts",
	"./packages/coding-agent/src/tools/browser/tab-worker-entry.ts",
	"./packages/coding-agent/src/tools/bash-rm-guard-worker.ts",
	"./packages/coding-agent/src/tools/artifact-grep-worker.ts",
	"./packages/coding-agent/src/session/internal/artifact-group-read-worker.ts",
	"./packages/coding-agent/src/session/internal/artifact-hosted-writer-worker.ts",
	"./packages/coding-agent/src/session/internal/accepted-artifact-search-worker.ts",
	"./packages/coding-agent/src/eval/js/worker-entry.ts",
	"./packages/coding-agent/src/config/atomic-yaml-patch-worker.ts",
	"./packages/coding-agent/src/sdk/broker/broker-exit-writer-worker.ts",
	"./packages/coding-agent/src/sdk/broker/publication-liveness-watchdog-worker.ts",
	"./packages/coding-agent/src/gjc-runtime/coordinator-sidecar-bootstrap-worker.ts",
	"./packages/natives/native/index.js",
	"./packages/coding-agent/src/sdk/bus/telegram-daemon-cli.ts",
	"./packages/coding-agent/src/sdk/bus/chat-daemon-cli.ts",
	// NOTE: models.json must NOT be listed here — `bun build --compile` does not
	// emit `.json` extra entrypoints into the bunfs. It is embedded via the
	// `with { type: "file" }` import in packages/ai/src/models.ts instead.
	// NOTE: handlebars must NOT be listed here either — the extra entrypoint
	// silently vanished from minified bundles and crashed v0.9.3–v0.9.6
	// releases at startup (#1939). It is bundled via the statically-traceable
	// `require("handlebars")` in packages/utils/src/prompt.ts instead.
];

export const devEntrypoints = [
	"./src/cli.ts",
	"../stats/src/sync-worker.ts",
	"./src/tools/browser/tab-worker-entry.ts",
	"./src/tools/bash-rm-guard-worker.ts",
	"./src/tools/artifact-grep-worker.ts",
	"./src/session/internal/artifact-group-read-worker.ts",
	"./src/session/internal/artifact-hosted-writer-worker.ts",
	"./src/session/internal/accepted-artifact-search-worker.ts",
	"./src/eval/js/worker-entry.ts",
	"./src/config/atomic-yaml-patch-worker.ts",
	"./src/sdk/broker/broker-exit-writer-worker.ts",
	"./src/sdk/broker/publication-liveness-watchdog-worker.ts",
	"./src/gjc-runtime/coordinator-sidecar-bootstrap-worker.ts",
	// W5b: natives has no static importer anymore (global native gate), so the
	// dev bundle must list it as an extra entrypoint like the release build or
	// runtime import("@gajae-code/natives") fails inside the compiled bunfs.
	"../natives/native/index.js",
	"./src/sdk/bus/telegram-daemon-cli.ts",
	"./src/sdk/bus/chat-daemon-cli.ts",
];

export function buildReleaseCompileArgs(target: string, outfile: string): string[] {
	return buildCompileArgs({
		root: ".",
		entrypoints: releaseEntrypoints,
		outfile,
		target,
		defines: releaseDefineFlags,
	});
}

export function buildDevCompileArgs(outfile = "dist/gjc"): string[] {
	return buildCompileArgs({
		root: "../..",
		entrypoints: devEntrypoints,
		outfile,
		defines: devDefineFlags,
	});
}

export function buildCompileArgs(options: CompileArgOptions): string[] {
	const args = [
		"bun",
		"build",
		"--compile",
		// Minify shrinks the bundled JS the compiled binary must parse at
		// startup (302MB → ~114MB --help RSS measured on darwin-arm64).
		// --keep-names below preserves identifiers for error reports.
		// SAFE with handlebars since #1939: the module is bundled via a
		// statically-traceable require in packages/utils/src/prompt.ts, not a
		// bunfs extra entrypoint (which --minify silently dropped, crashing
		// v0.9.3–v0.9.6 releases at startup).
		"--minify",
		// Splitting keeps `await import()` boundaries as separate bunfs chunks, so
		// `--version`/`--help` and the self-spawned helper processes stop parsing
		// the whole app at startup (#5940). Do not add `--bytecode`: it needs
		// `--format=esm` with splitting and crashed agent turns in Bun 1.4.0.
		"--splitting",
		...compileAutoloadDisableFlags,
		"--keep-names",
	];

	for (const define of options.defines ?? []) {
		args.push("--define", define);
	}

	args.push("--root", options.root);

	for (const external of options.externals ?? []) {
		args.push("--external", external);
	}

	if (options.target) {
		args.push("--target", options.target);
	}

	args.push(...options.entrypoints, "--outfile", options.outfile);
	return args;
}
