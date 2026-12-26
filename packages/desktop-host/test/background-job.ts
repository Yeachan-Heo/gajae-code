import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { MAIN_AGENT_ID } from "@gajae-code/coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@gajae-code/coding-agent/sdk";

/** A background job run by the conversation's own SDK session, until the test or a stop ends it. */
export function backgroundJob(h: { created: CreateAgentSessionResult[] }) {
	const result = h.created.at(-1);
	const manager = AsyncJobManager.instance();
	if (!result || !manager) throw new Error("The SDK session owns no background job manager");
	const finished = Promise.withResolvers<string>();
	let stopped = false;
	const id = manager.register(
		"bash",
		"background build",
		({ signal }) => {
			signal.addEventListener(
				"abort",
				() => {
					stopped = true;
					finished.resolve("stopped");
				},
				{ once: true },
			);
			return finished.promise;
		},
		// A monitor, so the activity controls can cancel it.
		{ ownerId: MAIN_AGENT_ID, metadata: { monitor: true } },
	);
	// The conversation's own job view lists it, so it runs in this conversation's manager.
	if (!result.jobObservation?.getSnapshot().jobs.some(job => job.id === id && job.status === "running"))
		throw new Error("The background job does not belong to the conversation");
	return {
		get stopped() {
			return stopped;
		},
		running: () => manager.getJob(id)?.status === "running",
		cancel: () => manager.cancel(id),
	};
}
