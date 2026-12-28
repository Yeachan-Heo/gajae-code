import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { terminalAssistantFailureCodes } from "../src/sdk/bus/index";
import { createKindAwareReconciliation } from "../src/sdk/bus/kind-aware-reconciliation";
import { createReconciliationStore } from "../src/sdk/bus/reconciliation-store";
import { createInvocationReconciliation } from "../src/sdk/host/session-runtime";
import { PromptDeadlineManager } from "../src/sdk/prompt-deadline-manager";
import {
	failedOutcomePrimaryCode,
	hasLocalRefusalEvidence,
	promptFailureCategory,
	promptFailureMessage,
	promptFailureRetryability,
	sanitizeDurablePromptFailure,
} from "../src/sdk/prompt-failure";
import {
	MODEL_UNAVAILABLE_CODE,
	MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
	markLocalModelRefusal,
} from "../src/setup/model-onboarding-guidance";

describe("terminal assistant reserved provider code", () => {
	const reserved = { stopReason: "error", errorCode: MODEL_UNAVAILABLE_CODE };

	test("HTTP 5xx remains transient without a separate transport classifier", () => {
		const codes = terminalAssistantFailureCodes({
			stopReason: "error",
			transportFailure: { providerCode: MODEL_UNAVAILABLE_CODE, status: 503 },
		});
		expect(codes).toEqual({
			localRefusal: false,
			modelFailureCode: "provider_rejected",
			providerCode: "provider_http_503",
		});
		expect(promptFailureRetryability(promptFailureCategory(codes.providerCode, "agent_failed"))).toBe("transient");
		for (const errorStatus of [500, 599]) {
			const codes = terminalAssistantFailureCodes({ ...reserved, errorStatus });
			expect(codes.providerCode).toBe(`provider_http_${errorStatus}`);
		}
	});

	test("a client error or malformed status does not imply a retry", () => {
		for (const errorStatus of [404, 499, 500.5, 600, "503", NaN, undefined]) {
			expect(terminalAssistantFailureCodes({ ...reserved, errorStatus }).providerCode).toBe("provider_rejected");
		}
	});

	test("explicit transport, local refusal and aborted assistants retain precedence", () => {
		const failure = { ...reserved, errorStatus: 502 };
		const transportFailure = { providerCode: "upstream_stream_interrupted" };
		const explicit = terminalAssistantFailureCodes({ ...failure, transportFailure });
		expect(explicit.providerCode).toBe(transportFailure.providerCode);
		expect(terminalAssistantFailureCodes({ ...failure, stopReason: "aborted" }).providerCode).toBeUndefined();
		markLocalModelRefusal(failure);
		expect(terminalAssistantFailureCodes(failure)).toEqual({
			localRefusal: true,
			modelFailureCode: MODEL_UNAVAILABLE_CODE,
			providerCode: MODEL_UNAVAILABLE_CODE,
		});
	});
});

const legacyProviderOutcome = {
	kind: "failed",
	code: "prompt_failed",
	message: promptFailureMessage("post_start", "unknown"),
	provenance: "agent_failed",
	phase: "post_start",
	category: "unknown",
	providerCode: MODEL_UNAVAILABLE_CODE,
} as const;

const localRefusalOutcome = {
	...legacyProviderOutcome,
	message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
	category: "agent_runtime",
} as const;

describe("prompt failure durable local refusal evidence", () => {
	test("a legacy bare primary model_unavailable is not local evidence", () => {
		const legacyError = { code: MODEL_UNAVAILABLE_CODE, message: "Prompt submission failed." };
		expect(hasLocalRefusalEvidence(legacyError)).toBe(false);
		expect(hasLocalRefusalEvidence(legacyProviderOutcome)).toBe(false);
		expect(failedOutcomePrimaryCode(legacyProviderOutcome)).toBe("prompt_failed");

		const sanitized = sanitizeDurablePromptFailure(legacyError);
		expect(sanitized).toEqual({ code: "provider_rejected", message: "Prompt submission failed." });
		expect(hasLocalRefusalEvidence(sanitized)).toBe(false);
	});

	test("explicit new local evidence restores the local refusal across hydration", () => {
		const localError = { code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE };
		expect(hasLocalRefusalEvidence(localError)).toBe(true);
		expect(hasLocalRefusalEvidence(localRefusalOutcome)).toBe(true);
		expect(failedOutcomePrimaryCode(localRefusalOutcome)).toBe(MODEL_UNAVAILABLE_CODE);

		const sanitized = sanitizeDurablePromptFailure(localError);
		expect(sanitized).toEqual({ code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE });
		expect(hasLocalRefusalEvidence(sanitized)).toBe(true);
	});

	test("restart settlement keeps a promoted legacy provider primary non-local", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-prompt-failure-legacy-"));
		try {
			const sessionFile = path.join(root, "s.jsonl");
			await fs.writeFile(sessionFile, "");
			const sessionId = "legacy-restart";
			const correlation = { commandId: "legacy-command", turnId: "legacy-turn" };
			const store = createReconciliationStore({ sessionFile, sessionId, now: () => 1_000 });
			await store.transact(() => [
				{
					kind: "prompt",
					commandId: correlation.commandId,
					turnId: correlation.turnId,
					clientRef: "legacy-promoted",
					acceptedAt: 1,
					startedAt: 1,
					status: "in_flight",
					error: { code: MODEL_UNAVAILABLE_CODE, message: "Prompt submission failed." },
				},
			]);

			const reopened = createKindAwareReconciliation({
				store: createReconciliationStore({ sessionFile, sessionId, now: () => 2_000 }),
				now: () => 2_000,
			});
			await reopened.hydrateFromStore();
			const result = reopened.lookupResult("prompt", { clientRef: "legacy-promoted" });
			expect(result).toMatchObject({
				status: "failed",
				error: { code: "provider_rejected", message: "Prompt submission failed." },
				outcome: {
					kind: "failed",
					category: "unknown",
					providerCode: MODEL_UNAVAILABLE_CODE,
					message: promptFailureMessage("post_start", "unknown"),
				},
			});
			expect(JSON.stringify(result)).not.toContain("Choose the model again");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("host hydration keeps a promoted legacy provider error non-local", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-prompt-failure-host-"));
		try {
			const sessionFile = path.join(root, "s.jsonl");
			await fs.writeFile(sessionFile, "");
			const sessionId = "host-legacy-restart";
			const correlation = { commandId: "host-legacy-command", turnId: "host-legacy-turn" };
			const store = createReconciliationStore({ sessionFile, sessionId, now: () => 1_000 });
			await store.transact(() => [
				{
					kind: "prompt",
					commandId: correlation.commandId,
					turnId: correlation.turnId,
					clientRef: "host-legacy-promoted",
					acceptedAt: 1,
					startedAt: 1,
					status: "failed",
					terminalAt: 2,
					receiptState: "missing",
					error: { code: MODEL_UNAVAILABLE_CODE, message: "Prompt submission failed." },
					outcome: legacyProviderOutcome,
				},
			]);

			const reopened = createInvocationReconciliation({
				store: createReconciliationStore({ sessionFile, sessionId, now: () => 2_000 }),
			});
			await reopened.hydrate();
			const result = reopened.lookupResult("prompt", { clientRef: "host-legacy-promoted" });
			expect(result).toMatchObject({
				status: "failed",
				error: { code: "provider_rejected", message: "Prompt submission failed." },
				outcome: {
					kind: "failed",
					category: "unknown",
					providerCode: MODEL_UNAVAILABLE_CODE,
					message: promptFailureMessage("post_start", "unknown"),
				},
			});
			expect(JSON.stringify(result)).not.toContain("Choose the model again");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("deadline recovery keeps a legacy promoted primary model_unavailable non-local", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-prompt-failure-deadline-"));
		let manager: PromptDeadlineManager | undefined;
		try {
			const sessionFile = path.join(root, "s.jsonl");
			await fs.writeFile(sessionFile, "");
			const sessionId = "deadline-legacy-restart";
			const correlation = { commandId: "deadline-legacy-command", turnId: "deadline-legacy-turn" };
			const store = createReconciliationStore({ sessionFile, sessionId, now: () => 1_000 });
			const reconciliation = createInvocationReconciliation({ store });
			await reconciliation.hydrate();
			await reconciliation.noteAccepted("prompt", correlation, "legacy-deadline");
			await reconciliation.noteTransition("prompt", correlation, { type: "agent_start" });
			await store.transact(records =>
				records.map(record =>
					record.commandId === correlation.commandId
						? ({
								...record,
								deadlineRecoveryPending: true,
								deadlineMaxAt: Date.now() + 200,
								pendingOutcome: legacyProviderOutcome,
								error: { code: MODEL_UNAVAILABLE_CODE, message: "Prompt submission failed." },
							} as typeof record)
						: record,
				),
			);

			const reopened = createInvocationReconciliation({
				store: createReconciliationStore({ sessionFile, sessionId, now: () => 2_000 }),
			});
			await reopened.hydrate();
			const [recovery] = reopened.listDeadlineRecoveryPendingPrompts();
			const pendingOutcome = recovery?.pendingOutcome;
			if (recovery === undefined || pendingOutcome?.kind !== "failed")
				throw new Error("Expected a recovered failed pending outcome.");

			manager = new PromptDeadlineManager({
				reconciliation: reopened,
				getLeaseMs: () => 20,
				getMaxMs: () => 60_000,
				onDeadlineTerminalization: async () => "settled" as const,
			});
			manager.recoverPending(recovery.correlation, recovery.acceptedAt, recovery.deadlineMaxAt);
			manager.noteTerminalTransition(
				recovery.correlation,
				{ code: failedOutcomePrimaryCode(pendingOutcome), message: pendingOutcome.message },
				{ outcome: pendingOutcome },
				true,
			);
			const budgetEndsAt = Date.now() + 10_000;
			while ((reopened.lookup("prompt", recovery.correlation) as { status: string }).status === "in_flight") {
				if (Date.now() > budgetEndsAt) throw new Error("Recovered deadline row never terminalized.");
				await Bun.sleep(10);
			}
			const result = reopened.lookupResult("prompt", { clientRef: "legacy-deadline" });
			expect(result).toMatchObject({
				status: "failed",
				error: { code: "provider_rejected" },
				outcome: {
					kind: "failed",
					category: "unknown",
					providerCode: MODEL_UNAVAILABLE_CODE,
					message: promptFailureMessage("post_start", "unknown"),
				},
			});
			expect(JSON.stringify(result)).not.toContain("Choose the model again");
		} finally {
			manager?.clearAll();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("restart settlement restores explicit new local refusal evidence", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-prompt-failure-local-"));
		try {
			const sessionFile = path.join(root, "s.jsonl");
			await fs.writeFile(sessionFile, "");
			const sessionId = "local-restart";
			const correlation = { commandId: "local-command", turnId: "local-turn" };
			const store = createReconciliationStore({ sessionFile, sessionId, now: () => 1_000 });
			await store.transact(() => [
				{
					kind: "prompt",
					commandId: correlation.commandId,
					turnId: correlation.turnId,
					clientRef: "local-refusal",
					acceptedAt: 1,
					startedAt: 1,
					status: "in_flight",
					error: { code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE },
				},
			]);

			const reopened = createKindAwareReconciliation({
				store: createReconciliationStore({ sessionFile, sessionId, now: () => 2_000 }),
				now: () => 2_000,
			});
			await reopened.hydrateFromStore();
			const result = reopened.lookupResult("prompt", { clientRef: "local-refusal" });
			expect(result).toMatchObject({
				status: "failed",
				error: { code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE },
				outcome: {
					kind: "failed",
					category: "agent_runtime",
					providerCode: MODEL_UNAVAILABLE_CODE,
					message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
				},
			});
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
