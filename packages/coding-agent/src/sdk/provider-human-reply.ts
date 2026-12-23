import { createHmac } from "node:crypto";
import { isProviderEffectivelyEnabled, type NotificationConfig } from "./bus/config";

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

/**
 * Slack provider credential bound to the configured inbound actor authorization.
 * Rotating `authorizedUserId` invalidates proofs from a daemon that captured the
 * previous actor, even when the Slack credentials themselves are unchanged.
 */
export function slackProviderHumanReplyCredential(slack: {
	botToken?: string;
	appToken?: string;
	authorizedUserId?: string;
}): string | undefined {
	const base = slack.botToken ?? slack.appToken;
	if (typeof base !== "string" || base.length === 0) return undefined;
	return `${base}\0gjc-slack-actor\0${slack.authorizedUserId ?? ""}`;
}

export function slackProviderHumanReplyCredentials(slack: {
	botToken?: string;
	appToken?: string;
	authorizedUserId?: string;
}): string[] {
	return [slack.botToken, slack.appToken]
		.filter((base): base is string => typeof base === "string" && base.length > 0)
		.map(base => `${base}\0gjc-slack-actor\0${slack.authorizedUserId ?? ""}`);
}

/** Credentials of providers that are currently effectively enabled and may attest human replies. */
export function providerHumanReplyCredentials(config: {
	enabled?: boolean;
	botToken?: string;
	chatId?: string;
	telegram?: { enabled?: boolean };
	discord?: {
		enabled?: boolean;
		botToken?: string;
		applicationId?: string;
		guildId?: string;
		parentChannelId?: string;
	};
	slack?: {
		enabled?: boolean;
		botToken?: string;
		appToken?: string;
		workspaceId?: string;
		channelId?: string;
		authorizedUserId?: string;
	};
	providerIssues?: NotificationConfig["providerIssues"];
}): string[] {
	const normalized = {
		...config,
		enabled: config.enabled === true,
		discord: config.discord ?? {},
		slack: config.slack ?? {},
	} as NotificationConfig;
	const credentials: Array<string | undefined> = [];
	if (isProviderEffectivelyEnabled(normalized, "telegram")) credentials.push(normalized.botToken);
	if (isProviderEffectivelyEnabled(normalized, "discord")) credentials.push(normalized.discord.botToken);
	if (isProviderEffectivelyEnabled(normalized, "slack"))
		credentials.push(...slackProviderHumanReplyCredentials(normalized.slack));
	return [
		...new Set(
			credentials.filter(
				(credential): credential is string => typeof credential === "string" && credential.length > 0,
			),
		),
	];
}
