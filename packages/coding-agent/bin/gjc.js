#!/usr/bin/env -S -u BUN_OPTIONS -u BUN_INSPECT_PRELOAD bun --config=/dev/null --no-env-file
import { runCli } from "@gajae-code/coding-agent/cli";

await runCli(process.argv.slice(2));
