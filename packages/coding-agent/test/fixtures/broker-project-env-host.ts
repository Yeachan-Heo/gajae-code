/** Stand-in session host for `broker-project-env-probe.ts`: reports its environment and fails its startup. */
// First: everything below may load `.env` files.
import { inherited } from "./broker-project-env-inherited";
import "@gajae-code/utils/env";
import * as fs from "node:fs/promises";
import { writeSessionLifecycleFailure } from "../../src/sdk/broker/lifecycle";

const output = process.argv[2];
if (!output) throw new Error("usage: broker-project-env-host <output>");
await fs.writeFile(output, JSON.stringify({ inherited, loaded: { ...process.env } }));
const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST ?? "");
await writeSessionLifecycleFailure(
	request.stateRoot,
	request.sessionId,
	request.effectMarker,
	{ phase: "startup", reason: "failed", message: "env probe done" },
	{
		endpointGeneration: null,
		fenced: false,
		runtimeRemoved: true,
		hostStopped: false,
		brokerRegistrationReleased: true,
	},
);
process.exit(1);
