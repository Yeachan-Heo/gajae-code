import { describe, expect, it } from "bun:test";
import { type PublicCommandErrorEnvelope, renderPublicCommandFailure } from "../src/cli/public-command-errors";
import { lifecyclePublicFailure } from "../src/sdk/cli/session-cli";
import { SdkClientError } from "../src/sdk/client/client";
import {
	type SessionLifecycleClient,
	type SessionLifecycleOperation,
	type SessionLifecycleResult,
	SessionLifecycleService,
} from "../src/sdk/lifecycle";

/**
 * #8207: an idle-fenced close of a dead endpoint is refused by the broker before anything is sent,
 * but the public envelope said `operation_failed` with an unknown outcome, so a caller could not
 * settle the close. The broker marks refusals that sent nothing with `closeDispatched: false`;
 * only those become definite. Every other `close_refused` stays unknown.
 */

const actor = { id: "operator-1", namespace: "telegram:account-1" } as const;

class FakeLifecycleClient implements SessionLifecycleClient {
	constructor(
		readonly response: unknown,
		readonly delivery: "response" | "thrown",
	) {}

	async global(_operation: SessionLifecycleOperation): Promise<unknown> {
		if (this.delivery === "response") return this.response;
		// The real broker client rejects with the whole broker error as `details` (`errorFrom`).
		const error = (this.response as { error: { code: string; message: string } }).error;
		throw new SdkClientError(error.code, error.message, error);
	}
}

async function closeEnvelope(
	details?: Record<string, unknown>,
	delivery: "response" | "thrown" = "response",
): Promise<PublicCommandErrorEnvelope> {
	const service = new SessionLifecycleService(
		new FakeLifecycleClient(
			{
				ok: false,
				error: {
					code: "close_refused",
					message: "Session endpoint could not accept an idle-fenced close.",
					...(details ? { details } : {}),
				},
			},
			delivery,
		),
	);
	const outcome = (await service.close({
		actor,
		capability: "session.close",
		requestKey: "close-request",
		target: { sessionId: "session-1", ifIdle: true },
	})) as SessionLifecycleResult;
	expect(outcome.ok).toBe(false);
	const rendered = await renderPublicCommandFailure(
		lifecyclePublicFailure(outcome as Extract<SessionLifecycleResult, { ok: false }>),
		{ command: ["sdk", "session", "raw", "global"], json: true },
	);
	return JSON.parse(rendered.stdout) as PublicCommandErrorEnvelope;
}

describe("close_refused effect proof", () => {
	it("publishes a refusal that sent nothing as definitely not applied", async () => {
		const envelope = await closeEnvelope({ closeDispatched: false });
		expect(envelope.error.outcomeCertainty).toBe("not-applied");
	});

	it("reads the marker from a refusal the broker client threw", async () => {
		expect((await closeEnvelope({ closeDispatched: false }, "thrown")).error.outcomeCertainty).toBe("not-applied");
		expect((await closeEnvelope({ closeDispatched: true }, "thrown")).error.outcomeCertainty).toBe("unknown");
	});

	it("keeps a refusal after the close was dispatched unknown", async () => {
		const envelope = await closeEnvelope({ closeDispatched: true });
		expect(envelope.error.code).toBe("operation_failed");
		expect(envelope.error.outcomeCertainty).toBe("unknown");
	});

	it("keeps an unmarked refusal unknown", async () => {
		const envelope = await closeEnvelope();
		expect(envelope.error.outcomeCertainty).toBe("unknown");
	});
});
