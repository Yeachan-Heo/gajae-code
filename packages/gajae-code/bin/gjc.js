#!/usr/bin/env -S bun --config=/dev/null --no-env-file
import { runCli } from "@gajae-code/coding-agent/cli";

await runCli(process.argv.slice(2));
