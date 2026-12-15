// Prints AGY and Devin control variables from both `$env` and `$credentialEnv` after
// `@gajae-code/utils`'s env module applies dotenv overlays from `process.cwd()`.
import { $credentialEnv, $env } from "../../src/env";

const KEYS = [
	"GJC_AGY_CLI_PATH",
	"GJC_AGY_MODE",
	"GJC_AGY_PERMISSION_MODE",
	"GJC_DEVIN_CLI_PATH",
	"GJC_DEVIN_PERMISSION_MODE",
] as const;

const envOut: Record<string, string | null> = {};
const credentialOut: Record<string, string | null> = {};

for (const key of KEYS) {
	envOut[key] = $env[key] ?? null;
	credentialOut[key] = $credentialEnv(key) ?? null;
}

console.log(JSON.stringify({ env: envOut, credential: credentialOut }));
