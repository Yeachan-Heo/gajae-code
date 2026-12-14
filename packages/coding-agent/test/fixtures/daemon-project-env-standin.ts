/** Stand-in daemon for `daemon-project-env-probe.ts`: loads `.env` files as gjc does and reports the result. */
import "@gajae-code/utils/env";
import * as fs from "node:fs";

const [output, ...args] = process.argv.slice(2);
if (!output) throw new Error("usage: daemon-project-env-standin <output> <daemon arguments>");
const report = `${output}.${args.includes("discord-internal") ? "discord" : "telegram"}`;
const agentDir = args[args.indexOf("--agent-dir") + 1];
fs.writeFileSync(`${report}.tmp`, JSON.stringify({ agentDir, env: process.env }));
fs.renameSync(`${report}.tmp`, report);
