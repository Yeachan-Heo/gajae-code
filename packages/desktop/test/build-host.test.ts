import { expect, test } from "bun:test";
import * as path from "node:path";
import { releaseEntrypoints } from "../../coding-agent/scripts/compile-args";
import { buildHost } from "../scripts/build-host";

const root = path.resolve(import.meta.dir, "../../..");
const binaries = path.join(root, "packages/desktop/src-tauri/binaries");

test("remote packaging builds the Linux helper from entry.ts with baseline native embedding", async () => {
	const commands: { command: string[]; env?: NodeJS.ProcessEnv }[] = [];
	await buildHost(
		async (command, env) => {
			commands.push(env ? { command, env } : { command });
		},
		{ remote: true },
	);
	const embeds = commands.filter(
		entry => entry.command.includes("embed:native") && !entry.command.includes("--reset"),
	);
	expect(embeds).toHaveLength(2);
	expect(embeds[0]?.env).toMatchObject({
		TARGET_PLATFORM: "linux",
		TARGET_ARCH: "x64",
		EMBED_VARIANTS: "baseline",
	});
	expect(embeds[1]?.env).toBeUndefined();

	const builds = commands.filter(entry => entry.command[1] === "build");
	expect(builds).toHaveLength(3);
	const [remoteBuild] = builds;
	expect(remoteBuild?.command).toContain("bun-linux-x64-baseline");
	expect(remoteBuild?.command.at(-1)).toBe(path.join(binaries, "gjc-remote-linux-x64"));
	const firstEntrypoint = remoteBuild?.command.findIndex(arg => arg.startsWith("./packages/")) ?? -1;
	const outfile = remoteBuild?.command.indexOf("--outfile") ?? -1;
	expect(firstEntrypoint).toBeGreaterThan(0);
	expect(remoteBuild?.command.slice(firstEntrypoint, outfile)).toEqual([
		"./packages/desktop-host/src/entry.ts",
		...releaseEntrypoints.slice(1),
	]);
	expect(remoteBuild?.env).toBeUndefined();

	expect(commands.filter(entry => entry.command[0] === "codesign").map(entry => entry.command.at(-1))).toEqual([
		path.join(binaries, "gjc-desktop-host-aarch64-apple-darwin"),
		path.join(binaries, "gjc-aarch64-apple-darwin"),
	]);
});
