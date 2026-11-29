/**
 * Chat-based execution approval handler for ralplan and deep-interview.
 * Records execution approval when a user sends a direct chat message containing an approval phrase.
 */

import { isApprovalPhrase } from "./approval-phrases";
import {
	authoritativeConversationSnapshot,
	assertDeepInterviewCrystalCoversLiveTranscript,
} from "./deep-interview-runtime";
import {
	captureExecutionApprovalPresentation,
	executionApprovalLineage,
	recordDeepInterviewExecutionApproval,
	recordNonCrystalExecutionApproval,
	type ExecutionApprovalStage,
} from "./state-runtime";

/**
 * Check if a user message is an approval phrase and record approval if appropriate.
 * This is called when a user message arrives while an execution approval gate is pending.
 *
 * @param cwd The working directory (usually from session)
 * @param sessionId The session ID
 * @param messageText The text of the user message
 * @param messageId The ID/entry ID of the message in the transcript
 * @param transcriptHash The SHA256 hash of the transcript
 * @returns true if approval was recorded, false otherwise
 */
export async function recordChatApprovalIfPhrase(
	cwd: string,
	sessionId: string,
	messageText: string | undefined,
	messageId: string,
	transcriptHash: string,
): Promise<boolean> {
	if (!messageText || !isApprovalPhrase(messageText)) {
		return false;
	}

	// Try to record approval for both ralplan and deep-interview stages
	// The actual stage is determined by what's currently pending in the state
	for (const stage of ["ralplan", "deep-interview"] as const) {
		try {
			await recordChatApprovalForStage(cwd, sessionId, stage, messageId, transcriptHash);
			return true; // Successfully recorded
		} catch (error) {
			// If this stage doesn't have a pending approval, that's okay
			// Try the next stage
			if (error instanceof Error && error.message.includes("no pending approval")) {
				continue;
			}
			// For other errors, we still consider approval recorded if we got past
			// the detection phase - just log the error
			if (error instanceof Error) {
				console.error(`Failed to record chat approval for ${stage}: ${error.message}`);
			}
		}
	}

	return false;
}

/**
 * Record chat approval for a specific approval stage.
 * @internal
 */
async function recordChatApprovalForStage(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
	messageId: string,
	transcriptHash: string,
): Promise<void> {
	const lineage = await executionApprovalLineage(cwd, sessionId, stage);

	// For chat approval, we use the message ID as both the question ID and gate ID
	// This distinguishes it from ask-based approval
	const questionId = `chat-approval-${stage}-${messageId}`;
	const gateId = `chat-approval-${stage}-${messageId}`;

	const transcriptEvidence = await (stage === "deep-interview"
		? assertDeepInterviewCrystalCoversLiveTranscript(cwd, sessionId, false)
		: authoritativeConversationSnapshot(cwd, sessionId));

	const presentation = await captureExecutionApprovalPresentation(cwd, sessionId, stage);

	const recordApproval =
		lineage === "crystal" ? recordDeepInterviewExecutionApproval : recordNonCrystalExecutionApproval;

	await recordApproval({
		cwd,
		sessionId,
		questionId,
		gateId,
		toolCallId: messageId,
		target: "ultragoal",
		selectedOptions: ["Execute with ultragoal"],
		transcriptPath: transcriptEvidence.transcriptPath,
		transcriptSha256: transcriptEvidence.transcriptSha256,
		approvalStage: stage,
		presentation,
	});
}
