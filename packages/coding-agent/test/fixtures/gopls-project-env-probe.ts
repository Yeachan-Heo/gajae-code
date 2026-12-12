/**
 * Starts the `gopls` executable given as the first argument through GJC's LSP
 * client, the way the app does: `@gajae-code/utils/env` loads first and copies
 * the project `.env` into the process environment. The stand-in writes the
 * environment it received to the second argument. Prints it with the Go settings
 * a bash tool command sees.
 */
import "@gajae-code/utils/env";
import { Settings } from "../../src/config/settings";
import { executeBash } from "../../src/exec/bash-executor";
import { getOrCreateClient } from "../../src/lsp/client";

const [gopls, output] = process.argv.slice(2);
if (!gopls || !output) throw new Error("usage: gopls-project-env-probe <gopls> <output>");
const cwd = process.cwd();
const server = { command: "gopls", resolvedCommand: gopls, args: [output], fileTypes: [".go"], rootMarkers: [] };
// The stand-in speaks no protocol, so starting the client fails; only the
// environment the process received matters.
getOrCreateClient(server, cwd, 1_000).catch(() => {});
for (let i = 0; i < 100 && !(await Bun.file(output).exists()); i++) await Bun.sleep(50);
const bash = await executeBash('env | grep -E "^(GO|CGO_|CC=)"', {
	cwd,
	settings: await Settings.init({ inMemory: true, cwd }),
	oneShot: true,
});
console.log(JSON.stringify({ gopls: await Bun.file(output).text(), bash: bash.output }));
process.exit(0);
