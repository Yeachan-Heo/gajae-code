import { createHmac } from "node:crypto";

/** Wire frame a notification adapter uses to attest provider provenance for one connection. */
export const PROVIDER_HUMAN_REPLY_ATTESTATION_TYPE = "provider_human_reply_attestation";

const PROVIDER_HUMAN_REPLY_PROOF_DOMAIN = "gjc-provider-human-reply-v1";

/**
 * Server-verifiable proof that a connection holds a configured notification
 * provider credential. The proof is bound to the exact session endpoint token
 * and the server-assigned connection id, so it cannot be replayed on another
 * connection.
 */
export function providerHumanReplyProof(credential: string, endpointToken: string, connectionId: string): string {
	return createHmac("sha256", credential)
		.update(PROVIDER_HUMAN_REPLY_PROOF_DOMAIN)
		.update("\0")
		.update(endpointToken)
		.update("\0")
		.update(connectionId)
		.digest("hex");
}
