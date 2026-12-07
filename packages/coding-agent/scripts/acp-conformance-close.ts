#!/usr/bin/env bun
/**
 * `bun acp-conformance-close.ts <agentDir>`: close what one ACP conformance agent left running in its
 * agent directory. The ACP child's session hosts are detached and outlive it, each with a stderr
 * drain, so the runner calls this for every agent directory after the suite: it closes the live
 * session hosts through that directory's SDK broker, stops the broker, and prints what it did.
 */
import { defaultDeps as deps } from "../../../scripts/restart-sdk-broker";
import { stopSdkBroker } from "../../../scripts/restart-sdk-broker-core";

export interface AgentDirClosure {
	readonly closed: readonly string[];
	readonly unclosed: readonly { readonly sessionId: string; readonly reason: string }[];
	readonly brokerStopped: boolean;
	readonly brokerError?: string;
}

function reason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function closeAgentDir(agentDir: string): Promise<AgentDirClosure> {
	const discovery = await deps.readDiscovery(agentDir, Number.POSITIVE_INFINITY);
	if (!discovery) return { closed: [], unclosed: [], brokerStopped: false };
	const closed: string[] = [];
	const unclosed: { sessionId: string; reason: string }[] = [];
	for (const sessionId of await deps.listSessionHosts(discovery)) {
		try {
			await deps.closeSession(discovery, sessionId);
			closed.push(sessionId);
		} catch (error) {
			unclosed.push({ sessionId, reason: reason(error) });
		}
	}
	try {
		await stopSdkBroker(agentDir, discovery, deps);
		return { closed, unclosed, brokerStopped: true };
	} catch (error) {
		return { closed, unclosed, brokerStopped: false, brokerError: reason(error) };
	}
}

if (import.meta.main) {
	const agentDir = process.argv[2];
	if (!agentDir) {
		process.stderr.write("Usage: acp-conformance-close.ts <agentDir>\n");
		process.exitCode = 2;
	} else process.stdout.write(`${JSON.stringify(await closeAgentDir(agentDir))}\n`);
}
