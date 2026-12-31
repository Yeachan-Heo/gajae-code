/**
 * Lightweight public AI runtime surface.
 *
 * This entrypoint intentionally exports core types, schemas, model metadata,
 * stream dispatch, and lazy provider descriptors only. Concrete provider
 * implementations stay behind `register-builtins` loaders and are not
 * re-exported here.
 */
export { type ZodType, z } from "zod/v4";
export * from "./api-registry";
export * from "./auth-broker";
export * from "./auth-gateway/types";
export * from "./auth-storage";
export * from "./codex-tools";
export * from "./context-cap-policy";
export * from "./credential-exposure";
export * from "./decision-client";
export * from "./model-cache";
export * from "./model-cache-snapshot";
export * from "./model-manager";
export * from "./model-thinking";
export * from "./models";
export * from "./provider-auth-catalog";
export * from "./provider-diagnostic";
export * from "./provider-models";
export {
	getProviderRuntimeDescriptor,
	PROVIDER_RUNTIME_DESCRIPTORS,
	type ProviderRuntimeDescriptor,
} from "./providers/register-builtins";
export {
	carryThinkingPrefixInvalidated,
	hasAdjacentPrivateThinkingBlocks,
	isThinkingPrefixInvalidated,
	markThinkingPrefixInvalidated,
} from "./providers/transform-messages";
export * from "./rate-limit-utils";
export * from "./stream";
export * from "./types";
export * from "./usage";
export {
	ANTHROPIC_COMPACTION_INSTRUCTIONS_MAX_CHARS,
	isAnthropicThinkingSignatureInvalidError,
} from "./utils/anthropic-compaction-helpers";
export * from "./utils/credential-id";
export * from "./utils/event-stream";
export * from "./utils/fallback-transport";
export * from "./utils/intent-field";
export * from "./utils/oauth";
export type {
	OAuthCredentials,
	OAuthPrompt,
	OAuthPromptKind,
	OAuthProvider,
	OAuthProviderId,
	OAuthProviderInfo,
} from "./utils/oauth/types";
export * from "./utils/overflow";
export * from "./utils/provider-dispatch";
export * from "./utils/provider-session-helpers";
export * from "./utils/retry";
export * from "./utils/schema";
export * from "./utils/sqlite-errors";
export * from "./utils/tool-choice-capability";
// createTrustedStrippedModelClone is exported for public use
// registerFinalizedModelClone is internal-only and not exported
export { createTrustedStrippedModelClone } from "./utils/trusted-model-clone";
export * from "./utils/validation";
