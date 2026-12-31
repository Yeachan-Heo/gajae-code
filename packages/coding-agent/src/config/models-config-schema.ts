import * as z from "zod/v4";
import { stringOrNonEmptyArray } from "./model-selector-value";

const OpenRouterRoutingSchema = z.object({
	only: z.array(z.string()).optional(),
	order: z.array(z.string()).optional(),
});

const VercelGatewayRoutingSchema = z.object({
	only: z.array(z.string()).optional(),
	order: z.array(z.string()).optional(),
});

const ReasoningEffortMapSchema = z.object({
	minimal: z.string().optional(),
	low: z.string().optional(),
	medium: z.string().optional(),
	high: z.string().optional(),
	xhigh: z.string().optional(),
	max: z.string().optional(),
	persistent: z.string().optional(),
});

export const ModelCompatSchema = z.object({
	supportsStore: z.boolean().optional(),
	supportsDeveloperRole: z.boolean().optional(),
	sendSessionHeaders: z.boolean().optional(),
	supportsResponsesSessionAffinity: z.boolean().optional(),
	supportsServiceTier: z.boolean().optional(),
	supportsUltrafastTier: z.boolean().optional(),
	supportsVideoRead: z.boolean().optional(),
	supportsMultipleSystemMessages: z.boolean().optional(),
	supportsReasoningEffort: z.boolean().optional(),
	reasoningEffortMap: ReasoningEffortMapSchema.optional(),
	maxTokensField: z.enum(["max_completion_tokens", "max_tokens"]).optional(),
	supportsUsageInStreaming: z.boolean().optional(),
	requiresToolResultName: z.boolean().optional(),
	requiresMistralToolIds: z.boolean().optional(),
	requiresAssistantAfterToolResult: z.boolean().optional(),
	requiresThinkingAsText: z.boolean().optional(),
	reasoningContentField: z.enum(["reasoning_content", "reasoning", "reasoning_text"]).optional(),
	requiresReasoningContentForToolCalls: z.boolean().optional(),
	allowsSyntheticReasoningContentForToolCalls: z.boolean().optional(),
	requiresAssistantContentForToolCalls: z.boolean().optional(),
	supportsToolChoice: z.boolean().optional(),
	supportsForcedToolChoice: z.boolean().optional(),
	toolChoiceSupport: z.enum(["none", "auto", "required", "named"]).optional(),
	disableReasoningOnForcedToolChoice: z.boolean().optional(),
	disableReasoningOnToolChoice: z.boolean().optional(),
	thinkingFormat: z.enum(["openai", "openrouter", "zai", "qwen", "qwen-chat-template"]).optional(),
	openRouterRouting: OpenRouterRoutingSchema.optional(),
	vercelGatewayRouting: VercelGatewayRoutingSchema.optional(),
	extraBody: z.record(z.string(), z.unknown()).optional(),
	supportsStrictMode: z.boolean().optional(),
	toolStrictMode: z.enum(["all_strict", "none"]).optional(),
	supportsLongCacheRetention: z.boolean().optional(),
	promptCacheMode: z.enum(["none", "explicit", "automatic"]).optional(),
});

// Backward-compatible export for callers that imported the original schema name.
export const OpenAICompatSchema = ModelCompatSchema;

export const GJC_MODEL_EFFORT_IDS = ["minimal", "low", "medium", "high", "xhigh", "max", "persistent"] as const;
export const GJC_MODEL_ASSIGNMENT_TARGET_IDS = [
	"default",
	"executor",
	"architect",
	"planner",
	"critic",
	"image",
] as const;
export const EffortSchema = z.enum(GJC_MODEL_EFFORT_IDS);
const CacheRetentionSchema = z.enum(["none", "short", "long"]);
const MAX_STREAM_IDLE_TIMEOUT_MS = 2 ** 31 - 1;
const StreamIdleTimeoutMsSchema = z.number().int().finite().nonnegative().max(MAX_STREAM_IDLE_TIMEOUT_MS);

const ThinkingControlModeSchema = z.enum([
	"effort",
	"budget",
	"google-level",
	"anthropic-adaptive",
	"anthropic-budget-effort",
]);

const ModelThinkingSchema = z
	.object({
		minLevel: EffortSchema,
		maxLevel: EffortSchema,
		mode: ThinkingControlModeSchema,
		defaultLevel: EffortSchema.optional(),
		defaultOff: z.boolean().optional(),
		levels: z.array(EffortSchema).optional(),
		supportsOff: z.boolean().optional(),
	})
	.superRefine((value, context) => {
		if (value.defaultOff === true && value.defaultLevel !== undefined) {
			context.addIssue({
				code: "custom",
				message: "Thinking defaultLevel must be omitted when defaultOff is true.",
			});
		}
		if (value.defaultOff === true && value.supportsOff === false) {
			context.addIssue({
				code: "custom",
				message: "Thinking defaultOff must not be true when supportsOff is false.",
			});
		}
	})
	// JSON Schema generation cannot infer the cross-field checks in superRefine.
	.meta({
		anyOf: [
			{ not: { required: ["defaultOff"] } },
			{ properties: { defaultOff: { const: false } }, required: ["defaultOff"] },
			{
				properties: { defaultLevel: false, supportsOff: { const: true } },
				required: ["defaultOff"],
			},
		],
	});

const RequestTransformSchema = z
	.object({
		profile: z.enum(["openai-proxy"]).optional(),
		stripHeaders: z.array(z.string().min(1)).optional(),
		setHeaders: z.record(z.string(), z.string().nullable()).optional(),
		extraBody: z.record(z.string(), z.unknown()).optional(),
	})
	.strict();

const PermissiveModelSelectorSchema = z.string().trim().min(1);

export const ModelBindingsSchema = z.object({
	modelRoles: z.record(z.string(), stringOrNonEmptyArray(PermissiveModelSelectorSchema)).optional(),
	agentModelOverrides: z.record(z.string(), stringOrNonEmptyArray(PermissiveModelSelectorSchema)).optional(),
});

export const ProfileRoleSchema = z.enum(GJC_MODEL_ASSIGNMENT_TARGET_IDS);
export const ProfileModelSelectorPattern = "^(?:[^,/]+/[^,]*[^,:]|[^/,]*[^/,:])$";

export const ProfileModelSelectorSchema = z
	.string()
	.trim()
	.min(1)
	.regex(new RegExp(ProfileModelSelectorPattern), "Expected modelId or provider/modelId with optional :effort suffix");
export const ProfileModelMappingSchema = z.partialRecord(
	ProfileRoleSchema,
	stringOrNonEmptyArray(ProfileModelSelectorSchema),
);

export const ProfileDefinitionSchema = z
	.object({
		required_providers: z.array(z.string().min(1)),
		display_name: z.string().min(1).optional(),
		model_mapping: ProfileModelMappingSchema,
	})
	.strict();

export const ProfilesSchema = z.record(z.string().min(1), ProfileDefinitionSchema);

const ModelDefinitionSchema = z
	.object({
		id: z.string().min(1),
		name: z.string().min(1).optional(),
		api: z
			.enum([
				"openai-completions",
				"openai-responses",
				"openai-codex-responses",
				"azure-openai-responses",
				"anthropic-messages",
				"bedrock-converse-stream",
				"google-generative-ai",
				"google-vertex",
				"ollama-chat",
				"cursor-agent",
				"devin-acp",
				"antigravity-acp",
				"kiro-codewhisperer-stream",
			])
			.optional(),
		baseUrl: z.string().min(1).optional(),
		reasoning: z.boolean().optional(),
		thinking: ModelThinkingSchema.optional(),
		input: z.array(z.enum(["text", "image", "audio", "video"])).optional(),
		output: z.array(z.enum(["text", "image"])).optional(),
		cost: z
			.object({
				input: z.number(),
				output: z.number(),
				cacheRead: z.number(),
				cacheWrite: z.number(),
			})
			.optional(),
		premiumMultiplier: z.number().optional(),
		contextWindow: z.number().optional(),
		maxTokens: z.number().int().finite().positive().max(Number.MAX_SAFE_INTEGER).optional(),
		headers: z.record(z.string(), z.string()).optional(),
		compat: ModelCompatSchema.optional(),
		contextPromotionTarget: z.string().min(1).optional(),
		wireModelId: z.string().min(1).optional(),
		requestTransform: RequestTransformSchema.optional(),
		cacheRetention: CacheRetentionSchema.optional(),
		streamIdleTimeoutMs: StreamIdleTimeoutMsSchema.optional(),
	})
	.strict();

export const ModelOverrideSchema = z
	.object({
		name: z.string().min(1).optional(),
		reasoning: z.boolean().optional(),
		thinking: ModelThinkingSchema.optional(),
		input: z.array(z.enum(["text", "image", "audio", "video"])).optional(),
		output: z.array(z.enum(["text", "image"])).optional(),
		cost: z
			.object({
				input: z.number().optional(),
				output: z.number().optional(),
				cacheRead: z.number().optional(),
				cacheWrite: z.number().optional(),
			})
			.optional(),
		premiumMultiplier: z.number().optional(),
		contextWindow: z.number().optional(),
		maxTokens: z.number().int().finite().positive().max(Number.MAX_SAFE_INTEGER).optional(),
		headers: z.record(z.string(), z.string()).optional(),
		compat: ModelCompatSchema.optional(),
		contextPromotionTarget: z.string().min(1).optional(),
		wireModelId: z.string().min(1).optional(),
		requestTransform: RequestTransformSchema.optional(),
		cacheRetention: CacheRetentionSchema.optional(),
		streamIdleTimeoutMs: StreamIdleTimeoutMsSchema.optional(),
	})
	.strict();

export type ModelOverride = z.infer<typeof ModelOverrideSchema>;

export const ProviderDiscoverySchema = z.object({
	type: z.enum([
		"ollama",
		"llama.cpp",
		"lm-studio",
		"omlx",
		"rapid-mlx",
		"vllm",
		"sglang",
		"openai-models-list",
		"models-dev",
	]),
	apiByModelPrefix: z
		.record(z.string().min(1), z.enum(["openai-completions", "openai-responses", "anthropic-messages"]))
		.optional(),
	catalogFormat: z.enum(["impact-relay", "kunavo", "aigrow", "aiapi-network"]).optional(),
	modelsDevProvider: z.string().min(1).optional(),
	outputModalities: z.array(z.string().min(1)).min(1).optional(),
	inputModalities: z.array(z.string().min(1)).min(1).optional(),
});

const LocalOpenAICompatSchema = z
	.object({
		baseUrl: z.string().min(1),
		apiKey: z.string().min(1).optional(),
		apiKeyEnv: z.string().min(1).optional(),
	})
	.strict();

export const ProviderAuthSchema = z.enum(["apiKey", "none", "oauth"]);

export type ProviderAuthMode = z.infer<typeof ProviderAuthSchema>;
export type ProviderDiscovery = z.infer<typeof ProviderDiscoverySchema>;

/**
 * The one spelling of the `credential: store` declaration. The schema, the
 * loader's provider validation, and provider setup all derive from this
 * constant so the literal cannot drift between writer and reader.
 */
export const PROVIDER_CREDENTIAL_STORE = "store" as const;
export type ProviderStoreCredential = typeof PROVIDER_CREDENTIAL_STORE;

/** 1–120 visible Unicode code points, matching provider setup's display-name validation. */
export const PROVIDER_DISPLAY_NAME_MAX_LENGTH = 120;
export const PROVIDER_DISPLAY_NAME_PATTERN = /^(?![\s\S]*[\u0000-\u001f\u007f-\u009f])[^\s](?:[\s\S]*[^\s])?$/;

/** Count Unicode code points, matching JSON Schema's `maxLength` unit. */
function providerDisplayNameLength(value: string): number {
	return Array.from(value).length;
}

export function isValidProviderDisplayName(value: string): boolean {
	return (
		providerDisplayNameLength(value) <= PROVIDER_DISPLAY_NAME_MAX_LENGTH && PROVIDER_DISPLAY_NAME_PATTERN.test(value)
	);
}

const ProviderConfigSchema = z
	.object({
		displayName: z
			.string()
			.min(1)
			.regex(PROVIDER_DISPLAY_NAME_PATTERN, "Provider display name must be 1 to 120 visible characters.")
			.refine(isValidProviderDisplayName, "Provider display name must be 1 to 120 visible characters.")
			.optional(),
		baseUrl: z.string().min(1).optional(),
		apiKey: z.string().min(1).optional(),
		apiKeyEnv: z.string().min(1).optional(),
		/**
		 * Declares that the provider's API key lives in the local credential
		 * store (`agent.db`) rather than in `apiKey`/`apiKeyEnv`. Provider setup
		 * writes both the key and this declaration for pasted credentials;
		 * `auth login` stores credentials but never edits `models.yml`, so after a
		 * login add this declaration by hand. The runtime resolves it through the
		 * same stored-credential layer used by every other provider; the field
		 * exists so the loader can tell a deliberate store-backed provider from
		 * one that simply forgot a credential source.
		 *
		 * Ambiguous when combined with any other credential source (`apiKey`,
		 * `apiKeyEnv`, `openaiCompat.apiKey`, `openaiCompat.apiKeyEnv`), and
		 * incompatible with `auth: none`, `auth: oauth`, and
		 * `api: bedrock-converse-stream` at provider or model level. It does not
		 * pin a credential row and is not verified at load time; a provider whose
		 * stored credential is missing resolves no stored credential until one is
		 * stored (the registry logs a warning at load).
		 */
		credential: z.literal(PROVIDER_CREDENTIAL_STORE).optional(),
		api: z
			.enum([
				"openai-completions",
				"openai-responses",
				"openai-codex-responses",
				"azure-openai-responses",
				"anthropic-messages",
				"bedrock-converse-stream",
				"google-generative-ai",
				"google-vertex",
				"ollama-chat",
				"cursor-agent",
				"devin-acp",
				"antigravity-acp",
				"kiro-codewhisperer-stream",
			])
			.optional(),
		headers: z.record(z.string(), z.string()).optional(),
		compat: ModelCompatSchema.optional(),
		webSearch: z.enum(["on", "off", "auto"]).optional(),
		authHeader: z.boolean().optional(),
		auth: ProviderAuthSchema.optional(),
		discovery: ProviderDiscoverySchema.optional(),
		/** Explicit opt-out from inferred OpenAI-compatible `/v1/models` discovery. */
		disableImplicitDiscovery: z.boolean().optional(),
		requestTransform: RequestTransformSchema.optional(),
		models: z.array(ModelDefinitionSchema).optional(),
		modelOverrides: z.record(z.string(), ModelOverrideSchema).optional(),
		disableStrictTools: z.boolean().optional(),
		/**
		 * Streaming transport override. When set to `"pi-native"`, gjc dispatches
		 * every model under this provider via the auth-gateway's
		 * `POST /v1/pi/stream` endpoint instead of the per-provider SDK. The
		 * provider's `baseUrl` must point at a compatible `gjc auth-gateway`
		 * and `apiKey` must carry the gateway bearer.
		 */
		transport: z.literal("pi-native").optional(),
		cacheRetention: CacheRetentionSchema.optional(),
		streamIdleTimeoutMs: StreamIdleTimeoutMsSchema.optional(),
		openaiCompat: LocalOpenAICompatSchema.optional(),
	})
	.strict();

const EquivalenceConfigSchema = z.object({
	overrides: z.record(z.string(), z.string().min(1)).optional(),
	exclude: z.array(z.string().min(1)).optional(),
});

export const ModelsConfigSchema = z
	.object({
		providers: z.record(z.string(), ProviderConfigSchema).optional(),
		modelBindings: ModelBindingsSchema.optional(),
		equivalence: EquivalenceConfigSchema.optional(),
		profiles: ProfilesSchema.optional(),
	})
	.strict();

export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;
export type ModelProfileConfig = z.infer<typeof ProfileDefinitionSchema>;
export type ModelProfilesConfig = z.infer<typeof ProfilesSchema>;
